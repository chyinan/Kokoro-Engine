// @vitest-environment jsdom
import { act, useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AvatarStage, type AvatarViewProps } from "./AvatarStage";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Attempt = {
  modelId: string;
  onLoadError: (error: unknown) => void;
  onModelLoaded: AvatarViewProps["onModelLoaded"];
};
const native = vi.hoisted(() => ({
  listener: undefined as ((event: { payload: string }) => void) | undefined,
  release: vi.fn(),
  attempts: [] as Attempt[],
}));
const selected = "a".repeat(64);
const other = "b".repeat(64);
const builtin = "builtin-kokoro";

vi.mock("@/lib/distribution", () => ({ distribution: { allowCustomLive2d: true } }));
vi.mock("@/lib/utils", () => ({ live2dUrl: (path: string) => "live2d://test/" + path }));
vi.mock("@/lib/generated/ipc", () => ({
  DEFAULT_VRM_MODEL_ID: "builtin-kokoro",
  events: {
    vrmModelImported: {
      listen: async (handler: (event: { payload: string }) => void) => {
        native.listener = handler;
        return () => { native.release(); };
      },
    },
  },
}));
vi.mock("../live2d/Live2DViewerLoader", () => ({ default: () => <div data-live2d /> }));
vi.mock("../vrm/VrmViewer", () => ({
  default: function ControlledViewer(props: Attempt) {
    useLayoutEffect(() => {
      native.attempts.push(props);
    }, [props.modelId]);
    return <div data-vrm-model={props.modelId} />;
  },
}));

let host: HTMLDivElement;
let root: Root;
const onLoaded = vi.fn();
const bounds = { width: 120, height: 450 };

const render = (id = selected) => act(async () => {
  root.render(<AvatarStage model={{ kind: "vrm", id }} onModelLoaded={onLoaded} />);
});
const model = () => host.querySelector("[data-vrm-model]")?.getAttribute("data-vrm-model");
const status = () => host.querySelector('[role="status"]');
const notify = (id: string) => native.listener?.({ payload: id });

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  native.listener = undefined;
  native.attempts.length = 0;
  native.release.mockClear();
  onLoaded.mockClear();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

it("reloads a restored selected VRM even while its earlier missing read is still pending", async () => {
  await render();
  expect(model()).toBe(selected);
  const old = native.attempts[0];
  await act(async () => {
    notify(selected);
    old.onLoadError(new Error("Old read: missing file"));
    old.onModelLoaded?.(bounds);
  });
  expect(model()).toBe(selected);
  expect(native.attempts.map(attempt => attempt.modelId)).toEqual([selected, selected]);
  expect(status()).toBeNull();
  expect(onLoaded).not.toHaveBeenCalled();
  await act(async () => native.attempts[1].onModelLoaded?.(bounds));
  expect(onLoaded).toHaveBeenCalledExactlyOnceWith(bounds);
});

it("keeps a healthy model mounted on an identical reimport", async () => {
  await render();
  await act(async () => native.attempts[0].onModelLoaded?.(bounds));
  await act(async () => {
    notify(selected);
    notify(other);
  });
  expect(model()).toBe(selected);
  expect(native.attempts).toHaveLength(1);
  expect(onLoaded).toHaveBeenCalledExactlyOnceWith(bounds);
});

it("retains the fallback and retries only for the selected restored model", async () => {
  await render();
  await act(async () => native.attempts[0].onLoadError(new Error("Missing model")));
  expect(model()).toBe(builtin);
  expect(status()).not.toBeNull();
  await act(async () => notify(other));
  expect(model()).toBe(builtin);
  await act(async () => native.attempts[1].onLoadError(new Error("Built-in temporarily unavailable")));
  expect(host.querySelector("[data-live2d]")).not.toBeNull();
  await act(async () => notify(selected));
  expect(model()).toBe(selected);
  expect(status()).toBeNull();
});

it("does not apply an old import notification after switching the character's model", async () => {
  await render();
  const prior = native.listener;
  await render(other);
  expect(native.release).toHaveBeenCalledOnce();
  await act(async () => {
    prior?.({ payload: selected });
    notify(selected);
  });
  expect(model()).toBe(other);
  expect(native.attempts.map(attempt => attempt.modelId)).toEqual([selected, other]);
});
