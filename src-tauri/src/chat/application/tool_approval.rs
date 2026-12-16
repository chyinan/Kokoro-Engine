//! One-shot approvals and permission revalidation immediately before execution.
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use tokio::sync::{oneshot, Mutex};
use uuid::Uuid;

use super::{
    ensure_turn_not_cancelled, tool_execution_timeout, wait_for_cancel_event, ChatEvent,
    ChatPolicy, ChatService, KokoroError, TurnCancellationState, TURN_CANCELLED_BY_USER_MESSAGE,
};
use crate::actions::executor::{
    action_result_is_success, apply_before_action_args_payload, build_action_hook_payload,
    build_before_action_args_payload,
};
use crate::actions::{
    evaluate_permission_decision, ActionContext, ActionResult, PermissionDecision,
    ToolExecutionOutcome,
};
use crate::chat::event_payloads::{ChatTurnToolEvent, ToolApprovalStatus, ToolDenyKind};
use crate::hooks::{types::HookModifyPolicy, HookEvent};

#[derive(Debug)]
pub(super) enum ToolApprovalDecision {
    Approved,
    Rejected { reason: Option<String> },
}

struct PendingToolApproval {
    turn_id: String,
    tool_name: String,
    decision_tx: oneshot::Sender<ToolApprovalDecision>,
}

#[derive(Default)]
struct Approvals {
    pending: HashMap<String, PendingToolApproval>,
    resolved: HashSet<String>,
}

#[derive(Default)]
pub struct PendingToolApprovalState {
    inner: Mutex<Approvals>,
}

impl PendingToolApprovalState {
    pub fn new() -> Self {
        Self::default()
    }

    // Return the receiver with the ID, before publishing the pending event.
    // Cancellation can drop the sender but can never strand the waiting worker.
    pub(super) async fn register(
        &self,
        turn_id: &str,
        tool_name: &str,
    ) -> (String, oneshot::Receiver<ToolApprovalDecision>) {
        let request_id = Uuid::new_v4().to_string();
        let (decision_tx, decision_rx) = oneshot::channel();
        self.inner.lock().await.pending.insert(
            request_id.clone(),
            PendingToolApproval {
                turn_id: turn_id.to_owned(),
                tool_name: tool_name.to_owned(),
                decision_tx,
            },
        );
        (request_id, decision_rx)
    }

    async fn resolve(
        &self,
        request_id: String,
        decision: ToolApprovalDecision,
    ) -> Result<(), KokoroError> {
        // Publish a single terminal state, including if the waiter was dropped.
        let mut approvals = self.inner.lock().await;
        if approvals.resolved.contains(&request_id) {
            return Err(KokoroError::Validation(format!(
                "Approval request '{request_id}' already resolved"
            )));
        }
        let entry = approvals.pending.remove(&request_id).ok_or_else(|| {
            KokoroError::Validation(format!("Unknown approval request '{request_id}'"))
        })?;
        let result = entry.decision_tx.send(decision).map_err(|_| {
            KokoroError::Validation(format!(
                "Approval request '{}' for tool '{}' is no longer pending",
                request_id, entry.tool_name
            ))
        });
        approvals.resolved.insert(request_id);
        result
    }

    pub async fn cancel_approval(&self, request_id: &str) {
        let mut approvals = self.inner.lock().await;
        approvals.pending.remove(request_id);
        approvals.resolved.insert(request_id.to_owned());
    }

    pub async fn cancel_turn(&self, turn_id: &str) {
        let mut approvals = self.inner.lock().await;
        let Approvals { pending, resolved } = &mut *approvals;
        pending.retain(|id, entry| {
            if entry.turn_id != turn_id {
                return true;
            }
            resolved.insert(id.clone());
            false
        });
    }

    #[cfg(test)]
    pub async fn is_pending(&self, request_id: &str) -> bool {
        self.inner.lock().await.pending.contains_key(request_id)
    }

    #[cfg(test)]
    pub(super) async fn hold_pending(&self) -> impl Drop + '_ {
        self.inner.lock().await
    }
}

pub(crate) async fn approve_tool_approval_inner(
    approval_state: &PendingToolApprovalState,
    approval_request_id: String,
) -> Result<(), KokoroError> {
    approval_state
        .resolve(approval_request_id, ToolApprovalDecision::Approved)
        .await
}

pub(crate) async fn reject_tool_approval_inner(
    approval_state: &PendingToolApprovalState,
    approval_request_id: String,
    reason: Option<String>,
) -> Result<(), KokoroError> {
    approval_state
        .resolve(
            approval_request_id,
            ToolApprovalDecision::Rejected { reason },
        )
        .await
}

