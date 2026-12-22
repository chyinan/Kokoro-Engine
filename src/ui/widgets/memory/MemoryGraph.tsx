import { extractKeywords, hasKana } from "./graph-keywords";
import { useRef, useEffect, useState, useMemo, type MouseEvent as ReactMouseEvent } from "react";
import type { MemoryRecord } from "../../../lib/kokoro-bridge";
import { stripStructuredMemoryPrefix } from "./memory-display-content";

interface MemoryGraphProps {
    memories: MemoryRecord[];
    onSelectKeyword?: (keyword: string) => void;
}

interface Node {
    id: string; // keyword
    count: number;
    x: number;
    y: number;
    vx: number;
    vy: number;
    radius: number;
}

interface Link {
    source: string;
    target: string;
    strength: number;
}

type Point = Pick<Node, "x" | "y">;

const MIN_CANVAS_WIDTH = 320;
const MIN_CANVAS_HEIGHT = 320;

function clamp(value: number, min: number, max: number): number {
    if (max < min) return min;
    return Math.max(min, Math.min(max, value));
}

function finiteOr(value: number, fallback: number): number {
    return Number.isFinite(value) ? value : fallback;
}

function normalizedVector(dx: number, dy: number, fallbackAngle: number) {
    const dist = Math.sqrt(dx * dx + dy * dy);
    if (!Number.isFinite(dist) || dist < 0.001) {
        return {
            nx: Math.cos(fallbackAngle),
            ny: Math.sin(fallbackAngle),
            dist: 0.001,
        };
    }
    return {
        nx: dx / dist,
        ny: dy / dist,
        dist,
    };
}

