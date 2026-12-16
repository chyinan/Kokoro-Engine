// @vitest-environment jsdom
import { BatchRenderer, Renderer } from "@pixi/core";
import { InteractionManager } from "@pixi/interaction";
import { Point, Rectangle } from "@pixi/math";
import { expect, it, vi } from "vitest";
import { Application, Ticker } from "./pixi-runtime";

it("installs the viewer's renderer plugins, ticker and automatic resize", () => {
  // jsdom has no WebGL context. Keep the real Application and Pixi plugins.
  const renderer = {
    view: document.createElement("canvas"),
    resolution: 1,
    resize: vi.fn(),
    render: vi.fn(),
    destroy: vi.fn(),
  };
  const create = vi.spyOn(Renderer, "create").mockReturnValue(renderer as unknown as Renderer);
  const app = new Application({ resizeTo: window, autoStart: false });
  const pointer = new InteractionManager(app.renderer as Renderer, { useSystemTicker: false });
  try {
    expect(Renderer.__plugins.batch).toBe(BatchRenderer);
    expect(Renderer.__plugins.interaction).toBe(InteractionManager);
    expect(renderer.resize).toHaveBeenCalledWith(window.innerWidth, window.innerHeight);
    expect(app.ticker).toBeInstanceOf(Ticker);
    app.ticker.update(100);
    expect(renderer.render).toHaveBeenCalledWith(app.stage);
    app.stage.interactive = true;
    app.stage.hitArea = new Rectangle(0, 0, 100, 100);
    expect(pointer.hitTest(new Point(10, 10), app.stage)).toBe(app.stage);
    expect(pointer.hitTest(new Point(120, 120), app.stage)).toBeNull();
  } finally {
    pointer.destroy();
    app.destroy();
    create.mockRestore();
  }
});
