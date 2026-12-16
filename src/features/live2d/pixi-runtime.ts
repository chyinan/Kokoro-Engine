import "@pixi/polyfill";
import { BatchRenderer, extensions } from "@pixi/core";
import { InteractionManager } from "@pixi/interaction";
import { TickerPlugin } from "@pixi/ticker";
import { skipHello } from "@pixi/utils";

// Cubism loads its own models and draws directly into Pixi's WebGL context.
// @pixi/app installs resize support. Register the remaining viewer plugins here.
extensions.add(InteractionManager, BatchRenderer, TickerPlugin);
skipHello();

export { Application } from "@pixi/app";
export type { InteractionEvent } from "@pixi/interaction";
export { Ticker } from "@pixi/ticker";
export { clearTextureCache } from "@pixi/utils";
