//! One build-time policy for native services and all desktop windows.
use serde::Serialize;

const STEAM: bool = cfg!(feature = "steam");
pub(crate) fn allows_avatar_request(window: &str, method: &tauri::http::Method) -> bool {
    !STEAM || (matches!(window, "main" | "pet") && method == tauri::http::Method::GET)
}
pub(crate) const ALLOW_CUSTOM_LIVE2D: bool = !STEAM;
pub(crate) const ALLOW_JAILBREAK: bool = !STEAM;
pub(crate) const RESTRICT_EXPLICIT_CONTENT: bool = STEAM;

#[derive(Serialize, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum DistributionChannel {
    Community,
    Steam,
}

#[derive(Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct Distribution {
    channel: DistributionChannel,
    allow_custom_live2d: bool,
    allow_jailbreak: bool,
    restrict_explicit_content: bool,
}

pub const CURRENT: Distribution = Distribution {
    channel: if STEAM {
        DistributionChannel::Steam
    } else {
        DistributionChannel::Community
    },
    allow_custom_live2d: ALLOW_CUSTOM_LIVE2D,
    allow_jailbreak: ALLOW_JAILBREAK,
    restrict_explicit_content: RESTRICT_EXPLICIT_CONTENT,
};

// Install before the first render, including in windows created after launch.
// Native commands enforce the same policy independently of the webview.
pub fn plugin<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    let policy = serde_json::json!(CURRENT);
    tauri::plugin::Builder::new("distribution")
        .js_init_script(format!(
            "Object.defineProperty(window,'__KOKORO_DISTRIBUTION__',{{value:Object.freeze({policy})}});"
        ))
        .build()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn steam_limits_avatar_bytes_to_the_two_renderers() {
        use tauri::http::Method;
        for label in ["main", "pet"] {
            assert!(allows_avatar_request(label, &Method::GET));
        }
        assert_eq!(allows_avatar_request("bubble", &Method::GET), !STEAM);
        assert_eq!(allows_avatar_request("main", &Method::POST), !STEAM);
    }

    #[test]
    fn engine_and_windows_agree_on_build_policy() {
        let steam = cfg!(feature = "steam");
        let info = crate::commands::system::get_engine_info();
        assert_eq!(json!(info.distribution), json!(CURRENT));
        assert_eq!(
            json!(CURRENT),
            json!({
                "channel": if steam { "steam" } else { "community" },
                "allowCustomLive2d": !steam,
                "allowJailbreak": !steam,
                "restrictExplicitContent": steam,
            })
        );
    }
}
