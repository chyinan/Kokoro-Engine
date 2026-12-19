// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { MemoryRecord } from "../../../lib/kokoro-bridge";
import { MemoryGraph } from "./MemoryGraph";

function mountGraph() {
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
    const edgeColors: string[] = [];
    const labelColors = new Map<string, string>();
    const context = {
        clearRect() { draws++; edges = 0; edgeColors.length = 0; labelColors.clear(); },
        beginPath() {}, moveTo() {}, lineTo() {},
        strokeStyle: "", stroke() { edges++; edgeColors.push(this.strokeStyle); }, fillStyle: "", fill() {},
        x: 0, y: 0, arc(x: number, y: number) { this.x = x; this.y = y; },
        font: "", fillText(word: string) {
            labelColors.set(word, this.fillStyle);
            if (word === "moonlight") firstNode = { x: this.x, y: this.y, font: this.font };
        },
    };
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context as unknown as CanvasRenderingContext2D);
    const container = document.createElement("div");
    const root = createRoot(container);
    const select = vi.fn();
    const testRect = { x: 25, y: 40, width: 600, height: 400 };
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => new DOMRect(
        testRect.x, testRect.y, testRect.width, testRect.height,
    ));
    const changeSize = (width: number, height: number) => {
        Object.assign(testRect, { width, height });
        act(() => resize([{ contentRect: new DOMRect(0, 0, width, height) } as ResizeObserverEntry], {} as ResizeObserver));
    };
    const canvas = () => container.querySelector<HTMLCanvasElement>("canvas")!;
    const point = () => ({
        clientX: testRect.x + firstNode.x * testRect.width / canvas().width,
        clientY: testRect.y + firstNode.y * testRect.height / canvas().height,
    });
    const mouse = (type: string, coordinates = point()) => act(() => {
        canvas().dispatchEvent(new MouseEvent(type, { bubbles: true, ...coordinates }));
    });
    const render = (memories: MemoryRecord[]) =>
        act(() => root.render(createElement(MemoryGraph, { memories, onSelectKeyword: select })));
    const cleanup = () => act(() => root.unmount());
    return {
        frames, advance: (count: number) => act(() => advance(count)), render, changeSize,
        select, mouse, point, canvas, cleanup, edgeColors, labelColors,
        get draws() { return draws; }, get edges() { return edges; }, get firstNode() { return firstNode; },
    };
}

const memories = [1, 2].map(id => ({ id, content: "moonlight starlight" } as MemoryRecord));
let graph: ReturnType<typeof mountGraph> | undefined;
afterEach(() => {
    graph?.cleanup();
    graph = undefined;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

it("stops rendering when settled, redraws hover, and restarts layout for new data or size", () => {
    const g = graph = mountGraph();
    g.render(memories);
    g.advance(600);
    expect(g.edges).toBe(1);
    const settledDraws = g.draws;
    g.advance(60);
    expect(g.draws).toBe(settledDraws);
    expect(g.frames.size).toBe(0);
    g.mouse("mousemove");
    expect(g.firstNode.font).toContain("bold");
    g.mouse("click");
    expect(g.select).toHaveBeenCalledExactlyOnceWith("moonlight");
    expect(g.frames.size).toBe(0);
    g.changeSize(720, 480);
    expect(g.frames.size).toBe(1);
    g.advance(600);
    expect(g.frames.size).toBe(0);
    g.render(memories.slice(0, 1));
    expect(g.frames.size).toBe(1);
    expect(g.edges).toBe(0);
    g.cleanup();
    graph = undefined;
    expect(g.frames.size).toBe(0);
});

it("selects the node under the click after resizing and settling without a mousemove", () => {
    const g = graph = mountGraph();
    g.render(memories);
    g.advance(600);
    g.changeSize(720, 480);
    g.advance(600);
    expect(g.frames.size).toBe(0);
    g.mouse("click");
    expect(g.select).toHaveBeenCalledExactlyOnceWith("moonlight");
    expect(g.frames.size).toBe(0);
});

it("does not select an old hovered node after it moves away from a stationary pointer", () => {
    const g = graph = mountGraph();
    g.render([{ id: 1, content: "moonlight" } as MemoryRecord]);
    const oldPoint = g.point();
    g.mouse("mousemove", oldPoint);
    expect(g.firstNode.font).toContain("bold");
    g.advance(600);
    expect(g.frames.size).toBe(0);
    const newPoint = g.point();
    expect(Math.abs(newPoint.clientX - oldPoint.clientX)).toBeGreaterThan(20);
    expect(g.firstNode.font).not.toContain("bold");

    g.mouse("click", oldPoint);
    expect(g.select).not.toHaveBeenCalled();
    g.mouse("click", newPoint);
    expect(g.select).toHaveBeenCalledExactlyOnceWith("moonlight");
    expect(g.frames.size).toBe(0);
});

it("preserves the original motion and only brightens the direct neighbors during hover", () => {
    const g = graph = mountGraph();
    g.render([
        "moonlight starlight", "moonlight starlight", "starlight notebook",
        "starlight notebook", "courtyard maple", "courtyard maple",
    ].map((content, id) => ({ id, content } as MemoryRecord)));
    const initial = g.point();
    g.advance(8);
    expect(g.point()).not.toEqual(initial);
    g.advance(600);
    const normalEdges = [...g.edgeColors];
    expect(normalEdges).toEqual(Array(3).fill("rgba(100, 116, 139, 0.2)"));
    const settledDraws = g.draws;

    g.mouse("mousemove");
    expect(g.firstNode.font).toContain("bold");
    expect(g.labelColors.get("starlight")).toBe("#e2eeff");
    expect(g.labelColors.get("notebook")).toBe("#cbd5e1"); // two hops away
    expect(g.labelColors.get("courtyard")).toBe("#cbd5e1"); // unrelated
    expect(g.edgeColors).toEqual([...normalEdges, "rgba(96, 165, 250, 0.72)"]);
    g.mouse("mouseout");
    expect(g.firstNode.font).not.toContain("bold");
    expect(g.labelColors.get("starlight")).toBe("#cbd5e1");
    expect(g.edgeColors).toEqual(normalEdges);
    expect(g.draws).toBe(settledDraws + 2);
    expect(g.frames.size).toBe(0);
});

it("accounts for the displayed canvas being smaller than its minimum backing size", () => {
    const g = graph = mountGraph();
    g.render([{ id: 1, content: "moonlight" } as MemoryRecord]);
    g.changeSize(190, 270);
    g.advance(600);
    expect(g.canvas().width).toBe(320);
    expect(g.canvas().height).toBe(320);

    g.mouse("mousemove");
    expect(g.firstNode.font).toContain("bold");
    g.mouse("click");
    expect(g.select).toHaveBeenCalledExactlyOnceWith("moonlight");
    expect(g.frames.size).toBe(0);
});
