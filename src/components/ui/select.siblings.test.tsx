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
        expect(document.querySelector('#select-portal-root [role="listbox"]')?.classList.contains("scrollable")).toBe(true);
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

it("reverses a closing menu in place and unmounts after the final exit", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const animate = vi.fn(() => ({ cancel: vi.fn(), onfinish: null as (() => void) | null }));
    const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "animate");
    Object.defineProperty(HTMLElement.prototype, "animate", { configurable: true, value: animate });
    try {
        await act(async () => root.render(
            <Select value="a" options={[{ value: "a", label: "First" }]} onChange={vi.fn()} />
        ));
        const toggle = () => act(async () => host.querySelector("button")!.click());
        await toggle();
        const menu = document.getElementById("select-portal-root")!;
        await toggle();
        expect(menu.hasAttribute("inert")).toBe(true);
        const closing = animate.mock.results[1].value;
        expect(animate).toHaveBeenLastCalledWith(
            [expect.anything(), expect.objectContaining({ opacity: "0" })],
            expect.objectContaining({ fill: "both", easing: "ease-out" }),
        );
        await toggle();
        expect(document.getElementById("select-portal-root")).toBe(menu);
        expect(closing.cancel).toHaveBeenCalled();
        await act(async () => closing.onfinish!());
        expect(menu.isConnected).toBe(true);
        await toggle();
        await act(async () => animate.mock.results[3].value.onfinish!());
        expect(menu.isConnected).toBe(false);
    } finally {
        await act(async () => root.unmount());
        host.remove();
        if (original) Object.defineProperty(HTMLElement.prototype, "animate", original);
        else Reflect.deleteProperty(HTMLElement.prototype, "animate");
    }
});