pub(super) fn deny_kind_for_tool_error(error: &str) -> ToolDenyKind {
    if error.starts_with("Denied pending approval:") {
        ToolDenyKind::PendingApproval
    } else if error.starts_with("Denied by fail-closed policy:") {
        ToolDenyKind::FailClosed
    } else if error.starts_with("Denied by policy:") {
        ToolDenyKind::PolicyDenied
    } else if error.starts_with("Denied by hook:") {
        ToolDenyKind::HookDenied
    } else {
        ToolDenyKind::ExecutionError
    }
}

fn deny_kind_for_outcome(outcome: &ToolExecutionOutcome, error: &str) -> ToolDenyKind {
    match &outcome.permission_decision {
        Some(PermissionDecision::DenyPolicy { .. }) => ToolDenyKind::PolicyDenied,
        Some(PermissionDecision::DenyPendingApproval { .. }) => ToolDenyKind::PendingApproval,
        Some(PermissionDecision::DenyFailClosed { .. }) => ToolDenyKind::FailClosed,
        _ => deny_kind_for_tool_error(error),
    }
}

fn base_tool_trace_payload(outcome: &ToolExecutionOutcome, turn_id: &str) -> ChatTurnToolEvent {
    let action = outcome.action.as_ref();
    ChatTurnToolEvent {
        turn_id: turn_id.to_owned(),
        tool: outcome.tool_name().to_owned(),
        tool_id: Some(outcome.tool_id().to_owned()),
        source: Some(action.map(|action| action.source)),
        server_name: Some(outcome.tool_server_name().map(str::to_owned)),
        needs_feedback: Some(outcome.tool_needs_feedback()),
        permission_level: Some(action.map(|action| action.permission_level)),
        risk_tags: Some(
            action
                .map(|action| action.risk_tags.clone())
                .unwrap_or_default(),
        ),
        ..Default::default()
    }
}

pub(super) fn tool_error_payload(
    outcome: &ToolExecutionOutcome,
    turn_id: &str,
    error: &str,
) -> ChatTurnToolEvent {
    ChatTurnToolEvent {
        error: Some(error.to_owned()),
        deny_kind: Some(deny_kind_for_outcome(outcome, error)),
        ..base_tool_trace_payload(outcome, turn_id)
    }
}

pub(super) fn tool_success_payload(
    outcome: &ToolExecutionOutcome,
    turn_id: &str,
    result: &ActionResult,
) -> ChatTurnToolEvent {
    ChatTurnToolEvent {
        result: Some(result.clone()),
        ..base_tool_trace_payload(outcome, turn_id)
    }
}

pub(super) fn pending_tool_trace_payload(
    outcome: &ToolExecutionOutcome,
    turn_id: &str,
    error: &str,
    approval_request_id: &str,
) -> ChatTurnToolEvent {
    ChatTurnToolEvent {
        approval_request_id: Some(approval_request_id.to_owned()),
        approval_status: Some(ToolApprovalStatus::Requested),
        ..tool_error_payload(outcome, turn_id, error)
    }
}

pub(super) fn approved_tool_trace_payload(
    outcome: &ToolExecutionOutcome,
    turn_id: &str,
    result: &ActionResult,
    approval_request_id: &str,
) -> ChatTurnToolEvent {
    ChatTurnToolEvent {
        approval_request_id: Some(approval_request_id.to_owned()),
        approval_status: Some(ToolApprovalStatus::Approved),
        ..tool_success_payload(outcome, turn_id, result)
    }
}

pub(super) fn rejected_tool_trace_payload(
    outcome: &ToolExecutionOutcome,
    turn_id: &str,
    error: &str,
    approval_request_id: &str,
) -> ChatTurnToolEvent {
    ChatTurnToolEvent {
        approval_request_id: Some(approval_request_id.to_owned()),
        approval_status: Some(ToolApprovalStatus::Rejected),
        ..tool_error_payload(outcome, turn_id, error)
    }
}

pub(super) fn emit_tool_trace_event(
    chat: &ChatService,
    policy: ChatPolicy,
    tool_trace_id: &str,
    mut payload: ChatTurnToolEvent,
) {
    payload.tool_trace_id = Some(tool_trace_id.to_owned());
    policy.emit(chat, ChatEvent::Tool(payload));
}

