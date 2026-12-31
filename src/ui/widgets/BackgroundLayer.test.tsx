// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import BackgroundLayer from "./BackgroundLayer";

let host: HTMLElement;
let root: Root;
const onLightSample = vi.fn();
const drawImage = vi.fn();
const getImageData = vi.fn();

beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    vi.spyOn(HTMLCanvasElement.prototype, "getContext")
        .mockReturnValue({ drawImage, getImageData } as unknown as CanvasRenderingContext2D);
    getImageData.mockReturnValue({ data: new Uint8ClampedArray([
        255, 0, 0, 200, 0, 0, 255, 100, 0, 255, 0, 0,
    ]) });
});

afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
});

function render(imageUrl: string | null, enabled = true) {
    act(() => root.render(
        <BackgroundLayer imageUrl={imageUrl} blur={false} blurAmount={0}
            onLightSample={enabled ? onLightSample : undefined} />,
    ));
}

it("reuses the loaded image when switching from Live2D and weights pixels by opacity", () => {
    render("sky.png", false);
    const image = host.querySelector("img")!;
    image.dispatchEvent(new Event("load"));
    expect(HTMLCanvasElement.prototype.getContext).not.toHaveBeenCalled();
    Object.defineProperties(image, { complete: { value: true }, naturalWidth: { value: 3000 } });
    render("sky.png");
    render("sky.png");
    expect(host.querySelector("img")).toBe(image);
    expect(drawImage).toHaveBeenCalledExactlyOnceWith(image, 0, 0, 8, 8);
    expect(onLightSample).toHaveBeenCalledExactlyOnceWith({ red: 2 / 3, green: 0, blue: 1 / 3 });
});

it("ignores late loads and errors from a fading image and clears the sample with the background", () => {
    render("first.png");
    const first = host.querySelector("img")!;
    render("second.png");
    const current = host.querySelector('img[src="second.png"]')!;
    current.dispatchEvent(new Event("load"));
    first.dispatchEvent(new Event("load"));
    first.dispatchEvent(new Event("error"));
    expect(drawImage).toHaveBeenCalledExactlyOnceWith(current, 0, 0, 8, 8);
    expect(onLightSample).toHaveBeenCalledOnce();
    render(null);
    expect(onLightSample).toHaveBeenLastCalledWith(null);
});

it("only requests cross-origin sampling for Tauri's own asset hosts", () => {
    for (const [src, mode] of [
        ["http://asset.localhost/scene.png", "anonymous"],
        ["asset://localhost/room.png", "anonymous"],
        ["https://external.example/scene.png", null],
    ] as const) {
        render(src);
        expect(host.querySelector(`img[src="${src}"]`)?.getAttribute("crossorigin")).toBe(mode);
    }
});

it("resets the lighting on a blocked pixel read, a transparent image or a load error", () => {
    getImageData.mockImplementationOnce(() => { throw new DOMException("Blocked", "SecurityError"); });
    getImageData.mockReturnValueOnce({ data: new Uint8ClampedArray(4) });
    for (const src of ["remote.png", "transparent.png", "missing.png"]) {
        render(src);
        const image = host.querySelector(`img[src="${src}"]`)!;
        image.dispatchEvent(new Event(src === "missing.png" ? "error" : "load"));
    }
    expect(onLightSample.mock.calls).toEqual([[null], [null], [null]]);
});

it("replaces a failed scene with the bundled default even without a lighting consumer", () => {
    render("missing-package-room.png", false);
    const failed = host.querySelector<HTMLImageElement>('img[src="missing-package-room.png"]')!;
    act(() => failed.dispatchEvent(new Event("error", { bubbles: true })));
    const fallback = host.querySelector<HTMLImageElement>('img[src="/backgrounds/default-cozy-room.png"]')!;
    expect(fallback).not.toBeNull();
    // If the fallback itself is unavailable, do not repeatedly retry it.
    act(() => fallback.dispatchEvent(new Event("error", { bubbles: true })));
    expect(host.querySelector('img[src="/backgrounds/default-cozy-room.png"]')).toBeNull();
    render("valid-new-room.png", false);
    expect(host.querySelector('img[src="valid-new-room.png"]')).not.toBeNull();
});
