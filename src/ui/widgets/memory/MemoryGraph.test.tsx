// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { MemoryRecord } from "../../../lib/kokoro-bridge";
import { MemoryGraph } from "./MemoryGraph";

it("stops rendering when settled, redraws hover, and restarts layout for new data or size", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const frames = new Map<number, FrameRequestCallback>();
    let frameId = 0;
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
        frames.set(++frameId, callback);
        return frameId;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
    const advance = (count: number) => {
        for (let i = 0; i < count; i++) {
            const batch = [...frames.values()];
            frames.clear();
            batch.forEach(callback => callback(i * 16));
        }
    };
    let resize!: ResizeObserverCallback;
    vi.stubGlobal("ResizeObserver", class {
        constructor(callback: ResizeObserverCallback) { resize = callback; }
        observe() {}
        disconnect() {}
    });
    let draws = 0;
    let edges = 0;
    let firstNode = { x: 0, y: 0, font: "" };
    const context = {
        clearRect() { draws++; edges = 0; }, beginPath() {}, moveTo() {}, lineTo() {},
        stroke() { edges++; }, fillStyle: "", fill() {},
        x: 0, y: 0, arc(x: number, y: number) { this.x = x; this.y = y; },
        font: "", fillText(word: string) {
            if (word === "moonlight") firstNode = { x: this.x, y: this.y, font: this.font };
        },
    };
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context as unknown as CanvasRenderingContext2D);
    const container = document.createElement("div");
    const root = createRoot(container);
    const memories = [1, 2].map(id => ({ id, content: "moonlight starlight" } as MemoryRecord));
    const select = vi.fn();
    try {
        act(() => root.render(<MemoryGraph memories={memories} onSelectKeyword={select} />));
        act(() => advance(600));
        expect(edges).toBe(1);
        const settledDraws = draws;
        act(() => advance(60));
        expect(draws).toBe(settledDraws);
        expect(frames.size).toBe(0);
        const canvas = container.querySelector("canvas")!;
        act(() => {
            canvas.dispatchEvent(new MouseEvent("mousemove", {
                bubbles: true, clientX: firstNode.x, clientY: firstNode.y,
            }));
        });
        expect(firstNode.font).toContain("bold");
        act(() => canvas.click());
        expect(select).toHaveBeenCalledExactlyOnceWith("moonlight");
        expect(frames.size).toBe(0);
        act(() => resize([{ contentRect: { width: 720, height: 480 } } as ResizeObserverEntry], {} as ResizeObserver));
        expect(frames.size).toBe(1);
        act(() => advance(600));
        expect(frames.size).toBe(0);
        act(() => root.render(<MemoryGraph memories={memories.slice(0, 1)} />));
        expect(frames.size).toBe(1);
        expect(edges).toBe(0);
    } finally {
        act(() => root.unmount());
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    }
    expect(frames.size).toBe(0);
});