export function MemoryGraph({ memories, onSelectKeyword }: MemoryGraphProps) {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const containerRef = useRef<HTMLDivElement>(null);
    const pointerRef = useRef<Point | null>(null);
    const hitTestRef = useRef<((pointer: Point | null, keepHover: boolean) => string | null) | null>(null);
    const hoveredNodeIdRef = useRef<string | null>(null);
    const drawRef = useRef<(() => void) | null>(null);
    const [canvasSize, setCanvasSize] = useState({ width: 600, height: 400 });

    // 响应式 canvas 尺寸
    useEffect(() => {
        const container = containerRef.current;
        if (!container) return;

        const measure = () => {
            const rect = container.getBoundingClientRect();
            const width = Math.max(Math.floor(rect.width), MIN_CANVAS_WIDTH);
            const height = Math.max(Math.floor(rect.height), MIN_CANVAS_HEIGHT);
            setCanvasSize((prev) => (
                prev.width === width && prev.height === height
                    ? prev
                    : { width, height }
            ));
        };

        measure();
        const frameId = requestAnimationFrame(measure);

        const ro = new ResizeObserver(entries => {
            const { width, height } = entries[0].contentRect;
            const nextWidth = Math.max(Math.floor(width), MIN_CANVAS_WIDTH);
            const nextHeight = Math.max(Math.floor(height), MIN_CANVAS_HEIGHT);
            setCanvasSize((prev) => (
                prev.width === nextWidth && prev.height === nextHeight
                    ? prev
                    : { width: nextWidth, height: nextHeight }
            ));
        });
        ro.observe(container);
        return () => {
            cancelAnimationFrame(frameId);
            ro.disconnect();
        };
    }, []);

    const texts = useMemo(() => memories.map(mem => stripStructuredMemoryPrefix(mem.content)), [memories]);
    const needsJapanese = texts.some(hasKana);
    const [analysis, setAnalysis] = useState<{ texts: string[]; words: string[][] }>();
    const worker = useRef<Worker | null>(null);
    useEffect(() => {
        if (!needsJapanese || typeof Worker === "undefined") return;
        try {
            worker.current = new Worker(new URL("./graph-keywords.worker.ts", import.meta.url), { type: "module" });
        } catch { return; }
        return () => {
            worker.current?.terminate();
            worker.current = null;
        };
    }, [needsJapanese]);
    useEffect(() => {
        const current = worker.current;
        if (!current) return;
        const request = crypto.randomUUID();
        current.onmessage = ({ data }) => {
            if (data.request === request) setAnalysis({ texts, words: data.words });
        };
        current.postMessage({ request, texts });
        return () => { current.onmessage = null; };
    }, [texts]);

    const { nodes, links } = useMemo(() => {
        const counts = new Map<string, number>();
        const cooccurrences: Record<string, number> = {};
        const rows = analysis?.texts === texts ? analysis.words : texts.map(text => extractKeywords(text));
        const documents = rows.map(row => [...new Set(row)]);
        for (const words of documents) {
            for (const word of words) counts.set(word, (counts.get(word) ?? 0) + 1);
        }
        const topKeywords = [...counts].sort(([, a], [, b]) => b - a).slice(0, 50).map(([key]) => key);
        const topSet = new Set(topKeywords);
        // Bound pair generation to nodes that can actually reach the canvas.
        for (const words of documents) {
            const visible = words.filter(word => topSet.has(word)).sort();
            for (let i = 0; i < visible.length; i++) {
                for (let j = i + 1; j < visible.length; j++) {
                    const key = visible[i] + "|" + visible[j];
                    cooccurrences[key] = (cooccurrences[key] ?? 0) + 1;
                }
            }
        }

        const nodes: Node[] = topKeywords.map((k, index) => {
            const angle = (index / Math.max(topKeywords.length, 1)) * Math.PI * 2;
            const ring = 120 + (index % 5) * 12;
            return {
                id: k,
                count: counts.get(k)!,
                x: 300 + Math.cos(angle) * ring,
                y: 200 + Math.sin(angle) * ring,
                vx: 0,
                vy: 0,
                radius: Math.min(Math.max(counts.get(k)! * 3, 5), 25),
            };
        });

        const links: Link[] = [];
        Object.entries(cooccurrences).forEach(([key, count]) => {
            const [s, t] = key.split("|");
            if (topSet.has(s) && topSet.has(t) && count > 1) { // Only link if co-occur > 1
                links.push({ source: s, target: t, strength: count });
            }
        });

        return { nodes, links };
    }, [texts, analysis]);

    // Force simulation loop
    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas) return;
        const ctx = canvas.getContext("2d");
        if (!ctx) return;

        let animationId: number | undefined;
        const width = canvasSize.width;
        const height = canvasSize.height;
        const center = { x: width / 2, y: height / 2 };
        const simulationNodes = nodes.map((node, index) => {
            const angle = (index / Math.max(nodes.length, 1)) * Math.PI * 2;
            const ring = Math.min(width, height) * 0.24 + (index % 4) * 14;
            return {
                ...node,
                x: clamp(center.x + Math.cos(angle) * ring, node.radius, width - node.radius),
                y: clamp(center.y + Math.sin(angle) * ring, node.radius, height - node.radius - 16),
                vx: 0,
                vy: 0,
            };
        });

        const byId = new Map(simulationNodes.map(node => [node.id, node]));
        const neighbors = new Map<string, Set<string>>();
        for (const { source, target } of links) {
            if (!neighbors.has(source)) neighbors.set(source, new Set());
            if (!neighbors.has(target)) neighbors.set(target, new Set());
            neighbors.get(source)!.add(target);
            neighbors.get(target)!.add(source);
        }
        pointerRef.current = null;
        hoveredNodeIdRef.current = null;
        canvas.style.cursor = "default";
        const hitTest = (pointer: Point | null, keepHover: boolean) => {
            if (!pointer) return null;
            const distance = (node: Node) => (node.x - pointer.x) ** 2 + (node.y - pointer.y) ** 2;
            const previous = keepHover ? byId.get(hoveredNodeIdRef.current ?? "") : undefined;
            // Hold a small margin while nodes pass one another, then use the nearest actual node.
            if (previous && distance(previous) < (previous.radius + 7) ** 2) return previous.id;
            let closest: Node | undefined;
            let best = Infinity;
            for (const node of simulationNodes) {
                const squared = distance(node);
                if (squared < best && squared < (node.radius + 5) ** 2) {
                    closest = node;
                    best = squared;
                }
            }
            return closest?.id ?? null;
        };
        hitTestRef.current = hitTest;
        const draw = () => {
            // Render
            ctx.clearRect(0, 0, width, height);
            const hoveredNodeId = hoveredNodeIdRef.current;
            const related = hoveredNodeId ? neighbors.get(hoveredNodeId) : undefined;

            // Draw links
            ctx.strokeStyle = "rgba(100, 116, 139, 0.2)";
            ctx.lineWidth = 1;
            const drawLink = (link: Link) => {
                const s = byId.get(link.source);
                const t = byId.get(link.target);
                if (s && t) {
                    ctx.beginPath();
                    ctx.moveTo(s.x, s.y);
                    ctx.lineTo(t.x, t.y);
                    ctx.stroke();
                }
            };
            links.forEach(drawLink);
            if (related) {
                ctx.strokeStyle = "rgba(96, 165, 250, 0.72)";
                ctx.lineWidth = 1.5;
                links.forEach(link => {
                    if (link.source === hoveredNodeId || link.target === hoveredNodeId) drawLink(link);
                });
            }

            // Draw nodes
            simulationNodes.forEach(node => {
                const active = hoveredNodeId === node.id;
                const neighbor = related?.has(node.id);
                ctx.beginPath();
                ctx.arc(node.x, node.y, node.radius, 0, Math.PI * 2);
                ctx.fillStyle = active ? "#3b82f6" : neighbor ? "rgba(59, 130, 246, 0.87)" : "rgba(59, 130, 246, 0.6)";
                ctx.fill();

                // Text
                ctx.fillStyle = neighbor ? "#e2eeff" : "#cbd5e1";
                ctx.font = active ? "bold 12px Inter" : "10px Inter";
                ctx.textAlign = "center";
                ctx.fillText(node.id, node.x, node.y + node.radius + 12);
            });
        };
        drawRef.current = draw;

        let quietFrames = 0;
        const tick = () => {
            // Forces
            simulationNodes.forEach((node, nodeIndex) => {
                node.x = finiteOr(node.x, center.x);
                node.y = finiteOr(node.y, center.y);
                node.vx = finiteOr(node.vx, 0);
                node.vy = finiteOr(node.vy, 0);

                // 1. Center gravity
                node.vx += (center.x - node.x) * 0.005;
                node.vy += (center.y - node.y) * 0.005;

                // 2. Repulsion — 考虑节点半径，防止重叠
                simulationNodes.forEach((other, otherIndex) => {
                    if (node === other) return;
                    const dx = node.x - other.x;
                    const dy = node.y - other.y;
                    const { nx, ny, dist } = normalizedVector(
                        dx,
                        dy,
                        (nodeIndex - otherIndex || 1) * 1.618,
                    );
                    const minDist = node.radius + other.radius + 20;
                    if (dist < minDist) {
                        // 在最小距离内施加强排斥
                        const force = (minDist - dist) * 0.3;
                        node.vx += nx * force;
                        node.vy += ny * force;
                    } else {
                        // 远距离弱排斥
                        const force = 800 / (dist * dist);
                        node.vx += nx * force;
                        node.vy += ny * force;
                    }
                });
            });

            // 3. Link attraction
            links.forEach((link, linkIndex) => {
                const s = byId.get(link.source);
                const t = byId.get(link.target);
                if (!s || !t) return;

                const dx = t.x - s.x;
                const dy = t.y - s.y;
                const { nx, ny, dist } = normalizedVector(dx, dy, linkIndex + 1);
                const force = (dist - 150) * 0.008; // Rest length 150

                const fx = nx * force;
                const fy = ny * force;

                s.vx += fx;
                s.vy += fy;
                t.vx -= fx;
                t.vy -= fy;
            });

            // Apply velocity & damping
            let moving = false;
            simulationNodes.forEach((node, index) => {
                if (
                    !Number.isFinite(node.x)
                    || !Number.isFinite(node.y)
                    || !Number.isFinite(node.vx)
                    || !Number.isFinite(node.vy)
                ) {
                    const angle = (index / Math.max(simulationNodes.length, 1)) * Math.PI * 2;
                    node.x = center.x + Math.cos(angle) * Math.min(width, height) * 0.2;
                    node.y = center.y + Math.sin(angle) * Math.min(width, height) * 0.2;
                    node.vx = 0;
                    node.vy = 0;
                }

                const previousX = node.x;
                const previousY = node.y;
                node.vx *= 0.9;
                node.vy *= 0.9;
                node.x += node.vx;
                node.y += node.vy;

                // Bounds — 底部留出文字标签空间 (radius + 16)
                const labelPad = 16;
                node.x = Math.max(node.radius, Math.min(width - node.radius, node.x));
                node.y = Math.max(node.radius, Math.min(height - node.radius - labelPad, node.y));
                if (Math.abs(node.x - previousX) >= 0.02 || Math.abs(node.y - previousY) >= 0.02) {
                    moving = true;
                }
            });

            const hovered = hitTest(pointerRef.current, true);
            if (hovered !== hoveredNodeIdRef.current) {
                hoveredNodeIdRef.current = hovered;
                canvas.style.cursor = hovered ? "pointer" : "default";
            }
            draw();
            // Wait for sustained subpixel movement, not just a turning point.
            quietFrames = moving ? 0 : quietFrames + 1;
            if (simulationNodes.length && quietFrames < 12) {
                animationId = requestAnimationFrame(tick);
            }
        };

        tick();

        return () => {
            if (animationId !== undefined) cancelAnimationFrame(animationId);
            drawRef.current = null;
            hitTestRef.current = null;
        };
    }, [nodes, links, canvasSize]);

    // Interaction handlers
    const setHover = (id: string | null) => {
        if (hoveredNodeIdRef.current === id) return;
        hoveredNodeIdRef.current = id;
        if (canvasRef.current) canvasRef.current.style.cursor = id ? "pointer" : "default";
        drawRef.current?.();
    };

    const canvasPoint = (e: ReactMouseEvent<HTMLCanvasElement>): Point | null => {
        const canvas = e.currentTarget;
        const rect = canvas.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return null;
        // Simulation positions are in canvas pixels, not CSS display pixels.
        return {
            x: (e.clientX - rect.left) * canvas.width / rect.width,
            y: (e.clientY - rect.top) * canvas.height / rect.height,
        };
    };

    const handleMouseMove = (e: ReactMouseEvent<HTMLCanvasElement>) => {
        pointerRef.current = canvasPoint(e);
        setHover(hitTestRef.current?.(pointerRef.current, true) ?? null);
    };

    const handleClick = (e: ReactMouseEvent<HTMLCanvasElement>) => {
        // Clicks must not reuse an old hover or its margin while the nodes move.
        const id = hitTestRef.current?.(canvasPoint(e), false);
        if (id) onSelectKeyword?.(id);
    };

    return (
        <div ref={containerRef} className="w-full h-[400px] bg-slate-900/50 rounded-lg overflow-hidden border border-slate-800 relative">
            <canvas
                ref={canvasRef}
                width={canvasSize.width}
                height={canvasSize.height}
                className="w-full h-full"
                onMouseMove={handleMouseMove}
                onMouseLeave={() => { pointerRef.current = null; setHover(null); }}
                onClick={handleClick}
            />
            {nodes.length === 0 && (
                <div className="absolute inset-0 flex items-center justify-center text-slate-500 text-sm">
                    Not enough data for graph
                </div>
            )}
        </div>
    );
}
