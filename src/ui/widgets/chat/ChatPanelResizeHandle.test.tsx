// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ChatPanelResizeHandle } from "./ChatPanelResizeHandle";

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("uses the applied preview width for keyboard steps and finishes a drag once on unmount", () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const commit = vi.fn();
  const preview = vi.fn((width: number) => Math.max(350, width));
  const cursor = document.body.style.cursor;
  const selection = document.body.style.userSelect;
  try {
    act(() => root.render(<ChatPanelResizeHandle
      width={360} minWidth={350} onWidthPreview={preview} onWidthChange={commit}
    />));
    const handle = container.querySelector('[role="separator"]')!;
    const key = (key: string, shiftKey = false) => {
      handle.dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey, bubbles: true }));
    };
    key("ArrowLeft");
    key("ArrowRight", true);
    expect(commit.mock.calls).toEqual([[350], [398]]);

    handle.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, clientX: 140 }));
    window.dispatchEvent(new MouseEvent("pointermove", { clientX: 205 }));
    expect(document.body.style.cursor).toBe("ew-resize");
    expect(document.body.style.userSelect).toBe("none");
    act(() => root.render(null));
    window.dispatchEvent(new MouseEvent("pointerup"));
    expect(commit.mock.calls).toEqual([[350], [398], [425]]);
    expect(document.body.style.cursor).toBe(cursor);
    expect(document.body.style.userSelect).toBe(selection);
  } finally {
    act(() => root.unmount());
  }
});
