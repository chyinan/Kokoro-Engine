//! Validate the GLB envelope and the VRM features consumed by the renderer.
use super::invalid;
use crate::error::KokoroResult;
use serde_json::Value;

const MAX_JSON_BYTES: usize = 16 * 1024 * 1024;

// The minimum humanoid rig shared by VRM 0.x and 1.0 in three-vrm.
const REQUIRED_BONES: &[&str] = &[
    "hips",
    "spine",
    "head",
    "leftUpperLeg",
    "leftLowerLeg",
    "leftFoot",
    "rightUpperLeg",
    "rightLowerLeg",
    "rightFoot",
    "leftUpperArm",
    "leftLowerArm",
    "leftHand",
    "rightUpperArm",
    "rightLowerArm",
    "rightHand",
];

fn decode_glb(bytes: &[u8]) -> KokoroResult<(Value, usize)> {
    // GLB 2.0 has a 12-byte header followed by aligned length/type/data chunks.
    let word = |offset: usize| -> usize {
        u32::from_le_bytes(bytes[offset..offset + 4].try_into().unwrap()) as usize
    };
    if bytes.len() < 28
        || &bytes[..4] != b"glTF"
        || word(4) != 2
        || word(8) != bytes.len()
        || &bytes[16..20] != b"JSON"
    {
        return Err(invalid("Expected a binary glTF 2.0 model"));
    }
    let json_size = word(12);
    if json_size > MAX_JSON_BYTES || !json_size.is_multiple_of(4) || json_size > bytes.len() - 28 {
        return Err(invalid("Invalid VRM JSON chunk"));
    }
    let offset = 20 + json_size;
    let bin_size = word(offset);
    if &bytes[offset + 4..offset + 8] != b"BIN\0"
        || bin_size == 0
        || !bin_size.is_multiple_of(4)
        || bin_size != bytes.len() - offset - 8
    {
        return Err(invalid("Invalid VRM binary chunk"));
    }
    let json = serde_json::from_slice(&bytes[20..offset])
        .map_err(|_| invalid("Invalid VRM JSON document"))?;
    Ok((json, bin_size))
}

// Metadata such as the VRM license URL is descriptive. Resource URIs must
// never cause the renderer to fetch a file or contact a remote server.
fn embedded_resources(value: &Value) -> bool {
    match value {
        Value::Array(values) => values.iter().all(embedded_resources),
        Value::Object(fields) => fields.iter().all(|(key, value)| {
            if key != "uri" {
                return embedded_resources(value);
            }
            matches!(
                value.as_str().and_then(|uri| uri.split_once(',')),
                Some((
                    "data:image/png;base64" | "data:image/jpeg;base64" | "data:image/webp;base64",
                    _
                ))
            )
        }),
        _ => true,
    }
}

pub(super) fn inspect(bytes: &[u8]) -> KokoroResult<(Option<String>, String)> {
    let (json, bin_size) = decode_glb(bytes)?;
    if json["asset"]["version"] != "2.0" || !embedded_resources(&json) {
        return Err(invalid("VRM must be a self-contained glTF 2.0 model"));
    }
    let buffer = &json["buffers"][0];
    let length = buffer["byteLength"].as_u64().unwrap_or_default();
    if !matches!(json["buffers"].as_array(), Some(buffers) if buffers.len() == 1)
        || buffer.get("uri").is_some()
        || length == 0
        || length > bin_size as u64
        || bin_size as u64 - length > 3
    {
        return Err(invalid("The embedded VRM buffer has an invalid length"));
    }
    for view in json["bufferViews"]
        .as_array()
        .ok_or_else(|| invalid("Missing VRM buffer views"))?
    {
        let offset = view["byteOffset"].as_u64().unwrap_or(0);
        let size = view["byteLength"].as_u64().unwrap_or(0);
        if view["buffer"] != 0 || size == 0 || offset > length || size > length - offset {
            return Err(invalid("VRM buffer view lies outside the embedded buffer"));
        }
    }
    let nodes = json["nodes"]
        .as_array()
        .ok_or_else(|| invalid("Missing VRM nodes"))?;
    if !json["meshes"][0].is_object() || !json["scenes"][0].is_object() {
        return Err(invalid("Missing VRM scene or mesh"));
    }

    let extensions = &json["extensions"];
    let (extension, title, version) = if let Some(vrm) = extensions.get("VRMC_vrm") {
        let version = vrm["specVersion"].as_str().unwrap_or_default();
        if !matches!(version, "1.0" | "1.0-beta")
            || !json["extensionsUsed"]
                .as_array()
                .is_some_and(|used| used.iter().any(|item| item == "VRMC_vrm"))
        {
            return Err(invalid("Unsupported VRMC_vrm specification"));
        }
        (vrm, "name", version)
    } else if let Some(vrm) = extensions.get("VRM") {
        let version = vrm["specVersion"].as_str().unwrap_or("0.0");
        if !version.starts_with("0.") || version.len() > 16 {
            return Err(invalid("Unsupported legacy VRM specification"));
        }
        (vrm, "title", version)
    } else {
        return Err(invalid("Missing VRM extension"));
    };
    if !extension["meta"].is_object() {
        return Err(invalid("Missing VRM metadata"));
    }
    let bones = &extension["humanoid"]["humanBones"];
    for &name in REQUIRED_BONES {
        let bone = if version.starts_with("0.") {
            bones
                .as_array()
                .and_then(|all| all.iter().find(|b| b["bone"] == name))
        } else {
            bones.get(name)
        };
        if !matches!(bone.and_then(|b| b["node"].as_u64()), Some(index) if index < nodes.len() as u64)
        {
            return Err(invalid("Incomplete VRM humanoid rig"));
        }
    }
    let name = extension["meta"][title]
        .as_str()
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(str::to_owned);
    Ok((name, version.to_owned()))
}
