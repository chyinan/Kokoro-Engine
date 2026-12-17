// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { downloadAlignmentModel, getAlignmentStatus } from "@/lib/kokoro-bridge";
import SpeechAlignment from "./SpeechAlignment";

vi.mock("@/lib/kokoro-bridge", () => ({
    getAlignmentStatus: vi.fn(), downloadAlignmentModel: vi.fn(),
}));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

let host: HTMLDivElement;
let root: Root;
const status = vi.mocked(getAlignmentStatus);
const download = vi.mocked(downloadAlignmentModel);
const render = () => act(async () => root.render(<SpeechAlignment />));
const button = () => host.querySelector("button")!;

beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.useFakeTimers();
    host = document.createElement("div");
    root = createRoot(host);
});
afterEach(() => {
    act(() => root.unmount());
    vi.useRealTimers();
    vi.resetAllMocks();
    vi.unstubAllGlobals();
});

it("recognizes existing verified downloads without acquiring anything", async () => {
    status.mockResolvedValue("installed");
    await render();
    expect(host.textContent).toContain("alignment.installed");
    expect(download).not.toHaveBeenCalled();
});

it("waits for a click, deduplicates, shows progress and finishes", async () => {
    status.mockResolvedValueOnce("missing").mockResolvedValue({ downloading: 37 });
    let finish!: () => void;
    download.mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
    await render();
    expect(download).not.toHaveBeenCalled();
    await act(async () => { button().click(); button().click(); });
    expect(download).toHaveBeenCalledTimes(1);
    expect(host.querySelector("progress")?.value).toBe(37);
    await act(async () => finish());
    expect(host.textContent).toContain("alignment.installed");
    expect(vi.getTimerCount()).toBe(0);
});

it("offers repair and allows retry after a failed verification", async () => {
    status.mockResolvedValue("invalid");
    download.mockRejectedValueOnce(new Error("checksum")).mockResolvedValueOnce(undefined);
    await render();
    expect(button().textContent).toContain("alignment.repair");
    await act(async () => button().click());
    expect(button().textContent).toContain("alignment.retry");
    await act(async () => button().click());
    expect(host.textContent).toContain("alignment.installed");
});

it("follows a download already started in another view", async () => {
    status.mockResolvedValueOnce({ downloading: 40 }).mockResolvedValue("installed");
    await render();
    expect(host.querySelector("progress")?.value).toBe(40);
    await act(async () => { await vi.advanceTimersByTimeAsync(550); });
    expect(host.textContent).toContain("alignment.installed");
    expect(download).not.toHaveBeenCalled();
});

it.each([
    ["missing", "install"],
    ["invalid", "repair"],
] as const)("rechecks %s after a status failure without starting a download", async (next, action) => {
    status.mockRejectedValueOnce(new Error("status")).mockResolvedValue(next);
    await render();
    expect(button().textContent).toContain("alignment.retry");
    await act(async () => button().click());
    expect(download).not.toHaveBeenCalled();
    expect(button().textContent).toContain("alignment." + action);
    await act(async () => button().click());
    expect(download).toHaveBeenCalledTimes(1);
});

it("shows a retry when a download observed after reopening ends without a model", async () => {
    status.mockResolvedValueOnce({ downloading: 34 }).mockResolvedValue("missing");
    await render();
    expect(host.querySelector("progress")?.value).toBe(34);
    await act(async () => { await vi.advanceTimersByTimeAsync(550); });
    expect(host.querySelector("[role=alert]")?.textContent).toContain("alignment.failed");
    expect(button().textContent).toContain("alignment.retry");
    expect(download).not.toHaveBeenCalled();
    await act(async () => button().click());
    expect(download).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain("alignment.installed");
});
