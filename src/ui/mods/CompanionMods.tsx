import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, Trash2, X } from "lucide-react";
import { activeModIds, companionAction, getMemoryEnabled, listMemories, listMods, loadMod, type CharacterRecord, type ModManifest } from "@/lib/kokoro-bridge";
import { chatApplication } from "@/lib/chat/application";
import { SettingsSwitch } from "../widgets/settings/SettingsSwitch";
import { Select } from "@/components/ui/select";
import { fortuneIndex, isCompanion, localDay, readCompanionData, reminder, scheduledNotices,
  type CompanionData, type CompanionId, type Note } from "./companion-tools";
import { modCopy } from "./mod-metadata";
import "./companion.css";

const enabledKey = "kokoro.enabledCompanions";
let restoring: Promise<void> | undefined;

async function restoreTools() {
  const saved = localStorage.getItem(enabledKey)?.split(",").filter(isCompanion) ?? [];
  if (!saved.length) return;
  const installed = await listMods();
  for (const id of saved) {
    if (installed.some(mod => mod.id === id && mod.layout === "companion.json")) {
      await loadMod(id).catch(console.warn);
    }
  }
}

type Notice = ReturnType<typeof scheduledNotices>["notices"][number];

function writingPrompt(id: CompanionId, character: CharacterRecord, language: string, subject: string): string {
    const task = id === "joint-diary" ? "Write a short first-person diary about our conversation."
      : id === "companion-letters" ? "Write me a personal letter reflecting on this memory."
      : "Comment briefly on this song by title and artist. Do not claim to hear audio.";
    return [character.name, character.persona.slice(0, 1200), task, "Reply in " + language + ". Use only supplied details.", subject].join("\n");
}

function recentConversation(character: CharacterRecord) {
  const view = chatApplication.getSnapshot();
  if (view.character_id !== character.id) return "";
  return view.messages.filter(m => ["user", "assistant"].includes(m.role))
    .slice(-12).map(m => m.role + ": " + m.content.slice(0, 380)).join("\n");
}

