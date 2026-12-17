import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { BUILTIN_LIVE2D_MODEL_PATH } from "../live2d/live2d-model-url";
import { live2dUrl } from "@/lib/utils";
import type { Live2DViewerProps } from "../live2d/Live2DViewer";

const renderModel = vi.fn<(props: Live2DViewerProps) => void>();
vi.mock("../live2d/Live2DViewerLoader", () => ({
  default: (props: Live2DViewerProps) => {
    renderModel(props);
    return null;
  },
}));

async function loadStage(channel: "community" | "steam") {
  vi.resetModules();
  vi.stubGlobal("window", {
    __KOKORO_DISTRIBUTION__: { channel, allowCustomLive2d: channel === "community" },
  });
  return import("./AvatarStage");
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it("keeps the legacy Mod slot and the typed stage equivalent for community layouts", async () => {
  const { AvatarStage, Live2DStage } = await loadStage("community");
  const view = { maxFps: 30, gazeTracking: false, onModelLoaded: vi.fn(), scaleMultiplier: 1.2 };
  const custom = { modelPath: "/models/a", modelSource: "package" as const, modelUrl: "asset://localhost/a" };
  renderToStaticMarkup(<Live2DStage {...custom} {...view} />);
  renderToStaticMarkup(<AvatarStage {...view} model={{
    kind: "live2d", path: custom.modelPath, url: custom.modelUrl, source: custom.modelSource,
  }} />);
  expect(renderModel).toHaveBeenNthCalledWith(1, { ...view, ...custom });
  expect(renderModel).toHaveBeenNthCalledWith(2, { ...view, ...custom });
  renderToStaticMarkup(<AvatarStage />);
  expect(renderModel).toHaveBeenLastCalledWith({
    modelPath: BUILTIN_LIVE2D_MODEL_PATH, modelUrl: live2dUrl(BUILTIN_LIVE2D_MODEL_PATH), modelSource: "builtin",
  });
});

it("pins Steam to the bundled model for both slot formats, including stale built-in URLs", async () => {
  const { AvatarStage, Live2DStage } = await loadStage("steam");
  renderToStaticMarkup(<Live2DStage modelUrl="asset://localhost/other" modelPath="/other" modelSource="package" />);
  renderToStaticMarkup(<AvatarStage model={{ kind: "live2d", url: "live2d://localhost/user", source: "user" }} />);
  renderToStaticMarkup(<AvatarStage model={{
    kind: "live2d", path: BUILTIN_LIVE2D_MODEL_PATH, url: "asset://localhost/other", source: "builtin",
  }} />);
  const builtin = {
    modelPath: BUILTIN_LIVE2D_MODEL_PATH, modelSource: "builtin", modelUrl: live2dUrl(BUILTIN_LIVE2D_MODEL_PATH),
  };
  expect(renderModel.mock.calls).toEqual([[builtin], [builtin], [builtin]]);
});
