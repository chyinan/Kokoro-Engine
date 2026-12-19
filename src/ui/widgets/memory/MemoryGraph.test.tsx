// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { MemoryRecord } from "../../../lib/kokoro-bridge";
import { MemoryGraph } from "./MemoryGraph";

it("animates and settles the original layout, highlighting only direct links until the pointer leaves", () => {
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
    const edges: string[] = [];
    const shapes = new Map<string, { x: number; y: number; font: string; color: string }>();
    const context = {
        clearRect() { draws++; edges.length = 0; }, beginPath() {}, moveTo() {}, lineTo() {},
        strokeStyle: "", stroke() { edges.push(this.strokeStyle); }, fillStyle: "", fill() {},
        x: 0, y: 0, arc(x: number, y: number) { this.x = x; this.y = y; },
        font: "", fillText(word: string) {
            shapes.set(word, { x: this.x, y: this.y, font: this.font, color: this.fillStyle });
        },
    };
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context as unknown as CanvasRenderingContext2D);
    const container = document.createElement("div");
    const root = createRoot(container);
    const memories = [
        "moonlight starlight", "moonlight starlight", "starlight notebook",
        "starlight notebook", "courtyard maple", "courtyard maple",
    ].map((content, id) => ({ id, content } as MemoryRecord));
    const select = vi.fn();
    try {
        act(() => root.render(<MemoryGraph memories={memories} onSelectKeyword={select} />));
        const initial = shapes.get("moonlight");
        act(() => advance(8));
        expect(shapes.get("moonlight")).not.toEqual(initial);
        act(() => advance(600));
        expect(edges).toEqual(Array(3).fill("rgba(100, 116, 139, 0.2)"));
        const settledDraws = draws;
        act(() => advance(60));
        expect(draws).toBe(settledDraws);
        expect(frames.size).toBe(0);
        const canvas = container.querySelector("canvas")!;
        const firstNode = shapes.get("moonlight")!;
        act(() => {
            canvas.dispatchEvent(new MouseEvent("mousemove", {
                bubbles: true, clientX: firstNode.x, clientY: firstNode.y,
            }));
        });
        expect(shapes.get("moonlight")?.font).toContain("bold");
        expect(shapes.get("starlight")?.color).toBe("#e2eeff");
        expect(shapes.get("notebook")?.color).toBe("#cbd5e1"); // two hops away
        expect(shapes.get("courtyard")?.color).toBe("#cbd5e1"); // unrelated
        expect(edges.filter(style => style === "rgba(96, 165, 250, 0.72)")).toHaveLength(1);
        act(() => canvas.click());
        expect(select).toHaveBeenCalledExactlyOnceWith("moonlight");
        act(() => canvas.dispatchEvent(new MouseEvent("mouseout", { bubbles: true })));
        expect(shapes.get("moonlight")).toEqual(firstNode);
        expect(shapes.get("starlight")?.color).toBe("#cbd5e1");
        expect(edges).toEqual(Array(3).fill("rgba(100, 116, 139, 0.2)"));
        expect(frames.size).toBe(0);
        act(() => resize([{ contentRect: { width: 720, height: 480 } } as ResizeObserverEntry], {} as ResizeObserver));
        expect(frames.size).toBe(1);
        act(() => advance(600));
        expect(frames.size).toBe(0);
        act(() => root.render(<MemoryGraph memories={memories.slice(0, 1)} />));
        expect(frames.size).toBe(1);
        expect(edges).toHaveLength(0);
    } finally {
        act(() => root.unmount());
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    }
    expect(frames.size).toBe(0);
});
