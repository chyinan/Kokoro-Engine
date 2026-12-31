// pattern: Imperative Shell

/**
 * InteractionService — LLM-driven touch reaction system.
 *
 * Detects gesture types (tap / long_press / rapid_tap) and delegates
 * all personality-aware reactions to the backend LLM pipeline.
 *
 */
import type { CueName } from "../../features/live2d/Live2DController";
import { isChatTurnBusyError, type ChatViewSnapshot } from "../../lib/kokoro-bridge";
import { chatApplication, submitChat } from "../../lib/chat/application";

// ── Types ──────────────────────────────────────────

export type GestureType = "tap" | "long_press" | "rapid_tap";

export interface GestureEvent {
    hitArea: string;
    gesture: GestureType;
    consecutiveTaps: number;
}

export interface InteractionEvent {
    hitArea: string;
    gesture: GestureType;
    isCombo: boolean;
}

// ── Service ────────────────────────────────────────

/**
 * Normalize hit area names to natural English descriptions for LLM messages.
 * Handles both legacy HitArea names (e.g. "Body", "Head") and new region
 * descriptions that already come through as natural names.
 */
const HIT_AREA_DESCRIPTIONS: Record<string, string> = {
    // Legacy HitArea names (from model3.json)
    Body: "body",
    Head: "head",
    Face: "face",
    // Already-natural names pass through as-is
};

function describeHitArea(hitArea: string): string {
    return HIT_AREA_DESCRIPTIONS[hitArea] ?? hitArea;
}

type ReactionCallback = (event: InteractionEvent) => void;
type ControllerProxy = {
    playCue: (cue: CueName) => void;
    resolveInteractionSemanticCue: (gesture: GestureType, hitArea: string) => CueName | null;
};

type GestureScope = Pick<ChatViewSnapshot, "character_id" | "conversation_id" | "generation">;
type PendingGesture = { gesture: GestureEvent; scope: GestureScope; notBefore: number };

function sameScope(a: GestureScope, b: GestureScope): boolean {
    return a.character_id === b.character_id
        && a.conversation_id === b.conversation_id
        && a.generation === b.generation;
}

export class InteractionService {
    private cooldownMs = 500;
    private comboThresholdMs = 1500;
    private comboTriggerCount = 3;

    private lastTapTime = 0;
    private nextDispatchAt = 0;
    private gestureScope: GestureScope | null = null;
    private lastHitArea = "";
    private consecutiveTaps = 0;
    private listeners: ReactionCallback[] = [];

    private pendingGesture: PendingGesture | null = null;
    private activeClientRequestId: string | null = null;
    private retryTimer: ReturnType<typeof setTimeout> | null = null;
    private unlisten: (() => void) | null = null;

    constructor() {
        this.unlisten = chatApplication.subscribe(() => this.processPendingGesture());
    }

    /**
     * Handle a gesture event from the Live2D viewer.
     * The frontend only reports the gesture; any visual reaction should come
     * from configured cues or the backend response, not fixed cue names.
     */
    async handleGesture(gesture: GestureEvent, controller: ControllerProxy): Promise<InteractionEvent | null> {
        if (!this.unlisten) return null;
        const scope = this.syncSelection();
        const now = Date.now();

        // Recognize the raw taps, even those suppressed by the request cooldown.
        if (gesture.gesture === "tap") {
            if (gesture.hitArea === this.lastHitArea && now - this.lastTapTime < this.comboThresholdMs) {
                this.consecutiveTaps++;
            } else {
                this.consecutiveTaps = 1;
            }

            // Upgrade to rapid_tap if threshold reached
            if (this.consecutiveTaps >= this.comboTriggerCount) {
                gesture = {
                    ...gesture,
                    gesture: "rapid_tap",
                    consecutiveTaps: this.consecutiveTaps,
                };
                this.consecutiveTaps = 0;
            }
        } else {
            this.consecutiveTaps = 0;
        }

        this.lastTapTime = now;
        this.lastHitArea = gesture.hitArea;

        // A rapid-tap cue should react immediately, but its LLM message still
        // observes the same cooldown and single pending slot as other gestures.
        if (now < this.nextDispatchAt && gesture.gesture !== "rapid_tap") return null;
        if (this.pendingGesture?.gesture.gesture === "rapid_tap" && gesture.gesture === "tap") return null;

        // Semantic motion fallback: immediately play standard mapped cues (e.g. Head -> nod/smile)
        const mappedCue = controller.resolveInteractionSemanticCue(gesture.gesture, gesture.hitArea);
        if (mappedCue) {
            controller.playCue(mappedCue);
        }

        if (this.activeClientRequestId || now < this.nextDispatchAt) {
            this.pendingGesture = { gesture, scope, notBefore: this.nextDispatchAt };
            this.processPendingGesture();
            return null;
        }
        this.clearPendingGesture();
        return this.sendGestureToLLM(gesture, scope);
    }

