import { useEffect, useState } from "react";
import { api, type PersonaFile } from "../api";
import { Icon, useToast } from "../components";
import { attempt, useAsync } from "../util";

/** Editor for a Markdown file that is rendered verbatim into the prompt (SOUL.md, USER.md). */
function PersonaEditor({ title, hint, load, save, deps, max }: { title: string; hint: string; load: () => Promise<PersonaFile>; save: (text: string) => Promise<void>; deps: unknown[]; max?: number }) {
  const file = useAsync(load, deps);
  const [text, setText] = useState("");
  const toast = useToast();
  useEffect(() => { if (file.data) setText(file.data.text); }, [file.data]);
  if (file.error) return <div className="error">{file.error}</div>;
  const f = file.data;
  if (!f) return <div className="muted">Loading…</div>;
  const n = [...text].length;
  const limit = max ?? f.max_chars;
  const over = limit != null && n > limit;
  const submit = () =>
    attempt(async () => {
      await save(text);
      file.setData({ ...f, text });
      toast.push({ title: `Saved ${title}`, kind: "info" });
    }, toast.error);
  return (
    <div className="card form">
      <h4>{title}</h4>
      <p className="muted small">{hint} <code>{f.path}</code></p>
      <textarea rows={14} spellCheck={false} value={text} onChange={(e) => setText(e.target.value)} style={{ fontFamily: "SF Mono, Menlo, monospace", fontSize: 12 }} />
      <div className="row">
        <span className={over ? "small" : "muted small"} style={over ? { color: "var(--warn)" } : undefined}>
          {n}{limit != null ? ` / ${limit}` : ""} characters{over ? " (over the limit: the next consolidation tidies it)" : ""}
        </span>
        <div className="spacer" />
        <button className="ghost" disabled={text === f.text} onClick={() => setText(f.text)}><Icon name="undo" /> Revert</button>
        <button className="ghost" onClick={file.reload}><Icon name="refresh" /> Reload</button>
        <button disabled={text === f.text} onClick={submit}><Icon name="disk" /> Save</button>
      </div>
    </div>
  );
}

export function SoulEditor({ botId }: { botId: number }) {
  return (
    <PersonaEditor
      title="SOUL.md"
      hint="This bot's persona, tone and conduct, placed near the top of its system prompt. Changes apply from the bot's next compaction epoch; the bot may edit it too."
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
      hint="Who you are (name, preferences, working style), shared by every bot and its sub-agents. Changes apply from each bot's next compaction epoch. Bots and the memory update pass keep it current."
      load={api.userMdGet}
      save={api.userMdSet}
      deps={[]}
      max={max}
    />
  );
}
