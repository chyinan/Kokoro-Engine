// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { commands, events, type PetConfig_Serialize } from "@/lib/generated/ipc";
import { deferred } from "@/lib/chat/__tests__/harness";
import PetTab from "./PetTab";

vi.mock("@/lib/generated/ipc", () => ({
    commands: { getPetConfig: vi.fn(), savePetConfig: vi.fn() },
    events: {
        petWindowClosed: { listen: vi.fn(async () => vi.fn()) },
        petConfigUpdated: { listen: vi.fn() },
    },
}));
vi.mock("react-i18next", () => ({
    useTranslation: () => ({ t: (key: string, params?: { error?: string }) => params?.error ? `${key}: ${params.error}` : key }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const original: PetConfig_Serialize = {
    enabled: true, position_x: 100, position_y: 100, shortcut: "CmdOrCtrl+Shift+Space",
    model_url: null, model_scale: 1, render_fps: 60, window_width: 400, window_height: 400,
};
let root: Root;
let host: HTMLDivElement;
let notify: (cfg: PetConfig_Serialize) => void;

beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(commands.savePetConfig).mockReset();
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    vi.mocked(commands.getPetConfig).mockResolvedValue(original);
    vi.mocked(events.petConfigUpdated.listen).mockImplementation(async listen => {
        notify = cfg => listen({ payload: cfg, event: "pet-config-updated", id: 1 });
        return () => {};
    });
});

afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
});

const render = () => act(async () => root.render(<PetTab isActive />));
const recorder = () => Array.from(host.querySelectorAll("button"))
    .find(button => button.textContent === "settings.pet.record")!;
const record = async (key: string) => {
    await act(async () => recorder().click());
    await act(async () => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Control", bubbles: true, cancelable: true }));
        document.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
        document.dispatchEvent(new KeyboardEvent("keyup", { key, bubbles: true }));
    });
};
const saved = () => host.textContent?.includes("settings.pet.saved");
const errorText = () => host.querySelector('[role="alert"]')?.textContent;

it("does not announce a failed shortcut as saved and allows a new recording", async () => {
    const attempt = deferred<null>();
    vi.mocked(commands.savePetConfig).mockReturnValueOnce(attempt.promise).mockResolvedValueOnce(null);
    await render();
    await record("k");
    expect(commands.savePetConfig).toHaveBeenCalledExactlyOnceWith({ ...original, shortcut: "CmdOrCtrl+K" });
    const pending = { disabled: recorder().disabled, shortcutText: host.textContent, saved: saved() };
    await act(async () => attempt.reject(new Error("Shortcut already in use")));
    expect(errorText()).toBe("settings.pet.shortcut_apply_failed: Shortcut already in use");
    expect(host.textContent).toContain("Space");
    expect(saved()).toBe(false);
    expect(pending).toMatchObject({ disabled: true, saved: false, shortcutText: expect.stringContaining("Space") });

    await record("j");
    expect(commands.savePetConfig).toHaveBeenLastCalledWith({ ...original, shortcut: "CmdOrCtrl+J" });
    expect(host.textContent).toContain(" + J");
    expect(errorText()).toBeUndefined();
    expect(saved()).toBe(true);
});

it("reports native apply failure while preserving an independently broadcast configuration", async () => {
    const attempt = deferred<null>();
    vi.mocked(commands.savePetConfig).mockReturnValueOnce(attempt.promise);
    await render();
    await record("k");
    await act(async () => notify({ ...original, shortcut: "CmdOrCtrl+K" }));
    await act(async () => attempt.reject(new Error("Registration unavailable")));
    expect(host.textContent).toContain(" + K");
    expect(errorText()).toBe("settings.pet.shortcut_apply_failed: Registration unavailable");
    expect(saved()).toBe(false);
});

it("keeps a newer pet update over a delayed shortcut acknowledgement", async () => {
    const attempt = deferred<null>();
    vi.mocked(commands.savePetConfig).mockReturnValueOnce(attempt.promise);
    await render();
    await record("k");
    await act(async () => notify({ ...original, enabled: false, shortcut: "CmdOrCtrl+L" }));
    await act(async () => attempt.resolve(null));
    expect(host.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("false");
    expect(host.textContent).toContain(" + L");
    expect(saved()).toBe(false);
    expect(errorText()).toBeUndefined();
});

it("records the default Ctrl+Shift+Space shortcut with a named Space key", async () => {
    vi.mocked(commands.getPetConfig).mockResolvedValue({ ...original, shortcut: "CmdOrCtrl+J" });
    vi.mocked(commands.savePetConfig).mockResolvedValue(null);
    await render();
    await act(async () => recorder().click());
    await act(async () => {
        for (const key of ["Control", "Shift", " "]) {
            document.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
        }
    });
    const preview = host.textContent;
    await act(async () => {
        document.dispatchEvent(new KeyboardEvent("keyup", { key: " ", bubbles: true }));
    });
    expect(commands.savePetConfig).toHaveBeenCalledExactlyOnceWith(original);
    expect(preview).toContain("Shift + Space");
    expect(host.textContent).toContain("Shift + Space");
});
