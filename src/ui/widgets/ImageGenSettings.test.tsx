// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ImageGenSystemConfig } from "@/lib/kokoro-bridge";
import ImageGenSettings from "./ImageGenSettings";
import * as channel from "@/lib/distribution";

vi.mock("react-i18next", () => ({
    useTranslation: () => ({ t: (key: string) => key }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const first = "http://127.0.0.1:7860";
const second = "http://127.0.0.1:7861";
const prefix = "settings.image_gen.";
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let requests: { url: string; resolve: (models: string[]) => void; reject: (error: Error) => void }[];

function Editor() {
    const [config, setConfig] = useState<ImageGenSystemConfig>({
        enabled: true,
        providers: [{ id: "stable_diffusion", provider_type: "stable_diffusion", enabled: true, base_url: first }],
    });
    return <ImageGenSettings config={config} onChange={setConfig} />;
}

function button(label: string) {
    return Array.from(host.querySelectorAll("button")).find((node) => node.textContent?.trim() === label);
}

async function click(label: string) {
    await act(async () => button(label)!.click());
}

async function changeUrl(value: string) {
    const input = host.querySelector<HTMLInputElement>(`input[placeholder="${first}"]`)!;
    await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(input.value).toBe(value);
}

beforeEach(async () => {
    vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    requests = [];
    mockIPC((command, payload) => {
        if (command !== "test_sd_connection") throw new Error("Unexpected command: " + command);
        return new Promise<string[]>((resolve, reject) => {
            requests.push({ url: (payload as { baseUrl: string }).baseUrl, resolve, reject });
        });
    });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root.render(<Editor />));
    await click("common.actions.edit");
});

afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    clearMocks();
    vi.restoreAllMocks();
});

it("explains an unavailable image check in Steam without showing the command payload", async () => {
    vi.spyOn(channel, "distribution", "get").mockReturnValue({
        ...channel.distribution, channel: "steam", restrictExplicitContent: true,
    });
    mockIPC(() => Promise.reject({ code: "ContentBlocked", message: "image_moderation_unavailable" }));
    await click(prefix + "test_gen.button");
    expect(host.textContent).toContain("chat.errors.image_moderation_unavailable");
    expect(host.textContent).not.toContain("ContentBlocked");
    expect(host.querySelector("img")).toBeNull();
});

it("drops the old connection result and checkpoint list when the endpoint changes", async () => {
    await click(prefix + "test.button");
    await act(async () => requests[0].resolve(["first.safetensors"]));
    expect(button(prefix + "test.success")).toBeDefined();
    expect(button(prefix + "fields.select_checkpoint")).toBeDefined();
    await changeUrl(second);
    expect(button(prefix + "test.success")).toBeUndefined();
    expect(button(prefix + "fields.select_checkpoint")).toBeUndefined();
});

it.each(["test.button", "fields.fetch"])("ignores a late %s result after changing the URL", async (action) => {
    await click(prefix + action);
    expect(requests[0].url).toBe(first);
    await changeUrl(second);
    await act(async () => requests[0].resolve(["first.safetensors"]));
    expect(button(prefix + "fields.select_checkpoint")).toBeUndefined();
    expect(button(prefix + "test.button")?.disabled).toBe(false);
});

it("allows an immediate retry on the new endpoint and ignores the old failure", async () => {
    await click(prefix + "test.button");
    await changeUrl(second);
    expect(button(prefix + "fields.fetch")?.disabled).toBe(false);
    await click(prefix + "fields.fetch");
    expect(requests.map((request) => request.url)).toEqual([first, second]);
    await act(async () => requests[1].resolve(["second.safetensors"]));
    await act(async () => requests[0].reject(new Error("old connection failed")));
    expect(host.textContent).not.toContain("old connection failed");
    await click(prefix + "fields.select_checkpoint");
    expect(document.body.textContent).toContain("second.safetensors");
});

it("does not keep a green test result after the same endpoint fails to refresh", async () => {
    await click(prefix + "test.button");
    await act(async () => requests[0].resolve(["first.safetensors"]));
    await click(prefix + "fields.fetch");
    await act(async () => requests[1].reject(new Error("connection failed")));
    expect(host.textContent).toContain("connection failed");
    expect(button(prefix + "test.success")).toBeUndefined();
    expect(button(prefix + "test.failed")?.disabled).toBe(false);
});

it("keeps the selected model draft and can retry a failed test on the same endpoint", async () => {
    await click(prefix + "test.button");
    await act(async () => requests[0].reject(new Error("connection failed")));
    await click(prefix + "test.failed");
    await act(async () => requests[1].resolve(["chosen.safetensors"]));
    expect(button(prefix + "test.success")).toBeDefined();
    expect(host.textContent).not.toContain("connection failed");
    await click(prefix + "fields.select_checkpoint");
    const model = Array.from(document.querySelectorAll("span")).find((el) => el.textContent === "chosen.safetensors")!;
    await act(async () => model.click());
    expect(button("chosen.safetensors")).toBeDefined();
    await changeUrl(second);
    expect(host.querySelector<HTMLInputElement>(`input[placeholder="${prefix}fields.checkpoint_placeholder"]`)?.value)
        .toBe("chosen.safetensors");
});

it("does not attach an old test to a replacement provider with the same ID and URL", async () => {
    await click(prefix + "test.button");
    await act(async () => host.querySelector<HTMLButtonElement>("button:has(.lucide-trash-2)")!.click());
    await click(prefix + "add.sd");
    await act(async () => requests[0].resolve(["first.safetensors"]));
    expect(button(prefix + "test.success")).toBeUndefined();
    expect(button(prefix + "fields.select_checkpoint")).toBeUndefined();
});

it("continues to use the default URL when no address is set", async () => {
    await changeUrl("");
    await click(prefix + "fields.fetch");
    expect(requests[0].url).toBe(first);
    await act(async () => requests[0].resolve(["first.safetensors"]));
    await click(prefix + "fields.select_checkpoint");
    expect(document.body.textContent).toContain("first.safetensors");
});

it("shows one readable title per image provider", async () => {
    const providers = [
        { id: "sd_local", provider_type: "stable_diffusion", enabled: true },
        { id: "google", provider_type: "google", enabled: false },
    ];
    await act(async () => root.render(<ImageGenSettings config={{ enabled: true, providers }} onChange={vi.fn()} />));
    for (const title of ["Stable Diffusion", "Google"]) {
        const toggle = host.querySelector(`[role="switch"][aria-label="${title}"]`);
        expect(toggle?.parentElement?.textContent?.trim()).toBe(title);
    }
});
