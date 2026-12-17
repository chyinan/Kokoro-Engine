use crate::moderation::{check_json, is_blocked};
use rquickjs::{Ctx, Function, Object, Result};
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc::UnboundedSender;

/// Events emitted by QuickJS scripts, forwarded to the Tauri event bus.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum ScriptEvent {
    /// Kokoro.emit(event, payload) → mod:script-event Tauri event
    Emit {
        event: String,
        payload: serde_json::Value,
    },
    /// Kokoro.ui.send(component, data) → mod:ui-message Tauri event
    UiSend {
        component: String,
        data: serde_json::Value,
    },
    /// Kokoro.character.playCue(cue) → chat-cue Tauri event
    PlayCue { cue: String },
}

/// Register the Kokoro API into the QuickJS context.
/// `event_tx` is used by closures to forward events
/// out of the QuickJS thread to the Tauri event bus.
pub fn register_api(ctx: &Ctx<'_>, event_tx: UnboundedSender<ScriptEvent>) -> Result<()> {
    let globals = ctx.globals();
    let kokoro = Object::new(ctx.clone())?;

    // ── Kokoro.log(msg) ──
    kokoro.set(
        "log",
        Function::new(ctx.clone(), |msg: String| {
            if !is_blocked(&msg) {
                tracing::info!(target: "mods", "[Kokoro JS] {}", msg);
            }
        })?,
    )?;

    // ── Kokoro.version ──
    kokoro.set("version", "0.3.0")?;

    // Mount Kokoro to globalThis BEFORE eval blocks that reference it.
    // JS objects are by-reference, so later kokoro.set() calls still apply.
    globals.set("Kokoro", kokoro.clone())?;

    // ── Kokoro.on(eventName, callback) ──
    // Keep the registry in JS. The script thread gives each callback its own deadline.
    ctx.eval::<(), _>(
        r#"
        globalThis.__listeners = Object.create(null);
        Kokoro.on = function(eventName, callback) {
            if (!globalThis.__listeners[eventName]) {
                globalThis.__listeners[eventName] = [];
            }
            globalThis.__listeners[eventName].push(callback);
        };
    "#,
    )?;

    // ── Kokoro.emit(eventName, payload) ──
    let emit_tx = event_tx.clone();
    kokoro.set(
        "emit",
        Function::new(
            ctx.clone(),
            move |event: String, payload: rquickjs::Value<'_>| {
                // Convert JS value to serde_json::Value
                let json_payload = js_value_to_json(&payload);
                if is_blocked(&event) || check_json(&json_payload).is_err() {
                    return;
                }
                let _ = emit_tx.send(ScriptEvent::Emit {
                    event,
                    payload: json_payload,
                });
            },
        )?,
    )?;

    // ── Kokoro.ui ── (namespace for UI communication)
    let ui = Object::new(ctx.clone())?;

    let ui_tx = event_tx.clone();
    ui.set(
        "send",
        Function::new(
            ctx.clone(),
            move |component: String, data: rquickjs::Value<'_>| {
                let json_data = js_value_to_json(&data);
                if is_blocked(&component) || check_json(&json_data).is_err() {
                    return;
                }
                let _ = ui_tx.send(ScriptEvent::UiSend {
                    component,
                    data: json_data,
                });
            },
        )?,
    )?;

    kokoro.set("ui", ui)?;

    // ── Kokoro.character ── (namespace for character control)
    let character = Object::new(ctx.clone())?;

    let char_tx = event_tx.clone();
    character.set(
        "playCue",
        Function::new(ctx.clone(), move |cue: String| {
            if !is_blocked(&cue) {
                let _ = char_tx.send(ScriptEvent::PlayCue { cue });
            }
        })?,
    )?;

    kokoro.set("character", character)?;
    Ok(())
}

/// Convert a rquickjs::Value to serde_json::Value for transit.
/// Handles primitives, strings, arrays, and objects.
fn js_value_to_json(val: &rquickjs::Value<'_>) -> serde_json::Value {
    if val.is_null() || val.is_undefined() {
        return serde_json::Value::Null;
    }

    if let Some(b) = val.as_bool() {
        return serde_json::Value::Bool(b);
    }

    if let Some(n) = val.as_int() {
        return serde_json::json!(n);
    }

    if let Some(n) = val.as_float() {
        return serde_json::json!(n);
    }

    if let Some(s) = val.clone().into_string() {
        if let Ok(s) = s.to_string() {
            return serde_json::Value::String(s);
        }
    }

    // Try JSON.stringify for complex objects
    if let Ok(ctx) = val.ctx().globals().get::<_, rquickjs::Object>("JSON") {
        if let Ok(stringify) = ctx.get::<_, rquickjs::Function>("stringify") {
            if let Ok(result) = stringify.call::<_, String>((val.clone(),)) {
                if let Ok(parsed) = serde_json::from_str(&result) {
                    return parsed;
                }
            }
        }
    }

    serde_json::Value::Null
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn script_output_policy_checks_names_and_nested_payloads_before_relay() {
        let runtime = rquickjs::Runtime::new().unwrap();
        let context = rquickjs::Context::full(&runtime).unwrap();
        let (sender, mut events) = tokio::sync::mpsc::unbounded_channel();
        context.with(|ctx| {
            register_api(&ctx, sender).unwrap();
            ctx.eval::<(), _>(
                r#"
                const blocked = "KOKORO_MODERATION_TEST_BLOCK";
                Kokoro.emit("status", { items: [{ message: blocked }] });
                Kokoro.emit(blocked, {});
                Kokoro.ui.send("panel", [blocked]);
                Kokoro.ui.send(blocked, "text");
                Kokoro.character.playCue(blocked);
                Kokoro.emit("ready", { text: "hello" });
                "#,
            )
            .unwrap();
        });

        if !cfg!(feature = "steam") {
            for _ in 0..5 {
                events.try_recv().unwrap();
            }
        }
        assert!(matches!(
            events.try_recv(),
            Ok(ScriptEvent::Emit { event, .. }) if event == "ready"
        ));
        assert!(events.try_recv().is_err());
    }
}
