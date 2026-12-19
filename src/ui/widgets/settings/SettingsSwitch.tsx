import { useId, type MouseEventHandler, type ReactNode } from "react";

interface SettingsSwitchProps {
    checked: boolean;
    label: string;
    onClick: MouseEventHandler<HTMLButtonElement>;
    disabled?: boolean;
    id?: string;
    title?: string;
    descriptionId?: string;
    controlsId?: string;
    className?: string;
    pressed?: boolean;
}

export function SettingsSwitch({ checked, label, onClick, disabled, id, title, descriptionId, controlsId, className = "", pressed }: SettingsSwitchProps) {
    return (
        <button id={id} type="button" className={"settings-switch " + className}
            {...(pressed ? { "aria-pressed": checked } : { role: "switch", "aria-checked": checked })}
            aria-label={label} aria-describedby={descriptionId} aria-controls={controlsId}
            title={title} disabled={disabled} onClick={onClick} />
    );
}

export function SettingsSwitchRow({ icon, description, detail, className = "", ...props }: SettingsSwitchProps & {
    icon?: ReactNode;
    description?: string;
    // Pass null deliberately when the detail is closed so the switch keeps
    // the same DOM and focus while its associated controls appear/disappear.
    detail?: ReactNode;
}) {
    const descriptionId = useId();
    const copy = (
        <div className="settings-option-copy">
            {icon && <span aria-hidden="true">{icon}</span>}
            <div>
                <div className="settings-caption">{props.label}</div>
                {description && <p id={descriptionId} className="settings-description">{description}</p>}
            </div>
        </div>
    );
    const toggle = <SettingsSwitch {...props} descriptionId={description ? descriptionId : undefined} />;

    if (detail !== undefined) return (
        <div className={"settings-row " + className}>
            <div className="settings-line">{copy}{toggle}</div>
            {detail}
        </div>
    );

    return <div className={"settings-line settings-row " + className}>{copy}{toggle}</div>;
}
