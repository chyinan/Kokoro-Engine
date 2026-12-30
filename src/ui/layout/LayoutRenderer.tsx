// pattern: Imperative Shell

import { createContext, Fragment, useContext, useEffect, useState, useSyncExternalStore, memo } from "react";
import { LayoutConfig, LayoutNode } from "./types";
import { registry } from "../registry/ComponentRegistry";
import { IframeSandbox } from "../mods/IframeSandbox";
import { AnimatePresence, motion } from "framer-motion";
import { clsx } from "clsx";
import { useTheme } from "../theme/ThemeContext";

// Subscribe to registry changes so mod component overrides trigger re-renders.
let registrySnapshot = 0;
const subscribeRegistry = (onStoreChange: () => void) => {
    return registry.subscribe(() => {
        registrySnapshot++;
        onStoreChange();
    });
};
const getRegistrySnapshot = () => registrySnapshot;

type ModPermissions = Readonly<Record<string, readonly string[]>>;

function modIdFromSource(src: string): string | undefined {
    const match = /^mod:\/\/([^/]+)/.exec(src);
    return match?.[1];
}

const GraphicsRevision = createContext(0);

// WebView2 can restart its GPU process while the page and its input state survive.
function useGraphicsRevision() {
    const [revision, setRevision] = useState(0);
    useEffect(() => {
        let pending = false;
        let timer: number | undefined;
        const resume = () => {
            if (!pending || document.hidden) return;
            window.clearTimeout(timer);
            timer = window.setTimeout(() => {
                if (document.hidden) return;
                pending = false;
                setRevision(current => current + 1);
            }, 500);
        };
        const reset = () => {
            pending = true;
            resume();
        };
        window.addEventListener("kokoro:gpu-reset", reset);
        window.addEventListener("focus", resume);
        document.addEventListener("visibilitychange", resume);
        return () => {
            window.clearTimeout(timer);
            window.removeEventListener("kokoro:gpu-reset", reset);
            window.removeEventListener("focus", resume);
            document.removeEventListener("visibilitychange", resume);
        };
    }, []);
    return revision;
}

const LayoutNodeRenderer = memo(({
    node,
    modPermissions,
}: {
    node: LayoutNode;
    modPermissions: ModPermissions;
}) => {
    const { activeTheme } = useTheme();
    const revision = useContext(GraphicsRevision);
    // Re-render when registry changes (mod component registered / unregistered)
    useSyncExternalStore(subscribeRegistry, getRegistrySnapshot);

    // ── mod-component: Render mod iframe directly from layout.json ──
    if (node.type === "mod-component" && node.src) {
        return (
            <div
                className={clsx("relative", node.area)}
                style={{ ...node.style, gridArea: node.area }}
            >
                <IframeSandbox
                    id={node.id}
                    src={node.src}
                    permissions={[...(modPermissions[modIdFromSource(node.src) ?? ""] ?? [])]}
                    componentProps={node.props}
                />
            </div>
        );
    }

    if (node.type === "component" && node.component) {
        const Component = registry.get(node.component);
        const isMod = registry.isModComponent(node.component);

        // Get animation preset from theme or default
        const animation = node.motion && activeTheme?.animations?.[node.motion]
            ? activeTheme.animations[node.motion]
            : undefined; // Only animate if explicitly requested

        const content = Component ? (
            <Component {...node.props} />
        ) : (
            <div className="p-4 text-red-500 bg-red-900/20 border border-red-500/50 rounded">
                Component "{node.component}" not found
            </div>
        );

        // Keep the original Mod slot and the shared avatar stage full-bleed.
        if (node.component === "AvatarStage" || node.component === "Live2DStage") {
            return (
                <div
                    key={revision}
                    style={{ ...node.style, zIndex: node.zIndex || 0 }}
                    className="absolute inset-0 pointer-events-auto"
                >
                    {content}
                </div>
            );
        }

        // Mod component — render as full-screen overlay so the iframe
        // can use the entire viewport (e.g. a full-screen dialogue UI).
        if (isMod) {
            return (
                <div
                    style={{ position: "fixed", inset: 0, zIndex: node.zIndex || 20, pointerEvents: "auto" }}
                >
                    {content}
                </div>
            );
        }

        // Animated UI component
        if (animation) {
            return (
                <motion.div
                    layout
                    {...animation}
                    className={clsx("relative flex flex-col pointer-events-auto overflow-hidden min-h-0", node.area)}
                    style={{ ...node.style, gridArea: node.area }}
                >
                    {content}
                </motion.div>
            );
        }

        // Non-animated UI component
        return (
            <div
                className={clsx("relative flex flex-col overflow-hidden min-h-0", node.area)}
                style={{ ...node.style, gridArea: node.area }}
            >
                {content}
            </div>
        );
    }

    if (node.type === "layer" && node.children) {
        return (
            <div className="relative w-full h-full">
                {node.children.map((child) => (
                    <LayoutNodeRenderer key={child.id} node={child} modPermissions={modPermissions} />
                ))}
            </div>
        );
    }

    if (node.type === "grid" && node.children) {
        return (
            <div
                className="grid w-full h-full"
                style={{
                    ...node.style,
                    zIndex: node.zIndex,
                }}
            >
                {node.children.map((child) => (
                    <LayoutNodeRenderer key={child.id} node={child} modPermissions={modPermissions} />
                ))}
            </div>
        );
    }

    return null;
});

type LayoutRendererProps = {
    readonly config: LayoutConfig;
    /** Permissions granted by the host for each installed MOD id. */
    readonly modPermissions?: ModPermissions;
    readonly transparent?: boolean;
    readonly backgroundLayer?: React.ReactNode;
    readonly overlayLayer?: React.ReactNode;
};

export const LayoutRenderer = ({
    config,
    modPermissions = {},
    transparent,
    backgroundLayer,
    overlayLayer,
}: LayoutRendererProps) => {
    const revision = useGraphicsRevision();
    return (
        <div className={clsx(
            "w-screen h-screen overflow-hidden text-[var(--color-text-primary)] font-body relative",
            transparent ? "bg-transparent" : "bg-[var(--color-bg-primary)]"
        )}>
            {/* Background image layer — sits behind the avatar */}
            <Fragment key={revision}>{backgroundLayer}</Fragment>

            {/* Noise texture overlay — §2.3 */}
            <div className="noise-overlay" />

            <GraphicsRevision.Provider value={revision}>
                <AnimatePresence mode="wait">
                    <LayoutNodeRenderer node={config.root} modPermissions={modPermissions} />
                </AnimatePresence>
            </GraphicsRevision.Provider>

            {overlayLayer && (
                <div className="pointer-events-none absolute inset-0 z-30">
                    {overlayLayer}
                </div>
            )}
        </div>
    );
};