export function CompanionMods({ character }: { character: CharacterRecord }) {
  const { t, i18n } = useTranslation();
  const [manifests, setManifests] = useState<ModManifest[]>([]);
  const toolName = (id: string) => {
    const manifest = manifests.find(item => item.id === id);
    return manifest ? modCopy(manifest, i18n.resolvedLanguage ?? i18n.language).name : id;
  };
  const [enabled, setEnabled] = useState<string[]>([]);
  const [opened, open] = useState<CompanionId>();
  const key = "kokoro.companions." + character.id;
  const [data, setData] = useState(() => readCompanionData(key));
  const [alerts, setAlerts] = useState<Notice[]>([]);
  const [failed, setFailed] = useState(false);
  const latest = useRef(data);
  function save(next: CompanionData) {
    latest.current = next;
    setData(next);
    try { localStorage.setItem(key, JSON.stringify(next)); setFailed(false); }
    catch { setFailed(true); }
  }
  useEffect(() => {
    let version = 0;
    const refresh = () => {
      const request = ++version;
      void Promise.all([activeModIds(), listMods()]).then(([ids, installed]) => {
        if (version !== request) return;
        setManifests(installed);
        const tools = ids.filter(isCompanion);
        setEnabled(previous => previous.join(",") === tools.join(",") ? previous : tools);
        localStorage.setItem(enabledKey, tools.join(","));
        setAlerts(current => current.filter(item => tools.includes(item.id)));
        open(current => current && tools.includes(current) ? current : undefined);
      }).catch(console.warn);
    };
    const show = (event: Event) => {
      const id = (event as CustomEvent<string>).detail;
      if (isCompanion(id)) open(id);
    };
    let live = true;
    restoring ??= restoreTools().catch(console.warn);
    void restoring.then(() => {
      if (!live) return;
      window.addEventListener("kokoro:mod-state-changed", refresh);
      refresh();
    });
    window.addEventListener("kokoro:open-companion", show);
    return () => {
      live = false;
      version++;
      window.removeEventListener("kokoro:open-companion", show);
      window.removeEventListener("kokoro:mod-state-changed", refresh);
    };
  }, []);
  useEffect(() => {
    if (!enabled.length) return;
    const tick = () => {
      const result = scheduledNotices(latest.current, enabled, Date.now());
      if (result.data !== latest.current) save(result.data);
      if (result.notices.length) setAlerts(list => [...list, ...result.notices]);
    };
    tick();
    const timer = window.setInterval(tick, 10000);
    window.addEventListener("focus", tick);
    return () => { window.clearInterval(timer); window.removeEventListener("focus", tick); };
  }, [enabled]);
  const lastTrack = useRef("");
  const retryAt = useRef(new Map<string, number>());
  const automatic = data.automatic;
  useEffect(() => {
    const active = enabled.filter(isCompanion).filter(id => automatic?.[id]);
    if (!active.length) return;
    let stopped = false;
    let timeout: number | undefined;
    const attempts = retryAt.current;
    async function check() {
      for (const id of active) {
        if (stopped) return;
        const date = new Date();
        const day = localDay(date.getTime());
        const previous = latest.current.entries[id]?.[0]?.day;
        if (id === "joint-diary" && (previous === day || date.getHours() < 21)) continue;
        if (id === "companion-letters" && previous && Date.parse(day) - Date.parse(previous) < 7 * 86400000) continue;
        if ((attempts.get(id) ?? 0) > Date.now()) continue;
        try {
          let subject = "";
          if (id === "music-companion") {
            subject = await companionAction(id);
            if (!subject || subject === lastTrack.current) continue;
            lastTrack.current = subject;
          } else if (id === "joint-diary") {
            subject = recentConversation(character);
          } else if (id === "companion-letters" && await getMemoryEnabled()) {
            subject = (await listMemories(character.id, 1)).memories[0]?.content ?? "";
          }
          if (!subject || stopped) continue;
          attempts.set(id, Date.now() + (id === "music-companion" ? 120000 : 3600000));
          const result = await companionAction(id, writingPrompt(id, character, i18n.language, subject));
          if (stopped) return;
          const entry = { id: crypto.randomUUID(), day, text: result };
          const old = latest.current;
          save({ ...old, entries: { ...old.entries, [id]: [entry, ...(old.entries[id] ?? [])] } });
          setAlerts(items => [...items, { id, key: entry.id, message: result }]);
        } catch {
          attempts.set(id, Date.now() + 300000);
        }
      }
      if (!stopped) timeout = window.setTimeout(check, active.includes("music-companion") ? 15000 : 60000);
    }
    void check();
    return () => { stopped = true; window.clearTimeout(timeout); };
  }, [enabled, automatic, character.id, character.name, character.persona, i18n.language]);

  const notice = alerts[0];
  const dismiss = () => setAlerts(items => items.slice(1));
  return <>
    {notice && <aside className="companion-notice" role="status">
      <button onClick={() => { open(notice.id); dismiss(); }}>
        <strong>{character.name} · {toolName(notice.id)}</strong>
        <span>{notice.message || t("companions." + (notice.id === "memory-capsule" ? "ready" : notice.key))}</span>
      </button>
      <button onClick={dismiss} aria-label={t("contentLibrary.cancel")}><X size={16} /></button>
    </aside>}
    {opened && enabled.includes(opened) && <ToolPanel title={toolName(opened)} key={opened} id={opened} character={character}
      data={data} failed={failed} update={edit => save(edit(latest.current))} close={() => open(undefined)} />}
  </>;
}

