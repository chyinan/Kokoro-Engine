// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { Select } from "./select";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("dismisses the focused select without letting a previous menu steal Escape", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const onChange = vi.fn();
    try {
        await act(async () => root.render(<>
            <Select value="a" options={[{ value: "a", label: "First" }]} onChange={onChange} />
            <Select value="b" options={[{ value: "b", label: "Second" }]} onChange={onChange} searchable />
        </>));
        const [first, second] = host.querySelectorAll("button");
        await act(async () => {
            first.focus();
            first.click();
        });
        // Tab between triggers, then keyboard activation: no outside mousedown.
        await act(async () => second.focus());
        await act(async () => second.click());
        const search = document.querySelector<HTMLInputElement>("#select-portal-root input")!;
        await act(async () => {
            search.focus();
            search.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        });
        expect(document.activeElement).toBe(second);
        expect(document.getElementById("select-portal-root")).toBeNull();
        expect(onChange).not.toHaveBeenCalled();
    } finally {
        await act(async () => root.unmount());
        host.remove();
    }
});
