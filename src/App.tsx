import { useEffect, useState } from "react";
import { api, onNavigate, type Bot } from "./api";
import { Avatar, AlertsBar, AlertsCard, ErrorBanner, Icon, LoginDialog, Modal, QuotaMeters, UiProvider } from "./components";
import { useAsync, useCoreEvent } from "./util";
import { BotView, BotEditor } from "./views/BotView";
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
  const [newBot, setNewBot] = useState(false);
  const bots = useAsync(api.botsList, []);
  const projects = useAsync(api.projectsList, []);

  useCoreEvent((e) => {
    if (e.type === "bot_status") bots.setData((bs) => bs && bs.map((b) => (b.id === e.bot_id ? { ...b, status: e.status as Bot["status"] } : b)));
  });

  useEffect(() => {
    const go = (link: string | null) => {
      // h[ae]rness: links of earlier releases used the misspelled scheme.
      if (link && /^h[ae]rness:\/\/stats\/?$/.test(link)) return setRoute({ view: "stats" });
      const m = link?.match(/^h[ae]rness:\/\/(bot|task)\/(\d+)/);
      if (m) setRoute(m[1] === "task" ? { view: "task", taskId: +m[2] } : { view: "bot", botId: +m[2] });
    };
    const a = onNavigate((n) => go(n.kind === "stats" ? "harness://stats" : `harness://${n.kind}/${n.id}`));
    return () => void a.then((u) => u());
  }, []);

  const sel = (r: Route) => JSON.stringify(r) === JSON.stringify(route);

  return (
    <div className="app">
      <nav className="sidebar">
        <div className="brand">IOTI</div>
        <div className="section">
          <span><Icon name="robot" /> {t.app.bots}</span>
          <button className="ghost small" aria-label={t.app.newBot} title={t.app.newBot} onClick={() => setNewBot(true)}><Icon name="plus" /></button>
        </div>
        {bots.data?.map((b) => (
          <div key={b.id} className={`nav-item ${sel({ view: "bot", botId: b.id }) ? "active" : ""}`} onClick={() => setRoute({ view: "bot", botId: b.id })}>
            <Avatar avatar={b.avatar} name={b.name} status={b.status} size={26} />
            <div className="nav-text">
              <div>{b.name}</div>
              <div className="muted small">{b.title || t.botStatus[b.status]}</div>
            </div>
          </div>
        ))}
        {bots.error && <div className="error small">{bots.error}</div>}
        <div className="spacer" />
        <QuotaMeters onOpen={() => setRoute({ view: "stats", tab: "providers" })} />
        <div className={`nav-item ${route.view === "forget" ? "active" : ""}`} onClick={() => setRoute({ view: "forget" })}><Icon name="broom" /> {t.app.forget}</div>
        <div className={`nav-item ${route.view === "stats" ? "active" : ""}`} onClick={() => setRoute({ view: "stats" })}><Icon name="chart-histogram" /> {t.app.stats}</div>
        <div className={`nav-item ${route.view === "settings" ? "active" : ""}`} onClick={() => setRoute({ view: "settings" })}><Icon name="settings" /> {t.app.settings}</div>
      </nav>
      <main className="main">
        <ErrorBanner />
        <AlertsBar onOpenStats={() => setRoute({ view: "stats" })} />
        {route.view === "home" && <Home bots={bots.data ?? []} onNewBot={() => setNewBot(true)} onOpenStats={() => setRoute({ view: "stats" })} />}
        {route.view === "bot" && <BotView key={route.botId} botId={route.botId} onChanged={bots.reload} onOpenTask={(taskId) => setRoute({ view: "task", taskId })} onForget={() => setRoute({ view: "forget", botId: route.botId })} onDeleted={() => { bots.reload(); setRoute({ view: "home" }); }} />}
        {route.view === "task" && <TaskView key={route.taskId} taskId={route.taskId} bots={bots.data ?? []} projects={projects.data ?? []} onOpenBot={(botId) => setRoute({ view: "bot", botId })} />}
        {route.view === "forget" && <ForgetView bots={bots.data ?? []} initialBotId={route.botId} />}
        {route.view === "stats" && <StatsView key={route.tab ?? ""} initialTab={route.tab} bots={bots.data ?? []} projects={projects.data ?? []} onOpen={(kind, id) => setRoute(kind === "task" ? { view: "task", taskId: id } : { view: "bot", botId: id })} />}
        {route.view === "settings" && <SettingsView onProjectsChanged={projects.reload} />}
      </main>
      <TaskTray bots={bots.data ?? []} openTaskId={route.view === "task" ? route.taskId : null} onOpen={(taskId) => setRoute({ view: "task", taskId })} onOpenBot={(botId) => setRoute({ view: "bot", botId })} />
      {newBot && (
        <Modal title={t.app.newBot} onClose={() => setNewBot(false)}>
          <BotEditor onSaved={(b) => { setNewBot(false); bots.reload(); setRoute({ view: "bot", botId: b.id }); }} />
        </Modal>
      )}
      <LoginDialog />
    </div>
  );
}

function Home({ bots, onNewBot, onOpenStats }: { bots: Bot[]; onNewBot: () => void; onOpenStats: () => void }) {
  return (
    <div className="page">
      <h2>IOTI</h2>
      <p className="muted">{t.app.homeIntro}</p>
      <div className="row">
        <button onClick={onNewBot}><Icon name="robot" /> {t.app.newBot}</button>
      </div>
      <p className="muted">{t.app.homeCounts(bots.length)}</p>
      <AlertsCard onOpenStats={onOpenStats} />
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
