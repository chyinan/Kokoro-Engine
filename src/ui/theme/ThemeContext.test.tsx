// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ThemeConfig } from "../layout/types";
import { defaultTheme } from "./default";
import { ThemeProvider } from "./ThemeContext";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const width = "--kokoro-chat-panel-width";
const theme: ThemeConfig = {
    id: "night", name: "Night",
    variables: { "--color-accent": "#777777", "--night-only": "dark" },
    assets: { background: "mod://night/sky.png", fonts: ["mod://night/style.css"] },
};

function switchTheme(detail: ThemeConfig | null) {
    act(() => { document.dispatchEvent(new CustomEvent("kokoro:mod-theme", { detail })); });
}

describe("MOD theme lifecycle", () => {
    let root: Root;
    const style = document.documentElement.style;

    beforeEach(() => {
        root = createRoot(document.createElement("div"));
        act(() => root.render(<ThemeProvider initialTheme={defaultTheme}><div /></ThemeProvider>));
    });

    afterEach(() => {
        act(() => root.unmount());
        document.documentElement.removeAttribute("style");
        document.body.removeAttribute("style");
        document.head.querySelectorAll('link[href^="mod://"]').forEach(link => link.remove());
    });

    it("preserves the resized chat grid and default theme on repeated unload", () => {
        switchTheme(theme);
        style.setProperty(width, "525px");
        switchTheme(null);
        expect(style.getPropertyValue(width)).toBe("525px");
        switchTheme(null);
        expect(style.getPropertyValue("--color-accent")).toBe(defaultTheme.variables["--color-accent"]);
        expect(style.getPropertyValue(width)).toBe("525px");
    });

    it("replaces a partial override without leaving the previous theme's assets or variables", () => {
        switchTheme(theme);
        expect(style.getPropertyValue("--night-only")).toBe("dark");
        expect(document.body.style.backgroundImage).toContain("sky.png");
        expect(document.head.querySelector('link[href="mod://night/style.css"]')).not.toBeNull();
        switchTheme({ id: "day", name: "Day", variables: { "--color-bg-primary": "#abcdef" } });
        expect(style.getPropertyValue("--night-only")).toBe("");
        expect(style.getPropertyValue("--color-accent")).toBe(defaultTheme.variables["--color-accent"]);
        expect(document.body.style.backgroundImage).toBe("");
        expect(document.head.querySelector('link[href="mod://night/style.css"]')).toBeNull();
    });

    it("releases only owned styles and fonts when the provider unmounts", () => {
        switchTheme(theme);
        style.setProperty(width, "520px");
        act(() => root.render(null));
        expect(style.getPropertyValue(width)).toBe("520px");
        expect(style.getPropertyValue("--night-only")).toBe("");
        expect(document.body.style.backgroundImage).toBe("");
        expect(document.head.querySelector('link[href="mod://night/style.css"]')).toBeNull();
    });

    it("restores preexisting styles and keeps a shared stylesheet and later layout changes", () => {
        const shared = document.createElement("link");
        shared.rel = "stylesheet";
        shared.href = "mod://night/style.css";
        document.head.appendChild(shared);
        style.setProperty("--night-only", "original");
        document.body.style.backgroundImage = 'url("host.png")';
        switchTheme({ ...theme, variables: { ...theme.variables, [width]: "410px" } });
        style.setProperty(width, "550px");
        switchTheme(null);
        expect(style.getPropertyValue("--night-only")).toBe("original");
        expect(document.body.style.backgroundImage).toContain("host.png");
        expect(shared.isConnected).toBe(true);
        expect(style.getPropertyValue(width)).toBe("550px");
    });
});
