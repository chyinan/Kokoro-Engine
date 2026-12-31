// Drive the actual Rust driver and assert the exact request observed on loopback.
// The servers return generated PCM fixtures, not upstream engine inference.
use super::*;
use wiremock::matchers::body_json;

#[tokio::test]
async fn every_published_example_matches_its_pinned_http_contract() {
    const CONTRACTS: &str =
        include_str!("../../../../examples/voice-templates/tests/protocol-cases.json");
    let cases: Vec<Value> = serde_json::from_str(CONTRACTS).unwrap();
    let examples = [
        (
            "piper-1-3",
            include_str!("../../../../examples/voice-templates/piper-1-3.json"),
        ),
        (
            "piper-synthesize",
            include_str!("../../../../examples/voice-templates/piper-synthesize.json"),
        ),
        (
            "kokoro-fastapi",
            include_str!("../../../../examples/voice-templates/kokoro-fastapi.json"),
        ),
        (
            "gpt-sovits-v2-fixed",
            include_str!("../../../../examples/voice-templates/gpt-sovits-v2-fixed.json"),
        ),
    ];
    assert_eq!(cases.len(), examples.len());
    for (name, file) in examples {
        let case = cases.iter().find(|c| c["template"] == name).unwrap();
        let mock = MockServer::start().await;
        let fixture = wav();
        Mock::given(method("POST"))
            .and(path(case["endpoint"].as_str().unwrap()))
            .and(body_json(&case["expected"]))
            .respond_with(ResponseTemplate::new(200).set_body_raw(fixture.clone(), "audio/wav"))
            .expect(1)
            .mount(&mock)
            .await;
        let mut config = config(&mock.uri());
        config
            .extra
            .insert("template".into(), serde_json::from_str(file).unwrap());
        let local = &case["connection"];
        config.model = local["model"].as_str().map(String::from);
        config.default_voice = local["default_voice"].as_str().map(String::from);
        if let Some(voice) = local.get("voice") {
            config.extra.insert("voice".into(), voice.clone());
        }
        let provider = TemplateWav::new(&config).unwrap();
        let result = provider
            .synthesize(case["utterance"].as_str().unwrap(), Default::default())
            .await
            .unwrap();
        assert_eq!(result, fixture, "{name}");
    }
}
