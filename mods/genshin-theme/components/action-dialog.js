// Local to this theme iframe. A duplicate request cannot replace a pending one.
const askThemeAction = (() => {
    let pending = false;
    return ({ title, description, action, origin, field, danger = false }) => {
        if (pending) return Promise.resolve(null);
        pending = true;
        const dialog = document.createElement('dialog');
        dialog.className = 'gi-action-dialog';
        dialog.setAttribute('aria-labelledby', 'gi-action-title');
        const form = document.createElement('form');
        const heading = document.createElement('h2');
        heading.id = 'gi-action-title';
        heading.textContent = title;
        form.append(heading);
        if (description) {
            const detail = document.createElement('p');
            detail.id = 'gi-action-description';
            detail.textContent = description;
            dialog.setAttribute('aria-describedby', detail.id);
            form.append(detail);
        }
        let input;
        if (field) {
            const label = document.createElement('label');
            const caption = document.createElement('span');
            caption.textContent = field.label;
            input = document.createElement('input');
            input.className = 'gi-input';
            input.type = 'text';
            input.autocomplete = 'off';
            input.required = true;
            input.value = field.initialValue || '';
            label.append(caption, input);
            form.append(label);
        }
        const controls = document.createElement('div');
        controls.className = 'gi-action-dialog-controls';
        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.className = 'gi-btn';
        cancel.textContent = '取消';
        const accept = document.createElement('button');
        accept.type = 'submit';
        accept.className = 'gi-btn ' + (danger ? 'danger' : 'primary');
        accept.textContent = action;
        const syncInput = () => { accept.disabled = !!input && !input.value.trim(); };
        input?.addEventListener('input', syncInput);
        syncInput();
        controls.append(cancel, accept);
        form.append(controls);
        dialog.append(form);
        document.body.append(dialog);
        return new Promise(resolve => {
            const previous = origin || document.activeElement;
            let settled = false;
            const finish = value => {
                if (settled) return;
                settled = true;
                if (dialog.open) dialog.close();
                dialog.remove();
                pending = false;
                if (previous?.isConnected) previous.focus({ preventScroll: true });
                resolve(value);
            };
            cancel.addEventListener('click', () => finish(null));
            dialog.addEventListener('cancel', event => { event.preventDefault(); finish(null); });
            dialog.addEventListener('close', () => finish(null));
            dialog.addEventListener('keydown', event => {
                if (event.key !== 'Tab' || event.isComposing) return;
                const first = input || cancel;
                const last = accept.disabled ? cancel : accept;
                if (document.activeElement === (event.shiftKey ? first : last)) {
                    event.preventDefault();
                    (event.shiftKey ? last : first).focus({ preventScroll: true });
                }
            });
            form.addEventListener('submit', event => {
                event.preventDefault();
                if (!accept.disabled) finish(input ? input.value.trim() : '');
            });
            try {
                dialog.showModal();
                (input || cancel).focus({ preventScroll: true });
                input?.select();
            } catch {
                // Never perform the action if the confirmation could not open.
                finish(null);
            }
        });
    };
})();
