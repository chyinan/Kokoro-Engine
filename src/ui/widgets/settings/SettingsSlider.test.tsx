// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SettingsSlider } from "./SettingsSlider";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
});
afterEach(() => {
    act(() => root.unmount());
    container.remove();
});

function setRange(input: HTMLInputElement, value: string) {
    act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
    });
}

describe("SettingsSlider", () => {
    it("renders a labelled native range and updates its fill and units with the controlled value", () => {
        function Example() {
            const [value, setValue] = useState(10);
            return (
                <>
                    <label htmlFor="seconds">Capture interval</label>
                    <p id="limit-help">Lower values capture more frequently.</p>
                    <SettingsSlider id="seconds" min={5} max={25} step={5} value={value}
                        onChange={event => setValue(event.target.valueAsNumber)}
                        descriptionId="limit-help" formatValue={seconds => seconds + " seconds"} />
                </>
            );
        }

        act(() => root.render(<Example />));
        const input = container.querySelector<HTMLInputElement>('input[type="range"]')!;
        const slider = input.parentElement!;
        expect(input.type).toBe("range");
        expect(input.labels?.[0]?.textContent).toBe("Capture interval");
        expect(input.getAttribute("aria-describedby")).toBe("limit-help");
        expect(input.getAttribute("aria-valuetext")).toBe("10 seconds");
        expect(slider.style.getPropertyValue("--slider-position")).toBe("25%");

        setRange(input, "5");
        expect(input.getAttribute("aria-valuetext")).toBe("5 seconds");
        expect(slider.style.getPropertyValue("--slider-position")).toBe("0%");
        setRange(input, "25");
        expect(input.getAttribute("aria-valuetext")).toBe("25 seconds");
        expect(slider.style.getPropertyValue("--slider-position")).toBe("100%");
    });

    it("paints a stored out-of-range value at the native bound without changing settings", () => {
        const onChange = vi.fn();
        act(() => root.render(<SettingsSlider id="custom" min={5} max={60} step={5}
            value={90} disabled onChange={onChange} formatValue={value => value + " seconds"} />));
        const input = container.querySelector<HTMLInputElement>('input[type="range"]')!;
        expect(input.disabled).toBe(true);
        expect(input.valueAsNumber).toBe(60);
        expect(input.getAttribute("aria-valuetext")).toBe("60 seconds");
        expect(input.parentElement!.style.getPropertyValue("--slider-position")).toBe("100%");
        expect(onChange).not.toHaveBeenCalled();

        act(() => root.render(<SettingsSlider id="custom" min={5} max={100} step={5} value={90} onChange={onChange} />));
        expect(input.disabled).toBe(false);
        expect(input.valueAsNumber).toBe(90);
        expect(input.hasAttribute("aria-valuetext")).toBe(false);
        expect(onChange).not.toHaveBeenCalled();
    });
});