async fn execute_single_tool_after_approval(
    context: &ToolApprovalExecutionContext<'_>,
    outcome: &ToolExecutionOutcome,
) -> Result<ActionResult, String> {
    let ToolApprovalExecutionContext {
        chat,
        character_id,
        conversation_id,
        request_id,
        turn_id,
        cue_names,
        memory_scope,
        ..
    } = *context;
    let registry_state = &chat.dependencies.registry;
    let tool_settings_state = &chat.dependencies.tool_settings;
    let tool_call = &outcome.invocation;
    let hook_runtime = chat.dependencies.hooks.as_ref();
    let (registry_generation, resolved) = {
        let registry = registry_state.read().await;
        (
            registry.generation(),
            registry.resolve_action_for_execution(&tool_call.name),
        )
    };
    if registry_generation != outcome.registry_generation {
        return Err(
            "Tool changed while approval was pending; approval is no longer valid".to_string(),
        );
    }
    let (action, handler) = resolved.map_err(|error| error.0.clone())?;

    let permission_decision = {
        let settings = tool_settings_state.read().await;
        if !settings.is_enabled(&action.id) {
            return Err(format!("Tool '{}' is disabled", action.id));
        }
        evaluate_permission_decision(&action, &settings)
    };
    if !matches!(permission_decision, PermissionDecision::Allow) {
        return Err(
            crate::actions::permission::decision_reason(&permission_decision)
                .unwrap_or("tool permission policy denied")
                .to_string(),
        );
    }
    let mut args_payload = build_before_action_args_payload(
        conversation_id.map(str::to_owned),
        character_id,
        Some("chat".to_string()),
        tool_call,
        &action,
    );
    if let Some(hooks) = hook_runtime.as_ref() {
        hooks
            .emit_before_action_args_modify(&mut args_payload, HookModifyPolicy::Strict)
            .await?;
    }
    let effective_args = apply_before_action_args_payload(args_payload);
    let ctx = ActionContext {
        memory_scope: Some(memory_scope.clone()),
        cue_names: cue_names.cloned(),
        request_id: Some(request_id.into()),
        turn_id: Some(turn_id.into()),
        services: chat.dependencies.actions.clone(),
        character_id: character_id.to_string(),
        conversation_id: conversation_id.map(str::to_owned),
        source: Some("chat".to_string()),
    };
    let result = crate::actions::registry::dispatch_handler(handler.as_ref(), effective_args, ctx)
        .await
        .map_err(|e| e.0);
    if let Some(hooks) = hook_runtime.as_ref() {
        hooks
            .emit_best_effort(
                &HookEvent::AfterActionInvoke,
                &build_action_hook_payload(
                    conversation_id.map(str::to_owned),
                    character_id,
                    Some("chat".to_string()),
                    tool_call,
                    Some(&action),
                    Some(action_result_is_success(&result)),
                    Some(match &result {
                        Ok(value) => value.message.clone(),
                        Err(error) => error.clone(),
                    }),
                ),
            )
            .await;
    }
    result
}
fn rejected_pending_approval_message(reason: Option<String>) -> String {
    match reason {
        Some(reason) if !reason.trim().is_empty() => format!("Denied pending approval: {}", reason),
        _ => "Denied pending approval: rejected by user".to_string(),
    }
}

pub(super) fn approved_tool_error_payload(
    outcome: &ToolExecutionOutcome,
    turn_id: &str,
    error: &str,
    approval_request_id: &str,
) -> ChatTurnToolEvent {
    ChatTurnToolEvent {
        approval_request_id: Some(approval_request_id.to_owned()),
        approval_status: Some(ToolApprovalStatus::Approved),
        ..tool_error_payload(outcome, turn_id, error)
    }
}

