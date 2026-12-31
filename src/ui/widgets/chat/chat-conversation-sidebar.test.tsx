// @vitest-environment jsdom
// pattern: Imperative Shell

import { act, createElement, forwardRef } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi, beforeEach } from "vitest";
import ConversationSidebar from "../ConversationSidebar";
import { deferred } from "../../../lib/chat/__tests__/harness";
import { listConversations, deleteConversation, renameConversation, updateConversationState } from "../../../lib/kokoro-bridge";
import type { Conversation } from "../../../lib/kokoro-bridge";
import * as channel from "@/lib/distribution";

vi.mock("framer-motion", () => ({
    motion: {
        div: forwardRef(({ children, className, onClick, ...props }: any, ref: any) => {
            const domProps: any = {};
            for (const [key, value] of Object.entries(props)) {
                if (key.startsWith("data-") || key === "aria-hidden") {
                    domProps[key] = value;
                }
            }
            return createElement("div", { ref, className, onClick, ...domProps }, children);
        }),
    },
    AnimatePresence: ({ children }: any) => children,
}));

vi.mock("react-i18next", () => ({
    useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock("../../../lib/kokoro-bridge", () => ({
    listConversations: vi.fn(async () => []),
    deleteConversation: vi.fn(async () => undefined),
    getChatView: vi.fn(async () => ({ revision: 0, character_id: "char-1", conversation_id: null, generation: 0, busy: false, messages: [], turns: [] })),
    renameConversation: vi.fn(async () => undefined),
    updateConversationState: vi.fn(async () => undefined),
    getConversationDisplayTitle: vi.fn((c: any) => c.title || "Untitled"),
    hasPinnedConversationState: vi.fn((state: string) => JSON.parse(state).pinned === true),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const sampleConversation: Conversation = {
    id: "conv-1",
    character_id: "char-1",
    title: "Test Conversation Title",
    topic: "",
    pinned_state: "{}",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
};

describe("ConversationSidebar", () => {
    let container: HTMLDivElement;
    let root: ReturnType<typeof createRoot>;

    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(listConversations).mockReset();
        container = document.createElement("div");
        document.body.appendChild(container);
        root = createRoot(container);
        return () => {
            root.unmount();
            container.remove();
        };
    });

    const renderSidebar = async (
        onClose = vi.fn(),
        activeConversationId: string | null = null,
        onSelectConversation = vi.fn(async () => undefined),
        characterId = "char-1",
        open = true,
    ) => {
        await act(async () => {
            root.render(
                createElement(ConversationSidebar, {
                    open,
                    onClose,
                    characterId,
                    activeConversationId,
                    onStartEmptyConversation: vi.fn(),
                    onSelectConversation,
                })
            );
        });
        await act(async () => {
            await new Promise(resolve => setTimeout(resolve, 0));
        });
        return { onClose, onSelectConversation };
    };

    it("exposes each conversation as a native keyboard-accessible selection button", async () => {
        vi.mocked(listConversations).mockResolvedValueOnce([sampleConversation]);
        const { onClose, onSelectConversation } = await renderSidebar();
        const selection = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
            button => button.textContent?.includes(sampleConversation.title));
        expect(selection).toBeDefined();
        expect(selection?.tabIndex).toBe(0);
        expect(selection?.parentElement?.parentElement?.querySelector('[title="chat.history.delete"]')).not.toBeNull();
        await act(async () => selection?.click()); // Native button Enter/Space generates a click in the browser.
        expect(onSelectConversation).toHaveBeenCalledWith(sampleConversation.id);
        expect(onClose).toHaveBeenCalledOnce();
    });

    describe("click-outside and dismissal", () => {
        it("calls onClose when clicking outside the sidebar drawer (on document)", async () => {
            const { onClose } = await renderSidebar();

            await act(async () => {
                document.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
            });

            expect(onClose).toHaveBeenCalled();
        });

        it("does NOT call onClose when clicking inside the sidebar drawer", async () => {
            const { onClose } = await renderSidebar();

            const newChatBtn = container.querySelector("button");
            expect(newChatBtn).not.toBeNull();

            await act(async () => {
                newChatBtn?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
            });

            expect(onClose).not.toHaveBeenCalled();
        });

        it("calls onClose when pressing the Escape key", async () => {
            const { onClose } = await renderSidebar();

            await act(async () => {
                window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
            });

            expect(onClose).toHaveBeenCalled();
        });

        it("does NOT call onClose from outside click if clicking the history toggle button", async () => {
            const toggleBtn = document.createElement("button");
            toggleBtn.setAttribute("data-chat-history-toggle", "true");
            document.body.appendChild(toggleBtn);

            const { onClose } = await renderSidebar();

            await act(async () => {
                toggleBtn.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
            });

            expect(onClose).not.toHaveBeenCalled();
            toggleBtn.remove();
        });

        it("does not render a fullscreen backdrop overlay", async () => {
            const { onClose } = await renderSidebar();

            const backdrop = container.querySelector('[data-testid="conversation-sidebar-backdrop"]');
            expect(backdrop).toBeNull();
            expect(onClose).not.toHaveBeenCalled();
        });
    });

    describe("conversation title editing", () => {
        const edit = async () => {
            vi.mocked(listConversations).mockResolvedValueOnce([sampleConversation]);
            const { onClose } = await renderSidebar();
            await act(async () => container.querySelector<HTMLButtonElement>('button[title="chat.history.rename"]')!.click());
            const input = container.querySelector("input")!;
            expect(document.activeElement).toBe(input);
            const type = (text: string) => act(async () => {
                Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
                input.dispatchEvent(new Event("input", { bubbles: true }));
            });
            return { input, onClose, type };
        };

        const press = async (target: EventTarget, key: string, options: KeyboardEventInit = {}) => {
            const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options });
            await act(async () => { target.dispatchEvent(event); });
            return event;
        };

        it("localizes Steam title rejections and keeps the saved conversation", async () => {
            const policy = vi.spyOn(channel, "distribution", "get").mockReturnValue({
                ...channel.distribution, channel: "steam", restrictExplicitContent: true,
            });
            try {
                const { input, type } = await edit();
                vi.mocked(renameConversation).mockRejectedValueOnce({ code: "ContentBlocked", message: "content_blocked" });
                await type("Proposed title");
                await press(input, "Enter");
                expect(container.querySelector('[role="alert"]')?.textContent).toBe("chat.errors.content_blocked");
                expect(container.textContent).toContain(sampleConversation.title);
            } finally { policy.mockRestore(); }
        });

        it("keeps a normal failed rename in the editor and retries the same draft", async () => {
            const { input, type } = await edit();
            vi.mocked(renameConversation).mockRejectedValueOnce(new Error("Database temporarily busy"));
            await type("  Meeting notes  ");
            await press(input, "Enter");
            expect(container.querySelector("input")).toBe(input);
            expect(input.value).toBe("  Meeting notes  ");
            expect(container.querySelector('[role="alert"]')?.textContent).toBe("chat.history.rename_failed");

            vi.mocked(listConversations).mockResolvedValueOnce([{ ...sampleConversation, title: "Meeting notes" }]);
            await press(input, "Enter");
            expect(renameConversation).toHaveBeenNthCalledWith(1, sampleConversation.id, "Meeting notes");
            expect(renameConversation).toHaveBeenNthCalledWith(2, sampleConversation.id, "Meeting notes");
            expect(container.querySelector("input")).toBeNull();
            expect(container.querySelector('[role="alert"]')).toBeNull();
            expect(container.textContent).toContain("Meeting notes");
        });

        it("keeps a failed blur save editable and allows cancelling the draft", async () => {
            const { input, type, onClose } = await edit();
            vi.mocked(renameConversation).mockRejectedValueOnce(new Error("Disk temporarily unavailable"));
            await type("Planning notes");
            await act(async () => input.blur());
            expect(input.readOnly).toBe(false);
            expect(container.querySelector("input")?.value).toBe("Planning notes");
            expect(container.querySelector('[role="alert"]')?.textContent).toBe("chat.history.rename_failed");
            await press(input, "Escape");
            expect(container.querySelector("input")).toBeNull();
            expect(container.querySelector('[role="alert"]')).toBeNull();
            expect(container.textContent).toContain(sampleConversation.title);
            expect(onClose).not.toHaveBeenCalled();
            expect(renameConversation).toHaveBeenCalledOnce();
        });

        it("submits Enter and blur only once while the rename is pending", async () => {
            const { input, type } = await edit();
            const write = deferred<void>();
            vi.mocked(renameConversation).mockReturnValueOnce(write.promise);
            await type("Draft");
            await act(async () => {
                input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
                input.blur();
            });
            try {
                expect(renameConversation).toHaveBeenCalledExactlyOnceWith(sampleConversation.id, "Draft");
                expect(input.readOnly).toBe(true);
                expect(container.querySelector<HTMLButtonElement>('button[aria-label="common.actions.save"]')?.disabled).toBe(true);
            } finally {
                vi.mocked(listConversations).mockResolvedValueOnce([{ ...sampleConversation, title: "Draft" }]);
                await act(async () => write.resolve());
            }
            expect(container.querySelector("input")).toBeNull();
            expect(container.textContent).toContain("Draft");
        });

        it("keeps a new character editor unaffected by an old rename failure", async () => {
            const { input, type } = await edit();
            const write = deferred<void>();
            vi.mocked(renameConversation).mockReturnValueOnce(write.promise);
            await type("Old draft");
            await press(input, "Enter");

            const other = { ...sampleConversation, id: "conv-2", character_id: "char-2", title: "Second character" };
            vi.mocked(listConversations).mockResolvedValueOnce([other]);
            await renderSidebar(vi.fn(), null, vi.fn(async () => undefined), other.character_id);
            await act(async () => container.querySelector<HTMLButtonElement>('button[title="chat.history.rename"]')!.click());
            const newInput = container.querySelector("input")!;
            await act(async () => write.reject(new Error("Old write failed")));
            expect(container.querySelector('[role="alert"]')).toBeNull();
            expect(newInput.value).toBe(other.title);
            expect(newInput.readOnly).toBe(false);
        });

        it.each(["Enter", "Escape"])("leaves %s to the IME, then saves only the final title", async key => {
            const { input, onClose, type } = await edit();
            await type("huihua");
            const candidateKey = await press(input, key, { isComposing: true });
            expect(candidateKey.defaultPrevented).toBe(false);
            expect(renameConversation).not.toHaveBeenCalled();
            expect(onClose).not.toHaveBeenCalled();
            expect(document.activeElement).toBe(input);
            await type("会话");
            await press(input, "Enter");
            expect(renameConversation).toHaveBeenCalledExactlyOnceWith(sampleConversation.id, "会话");
        });

        it("cancels only the rename on Escape, then closes the drawer on a new press", async () => {
            const { input, onClose, type } = await edit();
            await type("Draft");
            const parent = vi.fn();
            document.addEventListener("keydown", parent);
            try {
                await press(input, "Escape");
                expect(parent).not.toHaveBeenCalled();
            } finally {
                document.removeEventListener("keydown", parent);
            }
            expect(onClose).not.toHaveBeenCalled();
            expect(container.querySelector("input")).toBeNull();
            expect(container.textContent).toContain(sampleConversation.title);
            expect(renameConversation).not.toHaveBeenCalled();
            await press(window, "Escape", { repeat: true });
            expect(onClose).not.toHaveBeenCalled();
            await press(window, "Escape");
            expect(onClose).toHaveBeenCalledTimes(1);
        });

        it("still saves the edited title on blur", async () => {
            const { input, type } = await edit();
            await type("  Draft  ");
            await act(async () => input.blur());
            expect(renameConversation).toHaveBeenCalledExactlyOnceWith(sampleConversation.id, "Draft");
        });
    });

    describe("legacy drawer layout", () => {
        it("opens from the left with the established surface background", async () => {
            await renderSidebar();

            const drawer = container.querySelector(".left-0");
            expect(drawer).not.toBeNull();
            expect(drawer?.className).toContain("bg-[var(--color-bg-surface)]");
            expect(drawer?.className).not.toContain("bg-[var(--color-bg-secondary)]");
            expect(drawer?.className).not.toContain("backdrop-blur-md");
        });
    });

    describe("drawer lifetime", () => {
        const other = { ...sampleConversation, character_id: "char-2", id: "conv-2", title: "Second character" };
        const show = (characterId: string, open = true) =>
            renderSidebar(undefined, null, undefined, characterId, open);

        it("only reports empty history after a successful read and retries in place", async () => {
            const first = deferred<Conversation[]>();
            const retry = deferred<Conversation[]>();
            vi.mocked(listConversations).mockReturnValueOnce(first.promise).mockReturnValueOnce(retry.promise);
            await show("char-1");
            expect(container.textContent).toContain("chat.history.loading");
            expect(container.textContent).not.toContain("chat.history.empty");
            await act(async () => first.reject(new Error("list failed")));
            expect(container.textContent).toContain("chat.history.loadFailed");
            expect(container.textContent).not.toContain("chat.history.empty");
            await act(async () => container.querySelector<HTMLButtonElement>('[role="alert"] button')!.click());
            expect(listConversations).toHaveBeenCalledTimes(2);
            expect(listConversations).toHaveBeenLastCalledWith("char-1");
            expect(container.querySelector('[role="alert"]')).toBeNull();
            expect(container.textContent).toContain("chat.history.loading");
            await act(async () => retry.resolve([]));
            expect(container.textContent).toContain("chat.history.empty");
            expect(container.textContent).not.toContain("chat.history.loading");
        });

        it("keeps visible history on refresh failure and ignores a late failure after switching", async () => {
            const retry = deferred<Conversation[]>();
            vi.mocked(listConversations).mockResolvedValueOnce([sampleConversation])
                .mockRejectedValueOnce(new Error("refresh failed")).mockReturnValueOnce(retry.promise)
                .mockResolvedValueOnce([other]);
            await show("char-1");
            await act(async () => container.querySelector<HTMLButtonElement>('button[title="chat.history.pin"]')!.click());
            expect(updateConversationState).toHaveResolvedTimes(1);
            expect(container.textContent).toContain(sampleConversation.title);
            expect(container.textContent).toContain("chat.history.loadFailed");
            await act(async () => container.querySelector<HTMLButtonElement>('[role="alert"] button')!.click());
            await show("char-2");
            await act(async () => retry.reject(new Error("stale read")));
            expect(container.textContent).toContain(other.title);
            expect(container.textContent).not.toContain(sampleConversation.title);
            expect(container.querySelector('[role="alert"]')).toBeNull();
        });

        it("ignores a late list after closing and opening history for another character", async () => {
            const first = deferred<Conversation[]>();
            vi.mocked(listConversations).mockReturnValueOnce(first.promise).mockResolvedValueOnce([other]);
            await show("char-1");
            await show("char-1", false);
            await show("char-2");
            expect(container.textContent).toContain(other.title);
            await act(async () => first.resolve([sampleConversation]));
            expect(container.textContent).toContain(other.title);
            expect(container.textContent).not.toContain(sampleConversation.title);
        });

        it.each([false, true])("discards an unconfirmed deletion on character change (close first: %s)", async close => {
            vi.mocked(listConversations).mockResolvedValueOnce([sampleConversation]).mockResolvedValueOnce([other]);
            await show("char-1");
            await act(async () => container.querySelector<HTMLButtonElement>('button[title="chat.history.delete"]')!.click());
            expect(container.textContent).toContain("chat.history.confirmDelete");
            if (close) await show("char-1", false);
            await show("char-2");
            expect(container.textContent).toContain(other.title);
            expect(container.textContent).not.toContain("chat.history.confirmDelete");
            expect(deleteConversation).not.toHaveBeenCalled();
        });

        const pinButton = (operation: "pin" | "unpin", rowTitle = sampleConversation.title) =>
            [...container.querySelectorAll("button")].find(btn =>
                btn.title === `chat.history.${operation}` && !!btn.closest(".group")?.textContent?.includes(rowTitle));

        it.each([false, true])("retains confirmed state after a failed pin action (originally pinned: %s)", async pinned => {
            vi.mocked(updateConversationState).mockRejectedValueOnce(new Error("pin write failed"));
            const initial = { ...sampleConversation, pinned_state: pinned ? '{"pinned":true}' : "{}" };
            vi.mocked(listConversations).mockResolvedValueOnce([initial]).mockRejectedValueOnce(new Error("list failed"));
            await show("char-1");
            const operation = pinned ? "unpin" : "pin";
            const opposite = pinned ? "pin" : "unpin";
            expect(pinButton(operation)).toBeDefined();
            await act(async () => pinButton(operation)!.click());
            expect(pinButton(operation)).toBeDefined();
            expect(pinButton(opposite)).toBeUndefined();
            expect(container.textContent).toContain("chat.history.pin_failed");
            expect(listConversations).toHaveBeenCalledTimes(1);

            await act(async () => pinButton(operation)!.click());
            expect(updateConversationState).toHaveBeenCalledTimes(2);
            expect(pinButton(opposite)).toBeDefined();
            expect(container.textContent).not.toContain("chat.history.pin_failed");
            expect(container.textContent).toContain("chat.history.loadFailed");
        });

        it("does not issue concurrent toggles for the same row or lock other rows", async () => {
            const first = deferred<void>();
            vi.mocked(updateConversationState).mockReturnValueOnce(first.promise);
            const second = { ...sampleConversation, id: "conv-second", title: "Another conversation" };
            vi.mocked(listConversations).mockResolvedValue([sampleConversation, second]);
            await show("char-1");
            const pin = pinButton("pin")!;
            await act(async () => { pin.click(); pin.click(); });
            expect(updateConversationState).toHaveBeenCalledOnce();
            expect(pin.disabled).toBe(true);
            const otherPin = pinButton("pin", second.title)!;
            expect(otherPin.disabled).toBe(false);
            await act(async () => otherPin.click());
            expect(updateConversationState).toHaveBeenCalledTimes(2);
            await act(async () => first.resolve());
        });

        it("keeps independent retry feedback for two rows whose pin writes fail", async () => {
            const first = deferred<void>();
            const second = deferred<void>();
            vi.mocked(updateConversationState).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
            const otherRow = { ...sampleConversation, id: "conv-second", title: "Another conversation" };
            vi.mocked(listConversations).mockResolvedValueOnce([sampleConversation, otherRow])
                .mockResolvedValueOnce([{ ...sampleConversation, pinned_state: '{"pinned":true}' }, otherRow]);
            await show("char-1");
            await act(async () => pinButton("pin")!.click());
            await act(async () => pinButton("pin", otherRow.title)!.click());
            await act(async () => { first.reject(new Error("first write failed")); second.reject(new Error("second write failed")); });

            const notice = (title: string) => pinButton("pin", title)?.closest(".group")?.querySelector('[role="alert"]');
            expect(notice(sampleConversation.title)?.textContent).toBe("chat.history.pin_failed");
            expect(notice(otherRow.title)?.textContent).toBe("chat.history.pin_failed");

            await act(async () => pinButton("pin")!.click());
            const firstRow = pinButton("unpin")?.closest(".group");
            expect(firstRow).toBeDefined();
            expect(firstRow?.querySelector('[role="alert"]')).toBeNull();
            expect(notice(otherRow.title)?.textContent).toBe("chat.history.pin_failed");
        });

        it("does not let a late pin completion start another read for a closed drawer", async () => {
            const pin = deferred<void>();
            vi.mocked(updateConversationState).mockReturnValueOnce(pin.promise);
            vi.mocked(listConversations).mockResolvedValueOnce([sampleConversation]).mockResolvedValueOnce([other]);
            await show("char-1");
            await act(async () => container.querySelector<HTMLButtonElement>('button[title="chat.history.pin"]')!.click());
            expect(updateConversationState).toHaveBeenCalledOnce();
            await show("char-2");
            await act(async () => pin.resolve());
            expect(listConversations).toHaveBeenCalledTimes(2);
            expect(container.textContent).toContain(other.title);
        });

        it("keeps the latest list when two refreshes finish in reverse order", async () => {
            const old = deferred<Conversation[]>();
            const current = { ...sampleConversation, title: "Latest title" };
            vi.mocked(listConversations).mockResolvedValueOnce([sampleConversation])
                .mockReturnValueOnce(old.promise).mockResolvedValueOnce([current]);
            await show("char-1");
            const pin = container.querySelector<HTMLButtonElement>('button[title="chat.history.pin"]')!;
            await act(async () => pin.click());
            await act(async () => pin.click());
            expect(container.textContent).toContain(current.title);
            await act(async () => old.resolve([sampleConversation]));
            expect(container.textContent).toContain(current.title);
        });

        it("does not close a reopened drawer when its previous selection finishes", async () => {
            const selected = deferred<undefined>();
            vi.mocked(listConversations).mockResolvedValue([sampleConversation]);
            const onClose = vi.fn();
            const select = vi.fn(() => selected.promise);
            await renderSidebar(onClose, null, select);
            await act(async () => container.querySelector<HTMLElement>(".group")!.click());
            expect(select).toHaveBeenCalledWith(sampleConversation.id);
            await show("char-1", false);
            await renderSidebar(onClose);
            await act(async () => selected.resolve(undefined));
            expect(onClose).not.toHaveBeenCalled();
        });
    });

    describe("delete confirmation logic", () => {
        beforeEach(() => {
            vi.mocked(listConversations).mockResolvedValue([sampleConversation]);
        });

        it("does NOT immediately delete conversation when trash icon is clicked; opens confirmation modal", async () => {
            await renderSidebar();

            const deleteBtn = container.querySelector('button[title="chat.history.delete"]');
            expect(deleteBtn).not.toBeNull();

            await act(async () => {
                deleteBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
            });

            // deleteConversation should NOT have been called yet!
            expect(deleteConversation).not.toHaveBeenCalled();

            // The confirmation modal must be open
            expect(container.textContent).toContain("chat.history.confirmDelete");
            expect(container.textContent).toContain("Test Conversation Title");
        });

        it("cancels deletion when clicking the cancel button in the confirmation modal", async () => {
            await renderSidebar();

            const deleteBtn = container.querySelector('button[title="chat.history.delete"]');
            await act(async () => {
                deleteBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
            });

            expect(container.textContent).toContain("chat.history.confirmDelete");

            // Find cancel button in the modal
            const cancelBtn = Array.from(container.querySelectorAll("button")).find(
                b => b.textContent?.includes("chat.actions.cancel")
            );
            expect(cancelBtn).toBeDefined();

            await act(async () => {
                cancelBtn?.click();
                await new Promise(resolve => setTimeout(resolve, 0));
            });

            // Modal should be closed
            expect(container.textContent).not.toContain("chat.history.confirmDelete");
            expect(deleteConversation).not.toHaveBeenCalled();
        });

        it("cancels deletion on Escape key without closing the sidebar", async () => {
            const onClose = vi.fn();
            await renderSidebar(onClose);

            const deleteBtn = container.querySelector('button[title="chat.history.delete"]');
            await act(async () => {
                deleteBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
            });

            expect(container.textContent).toContain("chat.history.confirmDelete");

            await act(async () => {
                window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
            });

            // Modal closed, but sidebar remains open!
            expect(container.textContent).not.toContain("chat.history.confirmDelete");
            expect(onClose).not.toHaveBeenCalled();
            expect(deleteConversation).not.toHaveBeenCalled();
        });

        it("does not submit a second delete while the first is pending, and offers a retry after failure", async () => {
            const deleting = deferred<void>();
            vi.mocked(listConversations).mockResolvedValueOnce([sampleConversation]);
            vi.mocked(deleteConversation).mockReturnValueOnce(deleting.promise);
            await renderSidebar();
            await act(async () => container.querySelector<HTMLButtonElement>('button[title="chat.history.delete"]')!.click());
            const modal = container.querySelector('[data-testid="conversation-delete-confirm-modal"]')!;
            const confirm = [...modal.querySelectorAll("button")].find(button => button.textContent === "chat.history.delete")!;
            await act(async () => { confirm.click(); confirm.click(); });
            expect(deleteConversation).toHaveBeenCalledOnce();
            expect(confirm.disabled).toBe(true);
            await act(async () => deleting.reject(new Error("write failed")));
            expect(modal.querySelector('[role="alert"]')?.textContent).toBe("chat.history.delete_failed");
            expect(confirm.disabled).toBe(false);
            vi.mocked(listConversations).mockResolvedValueOnce([]);
            await act(async () => confirm.click());
            expect(deleteConversation).toHaveBeenCalledTimes(2);
            expect(container.querySelector('[data-testid="conversation-delete-confirm-modal"]')).toBeNull();
            expect(container.textContent).not.toContain(sampleConversation.title);
        });

        it("submits confirmed deletion and lets the application restore authoritative selection", async () => {
            const onSelectConversation = vi.fn(async () => undefined);
            await renderSidebar(vi.fn(), "conv-1", onSelectConversation);

            const deleteBtn = container.querySelector('button[title="chat.history.delete"]');
            await act(async () => {
                deleteBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
            });

            // Find confirm delete button in modal
            const confirmBtn = Array.from(container.querySelectorAll("button")).find(
                b => b.textContent?.trim() === "chat.history.delete"
            );
            expect(confirmBtn).toBeDefined();

            await act(async () => {
                confirmBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
                await new Promise(resolve => setTimeout(resolve, 0));
            });

            expect(deleteConversation).toHaveBeenCalledWith("conv-1");
            expect(onSelectConversation).not.toHaveBeenCalled();
            expect(listConversations).toHaveBeenCalledTimes(2); // Initial + refresh
        });
    });

    describe("new chat creation", () => {
        it("awaits onStartEmptyConversation and closes sidebar on success", async () => {
            const onClose = vi.fn();
            const onStartEmptyConversation = vi.fn(async () => true);

            await act(async () => {
                root.render(
                    createElement(ConversationSidebar, {
                        open: true,
                        onClose,
                        characterId: "char-1",
                        activeConversationId: null,
                        onStartEmptyConversation,
                        onSelectConversation: vi.fn(),
                    })
                );
            });

            const newChatBtn = Array.from(container.querySelectorAll("button")).find(
                b => b.textContent?.includes("chat.history.newChat")
            );
            expect(newChatBtn).toBeDefined();

            await act(async () => {
                newChatBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
                await new Promise(resolve => setTimeout(resolve, 0));
            });

            expect(onStartEmptyConversation).toHaveBeenCalledTimes(1);
            expect(onClose).toHaveBeenCalledTimes(1);
        });

        it("does NOT call onClose if onStartEmptyConversation returns false", async () => {
            const onClose = vi.fn();
            const onStartEmptyConversation = vi.fn(async () => false);

            await act(async () => {
                root.render(
                    createElement(ConversationSidebar, {
                        open: true,
                        onClose,
                        characterId: "char-1",
                        activeConversationId: null,
                        onStartEmptyConversation,
                        onSelectConversation: vi.fn(),
                    })
                );
            });

            const newChatBtn = Array.from(container.querySelectorAll("button")).find(
                b => b.textContent?.includes("chat.history.newChat")
            );
            expect(newChatBtn).toBeDefined();

            await act(async () => {
                newChatBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
                await new Promise(resolve => setTimeout(resolve, 0));
            });

            expect(onStartEmptyConversation).toHaveBeenCalledTimes(1);
            expect(onClose).not.toHaveBeenCalled();
        });

        it("disables new chat button when isSwitchingConversation is true", async () => {
            const onStartEmptyConversation = vi.fn();

            await act(async () => {
                root.render(
                    createElement(ConversationSidebar, {
                        open: true,
                        onClose: vi.fn(),
                        characterId: "char-1",
                        activeConversationId: null,
                        isSwitchingConversation: true,
                        onStartEmptyConversation,
                        onSelectConversation: vi.fn(),
                    })
                );
            });

            const newChatBtn = Array.from(container.querySelectorAll("button")).find(
                b => b.getAttribute("title") === "chat.history.creating"
            );
            expect(newChatBtn).toBeDefined();
            expect(newChatBtn?.hasAttribute("disabled")).toBe(true);

            await act(async () => {
                newChatBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
            });

            expect(onStartEmptyConversation).not.toHaveBeenCalled();
        });
    });
});
