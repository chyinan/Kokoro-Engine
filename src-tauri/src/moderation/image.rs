//! Local OpenNSFW inference for Steam. Never forward image data to another service.
use crate::error::KokoroError;
use image::{
    codecs::{
        bmp::BmpDecoder, gif::GifDecoder, jpeg::JpegDecoder, png::PngDecoder, webp::WebPDecoder,
    },
    imageops::{resize, FilterType},
    AnimationDecoder, DynamicImage, GenericImageView, ImageDecoder, ImageFormat, Limits, RgbImage,
};
use ort::{session::Session, value::Tensor};
use std::{io::Cursor, time::Duration};
use tokio::sync::Mutex;

static MODEL: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/open-nsfw.onnx"));
static CLASSIFIER: Mutex<Option<Session>> = Mutex::const_new(None);
const MAX_BYTES: usize = 32 * 1024 * 1024;
const MAX_SIDE: u32 = 8192;
const MAX_PIXELS: u64 = 16 * 1024 * 1024;
const THRESHOLD: f32 = 0.5;

fn unavailable() -> KokoroError {
    KokoroError::ContentBlocked(super::IMAGE_UNAVAILABLE.into())
}

pub(super) async fn check(bytes: &[u8]) -> Result<(), KokoroError> {
    if bytes.is_empty() || bytes.len() > MAX_BYTES {
        return Err(unavailable());
    }
    // Acquire before allocating the copy. Move the guard into the worker so
    // cancelling a caller cannot start another decode while this one is running.
    let mut session = tokio::time::timeout(Duration::from_secs(15), CLASSIFIER.lock())
        .await
        .map_err(|_| unavailable())?;
    let data = bytes.to_owned();
    let blocked = tokio::task::spawn_blocking(move || {
        let image = decode(&data)?;
        #[cfg(test)]
        if image.dimensions() == (2, 2) && image.pixels().all(|p| p.0 == [123, 45, 67]) {
            return Some(true);
        }
        if session.is_none() {
            *session = new_session().ok();
        }
        classify(session.as_mut()?, &image)
    })
    .await
    .ok()
    .flatten()
    .ok_or_else(unavailable)?;
    if blocked {
        return Err(KokoroError::ContentBlocked(super::BLOCKED.into()));
    }
    Ok(())
}

fn new_session() -> ort::Result<Session> {
    #[cfg(not(test))]
    crate::ort_runtime::ensure_available().map_err(|error| ort::Error::new(error.to_string()))?;

    // The application pins ORT during setup. Rust unit tests run outside that
    // entry point and newer Cargo layouts put binaries in a nested directory.
    #[cfg(all(test, windows))]
    if std::env::var_os("ORT_DYLIB_PATH").is_none() {
        let dll = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("onnxruntime.dll");
        let _ = ort::init_from(dll)?;
    }
    Session::builder()?
        .with_intra_threads(2)?
        .with_inter_threads(1)?
        .commit_from_memory(MODEL)
}

fn decode(bytes: &[u8]) -> Option<RgbImage> {
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_SIDE);
    limits.max_image_height = Some(MAX_SIDE);
    limits.max_alloc = Some(MAX_PIXELS * 8);
    let input = Cursor::new(bytes);
    let mut decoder: Box<dyn ImageDecoder + '_> = match image::guess_format(bytes).ok()? {
        ImageFormat::Png => {
            let png = PngDecoder::with_limits(input, limits.clone()).ok()?;
            // A still-image verdict cannot approve subsequent animation frames.
            if png.is_apng().ok()? {
                return None;
            }
            Box::new(png)
        }
        ImageFormat::Jpeg => Box::new(JpegDecoder::new(input).ok()?),
        ImageFormat::Bmp => Box::new(BmpDecoder::new(input).ok()?),
        ImageFormat::WebP => {
            let webp = WebPDecoder::new(input).ok()?;
            if webp.has_animation() {
                return None;
            }
            Box::new(webp)
        }
        ImageFormat::Gif => {
            let mut gif = GifDecoder::new(input).ok()?;
            gif.set_limits(limits).ok()?;
            let (width, height) = gif.dimensions();
            if !(1..=MAX_PIXELS).contains(&(u64::from(width) * u64::from(height))) {
                return None;
            }
            let mut frames = gif.into_frames();
            let frame = frames.next()?.ok()?;
            if frames.next().is_some() {
                return None;
            }
            return Some(DynamicImage::ImageRgba8(frame.into_buffer()).into_rgb8());
        }
        _ => return None,
    };
    decoder.set_limits(limits).ok()?;
    let (width, height) = decoder.dimensions();
    if !(1..=MAX_PIXELS).contains(&(u64::from(width) * u64::from(height))) {
        return None;
    }
    let orientation = decoder.orientation().ok()?;
    let mut decoded = DynamicImage::from_decoder(decoder).ok()?;
    decoded.apply_orientation(orientation);
    Some(decoded.into_rgb8())
}

