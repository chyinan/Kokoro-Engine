// @vitest-environment jsdom
// pattern: Imperative Shell

import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BotConfig, BotPlatformId, BotStatus } from "@/lib/kokoro-bridge";
import { getBotStatus, saveBotConfig, startBotPlatform, startTelegramBot, stopBotPlatform } from "@/lib/kokoro-bridge";
import zh from "@/ui/locales/zh.json";
import BotTab from "./BotTab";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key === "telegram.whitelist.desc" ? zh.telegram.whitelist.desc : key,
  }),
}));

vi.mock("@/lib/kokoro-bridge", () => ({
  getTelegramStatus: vi.fn(async () => ({ running: true, enabled: true, has_token: true })),
  getBotStatus: vi.fn(async () => null),
  listCharacters: vi.fn(async () => []),
  saveBotConfig: vi.fn(async (config: BotConfig) => config),
  startTelegramBot: vi.fn(async () => undefined),
  stopTelegramBot: vi.fn(async () => undefined),
  startBotPlatform: vi.fn(),
  stopBotPlatform: vi.fn(),
}));

const initialConfig: BotConfig = {
  revision: 1,
  selected_platform: "telegram",
  telegram: { enabled: true, bot_token: "local-test-token", allowed_chat_ids: [], send_voice_reply: false },
  qq: { enabled: false, allow_c2c: false, allowed_user_openids: [], allowed_group_openids: [] },
  discord: { enabled: false, allowed_channel_ids: [], allow_direct_messages: true, send_voice_reply: false },
  line: { enabled: false, webhook_path: "/line", allowed_user_ids: [] },
  webhook: { enabled: false, bind_host: "127.0.0.1", port: 8787, endpoint_path: "/webhook", send_voice_reply: false },
};

let container: HTMLDivElement;
let root: Root;
const changed = vi.fn();

async function renderBot() {
  changed.mockClear();
  vi.mocked(saveBotConfig).mockClear();
  vi.mocked(startBotPlatform).mockClear();
  vi.mocked(startTelegramBot).mockClear();
  function Harness() {
    const [config, setConfig] = useState(initialConfig);
    return createElement(BotTab, {
      botConfig: config,
      onBotConfigChange: next => { changed(next); setConfig(next); },
      startDisabled: false,
      onStartWithBotConfig: async start => {
        await saveBotConfig(config);
        await start();
      },
    });
  }
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root.render(createElement(Harness)));
}

async function typeId(placeholder: string, value: string) {
  const input = container.querySelector<HTMLInputElement>(`input[placeholder="${placeholder}"]`)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return input;
}

async function selectPlatform(id: BotPlatformId) {
  await act(async () => container.querySelector<HTMLButtonElement>("button")!.click());
  const option = [...document.body.querySelectorAll("span")].find(span => span.textContent === `bot.platform.${id}`);
  await act(async () => option!.click());
}

