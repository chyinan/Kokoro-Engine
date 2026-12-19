// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import * as bridge from "@/lib/kokoro-bridge";
import { JailbreakTab } from "./JailbreakTab";

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("clears only the draft after a positive answer, without saving", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const save = vi.spyOn(bridge, "setJailbreakPrompt").mockResolvedValue(undefined);
    function Harness() {
        const [value, setValue] = useState("example draft");
        return <JailbreakTab value={value} onChange={setValue} />;
    }
    const current = () => host.querySelector("textarea")!.value;
    const clear = () => {
        const button = [...host.querySelectorAll("button")].find(item => item.textContent?.trim() === "settings.jailbreak.clear")!;
        button.click();
    };
    const answer = (kind: string) => document.querySelector<HTMLButtonElement>(`dialog[open] button[type="${kind}"]`)!.click();
    try {
        await act(async () => root.render(<Harness />));
        await act(async () => clear());
        await act(async () => answer("button"));
        expect(current()).toBe("example draft");
        await act(async () => clear());
        await act(async () => answer("submit"));
        expect(current()).toBe("");
        expect(save).not.toHaveBeenCalled();
    } finally {
        act(() => root.unmount());
        host.remove();
        save.mockRestore();
    }
});