    async triggerInteraction(gesture: GestureEvent, controller: ControllerProxy): Promise<InteractionEvent | null> {
        return this.handleGesture(gesture, controller);
    }

    private async sendGestureToLLM(gesture: GestureEvent, scope: GestureScope): Promise<InteractionEvent | null> {
        if (!this.unlisten || !sameScope(scope, chatApplication.getSnapshot())) return null;
        this.nextDispatchAt = Date.now() + this.cooldownMs;
        const event: InteractionEvent = {
            hitArea: gesture.hitArea, gesture: gesture.gesture,
            isCombo: gesture.gesture === "rapid_tap",
        };
        const clientRequestId = `interaction_${crypto.randomUUID()}`;
        this.activeClientRequestId = clientRequestId;
        let retryDelay = 0;
        try {
            await submitChat({
                message: this.formatGestureMessage(gesture), client_request_id: clientRequestId, hidden: true,
                character_id: scope.character_id, conversation_id: scope.conversation_id, conversation_generation: scope.generation,
            });
        } catch (error) {
            // Only contention may retry, and only in the original selection.
            // The backend still owns admission; do not replace a newer queued gesture.
            if (isChatTurnBusyError(error)) {
                if (this.unlisten !== null && sameScope(scope, this.syncSelection()) && !this.pendingGesture) {
                    this.pendingGesture = { gesture, scope, notBefore: 0 };
                    retryDelay = this.cooldownMs;
                }
            } else console.error("[InteractionService] Failed to trigger LLM:", error);
        } finally {
            if (this.activeClientRequestId === clientRequestId) this.activeClientRequestId = null;
            // The idle notification can precede this request's busy rejection.
            // Yield with the normal cooldown so stale idle snapshots cannot spin.
            if (this.unlisten !== null && this.pendingGesture && !chatApplication.getSnapshot().busy) {
                this.schedulePendingGesture(retryDelay);
            }
        }
        if (this.unlisten !== null && sameScope(scope, chatApplication.getSnapshot())) this.broadcast(event);
        return event;
    }

    private formatGestureMessage(gesture: GestureEvent): string {
        const area = describeHitArea(gesture.hitArea);
        let action = "";
        switch (gesture.gesture) {
            case "tap":
                action = `(User gently poked your ${area})`;
                break;
            case "long_press":
                action = `(User pressed and held their finger on your ${area})`;
                break;
            case "rapid_tap":
                action = `(User rapidly pokes your ${area} ${gesture.consecutiveTaps} times)`;
                break;
        }

        // Reinforce response language so LLM doesn't get pulled into English
        const lang = localStorage.getItem("kokoro_response_language");
        if (lang) {
            action += `\n[Respond in ${lang}]`;
        }
        return action;
    }

    private syncSelection(): GestureScope {
        const view = chatApplication.getSnapshot();
        if (!this.gestureScope || !sameScope(this.gestureScope, view)) {
            this.gestureScope = {
                character_id: view.character_id, conversation_id: view.conversation_id, generation: view.generation,
            };
            // A newly committed conversation also advances the generation.
            // Never move a queued gesture from the old (possibly empty) view.
            this.clearPendingGesture();
            this.lastTapTime = 0;
            this.lastHitArea = "";
            this.consecutiveTaps = 0;
        }
        return this.gestureScope;
    }

    private clearPendingGesture(): void {
        this.pendingGesture = null;
        if (this.retryTimer) clearTimeout(this.retryTimer);
        this.retryTimer = null;
    }

    private schedulePendingGesture(delay: number): void {
        if (!this.pendingGesture || this.retryTimer) return;
        this.retryTimer = setTimeout(() => {
            this.retryTimer = null;
            this.processPendingGesture();
        }, Math.max(delay, this.pendingGesture.notBefore - Date.now()));
    }

    private processPendingGesture(): void {
        if (!this.unlisten) return;
        this.syncSelection();
        if (!this.pendingGesture || this.activeClientRequestId || chatApplication.getSnapshot().busy) return;
        if (Date.now() < this.pendingGesture.notBefore) {
            this.schedulePendingGesture(0);
            return;
        }
        const { gesture, scope } = this.pendingGesture;
        this.clearPendingGesture();
        void this.sendGestureToLLM(gesture, scope);
    }

    /**
     * Register a listener for interaction events.
     */
    onReaction(callback: ReactionCallback): () => void {
        this.listeners.push(callback);
        return () => {
            this.listeners = this.listeners.filter(l => l !== callback);
        };
    }

    destroy(): void {
        this.unlisten?.();
        this.unlisten = null;
        this.clearPendingGesture();
    }

    private broadcast(event: InteractionEvent): void {
        for (const cb of this.listeners) {
            try {
                cb(event);
            } catch (err) {
                console.error("[Interaction] Listener error:", err);
            }
        }
    }
}

export const interactionService = new InteractionService();
