// @vitest-environment jsdom
// pattern: Imperative Shell

import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { deferred } from "@/lib/chat/__tests__/harness";
import { save as pickExportPath } from "@tauri-apps/plugin-dialog";
import * as bridge from "@/lib/kokoro-bridge";
import ModelTab from "./ModelTab";

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({
    t: (key: string, args?: { name?: string; error?: string }) => args?.name
        ? [key, args.name, args.error].filter(Boolean).join(":") : key,
}) }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const a = "Anna/Anna.model3.json";
const b = "Beta/Beta.model3.json";

function profile(path: string, hidden = false): bridge.Live2dModelProfile {
  return {
    version: 3, model_path: path, available_expressions: [], available_motion_groups: { Tap: 2 },
    available_hit_areas: ["Body"], semantic_cue_map: {},
    cue_map: { [path === a ? "alpha" : "beta"]: { expression: null, motion_group: "Tap", exclude_from_prompt: hidden } },
  };
}

function Harness() {
  const [path, setPath] = useState<string | null>(a);
  return <ModelTab displayMode="full" onDisplayModeChange={vi.fn()} customModelPath={path}
    onCustomModelPathChange={setPath} renderFps={60} onRenderFpsChange={vi.fn()} />;
}

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  vi.spyOn(bridge, "listLive2dModels").mockResolvedValue([{ path: a, name: "Anna" }, { path: b, name: "Beta" }]);
  vi.spyOn(bridge, "getLive2dModelProfile").mockImplementation(async path => profile(path));
  vi.spyOn(bridge, "saveLive2dModelProfile").mockImplementation(async value => value);
  vi.mocked(pickExportPath).mockReset().mockResolvedValue(null);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

const render = () => act(async () => root.render(<Harness />));
const cue = () => container.querySelector<HTMLInputElement>('input[placeholder="settings.model.mapping.placeholders.cue_name"]');
const click = (label: string) => act(async () => {
  const target = Array.from(container.querySelectorAll("button")).find(button => button.textContent?.startsWith(label));
  expect(target?.disabled).toBe(false);
  target!.click();
});
const exportLabel = "settings.model.export.button";

it("does not reopen the export picker until the pending one is cancelled", async () => {
  const choice = deferred<string | null>();
  vi.mocked(pickExportPath).mockReturnValueOnce(choice.promise);
  const write = vi.spyOn(bridge, "exportLive2dModel").mockResolvedValue("unused.zip");
  await render();
  const button = Array.from(container.querySelectorAll("button"))
    .find(element => element.textContent?.startsWith(exportLabel))!;
  await act(async () => { button.click(); button.click(); });
  expect(pickExportPath).toHaveBeenCalledOnce();
  expect(button.disabled).toBe(true);

  await act(async () => choice.resolve(null));
  expect(button.disabled).toBe(false);
  expect(container.querySelector('[role="alert"], [role="status"]')).toBeNull();
  expect(write).not.toHaveBeenCalled();
});

it("reports a destination picker failure without writing an archive", async () => {
  vi.mocked(pickExportPath).mockRejectedValueOnce(new Error("Destination unavailable"));
  const write = vi.spyOn(bridge, "exportLive2dModel").mockResolvedValue("unused.zip");
  await render();
  await click(exportLabel);
  expect(container.querySelector('[role="alert"]')?.textContent)
    .toBe("settings.model.export.error:Anna:Destination unavailable");
  expect(write).not.toHaveBeenCalled();
});

it("reports the original model's failed export and confirms a real retry only after it completes", async () => {
  const failed = deferred<string>();
  const next = deferred<string>();
  vi.mocked(pickExportPath).mockResolvedValueOnce("anna.zip").mockResolvedValueOnce("beta.zip");
  const write = vi.spyOn(bridge, "exportLive2dModel")
    .mockReturnValueOnce(failed.promise).mockReturnValueOnce(next.promise);
  await render();
  await click(exportLabel);
  expect(write).toHaveBeenNthCalledWith(1, a, "anna.zip");
  expect(container.querySelector('[role="status"]')).toBeNull();
  await click("Beta");
  await act(async () => failed.reject(new Error("Disk full")));
  expect(container.querySelector('[role="alert"]')?.textContent)
    .toBe("settings.model.export.error:Anna:Disk full");

  await click(exportLabel);
  expect(write).toHaveBeenNthCalledWith(2, b, "beta.zip");
  expect(container.querySelector('[role="alert"], [role="status"]')).toBeNull();
  await act(async () => next.resolve("beta.zip"));
  expect(container.querySelector('[role="status"]')?.textContent).toBe("settings.model.export.success:Beta");
});

const edit = "common.actions.edit";
const save = "settings.model.mapping.actions.save_cue";

it.each([true, false])("preserves exclude_from_prompt=%s when editing a cue", async hidden => {
  const current = profile(a, hidden);
  vi.mocked(bridge.getLive2dModelProfile).mockResolvedValueOnce(current);
  await render();
  await click(edit);
  await click(save);
  expect(bridge.saveLive2dModelProfile).toHaveBeenCalledExactlyOnceWith(current);
});

it("does not expose the previous editor while loading a different model", async () => {
  const next = deferred<bridge.Live2dModelProfile>();
  await render();
  await click(edit);
  expect(cue()?.value).toBe("alpha");
  vi.mocked(bridge.getLive2dModelProfile).mockReturnValueOnce(next.promise);
  await click("Beta");
  expect(cue()).toBeNull();
  await act(async () => next.resolve(profile(b)));
  expect(cue()?.value).toBe("");
});

it("keeps the selected model when the previous profile read finishes late", async () => {
  const first = deferred<bridge.Live2dModelProfile>();
  vi.mocked(bridge.getLive2dModelProfile).mockReturnValueOnce(first.promise);
  await render();
  await click("Beta");
  await act(async () => first.resolve(profile(a)));
  await click(edit);
  await click(save);
  expect(bridge.saveLive2dModelProfile).toHaveBeenCalledExactlyOnceWith(profile(b));
});

it("does not write a stale automatic cleanup after switching away and back", async () => {
  const first = deferred<bridge.Live2dModelProfile>();
  vi.mocked(bridge.getLive2dModelProfile).mockReturnValueOnce(first.promise);
  await render();
  await click("Beta");
  await click("Anna");
  await act(async () => first.resolve({ ...profile(a), semantic_cue_map: { "emotion:old": "alpha" } }));
  expect(bridge.saveLive2dModelProfile).not.toHaveBeenCalled();
});

it("does not let a late save replace the next profile or clear its active draft", async () => {
  const pending = deferred<bridge.Live2dModelProfile>();
  vi.mocked(bridge.saveLive2dModelProfile).mockReturnValueOnce(pending.promise);
  await render();
  await click(edit);
  await click(save);
  await click("Beta");
  await click(edit);
  expect(cue()?.value).toBe("beta");
  await act(async () => pending.resolve(profile(a)));
  expect(cue()?.value).toBe("beta");
  await click(save);
  expect(bridge.saveLive2dModelProfile).toHaveBeenLastCalledWith(profile(b));
});
