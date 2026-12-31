//! Data-only, offline Live template compilation. Not a transport, provider or
//! capability grant. The host must supply an explicitly approved role snapshot,
//! authorize the selected connection and enforce its real session/media lifecycle.
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Deserialize;
use serde_json::{Map, Value};
use std::{collections::BTreeMap, fmt};

const MAX_TEMPLATE_BYTES: usize = 16 * 1024;
const MAX_LITERAL_BYTES: usize = 2048;
const MAX_PATH_STEPS: usize = 8;
const MAX_WIRE_AUDIO_BYTES: usize = 128 * 1024;
const MAX_ROLE_BYTES: usize = 8192;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TemplateError(&'static str);

impl fmt::Display for TemplateError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.0)
    }
}

impl std::error::Error for TemplateError {}

type Result<T> = std::result::Result<T, TemplateError>;

fn invalid(message: &'static str) -> TemplateError {
    TemplateError(message)
}

fn ensure(ok: bool, message: &'static str) -> Result<()> {
    if ok {
        Ok(())
    } else {
        Err(invalid(message))
    }
}

fn safe_key(value: &str) -> bool {
    (1..=64).contains(&value.len())
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"-_.".contains(&c))
        && !matches!(
            canonical_key(value).as_str(),
            "proto" | "prototype" | "constructor"
        )
}

fn canonical_key(value: &str) -> String {
    value
        .bytes()
        .filter(u8::is_ascii_alphanumeric)
        .map(|c| c.to_ascii_lowercase() as char)
        .collect()
}

fn safe_route(value: &str) -> bool {
    value.len() <= 256
        && value.starts_with('/')
        && (value == "/"
            || value[1..].split('/').all(|segment| {
                !segment.is_empty()
                    && !matches!(segment, "." | "..")
                    && segment
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || b"-_.".contains(&c))
            }))
}

// Fixed wire literals can describe provider-specific knobs, but must not grant
// app privileges or smuggle the known credential/media/tool/context fields.
// This is defense in depth, not a claim that we control a third-party server.
fn protected_key(value: &str) -> bool {
    matches!(
        canonical_key(value).as_str(),
        "tools"
            | "toolchoice"
            | "functioncall"
            | "functioncalls"
            | "functions"
            | "delegation"
            | "client"
            | "history"
            | "messages"
            | "memory"
            | "authorization"
            | "apikey"
            | "accesskey"
            | "token"
            | "accesstoken"
            | "authtoken"
            | "auth"
            | "key"
            | "xgoogapikey"
            | "xapikey"
            | "refreshtoken"
            | "secret"
            | "password"
            | "credentials"
            | "headers"
            | "url"
            | "origin"
            | "endpoint"
            | "webhook"
            | "command"
            | "script"
            | "exec"
            | "file"
            | "filepath"
            | "localpath"
            | "environment"
            | "refaudio"
            | "referenceaudio"
            | "refaudiobase64"
            | "ttsreferenceaudio"
            | "ttsrefaudiobase64"
            | "image"
            | "avatar"
            | "camera"
            | "videoframes"
            | "sessionid"
            | "interactionid"
            | "responseid"
            | "requestid"
            | "eventid"
            | "streamid"
    )
}

fn role_key(value: &str) -> bool {
    matches!(
        canonical_key(value).as_str(),
        "instructions"
            | "prompt"
            | "systemmessage"
            | "systemprompt"
            | "systeminstruction"
            | "textprompt"
            | "persona"
            | "rolespeechinstruction"
    )
}

fn voice_key(value: &str) -> bool {
    matches!(
        canonical_key(value).as_str(),
        "voice" | "voiceid" | "voiceprompt" | "speaker" | "speakerid"
    )
}

fn model_key(value: &str) -> bool {
    matches!(canonical_key(value).as_str(), "model" | "modelid")
}

