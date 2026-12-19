// @vitest-environment jsdom

import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SettingsDialog } from "./SettingsDialog";
import type { SettingsTabId } from "./settings-groups";

vi.mock("react-i18next", () => ({
    useTranslation: () => ({ t: (key: string) => key }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
const cancel = vi.fn();

function Panel() {
    const [tab, setTab] = useState<SettingsTabId>("persona");
    return <SettingsDialog isOpen activeTab={tab} onTabChange={setTab}
        onCancel={cancel} onSave={() => {}} displayDirty={false} resetDisplay={() => {}}
        saved={false} saveError={null} settingsWritePending={false}>
        <div data-test-active-page={tab}><input aria-label="Page field" /></div>
    </SettingsDialog>;
}

beforeEach(async () => {
    cancel.mockClear();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => root.render(<Panel />));
});
afterEach(() => {
    act(() => root.unmount());
    host.remove();
});

function search() { return host.querySelector<HTMLInputElement>('input[type="search"]')!; }
function heading() { return host.querySelector<HTMLHeadingElement>("h2")!; }
function activePage() { return host.querySelector("[data-test-active-page]")?.getAttribute("data-test-active-page"); }

function press(key: string, ctrlKey = false) {
    return act(async () => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", {
        key, ctrlKey, bubbles: true, cancelable: true,
    })));
}

async function enterQuery(query: string) {
    await press("k", true);
    expect(document.activeElement).toBe(search());
    await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search(), query);
        search().dispatchEvent(new Event("input", { bubbles: true }));
    });
}

it("keeps keyboard focus on the destination after Enter opens a nested search result", async () => {
    await enterQuery("imagegen");
    await press("Enter");
    expect(activePage()).toBe("imagegen");
    expect(host.querySelector('[data-settings-subtab="imagegen"]')?.getAttribute("aria-pressed")).toBe("true");
    expect(search().value).toBe("");
    expect(document.activeElement?.tagName).toBe("H2");
    expect(document.activeElement === heading()).toBe(true);
    expect(host.querySelector('[role="dialog"]')?.contains(document.activeElement)).toBe(true);
});

it("moves focus when a selected result is replaced by its paired navigation item", async () => {
    await enterQuery("imagegen");
    await press("ArrowDown");
    const result = host.querySelector<HTMLButtonElement>('[data-settings-tab="imagegen"]')!;
    expect(document.activeElement).toBe(result);
    // jsdom does not perform native Enter → button activation, so invoke that click.
    await act(async () => result.click());
    expect(result.isConnected).toBe(false);
    expect(activePage()).toBe("imagegen");
    expect(document.activeElement?.tagName).toBe("H2");
    expect(document.activeElement === heading()).toBe(true);
});

it("returns focus to the current settings page on Escape before a second Escape closes", async () => {
    await enterQuery("imagegen");
    await press("Escape");
    expect(search().value).toBe("");
    expect(activePage()).toBe("persona");
    expect(document.activeElement?.tagName).toBe("H2");
    expect(document.activeElement === heading()).toBe(true);
    expect(cancel).not.toHaveBeenCalled();
    await press("Escape");
    expect(cancel).toHaveBeenCalledOnce();
});

it("keeps focus in an unmatched search and leaves unfiltered sidebar navigation alone", async () => {
    await enterQuery("does-not-match-any-settings");
    await press("Enter");
    expect(document.activeElement === search()).toBe(true);
    expect(activePage()).toBe("persona");
    await press("Escape");
    const rail = host.querySelector<HTMLButtonElement>('[data-settings-tab="tts"]')!;
    await act(async () => { rail.focus(); rail.click(); });
    expect(activePage()).toBe("tts");
    expect(document.activeElement === rail).toBe(true);
});

it("does not steal focus from a settings field when Escape clears an abandoned filter", async () => {
    await enterQuery("imagegen");
    const field = host.querySelector<HTMLInputElement>('input[aria-label="Page field"]')!;
    await act(async () => field.focus());
    await press("Escape");
    expect(search().value).toBe("");
    expect(document.activeElement === field).toBe(true);
    expect(cancel).not.toHaveBeenCalled();
});

it("keeps the local heading focus for keyboard navigation between related tabs", async () => {
    await enterQuery("imagegen");
    await press("Enter");
    const neighboring = host.querySelector<HTMLButtonElement>('[data-settings-subtab="vision"]')!;
    expect(neighboring).toBeTruthy();
    await act(async () => { neighboring.focus(); neighboring.click(); });
    expect(activePage()).toBe("vision");
    expect(document.activeElement).toBe(heading());
});
