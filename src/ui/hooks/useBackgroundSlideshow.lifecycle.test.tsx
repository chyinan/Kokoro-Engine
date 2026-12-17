// @vitest-environment jsdom
// pattern: Imperative Shell
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useBackgroundSlideshow } from "./useBackgroundSlideshow";
import { db } from "../../lib/db";
import BackgroundTab from "../widgets/settings/BackgroundTab";

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

vi.mock("../../lib/db", () => ({ db: { getAllImages: vi.fn(), deleteImage: vi.fn(), addImage: vi.fn(), clearAll: vi.fn() } }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("background image lifecycle", () => {
  let root: Root;
  let container: HTMLDivElement;
  let state: ReturnType<typeof useBackgroundSlideshow>;
  function Harness() { state = useBackgroundSlideshow(); return null; }

  beforeEach(() => {
    localStorage.clear();
    vi.mocked(db.getAllImages).mockResolvedValue([
      { id: 1, blob: new Blob(["A"]), created: 1 },
      { id: 2, blob: new Blob(["B"]), created: 2 },
    ]);
    vi.mocked(db.deleteImage).mockResolvedValue(undefined);
    let sequence = 0;
    vi.stubGlobal("URL", class extends URL {
      static createObjectURL = vi.fn(() => `blob:image-${++sequence}`);
      static revokeObjectURL = vi.fn();
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it.each([false, true])("retains slideshow after a failed read and remount (settings edits: %s)", async edit => {
    const key = "kokoro_bg_config";
    localStorage.setItem(key, JSON.stringify({ mode: "slideshow" }));
    let fail!: (err: Error) => void;
    vi.mocked(db.getAllImages).mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await act(async () => root.render(<Harness />));
      if (edit) await act(async () => state.setConfig({ interval: 45 }));
      await act(async () => fail(new Error("Image library unavailable")));
      expect(log).toHaveBeenCalledWith("Failed to load background images:", expect.any(Error));
      expect(state.currentUrl).toBe("/backgrounds/default-cozy-room.png");
      expect(state.config.mode).toBe("slideshow");
      expect(JSON.parse(localStorage.getItem(key)!).mode).toBe("slideshow");

      if (edit) await act(async () => state.setConfig({ blur: true }));
      await act(async () => root.render(null));
      await act(async () => root.render(<Harness />));
      expect(state.config).toMatchObject({
        mode: "slideshow", interval: edit ? 45 : 30, blur: edit,
      });
      expect(state.images).toEqual(["blob:image-1", "blob:image-2"]);
      expect(state.currentUrl).toBe("blob:image-1");
    } finally {
      log.mockRestore();
    }
  });

  it("keeps the static fallback for a successfully loaded empty library", async () => {
    const key = "kokoro_bg_config";
    localStorage.setItem(key, JSON.stringify({ mode: "slideshow" }));
    vi.mocked(db.getAllImages).mockResolvedValueOnce([]);
    await act(async () => root.render(<Harness />));
    expect(state.currentUrl).toBe("/backgrounds/default-cozy-room.png");
    expect(state.config.mode).toBe("static");
    expect(JSON.parse(localStorage.getItem(key)!).mode).toBe("static");
  });

  it("selects a remaining live image after deleting the displayed image", async () => {
    await act(async () => root.render(createElement(Harness)));
    expect(state.currentUrl).toBe("blob:image-1");
    await act(async () => state.removeImage(0));
    expect(db.deleteImage).toHaveBeenCalledWith(1);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:image-1");
    expect(state.images).toEqual(["blob:image-2"]);
    expect(state.currentUrl).toBe("blob:image-2");
  });

  function Library() {
    state = useBackgroundSlideshow();
    return <BackgroundTab bgConfig={state.config} onBgConfigChange={state.setConfig} backgroundControls={state} />;
  }

  it("does not infer an empty library from removing the only visible import after a read error", async () => {
    localStorage.setItem("kokoro_bg_config", JSON.stringify({ mode: "slideshow" }));
    vi.mocked(db.getAllImages).mockRejectedValueOnce(new Error("Library unavailable"));
    vi.mocked(db.addImage).mockResolvedValueOnce(3);
    vi.mocked(db.clearAll).mockResolvedValueOnce(undefined);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await act(async () => root.render(<Library />));
    } finally {
      log.mockRestore();
    }
    await act(async () => { await state.importFiles([new File(["new"], "new.png")]); });
    expect(container.querySelector('img[src="blob:image-1"]')).not.toBeNull();
    await act(async () => state.removeImage(0));
    expect(state.config.mode).toBe("slideshow");
    expect(container.textContent).not.toContain("settings.background.library.empty");
    await act(async () => state.clearImages());
    expect(state.config.mode).toBe("static");
    expect(container.textContent).toContain("settings.background.library.empty");
  });

  it.each([[1, 2], [2, 1]])("keeps both removals when deletes finish in order %i, %i", async (first, second) => {
    localStorage.setItem("kokoro_bg_config", JSON.stringify({ mode: "slideshow" }));
    const complete = new Map<number, () => void>();
    vi.mocked(db.deleteImage).mockImplementation(id => new Promise(resolve => complete.set(id, resolve)));
    await act(async () => root.render(<Library />));
    const buttons = container.querySelectorAll<HTMLButtonElement>('button[aria-label="Remove image"]');
    await act(async () => buttons[0].click());
    await act(async () => buttons[1].click());
    expect([...complete.keys()]).toEqual([1, 2]);
    expect(state.imageCount).toBe(2);

    await act(async () => complete.get(first)!());
    expect(state.currentUrl).toBe(`blob:image-${second}`);
    await act(async () => complete.get(second)!());
    expect(state.images).toEqual([]);
    expect(container.querySelectorAll("img")).toHaveLength(0);
    expect(state.currentUrl).toBe("/backgrounds/default-cozy-room.png");
    expect(state.currentIndex).toBe(0);
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2);
    expect(JSON.parse(localStorage.getItem("kokoro_bg_config")!).mode).toBe("static");

    vi.mocked(db.getAllImages).mockResolvedValueOnce([]);
    await act(async () => root.render(null));
    await act(async () => root.render(<Library />));
    expect(state.imageCount).toBe(0);
    expect(state.config.mode).toBe("static");
  });

  it("tracks the displayed image as two earlier thumbnails disappear", async () => {
    vi.mocked(db.getAllImages).mockResolvedValueOnce([1, 2, 3].map(id => ({
      id, blob: new Blob([String(id)]), created: id,
    })));
    await act(async () => root.render(<Harness />));
    act(() => state.nextImage());
    act(() => state.nextImage());
    expect(state.currentUrl).toBe("blob:image-3");
    await act(async () => { await Promise.all([state.removeImage(0), state.removeImage(1)]); });
    expect(state.images).toEqual(["blob:image-3"]);
    expect(state.currentUrl).toBe("blob:image-3");
    expect(state.currentIndex).toBe(0);
  });

  it("keeps the failed image live when a concurrent removal succeeds", async () => {
    let finish!: () => void;
    vi.mocked(db.deleteImage)
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockRejectedValueOnce(new Error("delete failed"));
    await act(async () => root.render(<Harness />));
    const pending = state.removeImage(0);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(state.removeImage(1)).rejects.toThrow("delete failed");
    } finally {
      error.mockRestore();
    }
    await act(async () => { finish(); await pending; });
    expect(state.images).toEqual(["blob:image-2"]);
    expect(state.currentUrl).toBe("blob:image-2");
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith("blob:image-2");
  });

  it("appends imports to the initial library even when the first read is delayed", async () => {
    let finish!: (images: Awaited<ReturnType<typeof db.getAllImages>>) => void;
    vi.mocked(db.getAllImages).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    vi.mocked(db.addImage).mockResolvedValueOnce(2);
    await act(async () => root.render(<Harness />));
    const files = [new File(["new"], "new.png")];
    const importing = state.importFiles(files);
    files.length = 0;
    await act(async () => {
      finish([{ id: 1, blob: new Blob(["existing"]), created: 1 }]);
      expect(await importing).toBe(1);
    });
    expect(state.images).toEqual(["blob:image-1", "blob:image-2"]);
    await act(async () => state.removeImage(1));
    expect(db.deleteImage).toHaveBeenCalledWith(2);
  });

  it("clears the entire batch when clear is requested halfway through an import", async () => {
    let finish!: (id: number) => void;
    vi.mocked(db.addImage).mockResolvedValueOnce(3).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    vi.mocked(db.clearAll).mockResolvedValueOnce(undefined);
    await act(async () => root.render(<Harness />));
    const importing = state.importFiles([new File(["a"], "a.png"), new File(["b"], "b.png")]);
    await vi.waitFor(() => expect(db.addImage).toHaveBeenCalledTimes(2));
    await act(async () => {
      const clearing = state.clearImages();
      finish(4);
      await Promise.all([importing, clearing]);
    });
    expect(state.images).toEqual([]);
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(4);
  });

  it("avoids creating object URLs for a write that completes after unmount", async () => {
    let finish!: (id: number) => void;
    vi.mocked(db.addImage).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    await act(async () => root.render(<Harness />));
    const importing = state.importFiles([new File(["new"], "new.png")]);
    await Promise.resolve();
    expect(db.addImage).toHaveBeenCalledOnce();
    await act(async () => root.render(null));
    finish(3);
    await importing;
    expect(URL.createObjectURL).toHaveBeenCalledTimes(2);
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2);
  });

  it("releases all loaded object URLs when the hook unmounts", async () => {
    await act(async () => root.render(createElement(Harness)));
    await act(async () => root.render(null));
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:image-1");
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:image-2");
  });
});
