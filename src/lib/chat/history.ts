import type { ConversationMessage, ToolTraceItem } from "../kokoro-bridge";
import { stripStoredMarkup, type ChatFailureScope } from "./turn-state";

export interface ChatHistoryMessage {
    id?: number;
    role: "user" | "kokoro" | "context";
    text: string;
    editText?: string;
    images?: string[];
    translation?: string;
    tools?: ToolTraceItem[];
    capturedAt?: string;
    source?: string;
    turnId?: string;
    failureScope?: ChatFailureScope;
    unfinished?: boolean;
}

function getStringMetadataValue(meta: Record<string, unknown> | null, key: string): string | undefined {
    const value = meta?.[key];
    return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function parseDenyKind(meta: Record<string, unknown> | null, errorText: string, rawContent: string): ToolTraceItem["denyKind"] {
    const denyKindFromMetadata = meta?.deny_kind;
    if (
        denyKindFromMetadata === "pending_approval"
        || denyKindFromMetadata === "fail_closed"
        || denyKindFromMetadata === "policy_denied"
        || denyKindFromMetadata === "hook_denied"
        || denyKindFromMetadata === "execution_error"
    ) {
        return denyKindFromMetadata;
    }

    if (errorText.startsWith("Denied pending approval:")) return "pending_approval";
    if (errorText.startsWith("Denied by fail-closed policy:")) return "fail_closed";
    if (errorText.startsWith("Denied by policy:")) return "policy_denied";
    if (errorText.startsWith("Denied by hook:")) return "hook_denied";
    if (rawContent.startsWith("Error:")) return "execution_error";
    return undefined;
}

export function buildChatMessagesFromConversation(msgs: ConversationMessage[]): ChatHistoryMessage[] {
    const chatMsgs: ChatHistoryMessage[] = [];
    const turnToAssistantIndex = new Map<string, number>();
    const pendingToolsByTurn = new Map<string, { index: number; tools: ToolTraceItem[] }>();

    for (const m of msgs) {
        let meta: Record<string, unknown> | null = null;
        if (m.metadata) {
            try {
                meta = JSON.parse(m.metadata) as Record<string, unknown>;
            } catch {
                meta = null;
            }
        }

        const technicalType = typeof meta?.type === "string" ? meta.type : undefined;
        const turnId = typeof meta?.turn_id === "string" ? meta.turn_id : undefined;

        if (m.role === "tool" || technicalType === "tool_result") {
            const toolName = typeof meta?.tool_name === "string"
                ? meta.tool_name
                : typeof meta?.tool === "string"
                    ? meta.tool
                    : "tool";
            const errorText = m.content.startsWith("Error:") ? m.content.replace(/^Error:\s*/, "") : m.content;
            const denyKind = parseDenyKind(meta, errorText, m.content);
            const toolEntry: ToolTraceItem = {
                tool: toolName,
                toolName,
                toolId: typeof meta?.tool_id === "string" ? meta.tool_id : undefined,
                toolTraceId: getStringMetadataValue(meta, "tool_trace_id"),
                text: errorText,
                isError: m.content.startsWith("Error:"),
                source: meta?.source === "builtin" || meta?.source === "mcp" ? meta.source : undefined,
                serverName: typeof meta?.server_name === "string" ? meta.server_name : undefined,
                needsFeedback: typeof meta?.needs_feedback === "boolean" ? meta.needs_feedback : undefined,
                permissionLevel: meta?.permission_level === "safe" || meta?.permission_level === "elevated" ? meta.permission_level : undefined,
                riskTags: Array.isArray(meta?.risk_tags)
                    ? meta.risk_tags.filter(
                        (tag): tag is NonNullable<ToolTraceItem["riskTags"]>[number] =>
                            tag === "read" || tag === "write" || tag === "external" || tag === "sensitive"
                    )
                    : undefined,
                denyKind,
            };
            const targetIndex = turnId ? turnToAssistantIndex.get(turnId) : undefined;

            if (targetIndex !== undefined) {
                const target = chatMsgs[targetIndex];
                chatMsgs[targetIndex] = {
                    ...target,
                    tools: [...(target.tools || []), toolEntry],
                };
            } else if (turnId) {
                const pending = pendingToolsByTurn.get(turnId);
                if (pending) pending.tools.push(toolEntry);
                else pendingToolsByTurn.set(turnId, { index: chatMsgs.length, tools: [toolEntry] });
            }
            continue;
        }

        if (technicalType === "assistant_tool_calls" || technicalType === "translation_instruction" || technicalType === "invalid_failure_event") continue;

        if (m.role === "system" && technicalType === "failure_event") {
            const event = meta?.event as Record<string, unknown> | null | undefined;
            const character_id = getStringMetadataValue(event ?? null, "character_id");
            const conversation_id = getStringMetadataValue(event ?? null, "conversation_id");
            const turn_id = getStringMetadataValue(event ?? null, "turn_id");
            if (character_id && conversation_id && turn_id) {
                const savedUser = meta?.user_message_id;
                const user_message_id = savedUser === null || typeof savedUser === "number" ? savedUser : undefined;
                chatMsgs.push({ id: m.id, role: "kokoro", text: m.content, failureScope: { character_id, conversation_id, turn_id, user_message_id } });
                continue;
            }
        }

        if (m.role === "context") {
            chatMsgs.push({
                id: m.id,
                role: "context",
                text: m.content,
                capturedAt: getStringMetadataValue(meta, "captured_at") ?? m.created_at,
                source: getStringMetadataValue(meta, "source"),
                turnId,
            });
            continue;
        }

        if (m.role !== "user") {

            let translation: string | undefined;
            if (typeof meta?.translation === "string") {
                translation = meta.translation;
            }
            if (!translation) {
                const translateMatch = m.content.match(/\[TRANSLATE:\s*([\s\S]*?)\]/i);
                if (translateMatch) translation = translateMatch[1].trim();
            }

            const text = stripStoredMarkup(m.content).trim();
            const pendingTools = turnId ? pendingToolsByTurn.get(turnId)?.tools : undefined;

            chatMsgs.push({
                id: m.id,
                role: "kokoro",
                text,
                ...(text === m.content ? {} : { editText: m.content }),
                translation,
                turnId,
                ...(meta?.streaming_draft === true ? { unfinished: true } : {}),
                tools: pendingTools && pendingTools.length > 0 ? pendingTools : undefined,
            });

            if (turnId) {
                turnToAssistantIndex.set(turnId, chatMsgs.length - 1);
                pendingToolsByTurn.delete(turnId);
            }
            continue;
        }

        chatMsgs.push({ id: m.id, role: "user", text: m.content });
    }

    // A completed tool-only turn has no assistant row to own its results.
    // Place the group at the first tool row, not after later conversation turns.
    let inserted = 0;
    for (const [turnId, { index, tools }] of pendingToolsByTurn) {
        chatMsgs.splice(index + inserted, 0, {
            role: "kokoro",
            text: "",
            turnId,
            tools,
        });
        inserted += 1;
    }

    return chatMsgs;
}
