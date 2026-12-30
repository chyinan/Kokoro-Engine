// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { LayoutRenderer } from "./LayoutRenderer";

vi.mock("../theme/ThemeContext", () => ({ useTheme: () => ({}) }));
vi.mock("../mods/IframeSandbox", () => ({ IframeSandbox: () => null }));
vi.mock("../registry/ComponentRegistry", () => ({
    registry: {
        subscribe: () => () => {},
        isModComponent: () => false,
        get: (name: string) => name === "ChatPanel" ? "input" : "canvas",
    },
}));

it.each(["Live2DStage", "AvatarStage"])("recovers %s and background together without dropping a draft", async component => {
    vi.useFakeTimers();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    const root = createRoot(host);
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    try {
        await act(async () => root.render(<LayoutRenderer backgroundLayer={<img alt="background" />}
            config={{ root: { id: "home", type: "layer", children: [
                { id: "avatar", type: "component", component },
                { id: "chat", type: "component", component: "ChatPanel" },
            ] } }} />));
        const canvas = host.querySelector("canvas");
        const background = host.querySelector("img");
        host.querySelector("input")!.value = "draft";
        await act(async () => {
            window.dispatchEvent(new Event("kokoro:gpu-reset"));
            await vi.advanceTimersByTimeAsync(2000);
        });
        expect(host.querySelector("canvas")).toBe(canvas);
        hidden.mockReturnValue(false);
        await act(async () => {
            document.dispatchEvent(new Event("visibilitychange"));
            window.dispatchEvent(new Event("focus"));
            await vi.advanceTimersByTimeAsync(600);
        });
        const recovered = host.querySelector("canvas");
        expect(recovered).toBeTruthy();
        expect(recovered).not.toBe(canvas);
        expect(host.querySelector("img")).not.toBe(background);
        expect(host.querySelector("input")?.value).toBe("draft");
        await act(async () => {
            window.dispatchEvent(new Event("focus"));
            await vi.advanceTimersByTimeAsync(1000);
        });
        expect(host.querySelector("canvas")).toBe(recovered);
    } finally {
        act(() => root.unmount());
        hidden.mockRestore();
        vi.unstubAllGlobals();
        vi.useRealTimers();
    }
});