async function addChat(value: string) {
  const input = await typeId("telegram.whitelist.placeholder", value);
  const add = Array.from(container.querySelectorAll("button"))
    .find(button => button.textContent === "telegram.whitelist.add")!;
  await act(async () => add.click());
  return input;
}

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("Telegram chat authorization settings", () => {
  it("isolates unsent allow-list entries when changing platforms and keeps the draft Telegram grant", async () => {
    await renderBot();
    await addChat("-123");
    await selectPlatform("qq");
    const user = await typeId("bot.qq.user_placeholder", "user-one");
    const group = await typeId("bot.qq.group_placeholder", "group-one");
    await act(async () => group.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(user.value).toBe("user-one");
    expect(group.value).toBe("");
    expect(changed.mock.lastCall?.[0].qq).toMatchObject({
      allowed_user_openids: [], allowed_group_openids: ["group-one"],
    });
    await selectPlatform("discord");
    await typeId("bot.discord.channel_placeholder", "pending-channel");
    await selectPlatform("line");
    expect(container.querySelector<HTMLInputElement>('input[placeholder="bot.line.user_placeholder"]')?.value).toBe("");
    await selectPlatform("telegram");
    expect(container.textContent).toContain("-123");
    expect(saveBotConfig).not.toHaveBeenCalled();
  });

  it("saves the selected platform before starting its runtime, separate from Telegram", async () => {
    await renderBot();
    await selectPlatform("webhook");
    const start = [...container.querySelectorAll("button")].find(button => button.textContent?.trim() === "telegram.start");
    await act(async () => start!.click());
    expect(saveBotConfig).toHaveBeenCalledExactlyOnceWith({ ...initialConfig, selected_platform: "webhook" });
    expect(startBotPlatform).toHaveBeenCalledExactlyOnceWith("webhook");
    expect(saveBotConfig).toHaveBeenCalledBefore(vi.mocked(startBotPlatform));
    expect(startTelegramBot).not.toHaveBeenCalled();
  });

  it("explains that running with an empty list authorizes no chats", async () => {
    await renderBot();
    expect(container.textContent).toContain("telegram.status.running");
    expect(container.textContent).toContain("尚未授权任何聊天");
    expect(container.textContent).toContain("群聊 ID 授权整个群聊");
    expect(container.textContent).toContain("如果升级前留空也能使用，请添加每个要继续授权的聊天 ID");
    expect(changed).not.toHaveBeenCalled();
    expect(saveBotConfig).not.toHaveBeenCalled();
  });

  it("preserves exact signed chat IDs and supports removing every grant", async () => {
    await renderBot();
    for (const value of ["123", "-1001234567890", "4503599627370495", "-4503599627370495"]) {
      await addChat(value);
    }
    expect(changed.mock.lastCall?.[0].telegram.allowed_chat_ids).toEqual([
      123, -1001234567890, 4503599627370495, -4503599627370495,
    ]);
    for (const button of Array.from(container.querySelectorAll<HTMLButtonElement>('button[aria-label="common.actions.delete"]'))) {
      await act(async () => button.click());
    }
    expect(changed.mock.lastCall?.[0].telegram.allowed_chat_ids).toEqual([]);
  });

  it("does not silently round an out-of-range authorization ID or accept a wildcard", async () => {
    await renderBot();
    for (const value of ["9007199254740993", "-9007199254740993", "1.5", "*", "all", "1e3"]) {
      const input = await addChat(value);
      expect(input.value).toBe(value);
      expect(changed).not.toHaveBeenCalled();
    }
    expect(saveBotConfig).not.toHaveBeenCalled();
    expect(startTelegramBot).not.toHaveBeenCalled();
  });
});

describe("Bot runtime feedback", () => {
  const stopped = { enabled: false, configured: false, running: false, connected: false };
  const running = { enabled: true, configured: true, running: true, connected: true };
  const httpStatus = (isRunning = false): BotStatus => ({
    telegram: stopped, qq: stopped, discord: stopped, line: stopped, webhook: isRunning ? running : stopped,
  });

  async function clickRuntime(action: "start" | "stop" | "refresh") {
    const button = [...container.querySelectorAll("button")].find(el =>
      action === "refresh"
        ? el.getAttribute("aria-label") === "common.actions.refresh"
        : el.textContent?.trim() === `telegram.${action}`
    );
    expect(button).toBeDefined();
    await act(async () => button!.click());
  }

  function runtimeError() {
    return container.querySelector('[role="alert"]')?.textContent;
  }

  afterEach(() => {
    vi.mocked(getBotStatus).mockReset();
    vi.mocked(saveBotConfig).mockReset();
    vi.mocked(startBotPlatform).mockReset();
    vi.mocked(stopBotPlatform).mockReset();
  });

  it("identifies rejected QQ credentials and clears the warning on restart", async () => {
    vi.mocked(getBotStatus).mockResolvedValue({
      ...httpStatus(), qq: { ...stopped, enabled: true, configured: true, connection_issue: "invalid_credentials" },
    });
    await renderBot();
    await selectPlatform("qq");
    expect(container.textContent).toContain("bot.status.auth_failed");
    expect(runtimeError()).toBe("bot.qq_issue.invalid_credentials");
    vi.mocked(getBotStatus).mockResolvedValue({ ...httpStatus(), qq: running });
    await clickRuntime("start");
    expect(runtimeError()).toBeUndefined();
    expect(container.textContent).toContain("telegram.status.running");
  });

  it("shows a retrying QQ gateway separately from the initial connection", async () => {
    vi.mocked(getBotStatus).mockResolvedValue({
      ...httpStatus(), qq: { ...running, connected: false, connection_issue: "login" },
    });
    await renderBot();
    await selectPlatform("qq");
    expect(container.textContent).toContain("bot.status.reconnecting");
    expect(runtimeError()).toBe("bot.qq_issue.login");
  });

  it("explains local listener start failure and clears it after a successful retry", async () => {
    vi.mocked(getBotStatus).mockResolvedValue(httpStatus());
    vi.mocked(startBotPlatform).mockRejectedValueOnce(new Error("address already in use"));
    await renderBot();
    await selectPlatform("webhook");
    await clickRuntime("start");
    expect(runtimeError()).toBe("bot.action_error.start bot.action_error.shared_http_hint");
    expect(runtimeError()).not.toContain("address already in use");

    vi.mocked(getBotStatus).mockResolvedValue(httpStatus(true));
    await clickRuntime("start");
    expect(runtimeError()).toBeUndefined();
    expect(container.textContent).toContain("telegram.status.running");
    expect(startBotPlatform).toHaveBeenCalledTimes(2);
  });

  it("keeps a failed stop actionable without claiming the listener was stopped", async () => {
    vi.mocked(getBotStatus).mockResolvedValue(httpStatus(true));
    vi.mocked(stopBotPlatform).mockRejectedValueOnce(new Error("stop interrupted"));
    await renderBot();
    await selectPlatform("webhook");
    await clickRuntime("stop");
    expect(runtimeError()).toBe("bot.action_error.stop");
    expect(container.textContent).toContain("telegram.status.running");

    vi.mocked(getBotStatus).mockResolvedValue(httpStatus());
    await clickRuntime("stop");
    expect(runtimeError()).toBeUndefined();
    expect(container.textContent).not.toContain("telegram.status.running");
    expect(stopBotPlatform).toHaveBeenCalledTimes(2);
  });

  it("keeps a late runtime failure with its own platform", async () => {
    vi.mocked(getBotStatus).mockResolvedValue(httpStatus());
    let failStart!: () => void;
    vi.mocked(startBotPlatform).mockReturnValueOnce(new Promise<void>((_resolve, reject) => {
      failStart = () => reject(new Error("listener setup interrupted"));
    }));
    await renderBot();
    await selectPlatform("webhook");
    await clickRuntime("start");
    await selectPlatform("line");
    await act(async () => failStart());
    expect(runtimeError()).toBeUndefined();
    await selectPlatform("webhook");
    expect(runtimeError()).toBe("bot.action_error.start bot.action_error.shared_http_hint");
  });

  it("does not report a successful start as failed when only its status read fails", async () => {
    vi.mocked(getBotStatus).mockResolvedValue(httpStatus());
    await renderBot();
    await selectPlatform("webhook");
    vi.mocked(getBotStatus).mockRejectedValueOnce(new Error("status unavailable"));
    await clickRuntime("start");
    expect(runtimeError()).toBeUndefined();

    vi.mocked(getBotStatus).mockResolvedValue(httpStatus(true));
    await clickRuntime("refresh");
    expect(container.textContent).toContain("telegram.status.running");
    expect(startBotPlatform).toHaveBeenCalledTimes(1);
  });

  it("does not invoke Start or report a runtime failure when the settings save rejects", async () => {
    await renderBot();
    await selectPlatform("webhook");
    vi.mocked(saveBotConfig).mockRejectedValueOnce({ code: "BotConfigConflict" });
    await clickRuntime("start");
    expect(startBotPlatform).not.toHaveBeenCalled();
    expect(runtimeError()).toBeUndefined();
  });
});
