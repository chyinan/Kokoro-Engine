use super::*;
use wiremock::{
    matchers::{method, path},
    Mock, MockServer, ResponseTemplate,
};

#[tokio::test]
async fn ambiguous_generation_failure_does_not_replay_a_post() {
    for kind in ["stable_diffusion", "openai"] {
        for status in [429, 503] {
            let server = MockServer::start().await;
            let (endpoint, provider): (&str, Box<dyn ImageGenProvider>) = match kind {
                "stable_diffusion" => (
                    "/sdapi/v1/txt2img",
                    Box::new(stable_diffusion::StableDiffusionProvider::new(
                        "fixture".into(),
                        Some(server.uri()),
                        None,
                    )),
                ),
                _ => (
                    "/images/generations",
                    Box::new(
                        openai::OpenAIImageGenProvider::new(
                            "fixture".into(),
                            "fixture-only".into(),
                            Some(server.uri()),
                            None,
                        )
                        .unwrap(),
                    ),
                ),
            };
            Mock::given(method("POST"))
                .and(path(endpoint))
                .respond_with(ResponseTemplate::new(status).insert_header("Retry-After", "0"))
                .mount(&server)
                .await;
            let result = provider
                .generate(ImageGenParams {
                    prompt: "landscape".into(),
                    ..Default::default()
                })
                .await;
            assert!(matches!(result, Err(ImageGenError::GenerationFailed(_))));
            let received = server.received_requests().await.unwrap();
            assert_eq!(
                received.len(),
                1,
                "{kind} {status} was submitted more than once"
            );
        }
    }
}
