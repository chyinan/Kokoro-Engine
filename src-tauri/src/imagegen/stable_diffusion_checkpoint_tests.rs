use super::*;
use wiremock::{
    matchers::{method, path},
    Mock, MockServer, ResponseTemplate,
};

#[tokio::test]
async fn selected_checkpoint_only_overrides_the_current_txt2img_request() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/sdapi/v1/txt2img"))
        .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
            "images":["AQ=="]
        })))
        .mount(&server)
        .await;
    for model in [Some("garden.safetensors [1234]"), Some(" "), None] {
        let provider = StableDiffusionProvider::new(
            "local".into(),
            Some(server.uri()),
            model.map(str::to_owned),
        );
        provider.generate(ImageGenParams::default()).await.unwrap();
    }
    let requests = server.received_requests().await.unwrap();
    assert_eq!(requests.len(), 3); // No persistent /options changes.
    let bodies: Vec<Value> = requests.iter().map(|r| r.body_json().unwrap()).collect();
    assert_eq!(
        bodies[0]["override_settings"]["sd_model_checkpoint"],
        "garden.safetensors [1234]"
    );
    assert_eq!(bodies[0]["override_settings_restore_afterwards"], true);
    for body in &bodies[1..] {
        assert!(body.get("override_settings").is_none());
        assert!(body.get("override_settings_restore_afterwards").is_none());
    }
}
