// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openUrl } from "@tauri-apps/plugin-opener";
import { distribution } from "@/lib/distribution";
import { getEngineInfo, type EngineInfo } from "../../../lib/kokoro-bridge";
import AboutTab from "./AboutTab";

vi.mock("../../../lib/kokoro-bridge", () => ({ getEngineInfo: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("react-i18next", () => ({
    useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en" } }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(done => { resolve = done; });
    return { promise, resolve };
}

const engine = (version: string): EngineInfo => ({ name: "Kokoro Engine", version, platform: "linux", distribution });
const release = () => new Response(JSON.stringify({
    tag_name: "v0.5.0",
    html_url: "https://github.com/chyinan/Kokoro-Engine/releases/tag/v0.5.0",
}));
const fetchRelease = vi.fn<typeof fetch>();

let host: HTMLDivElement;
let root: Root;
const render = (open = true) => act(async () => { root.render(open ? <AboutTab /> : null); });
const check = () => act(async () => {
    const button = Array.from(host.querySelectorAll("button"))
        .find(element => element.textContent === "settings.about.check_updates");
    expect(button).toBeDefined();
    button!.click();
});
const hasText = (key: string) => host.textContent?.includes(key) ?? false;

beforeEach(() => {
    vi.mocked(getEngineInfo).mockReset();
    fetchRelease.mockReset();
    vi.stubGlobal("fetch", fetchRelease);
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
});

afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
});

it("credits both bundled avatars and opens their respective terms only on request", async () => {
    vi.mocked(getEngineInfo).mockResolvedValue(engine("0.4.6"));
    await render();
    expect(hasText("Hiyori Momose © Live2D Inc.")).toBe(true);
    expect(hasText("Tsumugi")).toBe(true);
    expect(hasText("settings.about.vrm_credits")).toBe(true);
    expect(openUrl).not.toHaveBeenCalled();
    for (const [key, url] of [
        ["sample_terms", "https://www.live2d.com/en/learn/sample/model-terms/"],
        ["vrm_terms", "https://vroid.pixiv.help/hc/ja/articles/4402394424089-AvatarSample-A-Z"],
    ]) {
        const button = Array.from(host.querySelectorAll("button"))
            .find(element => element.textContent === `settings.about.${key}`);
        expect(button).toBeDefined();
        await act(async () => { button!.click(); });
        await vi.waitFor(() => expect(openUrl).toHaveBeenLastCalledWith(url));
    }
    expect(fetchRelease).not.toHaveBeenCalled();
});

it.each(["engine-first", "release-first"] as const)("compares completed lookups in %s order without checking again", async order => {
    const installed = deferred<EngineInfo>();
    const latest = deferred<Response>();
    vi.mocked(getEngineInfo).mockReturnValue(installed.promise);
    fetchRelease.mockReturnValue(latest.promise);

    await render();
    await check();
    expect(hasText("settings.about.checking")).toBe(true);

    if (order === "engine-first") {
        await act(async () => installed.resolve(engine("0.4.0")));
        await act(async () => latest.resolve(release()));
    } else {
        await act(async () => latest.resolve(release()));
        expect(hasText("settings.about.latest_release")).toBe(true);
        await act(async () => installed.resolve(engine("0.4.0")));
    }
    expect(hasText("settings.about.available")).toBe(true);
    expect(hasText("settings.about.latest_release")).toBe(false);
    expect(fetchRelease).toHaveBeenCalledOnce();
});

it("still shows the latest release when the installed version cannot be read", async () => {
    vi.mocked(getEngineInfo).mockRejectedValue(new Error("Engine unavailable"));
    fetchRelease.mockResolvedValueOnce(release());
    await render();
    await check();

    expect(hasText("settings.about.latest_release")).toBe(true);
    expect(hasText("settings.about.available")).toBe(false);
});

it("starts a fresh check after reopening About and identifies an up-to-date version", async () => {
    vi.mocked(getEngineInfo).mockResolvedValueOnce(engine("0.4.0")).mockResolvedValueOnce(engine("0.5.0"));
    fetchRelease.mockResolvedValueOnce(release()).mockResolvedValueOnce(release());
    await render();
    await check();
    expect(hasText("settings.about.available")).toBe(true);

    await render(false);
    await render();
    expect(hasText("settings.about.available")).toBe(false);
    expect(fetchRelease).toHaveBeenCalledOnce();

    await check();
    expect(hasText("settings.about.latest")).toBe(true);
    expect(hasText("settings.about.latest_release")).toBe(false);
    expect(fetchRelease).toHaveBeenCalledTimes(2);
});

it("shows the official QQ group number and opens the README invitation", async () => {
    vi.mocked(getEngineInfo).mockResolvedValue(engine("0.4.6"));
    await render();
    const group = Array.from(host.querySelectorAll("button"))
        .find(button => button.textContent?.includes("810398532"));
    expect(group).toBeDefined();
    await act(async () => group!.click());
    await vi.waitFor(() => expect(openUrl).toHaveBeenLastCalledWith("https://qm.qq.com/q/V8ljISeAUM"));
});
