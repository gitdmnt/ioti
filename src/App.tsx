import { useEffect, useState } from "react";
import { api, onNavigate, type Bot } from "./api";
import { Avatar, AlertsBar, ContextMenu, ErrorBanner, Icon, LoginDialog, Modal, QuotaMeters, UiProvider, useUi } from "./components";
import { afterHide, HIDDEN_BOTS_KEY } from "./hiddenBots";
import { moveBefore, moveStep } from "./reorder";
import { useAsync, useCoreEvent } from "./util";
import { BotView, BotEditor, type BotTab } from "./views/BotView";
import { ForgetView } from "./views/Forget";
import { StatsView, type StatsTab } from "./views/Stats";
import { SettingsView } from "./views/Settings";
import { TaskTray, TaskView } from "./views/TaskView";
import { LANG_KEY, langPref, setLangPref, t, useLang, type LangPref } from "./i18n";
import "./App.css";

export type Route =
  | { view: "bot"; botId: number }
  | { view: "task"; taskId: number }
  | { view: "forget"; botId?: number }
  | { view: "stats"; tab?: StatsTab }
  | { view: "settings" }
  | { view: "home" };

function Shell() {
  const [route, setRoute] = useState<Route>({ view: "home" });
  const [botTab, setBotTab] = useState<BotTab>("chat");
  const openBotChat = (botId: number) => { setBotTab("chat"); setRoute({ view: "bot", botId }); };
  const [newBot, setNewBot] = useState(false);
  const bots = useAsync(api.botsList, []);
  const projects = useAsync(api.projectsList, []);
  const ui = useUi();
  // Bots left out of the sidebar (they keep working); null until the setting is read, so they never flash in.
  const [hidden, setHidden] = useState<number[] | null>(null);
  useEffect(() => void api.settingsGet<number[]>(HIDDEN_BOTS_KEY).then((v) => setHidden(v ?? []), () => setHidden([])), []);
  const saveHidden = (ids: number[]) => {
    setHidden(ids);
    api.settingsSet(HIDDEN_BOTS_KEY, ids).catch((e) => {
      ui.error(String(e));
      api.settingsGet<number[]>(HIDDEN_BOTS_KEY).then((v) => setHidden(v ?? []), () => {});
    });
  };
  const shown = hidden ? (bots.data ?? []).filter((b) => !hidden.includes(b.id)) : [];
  const [menu, setMenu] = useState<{ id: number; x: number; y: number } | null>(null);
  const hide = (id: number) => {
    saveHidden([...(hidden ?? []), id]);
    if (route.view !== "bot" || route.botId !== id) return;
    const next = afterHide(shown.map((b) => b.id), id);
    if (next == null) setRoute({ view: "home" });
    else setRoute({ view: "bot", botId: next });
  };

  useCoreEvent((e) => {
    if (e.type === "bot_changed") bots.reload();
    if (e.type === "bot_status") bots.setData((bs) => bs && bs.map((b) => (b.id === e.bot_id ? { ...b, status: e.status as Bot["status"] } : b)));
    if (e.type === "bot_unread") bots.setData((bs) => bs && bs.map((b) => (b.id === e.bot_id ? { ...b, unread: e.unread } : b)));
  });

  // The shown conversation is read while the window is focused (the shell reports the focus).
  const openBot = route.view === "bot" ? route.botId : null;
  useEffect(() => void api.botOpen(openBot).catch(() => {}), [openBot]);

  useEffect(() => {
    const go = (link: string | null) => {
      // h[ae]rness: links of earlier releases used the misspelled scheme.
      if (link && /^h[ae]rness:\/\/stats\/?$/.test(link)) return setRoute({ view: "stats" });
      const m = link?.match(/^h[ae]rness:\/\/(bot|task)\/(\d+)/);
      if (m) { if (m[1] === "task") setRoute({ view: "task", taskId: +m[2] }); else openBotChat(+m[2]); }
    };
    const a = onNavigate((n) => go(n.kind === "stats" ? "harness://stats" : `harness://${n.kind}/${n.id}`));
    return () => void a.then((u) => u());
  }, []);

  // Sidebar drag and drop: `drop` is the row the dragged bot would land next to.
  const [drag, setDrag] = useState<number | null>(null);
  const [drop, setDrop] = useState<{ id: number; after: boolean } | null>(null);
  const saveOrder = (ids: number[]) => {
    const cur = bots.data ?? [];
    if (ids.every((id, i) => cur[i]?.id === id)) return;
    bots.setData(() => ids.map((id) => cur.find((b) => b.id === id)!));
    api.botsReorder(ids).catch(() => bots.reload());
  };
  const endDrag = () => { setDrag(null); setDrop(null); };

  const sel = (r: Route) => JSON.stringify(r) === JSON.stringify(route);

  return (
    <div className="app">
      <nav className="sidebar">
        <div className="sidebar-bots">
          {shown.map((b) => (
            <div
              key={b.id}
              tabIndex={0}
              draggable
              className={`nav-item bot ${sel({ view: "bot", botId: b.id }) ? "active" : ""} ${drag === b.id ? "dragging" : ""} ${drop?.id === b.id ? (drop.after ? "drop-after" : "drop-before") : ""}`}
              title={t.app.reorderHint}
              onClick={() => setRoute({ view: "bot", botId: b.id })}
              onKeyDown={(e) => {
                if (e.target !== e.currentTarget) return;
                if (e.key === "Enter") setRoute({ view: "bot", botId: b.id });
                else if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
                  e.preventDefault();
                  saveOrder(moveStep((bots.data ?? []).map((x) => x.id), b.id, e.key === "ArrowUp" ? -1 : 1, shown.map((x) => x.id)));
                }
              }}
              onDragStart={(e) => { e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", String(b.id)); setDrag(b.id); }}
              onDragOver={(e) => {
                if (drag === null) return;
                e.preventDefault();
                const r = e.currentTarget.getBoundingClientRect();
                const after = e.clientY > r.top + r.height / 2;
                if (drop?.id !== b.id || drop.after !== after) setDrop({ id: b.id, after });
              }}
              onDrop={(e) => {
                e.preventDefault();
                if (drag !== null && drop) saveOrder(moveBefore((bots.data ?? []).map((x) => x.id), drag, drop.id, drop.after));
                endDrag();
              }}
              onDragEnd={endDrag}
              onContextMenu={(e) => {
                e.preventDefault();
                // The context-menu key gives no pointer position: open the menu at the row.
                const r = e.currentTarget.getBoundingClientRect();
                setMenu(e.clientX || e.clientY ? { id: b.id, x: e.clientX, y: e.clientY } : { id: b.id, x: r.left + r.width / 2, y: r.bottom });
              }}
            >
              <Avatar avatar={b.avatar} name={b.name} status={b.status} unread={b.unread} size={32} />
              <div className="nav-text">
                <div className="nav-name">{b.name}</div>
                <div className="muted small">{b.title || t.botStatus[b.status]}</div>
              </div>
            </div>
          ))}
          <button className="ghost add" aria-label={t.app.newBot} title={t.app.newBot} onClick={() => setNewBot(true)}><Icon name="plus" /></button>
          {bots.error && <div className="error small">{bots.error}</div>}
        </div>
        {menu && <ContextMenu x={menu.x} y={menu.y} onClose={() => setMenu(null)} items={[{ label: t.app.hideBot, icon: "eye-crossed", onSelect: () => hide(menu.id) }]} />}
        <QuotaMeters onOpen={() => setRoute({ view: "stats", tab: "providers" })} />
        <div className="navs">
          <div className={`nav-item ${route.view === "forget" ? "active" : ""}`} onClick={() => setRoute({ view: "forget" })}>{t.app.forget}</div>
          <div className={`nav-item ${route.view === "stats" ? "active" : ""}`} onClick={() => setRoute({ view: "stats" })}>{t.app.stats}</div>
          <div className={`nav-item ${route.view === "settings" ? "active" : ""}`} onClick={() => setRoute({ view: "settings" })}>{t.app.settings}</div>
        </div>
      </nav>
      {/* The well: the centre is one level below the wallpaper (App.css). */}
      <div className="well"><main className="main">
        <ErrorBanner />
        <AlertsBar onOpenStats={() => setRoute({ view: "stats" })} />
        {route.view === "home" && <Home bots={bots.data ?? []} onNewBot={() => setNewBot(true)} />}
        {route.view === "bot" && <BotView key={route.botId} botId={route.botId} tab={botTab} onTabChange={setBotTab} bots={bots.data ?? []} onChanged={bots.reload} onOpenTask={(taskId) => setRoute({ view: "task", taskId })} onForget={() => setRoute({ view: "forget", botId: route.botId })} onDeleted={() => { bots.reload(); setRoute({ view: "home" }); }} onOpenScreen={(s) => setRoute(s === "settings" ? { view: "settings" } : s === "usage" ? { view: "stats", tab: "providers" } : { view: "stats" })} />}
        {route.view === "task" && <TaskView key={route.taskId} taskId={route.taskId} bots={bots.data ?? []} projects={projects.data ?? []} onOpenBot={openBotChat} />}
        {route.view === "forget" && <ForgetView bots={bots.data ?? []} initialBotId={route.botId} />}
        {route.view === "stats" && <StatsView key={route.tab ?? ""} initialTab={route.tab} bots={bots.data ?? []} projects={projects.data ?? []} onOpen={(kind, id) => kind === "task" ? setRoute({ view: "task", taskId: id }) : openBotChat(id)} />}
        {route.view === "settings" && <SettingsView onProjectsChanged={projects.reload} bots={bots.data ?? []} hiddenBots={hidden ?? []} onUnhideBot={(id) => saveHidden((hidden ?? []).filter((x) => x !== id))} />}
      </main></div>
      <TaskTray bots={bots.data ?? []} openTaskId={route.view === "task" ? route.taskId : null} onOpen={(taskId) => setRoute({ view: "task", taskId })} onOpenBot={openBotChat} />
      {newBot && (
        <Modal title={t.app.newBot} onClose={() => setNewBot(false)}>
          <BotEditor onSaved={(b) => { setNewBot(false); bots.reload(); openBotChat(b.id); }} />
        </Modal>
      )}
      <LoginDialog />
    </div>
  );
}

function Home({ bots, onNewBot }: { bots: Bot[]; onNewBot: () => void }) {
  return (
    <div className="page">
      <h2>IOTI</h2>
      <p className="muted">{t.app.homeIntro}</p>
      <div className="row">
        <button onClick={onNewBot}><Icon name="robot" /> {t.app.newBot}</button>
      </div>
      <p className="muted">{t.app.homeCounts(bots.length)}</p>
    </div>
  );
}

export default function App() {
  // Reading the language here re-renders the whole tree on a switch, so every `t.*` and formatter picks it up.
  useLang();
  useEffect(() => {
    // The setting is the source of truth; localStorage only caches it for the first paint.
    api.settingsGet<LangPref>(LANG_KEY).then((v) => v && v !== langPref() && setLangPref(v), () => {});
  }, []);
  return (
    <UiProvider>
      <Shell />
    </UiProvider>
  );
}
