import * as React from "react";
import { createPortal } from "react-dom";
import { cn } from "@/lib/utils";
import { Search, ChevronDown, Check, X } from "lucide-react";

export interface SelectOption {
    value: string;
    label: string;
    disabled?: boolean;
    description?: string;
}

export interface SelectGroup {
    label: string;
    options: SelectOption[];
}

export interface SelectProps {
    id?: string;
    ariaLabel?: string;
    value: string;
    onChange: (value: string) => void;
    options: SelectOption[] | SelectGroup[];
    className?: string;
    disabled?: boolean;
    placeholder?: string;
    searchable?: boolean;
    searchPlaceholder?: string;
    emptyMessage?: string;
}

const SIDE_GAP = 8;
const MENU_WIDTH = 320;
const MENU_HEIGHT = 320;

interface ViewportBounds {
    left: number;
    top: number;
    width: number;
    height: number;
}

function visualBounds(): ViewportBounds {
    const { visualViewport, document: { documentElement } } = window;
    return {
        left: visualViewport?.offsetLeft ?? 0,
        top: visualViewport?.offsetTop ?? 0,
        width: visualViewport?.width || documentElement.clientWidth || window.innerWidth,
        height: visualViewport?.height || documentElement.clientHeight || window.innerHeight,
    };
}

function isAnchorVisible(anchor: HTMLElement, rect: DOMRect, bounds: ViewportBounds) {
    let { left, top } = bounds;
    let right = left + bounds.width;
    let bottom = top + bounds.height;
    for (let parent = anchor.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
        const { overflowX, overflowY } = window.getComputedStyle(parent);
        if (overflowX === "visible" && overflowY === "visible") continue;
        const clip = parent.getBoundingClientRect();
        if (/^(auto|scroll|hidden|clip|overlay)$/.test(overflowX) && clip.width > 0) {
            left = Math.max(left, clip.left);
            right = Math.min(right, clip.right);
        }
        if (/^(auto|scroll|hidden|clip|overlay)$/.test(overflowY) && clip.height > 0) {
            top = Math.max(top, clip.top);
            bottom = Math.min(bottom, clip.bottom);
        }
    }
    return rect.right > left && rect.left < right && rect.bottom > top && rect.top < bottom;
}

function positionMenu(
    trigger: HTMLButtonElement, rect: DOMRect, menu: HTMLDivElement,
    list: HTMLDivElement, viewport: ViewportBounds,
) {
    if (!rect.width || !rect.height) {
        if (menu.dataset.placement) menu.style.visibility = "hidden";
        return;
    }
    if (!isAnchorVisible(trigger, rect, viewport)) {
        menu.style.visibility = "hidden";
        return;
    }
    const widthLimit = Math.max(0, viewport.width - 2 * SIDE_GAP);
    menu.style.minWidth = Math.min(rect.width, widthLimit) + "px";
    menu.style.maxWidth = Math.min(Math.max(MENU_WIDTH, rect.width), widthLimit) + "px";

    // The portal's intrinsic width can be far smaller than the 320 px cap.
    // Subtract only its measured width so short menus stay directly above/below the trigger.
    const menuWidth = menu.getBoundingClientRect().width;
    const left = Math.max(viewport.left + SIDE_GAP, Math.min(rect.left, viewport.left + viewport.width - SIDE_GAP - menuWidth));
    const chromeHeight = Math.max(0, menu.getBoundingClientRect().height - list.getBoundingClientRect().height);
    const desiredHeight = Math.min(MENU_HEIGHT, chromeHeight + list.scrollHeight);
    const above = rect.top - viewport.top - 2 * SIDE_GAP;
    const below = viewport.top + viewport.height - rect.bottom - 2 * SIDE_GAP;
    const up = below < desiredHeight && above > below;
    const room = Math.max(0, Math.min(MENU_HEIGHT, up ? above : below));

    list.style.maxHeight = Math.max(0, room - chromeHeight) + "px";
    const menuHeight = menu.getBoundingClientRect().height;
    menu.style.left = left + "px";
    menu.style.top = (up ? rect.top - SIDE_GAP - menuHeight : rect.bottom + SIDE_GAP) + "px";
    menu.style.visibility = "visible";
    menu.dataset.placement = up ? "above" : "below";
}

