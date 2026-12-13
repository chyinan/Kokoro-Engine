import { createContext, useContext, useEffect, useState, ReactNode } from "react";
import { ThemeConfig } from "../layout/types";

interface ThemeContextType {
    activeTheme: ThemeConfig | null;
    setTheme: (theme: ThemeConfig) => void;
}

const ThemeContext = createContext<ThemeContextType | undefined>(undefined);

export function useTheme() {
    const context = useContext(ThemeContext);
    if (!context) {
        throw new Error("useTheme must be used within a ThemeProvider");
    }
    return context;
}

export function ThemeProvider({ children, initialTheme }: { children: ReactNode; initialTheme?: ThemeConfig }) {
    const [activeTheme, setActiveTheme] = useState<ThemeConfig | null>(initialTheme || null);

    // Listen for mod theme overrides dispatched from App.tsx
    useEffect(() => {
        const handleModTheme = (event: Event) => {
            const customEvent = event as CustomEvent<ThemeConfig | null>;
            setActiveTheme(customEvent.detail ?? initialTheme ?? null);
        };
        document.addEventListener("kokoro:mod-theme", handleModTheme);
        return () => document.removeEventListener("kokoro:mod-theme", handleModTheme);
    }, [initialTheme]);

    useEffect(() => {
        if (!activeTheme) return;

        // A theme owns only the declarations it writes and the links it creates.
        // The chat grid and other UI can update the same document while a MOD is active.
        const cleanup: Array<() => void> = [];
        const applyStyle = (style: CSSStyleDeclaration, key: string, value: string) => {
            const previous = style.getPropertyValue(key);
            const priority = style.getPropertyPriority(key);
            style.setProperty(key, value);
            const applied = style.getPropertyValue(key);
            const appliedPriority = style.getPropertyPriority(key);
            cleanup.push(() => {
                if (style.getPropertyValue(key) !== applied || style.getPropertyPriority(key) !== appliedPriority) return;
                style.setProperty(key, previous, priority);
            });
        };

        const variables = { ...initialTheme?.variables, ...activeTheme.variables };
        for (const [key, value] of Object.entries(variables)) {
            applyStyle(document.documentElement.style, key, value);
        }

        const fonts = new Set([...(initialTheme?.assets?.fonts ?? []), ...(activeTheme.assets?.fonts ?? [])]);
        const existing = Array.from(document.querySelectorAll("link[href]"), link => link.getAttribute("href"));
        for (const fontUrl of fonts) {
            if (existing.includes(fontUrl)) continue;
            const link = document.createElement("link");
            link.href = fontUrl;
            link.rel = "stylesheet";
            document.head.appendChild(link);
            cleanup.push(() => link.remove());
        }

        const body = document.body.style;
        applyStyle(body, "background-color", variables["--color-bg-primary"] || "#050510");
        const background = activeTheme.assets?.background ?? initialTheme?.assets?.background;
        if (background) {
            applyStyle(body, "background-image", `url("${background}")`);
            applyStyle(body, "background-size", "cover");
            applyStyle(body, "background-position", "center");
            applyStyle(body, "background-repeat", "no-repeat");
        }

        return () => cleanup.forEach(restore => restore());
    }, [activeTheme, initialTheme]);

    return (
        <ThemeContext.Provider value={{ activeTheme, setTheme: setActiveTheme }}>
            {children}
        </ThemeContext.Provider>
    );
}
