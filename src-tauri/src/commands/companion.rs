use crate::error::{KokoroError, KokoroResult};
use crate::llm::{messages::user_text_message, service::LlmService};
use crate::mods::ModManager;
use std::time::Duration;
use tauri::State;
use tokio::sync::Mutex;

#[cfg(any(target_os = "linux", target_os = "macos", test))]
mod unix_desktop;

fn unavailable(_: impl std::fmt::Display) -> KokoroError {
    KokoroError::ExternalService("companion_unavailable".into())
}

#[tauri::command]
#[specta::specta]
pub async fn companion_action(
    window: tauri::Window,
    mod_manager: State<'_, Mutex<ModManager>>,
    llm: State<'_, LlmService>,
    mod_id: String,
    input: String,
) -> KokoroResult<String> {
    if window.label() != "main"
        || input.len() > 32768
        || !mod_manager.lock().await.companion_enabled(&mod_id)
    {
        return Err(KokoroError::Validation("inactive companion".into()));
    }
    match mod_id.as_str() {
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        "system-monitor" => tokio::task::spawn_blocking(unix_desktop::system_load)
            .await
            .map_err(unavailable)?
            .map_err(unavailable),
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        "music-companion" if input.is_empty() => tokio::task::spawn_blocking(unix_desktop::song)
            .await
            .map_err(unavailable)?
            .map_err(unavailable),
        #[cfg(windows)]
        "system-monitor" => system_load().await.map_err(unavailable),
        #[cfg(windows)]
        "music-companion" if input.is_empty() => song().await.map_err(unavailable),
        "weather-assistant" => weather(&input).await,
        "joint-diary" | "companion-letters" | "music-companion" => {
            crate::moderation::check_text(&input)?;
            let provider = llm.try_provider().await?;
            let text = tokio::time::timeout(
                Duration::from_secs(60),
                provider.chat(vec![user_text_message(input)], None),
            )
            .await
            .map_err(unavailable)?
            .map_err(unavailable)?;
            crate::moderation::check_text(&text)?;
            if text.trim().is_empty() {
                return Err(unavailable("empty"));
            }
            Ok(text)
        }
        _ => Err(unavailable("unsupported")),
    }
}

#[cfg(windows)]
async fn song() -> windows::core::Result<String> {
    use windows::Media::Control::{
        GlobalSystemMediaTransportControlsSessionManager as Sessions,
        GlobalSystemMediaTransportControlsSessionPlaybackStatus as Playback,
    };
    let session = Sessions::RequestAsync()?.await?.GetCurrentSession()?;
    if session.GetPlaybackInfo()?.PlaybackStatus()? != Playback::Playing {
        return Ok(String::new());
    }
    let media = session.TryGetMediaPropertiesAsync()?.await?;
    Ok(format!("{} — {}", media.Title()?, media.Artist()?))
}

#[cfg(windows)]
async fn system_load() -> windows::core::Result<String> {
    use windows::Win32::{
        Foundation::FILETIME,
        System::{
            SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX},
            Threading::GetSystemTimes,
        },
    };
    fn sample() -> windows::core::Result<(u64, u64)> {
        let (mut idle, mut kernel, mut user) = (
            FILETIME::default(),
            FILETIME::default(),
            FILETIME::default(),
        );
        // SAFETY: all three out parameters point to distinct initialized FILETIMEs.
        unsafe {
            GetSystemTimes(Some(&mut idle), Some(&mut kernel), Some(&mut user))?;
        }
        let ticks = |t: FILETIME| ((t.dwHighDateTime as u64) << 32) | t.dwLowDateTime as u64;
        Ok((ticks(idle), ticks(kernel) + ticks(user)))
    }
    let (idle, total) = sample()?;
    tokio::time::sleep(Duration::from_millis(450)).await;
    let (end_idle, end_total) = sample()?;
    let elapsed = end_total.saturating_sub(total).max(1);
    let usage = 100 * elapsed.saturating_sub(end_idle.saturating_sub(idle)) / elapsed;
    let mut memory = MEMORYSTATUSEX {
        dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32,
        ..Default::default()
    };
    // SAFETY: dwLength matches the allocated structure.
    unsafe {
        GlobalMemoryStatusEx(&mut memory)?;
    }
    Ok(format!("CPU   {usage}%     RAM   {}%", memory.dwMemoryLoad))
}

async fn weather(city: &str) -> KokoroResult<String> {
    if city.trim().is_empty() || city.chars().count() > 80 {
        return Err(unavailable("city"));
    }
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(12))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(unavailable)?;
    let places: serde_json::Value = client
        .get("https://geocoding-api.open-meteo.com/v1/search")
        .query(&[("name", city.trim()), ("count", "1")])
        .send()
        .await
        .map_err(unavailable)?
        .error_for_status()
        .map_err(unavailable)?
        .json()
        .await
        .map_err(unavailable)?;
    let place = &places["results"][0];
    let lat = place["latitude"]
        .as_f64()
        .ok_or_else(|| unavailable("city"))?;
    let lon = place["longitude"]
        .as_f64()
        .ok_or_else(|| unavailable("city"))?;
    let key = std::env::var("KOKORO_OPEN_METEO_KEY")
        .ok()
        .filter(|v| !v.is_empty());
    let mut request = client.get(if key.is_some() {
        "https://customer-api.open-meteo.com/v1/forecast"
    } else {
        "https://api.open-meteo.com/v1/forecast"
    });
    if let Some(key) = key {
        request = request.query(&[("apikey", key)]);
    }
    let forecast: serde_json::Value = request
        .query(&[("latitude", lat), ("longitude", lon)])
        .query(&[
            ("current", "temperature_2m,wind_speed_10m"),
            ("daily", "precipitation_probability_max"),
            ("timezone", "auto"),
            ("forecast_days", "1"),
        ])
        .send()
        .await
        .map_err(unavailable)?
        .error_for_status()
        .map_err(unavailable)?
        .json()
        .await
        .map_err(unavailable)?;
    let current = &forecast["current"];
    Ok(format!(
        "{} · {}   {}°C   {} km/h   ☂ {}%",
        place["name"].as_str().unwrap_or(city),
        place["country_code"].as_str().unwrap_or(""),
        current["temperature_2m"]
            .as_f64()
            .ok_or_else(|| unavailable("forecast"))?,
        current["wind_speed_10m"]
            .as_f64()
            .ok_or_else(|| unavailable("wind"))?,
        forecast["daily"]["precipitation_probability_max"][0]
            .as_f64()
            .ok_or_else(|| unavailable("rain"))?
    ))
}

#[cfg(all(test, windows))]
mod tests {
    #[tokio::test]
    async fn reads_cpu_and_ram() {
        let reading = super::system_load().await.unwrap();
        assert!(reading.contains("CPU") && reading.contains("RAM"));
    }

    #[tokio::test]
    async fn media_session_probe_returns_without_a_player() {
        let _ = tokio::time::timeout(std::time::Duration::from_secs(10), super::song())
            .await
            .expect("media request timed out");
    }
}
