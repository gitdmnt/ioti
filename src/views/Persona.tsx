import { useEffect, useState } from "react";
import { api, type PersonaFile } from "../api";
import { Icon, useToast } from "../components";
import { t } from "../i18n";
import { attempt, useAsync } from "../util";

/** Editor for a Markdown file that is rendered verbatim into the prompt (SOUL.md, USER.md). */
function PersonaEditor({ title, hint, load, save, deps, max }: { title: string; hint: string; load: () => Promise<PersonaFile>; save: (text: string) => Promise<void>; deps: unknown[]; max?: number }) {
  const file = useAsync(load, deps);
  const [text, setText] = useState("");
  const toast = useToast();
  useEffect(() => { if (file.data) setText(file.data.text); }, [file.data]);
  if (file.error) return <div className="error">{file.error}</div>;
  const f = file.data;
  if (!f) return <div className="muted">{t.common.loading}</div>;
  const n = [...text].length;
  const limit = max ?? f.max_chars;
  const over = limit != null && n > limit;
  const submit = () =>
    attempt(async () => {
      await save(text);
      file.setData({ ...f, text });
      toast.push({ title: t.persona.saved(title), kind: "info" });
    }, toast.error);
  return (
    <div className="card form">
      <h4>{title}</h4>
      <p className="muted small">{hint} <code>{f.path}</code></p>
      <textarea rows={14} spellCheck={false} value={text} onChange={(e) => setText(e.target.value)} style={{ fontFamily: "SF Mono, Menlo, monospace", fontSize: 12 }} />
      <div className="row">
        <span className={over ? "small" : "muted small"} style={over ? { color: "var(--accent)", fontWeight: 600 } : undefined}>
          {t.persona.chars(n, limit ?? null)}{over ? t.persona.over : ""}
        </span>
        <div className="spacer" />
        <button className="ghost" disabled={text === f.text} onClick={() => setText(f.text)}><Icon name="undo" /> {t.persona.revert}</button>
        <button className="ghost" onClick={file.reload}><Icon name="refresh" /> {t.persona.reload}</button>
        <button disabled={text === f.text} onClick={submit}><Icon name="disk" /> {t.common.save}</button>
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
