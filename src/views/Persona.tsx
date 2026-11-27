import { useEffect, useRef, useState } from "react";
import { api, type PersonaFile } from "../api";
import { Icon } from "../components";
import { t } from "../i18n";
import { useAutoSave } from "../fields";
import { useAsync } from "../util";

/** Editor for a Markdown file that is rendered verbatim into the prompt (SOUL.md, USER.md). It saves once typing
 *  pauses and when it is left; an edit made elsewhere since loading (the bot, the memory update) is not overwritten. */
function PersonaEditor({ title, hint, load, save, deps, max }: { title: string; hint: string; load: () => Promise<PersonaFile>; save: (text: string) => Promise<void>; deps: unknown[]; max?: number }) {
  const file = useAsync(load, deps);
  const [text, setText] = useState("");
  /** The file's text as last loaded or saved here. */
  const base = useRef<string | null>(null);
  /** The file's text written elsewhere, while this edit waits for Reload or Overwrite. */
  const [conflict, setConflict] = useState<string | null>(null);
  const q = useAutoSave<string>(async (next) => {
    const current = (await load()).text;
    // Shown under the field until Reload or Overwrite (not in the error banner too).
    if (current !== base.current && current !== next) return setConflict(current);
    await save(next);
    base.current = next;
  }, { keep: false });
  useEffect(() => {
    if (!file.data) return;
    setText(file.data.text);
    base.current = file.data.text;
    setConflict(null);
  }, [file.data]);
  if (file.error) return <div className="error">{file.error}</div>;
  const f = file.data;
  if (!f) return <div className="muted">{t.common.loading}</div>;
  const n = [...text].length;
  const limit = max ?? f.max_chars;
  const over = limit != null && n > limit;
  const change = (next: string) => {
    setText(next);
    if (conflict == null) q.schedule(next);
  };
  const leave = () => {
    if (conflict == null && text !== base.current) q.stage(text);
    void q.flush();
  };
  const overwrite = () => {
    base.current = conflict;
    setConflict(null);
    q.stage(text);
    void q.flush();
  };
  const reload = () => void q.flush().then(file.reload);
  return (
    <div className="card form">
      <h4>{title}</h4>
      <p className="muted small">{hint} <code>{f.path}</code></p>
      <textarea rows={14} spellCheck={false} value={text} onChange={(e) => change(e.target.value)} onBlur={leave} className="mono" />
      {conflict != null && <p className="error">{t.persona.conflict}</p>}
      <div className="row">
        <span className={over ? "small attention" : "muted small"}>
          {t.persona.chars(n, limit ?? null)}{over ? t.persona.over : ""}
        </span>
        <div className="spacer" />
        {conflict != null && <button onClick={overwrite}><Icon name="disk" /> {t.persona.overwrite}</button>}
        <button className="ghost" onClick={conflict != null ? () => { q.discard(); file.reload(); } : reload}><Icon name="refresh" /> {t.persona.reload}</button>
      </div>
    </div>
  );
}

export function SoulEditor({ botId }: { botId: number }) {
  return (
    <PersonaEditor
      title="SOUL.md"
      hint={t.persona.soulHint}
      load={() => api.soulGet(botId)}
      save={(text) => api.soulSet(botId, text)}
      deps={[botId]}
    />
  );
}

/** `max`: the size limit as currently edited in Settings (overrides the one loaded with the file). */
export function UserMdEditor({ max }: { max?: number }) {
  return (
    <PersonaEditor
      title="USER.md"
      hint={t.persona.userHint}
      load={api.userMdGet}
      save={api.userMdSet}
      deps={[]}
      max={max}
    />
  );
}
