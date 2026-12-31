# Local HTTP speech templates

A template describes a **single JSON POST returning one complete WAV**. You supply the local speech service and its model separately. This is ordinary text-to-speech, not a microphone, streaming speech, or a duplex conversation. Existing providers are unchanged. Use the dedicated GPT-SoVITS provider if you need its model/weight controls.

## Using a template

1. In **Settings → TTS → Manage providers**, paste a template JSON and choose **Import template**. Import is local and does not contact or start a service. An imported connection starts disabled. The file never decides which host to contact.
2. Enter the **origin** of the process you run, for example `http://127.0.0.1:5000` (literal loopback only). Supply the local settings requested by this template. No API key, environment variable, external URL, upload, model download or Python install is involved. A valid literal loopback origin is required before saving, even if the new connection remains disabled. The path comes from the template; do not append it to the origin. Expand the POST row to inspect all request fields and fixed literals before enabling a community template.
3. Enable and save the connection, select that specific connection, then choose **Test voice** to send the fixed test sentence. Opening settings, importing a template, and checking its schema must not trigger synthesis. A successful preview verifies that particular server/configuration only. A saved instance is not proof the server is running.
4. If preview fails, check the version, port, path and chosen model. Do not change templates automatically after an error: that can trigger duplicate synthesis. An unavailable explicit template binding must not silently select a different voice or a paid cloud provider.

## Example contracts

| Example | Synthesis endpoint | User-supplied settings | Evidence |
| --- | --- | --- | --- |
| [Piper v1.3.0](https://github.com/OHF-Voice/piper1-gpl/blob/v1.3.0/src/piper/http_server.py#L173-L190) | `POST /` | Server's preloaded/default voice | Source contract. |
| [Piper at `30dbae4`](https://github.com/OHF-Voice/piper1-gpl/blob/30dbae43de808be99772ec9b5563dde1b3cec483/docs/API_HTTP.md#L50-L66) | `POST /synthesize` | Server's preloaded/default voice | A different endpoint; same transport. |
| [Kokoro-FastAPI at `265482b`](https://github.com/remsky/Kokoro-FastAPI/blob/265482b7b0ce3a1a0f90ec7b187bfc0261c16e7f/api/src/structures/schemas.py#L212-L238) | `POST /v1/audio/speech` | Model (e.g. `kokoro`) and upstream voice ID (e.g. `af_bella`) | Explicit `response_format:"wav", stream:false`; defaults are MP3 and streaming. This is the local Python service, not Kokoro Engine itself. |
| [GPT-SoVITS api_v2 at `6d51ffc`](https://github.com/RVC-Boss/GPT-SoVITS/blob/6d51ffceafbf240145619af4c92408a6e54b7924/api_v2.py#L389-L430) | `POST /tts` | Text language, reference language, **server-side** reference path and its transcript | Fixed weights, `media_type:"wav", streaming_mode:false`. Never sends a local audio file or switches weights. |

These descriptions and offline fixtures are not certificates of model compatibility. An actual model, listening tests and native desktop playback should be verified against a named upstream revision before advertising it as supported. Use only voices and reference recordings you have permission to use. Do not put private filenames/transcripts inside a shareable template.

## Making a template for a fork

Check an example without installing the app or a model:

```sh
node scripts/validate-voice-template.mjs examples/voice-templates/piper-synthesize.json
```

Start with the closest JSON example. Change its `id` and `revision`, endpoint `path`, body field names or fixed scalar values; the Rust driver and React form do not need a new provider type. Share only the template, not your saved provider configuration. The JSON Schema is for editor hints; the engine's strict runtime validation is authoritative.

- `driver` is `http-json-wav@1`; `schema_version` is the number `1`. `path` is slash-prefixed and relative to the chosen origin; no URL, query, traversal or redirect.
- `bindings` maps body keys to declared sources. Exactly one must bind to `utterance.text`; the other supported values are `connection.model`, `voice.id`, `voice.language`, `voice.server_asset`, `voice.reference_text` and `voice.reference_language`. Omit a binding if the server may supply a default. No scripting, interpolation, arbitrary filesystem access or HTTP headers.
- Request field names in `bindings` and `fixed` must not be names stripped by backup secret redaction, for example `api_key`, `speaker_token`, `password` or `authorization`. The offline validator rejects these rather than allowing a backup/restore to silently change the request. Ordinary nonsecret fields such as `max_tokens` and `speaker_id` remain valid. Do not embed credentials in any field.
- `fixed` contains only literal JSON strings, booleans and finite numbers (integer literals must fit JavaScript's safe integer range). Fields may not collide with bound keys. For an upstream-specific mandatory field such as GPT-SoVITS `prompt_lang`, declare a binding. Its private value belongs to the local connection.
- Fixed-reference templates such as the GPT-SoVITS example do not cache audio unless you supply a local reference asset revision. Update the revision when you replace the recording on the server. A path alone cannot tell the engine whether the reference recording was replaced.
- Each new connection has its own local ID and upstream voice selection; templates never choose another connection's credentials, host or character. A Piper server configured to use its own default voice cannot demonstrate the identity of that upstream voice from a WAV response.
- Strict bounds keep synthesis appropriate for a single sentence: template 16 KiB, utterance 8 KiB, at most 32 output fields, text field values up to 2 KiB, and one complete WAV up to 1,000,000 bytes. The driver accepts 16-bit integer PCM, mono or stereo, 8–192 kHz, nonempty and no longer than 30 seconds. A server emitting MP3, partial WAVs, raw chunks, jobs, multipart forms, reference uploads or a second required request needs a different adapter/bridge. Do not relabel those responses as WAV.
