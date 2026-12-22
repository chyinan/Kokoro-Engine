// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { CompanionMods } from "./CompanionMods";
import { companionIds, openCompanion } from "./companion-tools";
import { companionAction, type CharacterRecord } from "@/lib/kokoro-bridge";

vi.mock("@/lib/kokoro-bridge", () => ({
  activeModIds: async () => [...companionIds], listMods:async()=>companionIds.map(id=>({ id, name:id, locales:{en:{name:"Localized "+id,description:"Info"}} })), loadMod:vi.fn(),
  getMemoryEnabled:async()=>true, listMemories:async()=>({memories:[{content:"selected note"}]}),
  companionAction:vi.fn(async () => "result"),
}));
vi.mock("@/lib/chat/application",()=>({chatApplication:{getSnapshot:()=>({
  character_id:"sample", messages:[{role:"user",content:"first concert"}],
})}}));
vi.mock("react-i18next",()=>({useTranslation:()=>({t:(key:string)=>key,i18n:{language:"en"}})}));
Object.assign(globalThis,{IS_REACT_ACT_ENVIRONMENT:true});

it("opens every companion tool, isolates character data, and requires a user choice to generate",async()=>{
  const host=document.createElement("div");
  document.body.append(host);
  const root=createRoot(host);
  const character={id:"sample", name:"A", persona:"A"} as CharacterRecord;
  const show = async (id:string) => act(async()=>{openCompanion(id);});
  Object.assign(HTMLDialogElement.prototype, {showModal(this: HTMLDialogElement){this.open=true;},close(this: HTMLDialogElement){this.open=false;}});
  try {
    await act(async()=>root.render(<CompanionMods character={character}/>));
    for (const id of companionIds) {
      await show(id);
      expect(host.querySelector("dialog")?.getAttribute("aria-label")).toBe("Localized "+id);
      if (["music-companion", "joint-diary", "companion-letters"].includes(id)) {
        const toggle = host.querySelector<HTMLButtonElement>('button.settings-switch[role="switch"]');
        expect(toggle?.getAttribute("aria-checked")).toBe("false");
        expect(host.querySelector('input[type="checkbox"]')).toBeNull();
      }
    }
    expect(vi.mocked(companionAction).mock.calls.every(([id])=>["music-companion","system-monitor"].includes(id))).toBe(true);
    await show("music-companion");
    const toggle = host.querySelector<HTMLButtonElement>('button[role="switch"]')!;
    await act(async () => toggle.click());
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    await act(async () => toggle.click());
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    await show("joint-diary");
    await act(async()=>host.querySelector<HTMLButtonElement>("dialog > button")!.click());
    expect(companionAction).toHaveBeenCalledWith("joint-diary",expect.stringContaining("first concert"));
    expect(localStorage.getItem("kokoro.companions.sample")).toContain("result");
    await act(async()=>root.render(<CompanionMods key="another" character={{...character,id:"another"}}/>));
    await show("joint-diary");
    expect(host.textContent).not.toContain("result");
  } finally {
    act(()=>root.unmount());
    host.remove();
    localStorage.clear();
  }
});