pub(super) async fn wait_for_tool_approval_decision(
    approval_state: &PendingToolApprovalState,
    cancel_state: &TurnCancellationState,
    turn_id: &str,
    approval_request_id: &str,
    receiver: oneshot::Receiver<ToolApprovalDecision>,
) -> Result<ToolApprovalDecision, KokoroError> {
    if let Err(reason) = ensure_turn_not_cancelled(cancel_state, turn_id).await {
        approval_state.cancel_approval(approval_request_id).await;
        return Err(KokoroError::Chat(reason));
    }
    let mut cancel_rx = cancel_state.subscribe_cancellation(turn_id).await;

    let decision = tokio::select! {
        biased;
        _ = wait_for_cancel_event(&mut cancel_rx) => {
            tracing::info!(
                target: "chat::tools",
                "[ToolApproval] Approval waiting cancelled for turn {} and request {}",
                turn_id,
                approval_request_id
            );
            approval_state.cancel_approval(approval_request_id).await;
            return Err(KokoroError::Chat(TURN_CANCELLED_BY_USER_MESSAGE.to_string()));
        }
        res = receiver => {
            match res {
                Ok(decision) => decision,
                Err(_) => {
                    if cancel_state.is_cancelled(turn_id).await {
                        approval_state.cancel_approval(approval_request_id).await;
                        return Err(KokoroError::Chat(TURN_CANCELLED_BY_USER_MESSAGE.to_string()));
                    }
                    return Err(KokoroError::Validation(format!(
                        "Approval request '{}' was dropped",
                        approval_request_id
                    )));
                }
            }
        }
    };

    ensure_turn_not_cancelled(cancel_state, turn_id)
        .await
        .map_err(KokoroError::Chat)?;

    Ok(decision)
}
pub(super) struct ToolApprovalExecutionContext<'a> {
    pub(super) memory_scope: &'a Arc<crate::chat::ownership::MemoryWriteScope>,
    pub(super) cue_names: Option<&'a Arc<HashSet<String>>>,
    pub(super) request_id: &'a str,
    pub(super) chat: &'a ChatService,
    pub(super) character_id: &'a str,
    pub(super) conversation_id: Option<&'a str>,
    pub(super) turn_id: &'a str,
    pub(super) tool_trace_id: &'a str,
}
pub(super) async fn wait_for_tool_approval_and_execute(
    ctx: &ToolApprovalExecutionContext<'_>,
    outcome: &ToolExecutionOutcome,
    pending_error: &str,
) -> Result<(Result<ActionResult, String>, ChatTurnToolEvent), KokoroError> {
    let approval_state = &ctx.chat.dependencies.approval;
    let cancel_state = ctx.chat.dependencies.cancellation.as_ref();
    ensure_turn_not_cancelled(cancel_state, ctx.turn_id)
        .await
        .map_err(KokoroError::Chat)?;

    let (approval_request_id, receiver) = approval_state
        .register(ctx.turn_id, outcome.tool_name())
        .await;
    let requested_payload =
        pending_tool_trace_payload(outcome, ctx.turn_id, pending_error, &approval_request_id);

    if let Err(e) = ensure_turn_not_cancelled(cancel_state, ctx.turn_id).await {
        approval_state.cancel_approval(&approval_request_id).await;
        return Err(KokoroError::Chat(e));
    }

    emit_tool_trace_event(
        ctx.chat,
        ChatPolicy::Desktop,
        ctx.tool_trace_id,
        requested_payload,
    );

    let decision = wait_for_tool_approval_decision(
        approval_state,
        cancel_state,
        ctx.turn_id,
        &approval_request_id,
        receiver,
    )
    .await?;

    match decision {
        ToolApprovalDecision::Approved => {
            // Guard: turn MUST NOT be cancelled before executing approved tool
            ensure_turn_not_cancelled(cancel_state, ctx.turn_id)
                .await
                .map_err(KokoroError::Chat)?;

            let mut tool_cancel_rx = cancel_state.subscribe_cancellation(ctx.turn_id).await;
            let timeout_duration = tool_execution_timeout();

            let result = tokio::select! {
                biased;
                _ = wait_for_cancel_event(&mut tool_cancel_rx) => {
                    tracing::info!(
                        target: "chat::tools",
                        "[ToolApproval] Approved tool execution interrupted by cancellation for turn {}",
                        ctx.turn_id
                    );
                    return Err(KokoroError::Chat(TURN_CANCELLED_BY_USER_MESSAGE.to_string()));
                }
                res = tokio::time::timeout(timeout_duration, execute_single_tool_after_approval(ctx, outcome)) => {
                    match res {
                        Ok(exec_res) => exec_res,
                        Err(_) => Err(format!(
                            "Tool '{}' execution timed out after {}s",
                            outcome.tool_name(),
                            timeout_duration.as_secs()
                        )),
                    }
                }
            };

            // Guard: turn MUST NOT be cancelled after tool execution
            ensure_turn_not_cancelled(cancel_state, ctx.turn_id)
                .await
                .map_err(KokoroError::Chat)?;

            let payload = match &result {
                Ok(value) => {
                    approved_tool_trace_payload(outcome, ctx.turn_id, value, &approval_request_id)
                }
                Err(error) => {
                    approved_tool_error_payload(outcome, ctx.turn_id, error, &approval_request_id)
                }
            };
            Ok((result, payload))
        }
        ToolApprovalDecision::Rejected { reason } => {
            ensure_turn_not_cancelled(cancel_state, ctx.turn_id)
                .await
                .map_err(KokoroError::Chat)?;

            let rejected_message = rejected_pending_approval_message(reason);
            let payload = rejected_tool_trace_payload(
                outcome,
                ctx.turn_id,
                &rejected_message,
                &approval_request_id,
            );
            Ok((Err(rejected_message), payload))
        }
    }
}