fn validate_fixed(value: &Value) -> Result<()> {
    match value {
        Value::Object(map) => {
            for (key, val) in map {
                ensure(
                    safe_key(key) && !protected_key(key),
                    "Protected or invalid wire field",
                )?;
                ensure(
                    canonical_key(key) != "store" || val == &Value::Bool(false),
                    "Template cannot enable provider storage",
                )?;
                ensure(
                    !role_key(key) && !voice_key(key) && !model_key(key),
                    "Role instruction, voice and model must come from the host",
                )?;
                ensure(
                    canonical_key(key) != "input" || !val.is_array(),
                    "Context message arrays are unsupported",
                )?;
                validate_fixed(val)?;
            }
        }
        Value::Array(values) => {
            for val in values {
                validate_fixed(val)?;
            }
        }
        _ => {}
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
enum Driver {
    #[serde(rename = "ws-json-pcm@1")]
    JsonPcm,
}

/// Descriptive request ceiling, never a granted capability. This compiler
/// does not map tool declarations, arguments, results, context append or grants.
#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "kebab-case")]
pub enum RequestedTools {
    #[default]
    None,
    StructuredCalls,
    DelegateToHost,
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum PcmCodec {
    S16le,
    F32le,
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct PcmFormat {
    pub codec: PcmCodec,
    pub sample_rate_hz: u32,
    pub channels: u8,
}

impl PcmFormat {
    fn validate(self) -> Result<()> {
        ensure(
            (8_000..=96_000).contains(&self.sample_rate_hz) && self.channels == 1,
            "Live JSON PCM requires mono audio at 8–96 kHz",
        )
    }

    fn validate_chunk(self, bytes: &[u8]) -> Result<()> {
        let width = match self.codec {
            PcmCodec::S16le => 2,
            PcmCodec::F32le => 4,
        };
        ensure(
            !bytes.is_empty()
                && bytes.len() <= MAX_WIRE_AUDIO_BYTES
                && bytes.len().is_multiple_of(width),
            "Invalid or oversized PCM chunk",
        )?;
        if self.codec == PcmCodec::F32le {
            ensure(
                bytes
                    .as_chunks::<4>()
                    .0
                    .iter()
                    .all(|s| f32::from_le_bytes(*s).is_finite()),
                "Non-finite PCM sample",
            )?;
        }
        Ok(())
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Media {
    input: PcmFormat,
    output: PcmFormat,
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(untagged)]
enum Segment {
    Key(String),
    Index(u8),
}

type Path = Vec<Segment>;

fn validate_path(path: &[Segment]) -> Result<()> {
    ensure(
        (1..=MAX_PATH_STEPS).contains(&path.len())
            && path.iter().all(|s| match s {
                Segment::Key(k) => safe_key(k),
                Segment::Index(i) => *i < 16,
            }),
        "Invalid field path",
    )
}

fn paths_overlap(a: &[Segment], b: &[Segment]) -> bool {
    a.starts_with(b) || b.starts_with(a)
}

fn field<'a>(root: &'a Value, path: &[Segment]) -> Option<&'a Value> {
    path.iter().try_fold(root, |value, segment| match segment {
        Segment::Key(key) => value.get(key),
        Segment::Index(index) => value.get(usize::from(*index)),
    })
}

fn parent_object<'a>(root: &'a Value, path: &[Segment]) -> Option<&'a Map<String, Value>> {
    field(root, path)?.as_object()
}

fn put(root: &mut Value, path: &[Segment], value: Value) -> Result<()> {
    let (Segment::Key(key), parents) = path.split_last().ok_or(invalid("Empty binding path"))?
    else {
        return Err(invalid("Binding must address an object leaf"));
    };
    let mut current = root;
    for segment in parents {
        current = match segment {
            Segment::Key(name) => current.get_mut(name),
            Segment::Index(index) => current.get_mut(usize::from(*index)),
        }
        .ok_or(invalid("Missing binding parent"))?;
    }
    let object = current
        .as_object_mut()
        .ok_or(invalid("Invalid binding parent"))?;
    ensure(
        !object.contains_key(key),
        "Binding collides with fixed field",
    )?;
    object.insert(key.clone(), value);
    Ok(())
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
enum Source {
    #[serde(rename = "connection.model")]
    Model,
    #[serde(rename = "voice.id")]
    Voice,
    #[serde(rename = "role.speech_instruction")]
    Role,
    #[serde(rename = "media.base64")]
    Audio,
    #[serde(rename = "media.input_rate_hz")]
    InputRate,
    #[serde(rename = "media.output_rate_hz")]
    OutputRate,
    #[serde(rename = "media.shared_s16_rate_hz")]
    SharedPcmRate,
    #[serde(rename = "media.input_pcm_mime")]
    InputPcmMime,
    #[serde(rename = "media.output_pcm_mime")]
    OutputPcmMime,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Binding {
    path: Path,
    source: Source,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Outbound {
    fixed: Map<String, Value>,
    #[serde(default)]
    bindings: Vec<Binding>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Operation {
    Init,
    Append,
    Close,
}

impl Outbound {
    fn validate(&self, operation: Operation) -> Result<()> {
        ensure(
            self.bindings.len() <= 8 && !self.fixed.is_empty(),
            "Invalid outbound template",
        )?;
        let root = Value::Object(self.fixed.clone());
        validate_fixed(&root)?;
        for (index, binding) in self.bindings.iter().enumerate() {
            validate_path(&binding.path)?;
            let (Segment::Key(key), parent) =
                binding.path.split_last().ok_or(invalid("Empty binding"))?
            else {
                return Err(invalid("Binding must address an object leaf"));
            };
            ensure(
                binding.path.iter().all(|s| match s {
                    Segment::Key(k) => !protected_key(k) && canonical_key(k) != "store",
                    Segment::Index(_) => true,
                }),
                "Protected binding target",
            )?;
            ensure(
                !matches!(
                    canonical_key(key).as_str(),
                    "type" | "eventtype" | "kind" | "code" | "mode" | "method" | "path"
                ),
                "Binding cannot change an operation discriminator",
            )?;
            ensure(
                (role_key(key) == (binding.source == Source::Role))
                    && (!voice_key(key) || binding.source == Source::Voice)
                    && (!model_key(key) || binding.source == Source::Model),
                "Role, voice or model source does not match the addressed semantic field",
            )?;
            ensure(
                parent_object(&root, parent).is_some_and(|p| !p.contains_key(key)),
                "Binding parent missing or fixed field collision",
            )?;
            ensure(
                !self.bindings[..index].iter().any(|b| {
                    (matches!(
                        binding.source,
                        Source::Model | Source::Voice | Source::Role | Source::Audio
                    ) && b.source == binding.source)
                        || paths_overlap(&b.path, &binding.path)
                }),
                "Duplicate or overlapping binding",
            )?;
            ensure(
                match operation {
                    Operation::Init => binding.source != Source::Audio,
                    Operation::Append => binding.source == Source::Audio,
                    Operation::Close => false,
                },
                "Binding is not allowed in this operation",
            )?;
        }
        match operation {
            Operation::Init => ensure(
                self.bindings.iter().any(|b| b.source == Source::Role),
                "A Live role template must bind the host speech instruction",
            ),
            Operation::Append => ensure(
                self.bindings.len() == 1,
                "Audio append requires exactly one audio binding",
            ),
            Operation::Close => ensure(self.bindings.is_empty(), "Close cannot bind data"),
        }
    }

    fn compile(&self, mut source: impl FnMut(Source) -> Result<Value>) -> Result<Value> {
        let mut root = Value::Object(self.fixed.clone());
        for binding in &self.bindings {
            put(&mut root, &binding.path, source(binding.source)?)?;
        }
        Ok(root)
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Clause {
    path: Path,
    equals: String,
}

#[derive(Debug, Deserialize)]
#[serde(transparent)]
struct Selector(Vec<Clause>);

impl Selector {
    fn validate(&self) -> Result<()> {
        ensure((1..=3).contains(&self.0.len()), "Invalid event selector")?;
        for (i, clause) in self.0.iter().enumerate() {
            validate_path(&clause.path)?;
            ensure(
                !clause.equals.is_empty()
                    && clause.equals.len() <= 128
                    && !clause.equals.chars().any(char::is_control),
                "Invalid event literal",
            )?;
            ensure(
                !self.0[..i]
                    .iter()
                    .any(|c| paths_overlap(&c.path, &clause.path)),
                "Duplicate or overlapping event selector field",
            )?;
        }
        Ok(())
    }

    fn validate_extracted_paths(&self, paths: &[&Path]) -> Result<()> {
        for (i, path) in paths.iter().enumerate() {
            validate_path(path)?;
            ensure(
                !self
                    .0
                    .iter()
                    .any(|clause| paths_overlap(&clause.path, path))
                    && !paths[..i].iter().any(|other| paths_overlap(other, path)),
                "Event value paths overlap a discriminator or identity",
            )?;
        }
        Ok(())
    }

    fn matches(&self, value: &Value) -> bool {
        self.0.iter().all(|clause| {
            field(value, &clause.path).and_then(Value::as_str) == Some(clause.equals.as_str())
        })
    }

    // Conservative proof of disjointness; no regex, arbitrary predicates or
    // classifier priority can turn a single message into two operations.
    fn disjoint(&self, other: &Self) -> bool {
        self.0.iter().any(|left| {
            other
                .0
                .iter()
                .any(|right| left.path == right.path && left.equals != right.equals)
        })
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Ready {
    event: Selector,
    session_id: Path,
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum StartupMode {
    SendInit,
    WaitGreeting,
    WaitQueue,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Startup {
    mode: StartupMode,
    #[serde(default)]
    greeting: Option<Selector>,
    init: Outbound,
    ready: Ready,
    #[serde(default)]
    confirmation: Option<Selector>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Payload {
    event: Selector,
    payload: Path,
    #[serde(default)]
    stream_id: Option<Path>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Output {
    audio: Payload,
    #[serde(default)]
    text: Option<Payload>,
    #[serde(default)]
    listen: Option<Selector>,
    error: Selector,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "mode", rename_all = "kebab-case", deny_unknown_fields)]
enum Close {
    SocketOnly {},
    RequestAck { request: Outbound, ack: Selector },
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Template {
    schema_version: u32,
    id: String,
    revision: String,
    driver: Driver,
    path: String,
    #[serde(default)]
    query: BTreeMap<String, String>,
    #[serde(default)]
    requested_tools: RequestedTools,
    media: Media,
    startup: Startup,
    append: Outbound,
    output: Output,
    close: Close,
}

/// Host-owned initial bindings. These are not imported from a template; the
/// caller must have already authorized the snapshot. No memory/history source.
pub struct InitValues<'a> {
    pub model: Option<&'a str>,
    pub voice: Option<&'a str>,
    pub role_speech_instruction: &'a str,
}

/// A classifier reports matched envelopes only, never readiness, cancellation,
/// complete speech, a valid codec payload, or authenticated session identity.
#[derive(Debug, PartialEq, Eq)]
pub enum Envelope<'a> {
    Greeting,
    Ready {
        session_id: &'a str,
    },
    Confirmation,
    Audio {
        base64: &'a str,
        stream_id: Option<&'a str>,
    },
    Text {
        partial: &'a str,
        stream_id: Option<&'a str>,
    },
    Listen,
    Error,
    CloseReceipt,
    Unknown,
}

pub struct CompiledTemplate {
    spec: Template,
}

#[derive(Clone, Copy)]
struct BoundedJson<'a> {
    depth: u8,
    remaining: &'a std::cell::Cell<usize>,
    max_string_bytes: usize,
}

impl<'de> serde::de::DeserializeSeed<'de> for BoundedJson<'_> {
    type Value = Value;

    fn deserialize<D: serde::Deserializer<'de>>(
        self,
        deserializer: D,
    ) -> std::result::Result<Value, D::Error> {
        use serde::de::Error as _;
        let remaining = self.remaining.get();
        if self.depth > 12 || remaining == 0 {
            return Err(D::Error::custom("JSON depth or node limit"));
        }
        self.remaining.set(remaining - 1);
        deserializer.deserialize_any(self)
    }
}

impl BoundedJson<'_> {
    fn child(self) -> Self {
        Self {
            depth: self.depth + 1,
            ..self
        }
    }
}

impl<'de> serde::de::Visitor<'de> for BoundedJson<'_> {
    type Value = Value;

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("bounded JSON with unique object keys")
    }

    fn visit_bool<E: serde::de::Error>(self, value: bool) -> std::result::Result<Value, E> {
        Ok(Value::Bool(value))
    }

    fn visit_unit<E: serde::de::Error>(self) -> std::result::Result<Value, E> {
        Ok(Value::Null)
    }

    fn visit_i64<E: serde::de::Error>(self, value: i64) -> std::result::Result<Value, E> {
        if value.unsigned_abs() > 9_007_199_254_740_991 {
            return Err(E::custom("Unsafe integer"));
        }
        Ok(Value::from(value))
    }

    fn visit_u64<E: serde::de::Error>(self, value: u64) -> std::result::Result<Value, E> {
        if value > 9_007_199_254_740_991 {
            return Err(E::custom("Unsafe integer"));
        }
        Ok(Value::from(value))
    }

    fn visit_f64<E: serde::de::Error>(self, value: f64) -> std::result::Result<Value, E> {
        if !value.is_finite() || value.abs() > 9_007_199_254_740_991.0 {
            return Err(E::custom("Unsafe number"));
        }
        Ok(Value::from(value))
    }

    fn visit_str<E: serde::de::Error>(self, value: &str) -> std::result::Result<Value, E> {
        if value.len() > self.max_string_bytes || value.contains('\0') {
            return Err(E::custom("Invalid literal"));
        }
        Ok(Value::String(value.into()))
    }

    fn visit_seq<A: serde::de::SeqAccess<'de>>(
        self,
        mut seq: A,
    ) -> std::result::Result<Value, A::Error> {
        use serde::de::Error as _;
        let mut values = Vec::new();
        while let Some(value) = seq.next_element_seed(self.child())? {
            if values.len() >= 16 {
                return Err(A::Error::custom("JSON array limit"));
            }
            values.push(value);
        }
        Ok(Value::Array(values))
    }

    fn visit_map<A: serde::de::MapAccess<'de>>(
        self,
        mut map: A,
    ) -> std::result::Result<Value, A::Error> {
        use serde::de::Error as _;
        let mut values = Map::new();
        while let Some(key) = map.next_key::<String>()? {
            if values.len() >= 32 || !safe_key(&key) || values.contains_key(&key) {
                return Err(A::Error::custom(
                    "Invalid, duplicate, or oversized object key",
                ));
            }
            let value = map.next_value_seed(self.child())?;
            values.insert(key, value);
        }
        Ok(Value::Object(values))
    }
}

fn parse_value(bytes: &[u8], max_bytes: usize, max_string_bytes: usize) -> Result<Value> {
    use serde::de::DeserializeSeed as _;
    ensure(
        !bytes.is_empty() && bytes.len() <= max_bytes,
        "Live JSON exceeds byte limit",
    )?;
    let budget = std::cell::Cell::new(512);
    let mut decoder = serde_json::Deserializer::from_slice(bytes);
    let result = BoundedJson {
        depth: 0,
        remaining: &budget,
        max_string_bytes,
    }
    .deserialize(&mut decoder)
    .map_err(|_| invalid("Invalid or unbounded Live JSON"))?;
    decoder.end().map_err(|_| invalid("Trailing Live JSON"))?;
    Ok(result)
}

impl CompiledTemplate {
    /// The raw JSON is the authoritative import boundary. Do not validate via
    /// frontend-parsed JSON, which loses duplicate keys.
    pub fn parse_json(bytes: &[u8]) -> Result<Self> {
        let spec: Template =
            serde_json::from_value(parse_value(bytes, MAX_TEMPLATE_BYTES, MAX_LITERAL_BYTES)?)
                .map_err(|_| invalid("Invalid Live template fields"))?;
        ensure(
            spec.schema_version == 1 && spec.driver == Driver::JsonPcm,
            "Unsupported Live template version",
        )?;
        ensure(
            safe_key(&spec.id) && safe_key(&spec.revision),
            "Invalid template identity",
        )?;
        ensure(
            safe_route(&spec.path),
            "Live template route must be relative",
        )?;
        ensure(
            spec.query.len() <= 8
                && spec.query.iter().all(|(k, v)| {
                    safe_key(k)
                        && !protected_key(k)
                        && !role_key(k)
                        && !voice_key(k)
                        && !model_key(k)
                        && canonical_key(k) != "store"
                        && (1..=128).contains(&v.len())
                        && !v.contains("://")
                        && v.bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b"-_.:/".contains(&b))
                }),
            "Invalid fixed query",
        )?;
        spec.media.input.validate()?;
        spec.media.output.validate()?;
        ensure(
            (spec.startup.mode == StartupMode::SendInit) == spec.startup.greeting.is_none(),
            "Inconsistent startup mode",
        )?;
        spec.startup.init.validate(Operation::Init)?;
        for binding in &spec.startup.init.bindings {
            match binding.source {
                Source::SharedPcmRate => ensure(
                    spec.media.input == spec.media.output
                        && spec.media.input.codec == PcmCodec::S16le,
                    "Shared PCM rate requires identical PCM16 formats",
                )?,
                Source::InputPcmMime => ensure(
                    spec.media.input.codec == PcmCodec::S16le,
                    "PCM MIME binding requires PCM16 input",
                )?,
                Source::OutputPcmMime => ensure(
                    spec.media.output.codec == PcmCodec::S16le,
                    "PCM MIME binding requires PCM16 output",
                )?,
                _ => {}
            }
        }
        spec.append.validate(Operation::Append)?;
        spec.startup
            .ready
            .event
            .validate_extracted_paths(&[&spec.startup.ready.session_id])?;
        for payload in std::iter::once(&spec.output.audio).chain(spec.output.text.as_ref()) {
            let mut paths = vec![&payload.payload];
            paths.extend(payload.stream_id.as_ref());
            payload.event.validate_extracted_paths(&paths)?;
        }

        let mut selectors = vec![
            &spec.startup.ready.event,
            &spec.output.audio.event,
            &spec.output.error,
        ];
        selectors.extend(spec.startup.greeting.as_ref());
        selectors.extend(spec.startup.confirmation.as_ref());
        selectors.extend(spec.output.listen.as_ref());
        selectors.extend(spec.output.text.as_ref().map(|p| &p.event));
        if let Close::RequestAck { request, ack } = &spec.close {
            request.validate(Operation::Close)?;
            selectors.push(ack);
        }
        for (i, selector) in selectors.iter().enumerate() {
            selector.validate()?;
            ensure(
                selectors[..i].iter().all(|other| selector.disjoint(other)),
                "Ambiguous event selectors",
            )?;
        }
        Ok(Self { spec })
    }

    pub fn id(&self) -> &str {
        &self.spec.id
    }
    pub fn revision(&self) -> &str {
        &self.spec.revision
    }
    pub fn path(&self) -> &str {
        &self.spec.path
    }
    pub fn query(&self) -> &BTreeMap<String, String> {
        &self.spec.query
    }
    pub fn startup_mode(&self) -> StartupMode {
        self.spec.startup.mode
    }
    pub fn requires_confirmation(&self) -> bool {
        self.spec.startup.confirmation.is_some()
    }
    pub fn input_format(&self) -> PcmFormat {
        self.spec.media.input
    }
    pub fn output_format(&self) -> PcmFormat {
        self.spec.media.output
    }
    pub fn requested_tools(&self) -> RequestedTools {
        self.spec.requested_tools
    }

    pub fn compile_init(&self, values: InitValues<'_>) -> Result<Value> {
        self.spec.startup.init.compile(|source| {
            let (text, limit) = match source {
                Source::Model => (values.model, 256),
                Source::Voice => (values.voice, 256),
                Source::Role => (Some(values.role_speech_instruction), MAX_ROLE_BYTES),
                Source::Audio => return Err(invalid("Audio in init")),
                Source::InputRate | Source::SharedPcmRate => {
                    return Ok(Value::from(self.spec.media.input.sample_rate_hz))
                }
                Source::OutputRate => {
                    return Ok(Value::from(self.spec.media.output.sample_rate_hz))
                }
                Source::InputPcmMime => {
                    return Ok(Value::String(format!(
                        "audio/pcm;rate={}",
                        self.spec.media.input.sample_rate_hz
                    )))
                }
                Source::OutputPcmMime => {
                    return Ok(Value::String(format!(
                        "audio/pcm;rate={}",
                        self.spec.media.output.sample_rate_hz
                    )))
                }
            };
            let text = text.ok_or(invalid("A required host binding is missing"))?;
            ensure(
                !text.trim().is_empty()
                    && text.len() <= limit
                    && !text.contains('\0')
                    && (source == Source::Role || !text.chars().any(char::is_control)),
                "Invalid host binding",
            )?;
            Ok(Value::String(text.into()))
        })
    }

    pub fn compile_append(&self, pcm: &[u8]) -> Result<Value> {
        self.spec.media.input.validate_chunk(pcm)?;
        self.spec.append.compile(|source| {
            ensure(source == Source::Audio, "Unexpected append binding")?;
            Ok(Value::String(STANDARD.encode(pcm)))
        })
    }

    pub fn compile_close(&self) -> Result<Option<Value>> {
        match &self.spec.close {
            Close::SocketOnly {} => Ok(None),
            Close::RequestAck { request, .. } => request
                .compile(|_| Err(invalid("Unexpected close binding")))
                .map(Some),
        }
    }

    /// Offline structural classification. The actual transport must enforce
    /// raw wire limits, duplicates, readiness and exact identity/format checks
    /// before using these observations; nothing here opens or advances a call.
    pub fn classify<'a>(&self, wire: &'a Value) -> Result<Envelope<'a>> {
        fn string<'a>(value: &'a Value, path: &[Segment], max: usize) -> Result<&'a str> {
            let text = field(value, path)
                .and_then(Value::as_str)
                .ok_or(invalid("Missing event field"))?;
            ensure(
                !text.is_empty() && text.len() <= max && !text.contains('\0'),
                "Invalid event field",
            )?;
            Ok(text)
        }
        fn opaque_id<'a>(wire: &'a Value, path: &[Segment]) -> Result<&'a str> {
            let text = string(wire, path, 128)?;
            ensure(
                !text.chars().any(char::is_control),
                "Invalid event identity",
            )?;
            Ok(text)
        }
        fn identity<'a>(wire: &'a Value, path: &Option<Path>) -> Result<Option<&'a str>> {
            path.as_ref().map(|p| opaque_id(wire, p)).transpose()
        }
        let s = &self.spec;
        if s.output.error.matches(wire) {
            return Ok(Envelope::Error);
        }
        if s.startup.greeting.as_ref().is_some_and(|m| m.matches(wire)) {
            return Ok(Envelope::Greeting);
        }
        if s.startup.ready.event.matches(wire) {
            return Ok(Envelope::Ready {
                session_id: opaque_id(wire, &s.startup.ready.session_id)?,
            });
        }
        if s.startup
            .confirmation
            .as_ref()
            .is_some_and(|m| m.matches(wire))
        {
            return Ok(Envelope::Confirmation);
        }
        if s.output.audio.event.matches(wire) {
            return Ok(Envelope::Audio {
                base64: string(
                    wire,
                    &s.output.audio.payload,
                    4 * MAX_WIRE_AUDIO_BYTES.div_ceil(3),
                )?,
                stream_id: identity(wire, &s.output.audio.stream_id)?,
            });
        }
        if let Some(text) = &s.output.text {
            if text.event.matches(wire) {
                return Ok(Envelope::Text {
                    partial: string(wire, &text.payload, MAX_LITERAL_BYTES)?,
                    stream_id: identity(wire, &text.stream_id)?,
                });
            }
        }
        if s.output.listen.as_ref().is_some_and(|m| m.matches(wire)) {
            return Ok(Envelope::Listen);
        }
        if matches!(&s.close, Close::RequestAck { ack, .. } if ack.matches(wire)) {
            return Ok(Envelope::CloseReceipt);
        }
        Ok(Envelope::Unknown)
    }
}

#[cfg(test)]
#[path = "live_template_tests.rs"]
mod tests;

#[path = "live_wire.rs"]
pub mod wire;

#[path = "live_pcm_bridge.rs"]
pub mod pcm_bridge;

#[path = "live_local_socket.rs"]
pub mod local_socket;
