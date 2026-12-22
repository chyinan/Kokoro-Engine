// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { formatOccasionDay } from "./AnniversaryDate";
import { AnniversaryList, AnniversarySync } from "./AnniversaryList";
import { getMemoryEnabled, listMemories, setTodayAnniversaries } from "@/lib/kokoro-bridge";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
vi.mock("react-i18next", () => ({useTranslation: () => ({t:(key:string)=>key,i18n:{language:"zh"}})}));
vi.mock("@/lib/generated/ipc", () => ({events:{memoryUpdated:{listen:async()=>()=>{}}}}));
vi.mock("@/lib/kokoro-bridge",()=>({
  getMemoryEnabled:vi.fn(async()=>true),
  listMemories:vi.fn(async (_id:string,_limit:number,offset:number)=>({total:2,memories:[{
    id:offset+1,content:offset ? "2月2日是我们的纪念日" : "可能是2月2日生日",tier:"core",status:"active",
  }]})),
  setTodayAnniversaries:vi.fn(async()=>{}),
}));

it("scans past the first page, sends only confirmed occasions and refreshes on a new local day", async()=>{
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026,1,2,23,59,40));
  const root=createRoot(document.createElement("div"));
  try {
    await act(async()=>root.render(<AnniversarySync characterId="alice"/>));
    expect(listMemories).toHaveBeenCalledWith("alice",200,1);
    expect(setTodayAnniversaries).toHaveBeenLastCalledWith("alice","2026-02-02",["2月2日是我们的纪念日"]);
    await act(async()=>{await vi.advanceTimersByTimeAsync(60000);});
    expect(setTodayAnniversaries).toHaveBeenLastCalledWith("alice","2026-02-03",[]);
    vi.mocked(getMemoryEnabled).mockResolvedValueOnce(false);
    vi.mocked(listMemories).mockClear();
    await act(async()=>{window.dispatchEvent(new Event("kokoro:calendar-changed"));await vi.advanceTimersByTimeAsync(200);});
    expect(listMemories).not.toHaveBeenCalled();
  } finally {act(()=>root.unmount()); vi.useRealTimers();}
});

it("accepts manual dates and keeps ignored suggestions out of subsequent scans",async()=>{
  vi.useFakeTimers();
  const host=document.createElement("div");
  const root=createRoot(host);
  try {
    await act(async()=>root.render(<AnniversaryList characterId="bob"/>));
    expect(host.querySelectorAll("article")).toHaveLength(2);
    await act(async()=>{
      host.querySelector<HTMLButtonElement>('button[aria-label="calendar.remove"]')!.click();
      await vi.advanceTimersByTimeAsync(200);
    });
    const edit = (input:HTMLInputElement,value:string) => act(()=>{
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value")!.set!.call(input,value);
      input.dispatchEvent(new Event("input",{bubbles:true}));
    });
    edit(host.querySelector("input")!,"First song");
    expect(host.querySelector('input[type="date"]')).toBeNull();
    const dialog = host.querySelector("dialog")!;
    dialog.showModal = vi.fn();
    dialog.close = vi.fn();
    act(() => host.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!.click());
    act(() => dialog.querySelector<HTMLButtonElement>('button[aria-pressed]')!.click());
    expect(host.querySelector('[aria-haspopup="dialog"]')?.textContent).toMatch(/年.*月1日/);
    await act(async()=>{
      host.querySelector("form")!.dispatchEvent(new Event("submit",{bubbles:true,cancelable:true}));
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(host.textContent).toContain("First song");
    expect(host.querySelectorAll("article")).toHaveLength(2);
  } finally {act(()=>root.unmount());vi.useRealTimers();localStorage.clear();}
});

it("formats full dates and yearless occasions in the selected UI language", () => {
  expect(formatOccasionDay("2026-01-02", "zh")).toBe("2026年1月2日");
  expect(formatOccasionDay("02-29", "zh")).toBe("2月29日");
  expect(formatOccasionDay("02-29", "en")).toBe("February 29");
  expect(formatOccasionDay("2026-01-02", "ja")).toBe("2026年1月2日");
});
