import { useLayoutEffect, useRef, type ChangeEventHandler } from "react";
import { clsx } from "clsx";
import "./settings-slider.css";

interface SettingsSliderProps {
    id: string;
    min: number;
    max: number;
    step: number;
    value: number | string;
    onChange: ChangeEventHandler<HTMLInputElement>;
    descriptionId?: string;
    formatValue?: (value: number) => string;
    disabled?: boolean;
    className?: string;
}

export function SettingsSlider({ id, min, max, step, value, onChange, descriptionId, formatValue, disabled, className }: SettingsSliderProps) {
    const sliderRef = useRef<HTMLSpanElement>(null);
    const inputRef = useRef<HTMLInputElement>(null);

    useLayoutEffect(() => {
        const input = inputRef.current;
        const slider = sliderRef.current;
        if (!input || !slider) return;
        // Range inputs clamp and snap incoming values, including legacy values
        // that sit between steps. Use that same value to paint the rail but do
        // not write the sanitized value back to settings just by displaying it.
        const current = input.valueAsNumber;
        const position = max > min && Number.isFinite(current) ? (current - min) / (max - min) : 0;
        slider.style.setProperty("--slider-position", Math.min(1, Math.max(0, position)) * 100 + "%");
        if (formatValue && Number.isFinite(current)) input.setAttribute("aria-valuetext", formatValue(current));
        else input.removeAttribute("aria-valuetext");
    }, [value, min, max, step, formatValue]);

    return (
        <span ref={sliderRef} className={clsx("settings-slider", className)}>
            <span className="settings-slider__rail" aria-hidden="true"><span className="settings-slider__fill" /></span>
            <input
                ref={inputRef}
                className="settings-slider__input"
                type="range"
                id={id}
                min={min}
                max={max}
                step={step}
                value={value}
                onChange={onChange}
                disabled={disabled}
                aria-describedby={descriptionId}
            />
        </span>
    );
}
