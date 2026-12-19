import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import "./action-dialog.css";

interface ActionDialogOptions {
    title: string;
    description?: string;
    confirmLabel: string;
    cancelLabel?: string;
    danger?: boolean;
    text?: { label: string; initialValue?: string };
}

interface Request {
    id: number;
    options: ActionDialogOptions;
    trigger: Element | null;
    resolve: (value: string | null) => void;
}

function closeDialog(dialog: HTMLDialogElement, trigger: Element | null) {
    if (!dialog.open) return;
    if (typeof dialog.close === "function") dialog.close();
    else dialog.removeAttribute("open");
    if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true });
}

function ActionDialog({ request, finish }: { request: Request; finish: (value: string | null) => void }) {
    const { title, description, confirmLabel, cancelLabel, danger, text } = request.options;
    const id = useId();
    const element = useRef<HTMLDialogElement>(null);
    const input = useRef<HTMLInputElement>(null);
    const cancel = useRef<HTMLButtonElement>(null);
    const confirm = useRef<HTMLButtonElement>(null);
    const [value, setValue] = useState(text?.initialValue ?? "");
    const trimmed = value.trim();

    useLayoutEffect(() => {
        const dialog = element.current;
        if (!dialog) return;
        if (typeof dialog.showModal === "function") dialog.showModal();
        else dialog.setAttribute("open", "");
        // Name entry is ready to type; confirmation starts on the safe action.
        (input.current ?? cancel.current ?? confirm.current)?.focus({ preventScroll: true });
        input.current?.select();
        return () => closeDialog(dialog, request.trigger);
    }, [request]);

    const settle = (result: string | null) => {
        if (element.current) closeDialog(element.current, request.trigger);
        finish(result);
    };
    const submit = (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        if (!text || trimmed) settle(text ? trimmed : "");
    };

    return createPortal(
        <dialog
            ref={element}
            className="kokoro-action-dialog"
            aria-modal="true"
            aria-labelledby={id + "-title"}
            aria-describedby={description ? id + "-description" : undefined}
            onCancel={event => { event.preventDefault(); settle(null); }}
            onKeyDown={event => {
                if (event.nativeEvent.isComposing) return;
                if (event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    if (!event.repeat) settle(null);
                } else if (event.key === "Tab") {
                    const focusable = [...event.currentTarget.querySelectorAll<HTMLElement>("button:not(:disabled), input:not(:disabled)")];
                    const first = focusable[0];
                    const last = focusable[focusable.length - 1];
                    if (first && last && document.activeElement === (event.shiftKey ? first : last)) {
                        event.preventDefault();
                        (event.shiftKey ? last : first).focus({ preventScroll: true });
                    }
                }
            }}
        >
            <form onSubmit={submit}>
                <h2 id={id + "-title"}>{title}</h2>
                {description && <p id={id + "-description"}>{description}</p>}
                {text && (
                    <label className="kokoro-action-dialog__field">
                        <span>{text.label}</span>
                        <input ref={input} type="text" value={value} onChange={event => setValue(event.target.value)}
                            autoComplete="off" required />
                    </label>
                )}
                <div className="kokoro-action-dialog__actions">
                    {cancelLabel && <button ref={cancel} type="button" onClick={() => settle(null)}>{cancelLabel}</button>}
                    <button ref={confirm} type="submit" data-tone={danger ? "danger" : "primary"} disabled={!!text && !trimmed}>
                        {confirmLabel}
                    </button>
                </div>
            </form>
        </dialog>,
        document.body,
    );
}

// Owners can use one dialog at a time. Unmounting an owner cancels its
// unresolved task instead of allowing a late answer to affect stale state.
export function useActionDialog() {
    const [request, setRequest] = useState<Request | null>(null);
    const pending = useRef<Request | null>(null);
    const nextId = useRef(0);
    const mounted = useRef(true);

    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
            const current = pending.current;
            pending.current = null;
            current?.resolve(null);
        };
    }, []);

    const ask = useCallback((options: ActionDialogOptions): Promise<string | null> => {
        if (!mounted.current || pending.current) return Promise.resolve(null);
        return new Promise(resolve => {
            const next = { id: ++nextId.current, options, trigger: document.activeElement, resolve };
            pending.current = next;
            setRequest(next);
        });
    }, []);

    const finish = (value: string | null) => {
        if (!request || pending.current !== request) return;
        pending.current = null;
        setRequest(null);
        request.resolve(value);
    };

    return { ask, dialog: request && <ActionDialog key={request.id} request={request} finish={finish} /> };
}