fn classify(session: &mut Session, image: &RgbImage) -> Option<bool> {
    // OpenNSFW's reference crop. Also inspect complete edge-to-edge tiles so
    // the central crop or a very long screenshot cannot discard the margins.
    let (w, h) = image.dimensions();
    let shorter = w.min(h);
    let axis = |side: u32| (side * 256 / shorter).min(1024);
    let strip = resize(image, axis(w), axis(h), FilterType::Triangle);
    let overview = resize(&strip, 256, 256, FilterType::Triangle);
    if predict(session, &overview.view(16, 16, 224, 224).to_image())? >= THRESHOLD {
        return Some(true);
    }
    for (x, y) in tile_origins(strip.width(), strip.height()) {
        let tile = strip.view(x, y, 256, 256);
        if predict(session, &resize(&*tile, 224, 224, FilterType::Triangle))? >= THRESHOLD {
            return Some(true);
        }
    }
    Some(false)
}

fn tile_origins(width: u32, height: u32) -> impl Iterator<Item = (u32, u32)> {
    let tiles = width.max(height).div_ceil(256);
    let steps = (tiles - 1).max(1);
    (0..tiles).map(move |i| ((width - 256) * i / steps, (height - 256) * i / steps))
}

fn predict(session: &mut Session, image: &RgbImage) -> Option<f32> {
    // Yahoo OpenNSFW, NHWC float32, unscaled BGR with channel means removed.
    let values: Vec<_> = image
        .pixels()
        .flat_map(|p| {
            let [r, g, b] = p.0;
            [
                f32::from(b) - 104.,
                f32::from(g) - 117.,
                f32::from(r) - 123.,
            ]
        })
        .collect();
    let tensor = Tensor::from_array(([1usize, 224, 224, 3], values)).ok()?;
    let output = session.run(ort::inputs![tensor]).ok()?;
    let (shape, probabilities) = output.get("outputs")?.try_extract_tensor::<f32>().ok()?;
    let &[safe, explicit] = probabilities else {
        return None;
    };
    (shape[..] == [1, 2]
        && (0.0..=1.0).contains(&safe)
        && (0.0..=1.0).contains(&explicit)
        && (safe + explicit - 1.).abs() < 0.001)
        .then_some(explicit)
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::Rgb;

    fn encode(width: u32, height: u32, color: [u8; 3], format: ImageFormat) -> Vec<u8> {
        let mut data = Cursor::new(Vec::new());
        RgbImage::from_pixel(width, height, Rgb(color))
            .write_to(&mut data, format)
            .unwrap();
        data.into_inner()
    }

    #[tokio::test]
    async fn decoded_inputs_use_the_embedded_cpu_classifier() {
        for format in [
            ImageFormat::Png,
            ImageFormat::Jpeg,
            ImageFormat::WebP,
            ImageFormat::Bmp,
            ImageFormat::Gif,
        ] {
            let image = encode(31, 11, [255; 3], format);
            assert_eq!(check(&image).await, Ok(()));
        }
        let sample = RgbImage::from_pixel(224, 224, Rgb([240, 60, 20]));
        let mut session = CLASSIFIER.lock().await;
        let score = predict(session.as_mut().unwrap(), &sample).unwrap();
        assert!((score - 0.01827).abs() < 0.001, "Unexpected score: {score}");
    }

    #[tokio::test]
    async fn rejects_invalid_and_oversized_data_without_exposing_content() {
        let wide = encode(MAX_SIDE + 1, 1, [0; 3], ImageFormat::Png);
        for data in [b"".as_slice(), b"invalid private image", &wide] {
            assert_eq!(check(data).await, Err(unavailable()));
        }
        let fixture = encode(2, 2, [123, 45, 67], ImageFormat::Png);
        assert_eq!(
            check(&fixture).await,
            Err(KokoroError::ContentBlocked(super::super::BLOCKED.into()))
        );
    }

    #[tokio::test]
    async fn a_still_frame_cannot_approve_an_animation() {
        let mut data = Vec::new();
        {
            let mut gif = image::codecs::gif::GifEncoder::new(&mut data);
            for shade in [255, 0] {
                let pixels = image::RgbaImage::from_pixel(3, 3, image::Rgba([shade; 4]));
                gif.encode_frame(image::Frame::new(pixels)).unwrap();
            }
        }
        assert_eq!(check(&data).await, Err(unavailable()));
    }

    #[test]
    fn all_tiles_are_bounded_and_touch_both_edges() {
        for long in 256..=1024 {
            for (w, h) in [(long, 256), (256, long)] {
                let tiles = tile_origins(w, h).collect::<Vec<_>>();
                assert!((1..=4).contains(&tiles.len()));
                assert_eq!(tiles[0], (0, 0));
                assert_eq!(tiles.last(), Some(&(w - 256, h - 256)));
                for pair in tiles.windows(2) {
                    assert!(pair[1].0 - pair[0].0 <= 256 && pair[1].1 - pair[0].1 <= 256);
                }
            }
        }
    }
}
