use super::interface::{ProviderCapabilities, TtsError, TtsProvider};
use std::collections::HashMap;
use std::sync::Arc;
use tokio::sync::RwLock;

/// Smart TTS router — selects the best provider based on requested capabilities,
/// availability, and a graceful fallback chain.
///
/// Selection algorithm:
///   1. If a preferred provider is specified and available → use it
///   2. Score all available providers by capability match
///   3. Pick the highest-scoring provider
///   4. Fallback: default → browser → error
pub struct TtsRouter {
    providers: Arc<RwLock<HashMap<String, Arc<dyn TtsProvider>>>>,
    default_provider: Arc<RwLock<Option<String>>>,
}

#[derive(Debug, Clone)]
pub struct RouteResult {
    pub provider_id: String,
    pub score: f32,
}

impl TtsRouter {
    pub fn new(
        providers: Arc<RwLock<HashMap<String, Arc<dyn TtsProvider>>>>,
        default_provider: Arc<RwLock<Option<String>>>,
    ) -> Self {
        Self {
            providers,
            default_provider,
        }
    }

    /// Select the best provider given optional preference and capability requirements.
    pub async fn select_provider(
        &self,
        preferred_id: Option<&str>,
        requested_caps: Option<&ProviderCapabilities>,
    ) -> Result<RouteResult, TtsError> {
        self.select_provider_for_voice(preferred_id, requested_caps, None)
            .await
    }

    pub(super) async fn select_provider_for_voice(
        &self,
        preferred_id: Option<&str>,
        requested_caps: Option<&ProviderCapabilities>,
        voice: Option<&str>,
    ) -> Result<RouteResult, TtsError> {
        let providers = self.providers.read().await.clone();

        if providers.is_empty() {
            return Err(TtsError::Unavailable("No TTS providers registered".into()));
        }

        // Only a user-selected connection can receive local template requests.
        // A stale binding must fail, never send its text to a different provider.
        let default = self.default_provider.read().await.clone();
        if let Some(scope) = super::template_wav::voice_connection(voice) {
            if preferred_id.or(default.as_deref()) != Some(scope)
                || !providers
                    .get(scope)
                    .is_some_and(|p| p.requires_explicit_binding())
            {
                return Err(TtsError::ConfigError(
                    "Select the local TTS connection that owns this voice".into(),
                ));
            }
        }
        let selected = preferred_id.or_else(|| {
            default.as_deref().filter(|id| {
                providers.get(*id).map_or_else(
                    || super::template_wav::is_template_id(id),
                    |p| p.requires_explicit_binding(),
                )
            })
        });
        if let Some(id) = selected {
            if let Some(provider) = providers.get(id) {
                if !provider.is_available().await {
                    return Err(TtsError::Unavailable(
                        provider.unavailable_reason().unwrap_or_else(|| {
                            format!(
                            "TTS provider '{}' is unavailable; check its credentials and configuration",
                            id
                            )
                        }),
                    ));
                }
                let score = match requested_caps {
                    Some(caps) => provider.capabilities().match_score(caps),
                    None => 1.0,
                };
                return Ok(RouteResult {
                    provider_id: id.to_string(),
                    score,
                });
            }
            if super::template_wav::is_template_id(id) {
                return Err(TtsError::ProviderNotFound(id.to_owned()));
            }
        }

        // 2. Score all available providers by capability match
        let mut candidates: Vec<RouteResult> = Vec::new();
        for (id, provider) in providers.iter() {
            if provider.requires_explicit_binding() || !provider.is_available().await {
                continue;
            }
            let score = match requested_caps {
                Some(caps) => provider.capabilities().match_score(caps),
                None => 1.0,
            };
            candidates.push(RouteResult {
                provider_id: id.clone(),
                score,
            });
        }

        // Sort by score descending
        candidates.sort_by(|a, b| {
            b.score
                .partial_cmp(&a.score)
                .unwrap_or(std::cmp::Ordering::Equal)
        });

        // 3. Pick the best match
        if let Some(best) = candidates.first() {
            return Ok(best.clone());
        }

        // 4. Fallback: try the default provider even if it didn't pass availability check
        if let Some(ref default_id) = default {
            if providers
                .get(default_id)
                .is_some_and(|p| !p.requires_explicit_binding())
            {
                return Ok(RouteResult {
                    provider_id: default_id.clone(),
                    score: 0.0,
                });
            }
        }

        // 5. Last resort: browser
        if providers.contains_key("browser") {
            return Ok(RouteResult {
                provider_id: "browser".to_string(),
                score: 0.0,
            });
        }

        Err(TtsError::Unavailable(
            "All TTS providers are unavailable".into(),
        ))
    }
}

#[cfg(test)]
mod route_tests {
    use super::TtsRouter;
    use crate::tts::interface::*;
    use async_trait::async_trait;
    use std::{collections::HashMap, sync::Arc};
    use tokio::sync::RwLock;
    struct Fake(&'static str);
    #[async_trait]
    impl TtsProvider for Fake {
        fn id(&self) -> String {
            self.0.into()
        }
        fn requires_explicit_binding(&self) -> bool {
            self.0 == "template:local"
        }
        fn capabilities(&self) -> ProviderCapabilities {
            Default::default()
        }
        fn voices(&self) -> Vec<VoiceProfile> {
            vec![]
        }
        async fn is_available(&self) -> bool {
            true
        }
        async fn synthesize(&self, _: &str, _: TtsParams) -> Result<Vec<u8>, TtsError> {
            unreachable!()
        }
    }
    fn router(id: &'static str, default: Option<&str>) -> TtsRouter {
        let p: Arc<dyn TtsProvider> = Arc::new(Fake(id));
        TtsRouter::new(
            Arc::new(RwLock::new(HashMap::from([(id.to_string(), p)]))),
            Arc::new(RwLock::new(default.map(str::to_string))),
        )
    }
    #[tokio::test]
    async fn stale_local_binding_does_not_send_text_to_other_provider() {
        assert!(router("other", Some("other"))
            .select_provider(Some("template:removed"), None)
            .await
            .is_err());
    }
    #[tokio::test]
    async fn templates_are_not_implicit_network_destinations() {
        assert!(router("template:local", None)
            .select_provider(None, None)
            .await
            .is_err());
    }
    #[tokio::test]
    async fn explicitly_selected_local_default_is_usable() {
        assert_eq!(
            router("template:local", Some("template:local"))
                .select_provider(None, None)
                .await
                .unwrap()
                .provider_id,
            "template:local"
        );
    }
    #[tokio::test]
    async fn existing_non_template_provider_with_prefixed_id_is_still_eligible() {
        assert_eq!(
            router("template:old", None)
                .select_provider(None, None)
                .await
                .unwrap()
                .provider_id,
            "template:old"
        );
    }
    #[tokio::test]
    async fn a_qualified_voice_cannot_implicitly_send_text_to_another_connection() {
        assert!(router("other", Some("other"))
            .select_provider_for_voice(None, None, Some("template:local/A"))
            .await
            .is_err());
        assert!(router("template:local", None)
            .select_provider_for_voice(None, None, Some("template:local/A"))
            .await
            .is_err());
        assert_eq!(
            router("template:local", Some("template:local"))
                .select_provider_for_voice(None, None, Some("template:local/A"))
                .await
                .unwrap()
                .provider_id,
            "template:local"
        );
    }
}