const Select = React.forwardRef<HTMLDivElement, SelectProps>(
    (
        {
            id, ariaLabel,
            value,
            onChange,
            options,
            className,
            disabled,
            placeholder,
            searchable = false,
            searchPlaceholder = "Search...",
            emptyMessage = "No options found",
        },
        ref
    ) => {
        const [open, setOpen] = React.useState(false);
        const [menuMounted, setMenuMounted] = React.useState(false);
        const menuAnimation = React.useRef<Animation | null>(null);
        const [searchQuery, setSearchQuery] = React.useState("");
        const listId = React.useId();
        const focusOnOpen = React.useRef<"first" | "last" | null>(null);
        const containerRef = React.useRef<HTMLDivElement>(null);
        const triggerRef = React.useRef<HTMLButtonElement>(null);
        const portalRef = React.useRef<HTMLDivElement>(null);
        const optionListRef = React.useRef<HTMLDivElement>(null);
        const searchInputRef = React.useRef<HTMLInputElement>(null);

        function optionButtons() {
            return Array.from(portalRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]:not(:disabled)') ?? []);
        }

        function closeAndFocusTrigger() {
            setOpen(false);
            triggerRef.current?.focus({ preventScroll: true });
        }

        React.useImperativeHandle(ref, () => containerRef.current!);

        React.useLayoutEffect(() => {
            const trigger = triggerRef.current;
            const menu = portalRef.current;
            const list = optionListRef.current;
            if (!open || !trigger || !menu || !list) return;

            let frame = 0;
            let lastFrame: number[] = [];
            function tick() {
                if (!trigger || !menu || !list) return;
                const rect = trigger.getBoundingClientRect();
                const viewport = visualBounds();
                const geometry = [
                    rect.left, rect.top, rect.width, rect.height, viewport.left,
                    viewport.top, viewport.width, viewport.height, menu.offsetWidth, list.scrollHeight,
                ];
                if (geometry.some((value, index) => value !== lastFrame[index])) {
                    lastFrame = geometry;
                    positionMenu(trigger, rect, menu, list, viewport);
                }
                // During the settings modal's layout animation, the trigger can
                // move without firing resize/scroll or changing its own dimensions.
                frame = window.requestAnimationFrame(tick);
            }
            tick();
            return () => window.cancelAnimationFrame(frame);
        }, [open]);

        // Position first, then slide away from the trigger without changing measurements.
        React.useLayoutEffect(() => {
            const menu = portalRef.current;
            if (!menu?.animate || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
                menuAnimation.current?.cancel();
                menuAnimation.current = null;
                setMenuMounted(false);
                return;
            }
            const offset = menu.dataset.placement === "above" ? 6 : -6;
            const collapsed = { opacity: "0", transform: `translateY(${offset}px)` };
            const expanded = { opacity: "1", transform: "translateY(0)" };
            const previous = menuAnimation.current;
            const { opacity, transform } = previous ? getComputedStyle(menu) : collapsed;
            previous?.cancel();

            // Reversing the entrance curve concentrates the fade in the last few frames.
            const animation = menu.animate([{ opacity, transform }, open ? expanded : collapsed], {
                duration: open ? 170 : 150,
                easing: open ? "cubic-bezier(0.22, 1, 0.36, 1)" : "ease-out",
                fill: "both",
            });
            menuAnimation.current = animation;
            if (open) setMenuMounted(true);
            else animation.onfinish = () => {
                if (menuAnimation.current !== animation) return;
                menuAnimation.current = null;
                setMenuMounted(false);
            };
        }, [open]);

        React.useEffect(() => {
            if (!open && !menuMounted) setSearchQuery("");
        }, [open, menuMounted]);

        React.useEffect(() => {
            if (!open) return;
            if (focusOnOpen.current) {
                const choices = optionButtons();
                const option = choices.find(choice => choice.getAttribute("aria-selected") === "true")
                    ?? (focusOnOpen.current === "first" ? choices[0] : choices[choices.length - 1]);
                focusOnOpen.current = null;
                if (option) {
                    option.focus();
                    return;
                }
            }

            if (!searchable) return;

            const timer = window.setTimeout(() => {
                searchInputRef.current?.focus();
            }, 50);

            return () => window.clearTimeout(timer);
        }, [open, searchable]);

        React.useEffect(() => {
            if (!open) return;

            const handler = (e: MouseEvent | FocusEvent) => {
                const target = e.target as Node;
                if (!containerRef.current?.contains(target) && !portalRef.current?.contains(target)) {
                    setOpen(false);
                }
            };

            document.addEventListener("mousedown", handler);
            document.addEventListener("focusin", handler);

            return () => {
                document.removeEventListener("mousedown", handler);
                document.removeEventListener("focusin", handler);
            };
        }, [open]);

        const handleToggle = () => {
            if (disabled) return;
            // Some WebViews do not focus buttons on pointer activation.
            if (!open) triggerRef.current?.focus({ preventScroll: true });
            setOpen(value => !value);
        };


        const isGrouped = (opts: SelectOption[] | SelectGroup[]): opts is SelectGroup[] => {
            return opts.length > 0 && 'options' in opts[0];
        };

        const flatOptions = isGrouped(options) 
            ? options.flatMap(g => g.options.map(o => ({ ...o, groupLabel: g.label })))
            : options;

        const selected = flatOptions.find(o => o.value === value);
        const displayLabel = selected?.label ?? placeholder ?? "";
        const normalizedQuery = searchQuery.trim().toLowerCase();

        const filteredGroups = React.useMemo(() => {
            if (!searchable || !normalizedQuery) {
                return isGrouped(options) ? options : [{ label: "", options }];
            }

            if (isGrouped(options)) {
                return options
                    .map(group => ({
                        ...group,
                        options: group.options.filter(opt =>
                            opt.label.toLowerCase().includes(normalizedQuery) ||
                            opt.value.toLowerCase().includes(normalizedQuery) ||
                            (opt.description && opt.description.toLowerCase().includes(normalizedQuery))
                        )
                    }))
                    .filter(group => group.options.length > 0);
            } else {
                return [{
                    label: "",
                    options: (options as SelectOption[]).filter(opt =>
                        opt.label.toLowerCase().includes(normalizedQuery) ||
                        opt.value.toLowerCase().includes(normalizedQuery) ||
                        (opt.description && opt.description.toLowerCase().includes(normalizedQuery))
                    )
                }];
            }
        }, [options, searchable, normalizedQuery]);

        const totalFilteredCount = filteredGroups.reduce((acc, g) => acc + g.options.length, 0);

        const dropdownContent = (
            <div
                id={open ? "select-portal-root" : undefined}
                inert={!open}
                ref={portalRef}
                style={{ position: "fixed", width: "max-content" }}
                className={cn(
                    "invisible z-[9999] overflow-hidden sticky-dropdown",
                    "bg-[var(--color-bg-elevated)] border border-white/10",
                    "rounded-xl leading-normal",
                    "shadow-[0_12px_40px_rgba(0,0,0,0.5),0_0_0_1px_rgba(255,255,255,0.05)]",
                )}
            >
                {searchable && (
                    <div className="sticky top-0 z-10 bg-[var(--color-bg-elevated)] border-b border-white/5 p-2">
                        <div className="relative group">
                            <Search 
                                size={14} 
                                className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--color-text-muted)] group-focus-within:text-[var(--color-accent)] transition-colors" 
                            />
                            <input
                                ref={searchInputRef}
                                type="text"
                                aria-label={searchPlaceholder}
                                value={searchQuery}
                                onChange={(e) => setSearchQuery(e.target.value)}
                                placeholder={searchPlaceholder}
                                className={cn(
                                    "w-full rounded-lg bg-white/5 pl-9 pr-8 py-2",
                                    "text-xs text-[var(--color-text-primary)] placeholder:text-[var(--color-text-muted)]/60",
                                    "border border-white/5 focus:border-[var(--color-accent)]/50 focus:outline-none",
                                    "transition-all"
                                )}
                            />
                            {searchQuery && (
                                <button
                                    type="button"
                                    aria-label={searchPlaceholder}
                                    onClick={() => setSearchQuery("")}
                                    className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-[var(--color-text-muted)] hover:text-white transition-colors"
                                >
                                    <X size={12} />
                                </button>
                            )}
                        </div>
                    </div>
                )}

                <div ref={optionListRef} id={listId} role="listbox" aria-label={displayLabel || searchPlaceholder}
                    className="overflow-y-auto py-1 scrollable">
                    {totalFilteredCount === 0 ? (
                        <div className="px-4 py-8 text-center">
                            <p className="text-xs text-[var(--color-text-muted)]">
                                {emptyMessage}
                            </p>
                        </div>
                    ) : (
                        filteredGroups.map((group, gIdx) => (
                            <React.Fragment key={group.label || gIdx}>
                                {group.label && (
                                    <div className="px-3 py-1.5 mt-1 text-[10px] font-bold text-[var(--color-text-muted)] uppercase tracking-widest bg-white/[0.02]">
                                        {group.label}
                                    </div>
                                )}
                                {group.options.map(opt => (
                                    <button
                                        key={opt.value}
                                        type="button"
                                        role="option"
                                        aria-selected={opt.value === value}
                                        tabIndex={-1}
                                        disabled={opt.disabled}
                                        onClick={() => {
                                            if (!opt.disabled) {
                                                closeAndFocusTrigger();
                                                onChange(opt.value);
                                            }
                                        }}
                                        className={cn(
                                            "mx-1 w-[calc(100%-0.5rem)] px-3 py-2 rounded-lg text-left text-sm cursor-pointer",
                                            "flex items-center justify-between gap-2",
                                            "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--color-accent)]",
                                            "transition-all duration-150",
                                            opt.value === value
                                                ? "bg-[var(--color-accent)]/10 text-[var(--color-accent)] font-medium"
                                                : "text-[var(--color-text-primary)] hover:bg-white/5",
                                            opt.disabled && "opacity-40 cursor-not-allowed"
                                        )}
                                    >
                                        <div className="flex flex-col min-w-0">
                                            <span className="truncate">{opt.label}</span>
                                            {opt.description && (
                                                <span className="text-[10px] text-[var(--color-text-muted)] truncate">
                                                    {opt.description}
                                                </span>
                                            )}
                                        </div>
                                        {opt.value === value && (
                                            <Check size={14} className="shrink-0" />
                                        )}
                                    </button>
                                ))}
                            </React.Fragment>
                        ))
                    )}
                </div>
            </div>
        );

        return (
            <div
                ref={containerRef}
                // React also bubbles keys from this select's portalled search field.
                onKeyDown={e => {
                    if (disabled || e.defaultPrevented || e.nativeEvent.isComposing) return;
                    if (!open) {
                        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                            e.preventDefault();
                            focusOnOpen.current = e.key === "ArrowDown" ? "first" : "last";
                            handleToggle();
                        }
                        return;
                    }
                    if (e.key === "Escape" && !e.repeat) {
                        e.preventDefault();
                        e.stopPropagation();
                        closeAndFocusTrigger();
                    } else if (e.key === "Tab") {
                        closeAndFocusTrigger();
                    } else if (e.key === "ArrowUp" || e.key === "ArrowDown"
                        || ((e.key === "Home" || e.key === "End") && e.target !== searchInputRef.current)) {
                        e.preventDefault();
                        const choices = optionButtons();
                        const current = choices.findIndex(choice => choice === document.activeElement);
                        const index = e.key === "Home" ? 0 : e.key === "End" ? choices.length - 1
                            : e.key === "ArrowDown" ? Math.min(current + 1, choices.length - 1)
                                : current < 0 ? choices.length - 1 : Math.max(current - 1, 0);
                        choices[index]?.focus();
                    }
                }}
                className={cn("relative w-full", className)}
            >
                <button
                    type="button"
                    id={id}
                    aria-label={ariaLabel}
                    data-select-trigger=""
                    aria-haspopup="listbox"
                    aria-expanded={open}
                    aria-controls={open ? listId : undefined}
                    ref={triggerRef}
                    disabled={disabled}
                    onClick={handleToggle}
                    className={cn(
                        "w-full flex items-center justify-between gap-2",
                        "bg-white/5 border border-[var(--color-border)]",
                        "text-[var(--color-text-primary)] text-sm",
                        "rounded-lg px-3 py-2.5",
                        "transition-all duration-200",
                        "hover:bg-white/10 hover:border-white/20",
                        "focus:outline-none focus:ring-1 focus:ring-[var(--color-accent)]/50",
                        open && "border-[var(--color-accent)]/50 bg-white/10",
                        disabled && "opacity-50 cursor-not-allowed",
                        !disabled && "cursor-pointer"
                    )}
                >
                    <span className={cn("min-w-0 flex-1 truncate text-left", !selected && "text-[var(--color-text-muted)]")}>
                        {displayLabel}
                    </span>
                    <ChevronDown 
                        size={14} 
                        className={cn("text-[var(--color-text-muted)] transition-transform duration-200 motion-reduce:transition-none", open && "rotate-180")}
                    />
                </button>

                {(open || menuMounted) && createPortal(dropdownContent, triggerRef.current?.closest("dialog[open]") ?? document.body)}
            </div>
        );
    }
);

Select.displayName = "Select";

export { Select };