function ToolPanel({ title, id, data, character, update, close, failed }: {
  title: string; id: CompanionId; data: CompanionData; character: CharacterRecord; failed: boolean;
  update: (edit: (previous: CompanionData) => CompanionData) => void; close: () => void;
}) {
  const { t, i18n } = useTranslation();
  const label = (name: string) => t("companions." + name);
  const modal = useRef<HTMLDialogElement>(null);
  const [text, setText] = useState("");
  const [date, setDate] = useState("");
  const [info, setInfo] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [memories, setMemories] = useState<string[]>([]);
  const [selected, setSelected] = useState("0");
  const live = useRef(false);
  const today = localDay(Date.now());
  const notes = data.entries[id] ?? [];
  const edit = (fn: (items: Note[]) => Note[]) => update(previous => ({
    ...previous, entries: { ...previous.entries, [id]: fn(previous.entries[id] ?? []) },
  }));
  function add(value: string, day = today, due?: number) {
    const item = { id: crypto.randomUUID(), text: value, day, due };
    edit(items => [item, ...items]);
    setText(""); setDate(""); setError("");
  }
  useEffect(() => {
    live.current = true;
    const dialog = modal.current!;
    dialog.showModal();
    if (id === "companion-letters") {
      void getMemoryEnabled().then(enabled => enabled ? listMemories(character.id, 30) : null)
        .then(result => setMemories(result?.memories.map(item => item.content) ?? [])).catch(() => setError("failure"));
    }
    let timeout: number | undefined;
    let stopped = false;
    async function poll() {
      try {
        const result = await companionAction(id);
        if (!stopped) { setInfo(result); setError(""); }
      } catch { if (!stopped) { setInfo(""); setError(id === "music-companion" ? "mediaHelp" : "failure"); } }
      if (!stopped) timeout = window.setTimeout(poll, id === "system-monitor" ? 2500 : 5000);
    }
    if (id === "music-companion" || id === "system-monitor") void poll();
    return () => { stopped = true; live.current = false; window.clearTimeout(timeout); dialog.close(); };
  }, [id, character.id]);

  async function generate() {
    let subject = text.trim();
    if (id === "joint-diary") {
      subject = recentConversation(character);
    } else if (id === "companion-letters") subject = memories[Number(selected)] ?? "";
    else if (id === "music-companion") subject = info;
    if (!subject) { setError("empty"); return; }
    const prompt = id === "weather-assistant" ? subject : writingPrompt(id, character, i18n.language, subject);
    setBusy(true); setError("");
    try {
      const result = await companionAction(id, prompt);
      if (live.current) {
        if (id === "weather-assistant") setInfo(result);
        else add(result);
      }
    } catch { if (live.current) setError("failure"); }
    finally { if (live.current) setBusy(false); }
  }

  const dated = id === "memory-capsule" || id === "smart-reminders";
  const capsule = id === "memory-capsule";
  const todo = id === "todo-list";
  const water = id === "water-reminders";
  const writing = ["joint-diary", "companion-letters", "music-companion"].includes(id);
  const field = (hint: string) => <input required maxLength={id === "weather-assistant" ? 80 : 1000}
    aria-label={hint} placeholder={hint} value={text} onChange={e => setText(e.target.value)} />;
  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    if (!text.trim()) return;
    if (id === "weather-assistant") { void generate(); return; }
    if (id === "smart-reminders" && !date) {
      const parsed = reminder(text, Date.now());
      if (!parsed) { setError("chooseDate"); return; }
      add(parsed.text, today, parsed.due);
    } else if (capsule || id === "smart-reminders") {
      const due = new Date(date).getTime();
      if (!Number.isFinite(due) || due <= Date.now()) { setError("chooseDate"); return; }
      add(text.trim(), today, due);
    } else add(text.trim(), date || today);
  };
  return <dialog ref={modal} className="companion-panel" aria-label={title} onCancel={close}>
    <header><h2>{title}</h2><button onClick={close} aria-label={t("contentLibrary.cancel")}><X size={18} /></button></header>
    {id === "daily-greetings" && (["morning", "night"] as const).map(period =>
      <label key={period}>{label(period)}<input type="time" value={data[period]} onChange={event => {
        const value = event.target.value;
        if (value) update(old => ({ ...old, [period]: value }));
      }} /></label>)}
    {water && <>
      <Select value={String(data.minutes)} ariaLabel={label("interval")} options={[15,30,45,60,90,120].map(n => ({value:String(n), label:n+" "+label("min")}))}
        onChange={value => update(old => ({...old, minutes:Number(value), nextDrink:Date.now()+Number(value)*60000}))} />
      <small>{label("interval")} · {new Date(data.nextDrink).toLocaleTimeString()}</small>
      <button onClick={() => update(old => ({...old, nextDrink:Date.now()+old.minutes*60000,
        entries:{...old.entries,[id]:[{id:crypto.randomUUID(),day:today,text:label("drink")},...notes.filter(item=>item.day===today)]}}))}>
        {label("drank")} · {notes.filter(item => item.day === today).length}</button>
    </>}
    {id === "daily-fortune" && <div className="companion-reading">
      {notes[0]?.day === today ? notes[0].text : <button onClick={() => {
        const draw = label("fortune" + fortuneIndex(character.id, today, 8));
        edit(() => [{ id: crypto.randomUUID(), day: today, text: draw }]);
      }}>{label("draw")}</button>}
    </div>}
    {(dated || todo || id === "weather-assistant") && <form onSubmit={submit}>
      {field(id === "smart-reminders" ? label("example") : id === "weather-assistant" ? label("city") : title)}
      {dated && <input aria-label={label("date")} type="datetime-local"
        value={date} required={id !== "smart-reminders"} onChange={e => setDate(e.target.value)} />}
      <button disabled={busy}>{id === "weather-assistant" ? label("query") : label("add")}</button>
    </form>}
    {id === "weather-assistant" && <small>{label("weatherInfo")} · <a href="https://open-meteo.com/" target="_blank" rel="noreferrer">Open-Meteo</a></small>}
    {(info || (id === "music-companion" && !error)) && <output>{info || label("noSong")}</output>}
    {id === "companion-letters" && (memories.length ? <Select value={selected} ariaLabel={label("memory")}
      options={memories.map((memory, index) => ({ value: String(index), label: memory }))}
      onChange={setSelected} /> : <p>{label("empty")}</p>)}
    {writing && <>
      <small>{label("share")} · {label(id === "joint-diary" ? "recent" : id === "music-companion" ? "song" : "memory")}</small>
      <label className="companion-automatic">
        <span>{label("auto-" + id)}</span>
        <SettingsSwitch label={label("auto-" + id)} checked={!!data.automatic?.[id]}
          onClick={() => update(old => ({
            ...old, automatic: { ...old.automatic, [id]: !old.automatic?.[id] },
          }))} />
      </label>
      <button disabled={busy || (id === "music-companion" && !info) || (id === "companion-letters" && !memories.length)}
        onClick={() => void generate()}>{busy ? "…" : label("generate")}</button>
    </>}
    {(dated || water || id === "daily-greetings") && <small>{label("schedule")}</small>}
    {todo && notes.length > 0 && <progress value={notes.filter(n => n.done).length} max={notes.length} />}
    {(error || failed) && <p role="alert">{label(failed ? "storage" : error)}</p>}
    {!water && id !== "daily-fortune" && notes.map(note => {
      const locked = capsule && !note.done && (note.due ?? 0) > Date.now();
      return <article key={note.id}>
        {todo && <button aria-label={label("done")} aria-pressed={!!note.done} onClick={() => edit(items => items.map(n => n.id === note.id ? {...n,done:!n.done} : n))}>
          <Check size={16} /></button>}
        <div><small>{note.due ? new Date(note.due).toLocaleString() : note.day}
          {note.done && !todo && " · " + label("done")}</small>
          <p className={todo && note.done ? "line-through opacity-60" : ""}>{locked ? label("sealed") : note.text}</p>
        </div>
        <button aria-label={t("common.actions.delete")} onClick={() => edit(items => items.filter(n => n.id !== note.id))}><Trash2 size={15} /></button>
      </article>;
    })}
  </dialog>;
}
