//! Desktop shell: tray residency, hide-on-close, deep links, CoreEvent forwarding, OS notifications and Dock badge.

use std::sync::{Arc, Mutex};

use ioti_core::i18n::{self, Lang, Msg};
use ioti_core::{Core, CoreEvent, Notification};
use serde::Serialize;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Manager, WebviewWindow, WindowEvent};
use tauri_plugin_deep_link::DeepLinkExt;
use tauri_plugin_notification::NotificationExt;

pub const MAIN: &str = "main";
const TRAY: &str = "main";

/// The language the tray menu was last built in.
static TRAY_LANG: Mutex<Option<Lang>> = Mutex::new(None);

/// Payload of the `navigate` event (deep links). `id` is None for `harness://stats`.
#[derive(Clone, Serialize)]
pub struct Navigate {
    pub kind: String,
    pub id: Option<i64>,
}

pub fn main_window(app: &AppHandle) -> Option<WebviewWindow> {
    app.get_webview_window(MAIN)
}

pub fn show_main(app: &AppHandle) {
    if let Some(w) = main_window(app) {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

fn tray_menu(app: &AppHandle, lang: Lang) -> tauri::Result<Menu<tauri::Wry>> {
    let show = MenuItem::with_id(app, "show", Msg::TrayShow.text(lang), true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", Msg::TrayQuit.text(lang), true, None::<&str>)?;
    Menu::with_items(app, &[&show, &quit])
}

fn ui_lang(app: &AppHandle) -> Lang {
    app.try_state::<crate::AppState>()
        .map_or_else(i18n::system_lang, |s| i18n::lang(&s.core))
}

pub fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
    let lang = ui_lang(app);
    let menu = tray_menu(app, lang)?;
    *TRAY_LANG.lock().unwrap_or_else(|e| e.into_inner()) = Some(lang);
    let mut tray = TrayIconBuilder::with_id(TRAY)
        .tooltip("IOTI")
        .menu(&menu)
        .show_menu_on_left_click(true)
        .on_menu_event(|app, ev| match ev.id().as_ref() {
            "show" => show_main(app),
            "quit" => app.exit(0),
            _ => {}
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    Ok(())
}

/// Rebuilds the tray menu when the UI language changed: after `ui_language` is set, and when the main window
/// gains focus (under `system`, the OS language may have changed meanwhile).
pub fn refresh_tray(app: &AppHandle) {
    let lang = ui_lang(app);
    // The lock is not held while building: menu calls may wait on the main thread.
    if *TRAY_LANG.lock().unwrap_or_else(|e| e.into_inner()) == Some(lang) {
        return;
    }
    let Some(tray) = app.tray_by_id(TRAY) else {
        return;
    };
    match tray_menu(app, lang).and_then(|m| tray.set_menu(Some(m))) {
        Ok(()) => *TRAY_LANG.lock().unwrap_or_else(|e| e.into_inner()) = Some(lang),
        Err(e) => tracing::warn!("tray menu: {e}"),
    }
}

/// Closing the main window hides it; the app keeps working in the tray.
pub fn on_window_event(window: &tauri::Window, event: &WindowEvent) {
    if window.label() != MAIN {
        return;
    }
    match event {
        WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            let _ = window.hide();
        }
        WindowEvent::Focused(focused) => {
            let app = window.app_handle();
            if *focused {
                refresh_tray(app);
            }
            if let Some(s) = app.try_state::<crate::AppState>()
                && let Err(e) = ioti_core::unread::set_focused(&s.core, *focused)
            {
                tracing::warn!("unread focus: {e:#}");
            }
        }
        _ => {}
    }
}

/// `harness://bot/<id>`, `harness://task/<id>`, `harness://stats`.
pub fn parse_link(url: &str) -> Option<Navigate> {
    let rest = url.strip_prefix("harness://")?.trim_end_matches('/');
    if rest == "stats" {
        return Some(Navigate {
            kind: rest.to_string(),
            id: None,
        });
    }
    let (kind, id) = rest.split_once('/')?;
    if !matches!(kind, "bot" | "task") {
        return None;
    }
    Some(Navigate {
        kind: kind.to_string(),
        id: Some(id.parse().ok()?),
    })
}

pub fn open_link(app: &AppHandle, url: &str) {
    match parse_link(url) {
        Some(nav) => {
            show_main(app);
            let _ = app.emit_to(MAIN, "navigate", nav);
        }
        None => tracing::warn!(url, "ignoring unknown deep link"),
    }
}

pub fn setup_deep_links(app: &AppHandle) {
    let handle = app.clone();
    app.deep_link().on_open_url(move |ev| {
        for url in ev.urls() {
            open_link(&handle, url.as_str());
        }
    });
    if let Ok(Some(urls)) = app.deep_link().get_current() {
        for url in urls {
            open_link(app, url.as_str());
        }
    }
}

/// Forwards every CoreEvent to the webview and renders notifications/badge natively.
///
/// Runs on a thread of its own, not a tokio task: a task woken by `send` lands in the sender's worker LIFO
/// slot, so any synchronous work after an emit (DB mutex waits, git) stalled the forwarder. Only stream deltas
/// are ever dropped for a slow subscriber (`ioti_core::events`); when they are, `core-resync` tells the webview
/// to re-read its live data (the live turn of a transcript would be garbled).
pub fn forward_events(app: AppHandle, core: Arc<Core>) {
    let mut rx = core.events.subscribe();
    let spawned = std::thread::Builder::new()
        .name("core-events".into())
        .spawn(move || {
            loop {
                let ev = match rx.blocking_recv() {
                    Ok(ev) => ev,
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                        tracing::warn!(
                            n,
                            "core-event forwarder dropped stream deltas; asking the webview to resync"
                        );
                        let _ = app.emit_to(MAIN, "core-resync", ());
                        continue;
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                };
                match &ev {
                    CoreEvent::Notification(n) => notify(&app, n),
                    CoreEvent::Badge { count } => set_badge(&app, *count),
                    _ => {}
                }
                let _ = app.emit_to(MAIN, "core-event", &ev);
            }
        });
    if let Err(e) = spawned {
        tracing::error!("core-event forwarder thread: {e}");
    }
}

pub fn window_focused(app: &AppHandle) -> bool {
    main_window(app)
        .is_some_and(|w| w.is_visible().unwrap_or(false) && w.is_focused().unwrap_or(false))
}

/// OS notification with sound. While the window is in front nothing is sent: every kind already shows
/// in the app (task tray, the unread mark of a bot, alerts bar, quota meters), and the Dock badge and Discord
/// are separate.
pub fn notify(app: &AppHandle, n: &Notification) {
    if window_focused(app) {
        tracing::debug!(title = n.title, "notification skipped (window focused)");
        return;
    }
    let sound = if cfg!(target_os = "macos") {
        "NSUserNotificationDefaultSoundName"
    } else {
        "default"
    };
    let mut builder = app
        .notification()
        .builder()
        .title(&n.title)
        .body(&n.body)
        .sound(sound);
    if let Some(link) = &n.link {
        builder = builder.extra(LINK, link);
    }
    match builder.show() {
        Ok(()) => tracing::debug!(title = n.title, "notification -> OS"),
        Err(e) => tracing::warn!("os notification failed: {e}"),
    }
}

/// The key of a notification's deep link in its `extra` data.
const LINK: &str = "link";

/// A click on an OS notification opens its deep link (a bot's reply opens that conversation).
pub fn setup_notification_clicks(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.notification().on_action(move |a| {
        let link = a
            .notification()
            .and_then(|n| n.extra().get(LINK))
            .and_then(|l| l.as_str());
        if let ("tap", Some(link)) = (a.action_id(), link) {
            open_link(&handle, link);
        }
    });
}

pub fn set_badge(app: &AppHandle, count: u32) {
    if let Some(w) = main_window(app) {
        let res = w.set_badge_count((count > 0).then_some(count as i64));
        tracing::debug!(count, ok = res.is_ok(), "dock badge");
    }
}

/// Debug builds with `HARNESS_SELFTEST=1`: exercises notification, badge and hide-on-close once, logging each step.
#[cfg(debug_assertions)]
pub fn selftest(app: AppHandle, core: Arc<Core>) {
    if ioti_router::env_var("HARNESS_SELFTEST").is_none() {
        return;
    }
    tauri::async_runtime::spawn(async move {
        let pause = || tokio::time::sleep(std::time::Duration::from_secs(3));
        pause().await;
        core.emit(CoreEvent::Notification(Notification {
            kind: ioti_core::NotificationKind::RoutineResult,
            title: "IOTI selftest".into(),
            body: "OS notification + Dock badge check".into(),
            link: Some("harness://stats".into()),
            bot_id: None,
            ..Default::default()
        }));
        core.emit(CoreEvent::Badge { count: 3 });
        pause().await;
        let Some(w) = main_window(&app) else { return };
        tracing::info!(
            visible = w.is_visible().unwrap_or(false),
            "selftest: closing main window"
        );
        let _ = w.close();
        pause().await;
        tracing::info!(
            visible = w.is_visible().unwrap_or(false),
            "selftest: after close (app still running)"
        );
        show_main(&app);
        tracing::info!(
            visible = w.is_visible().unwrap_or(false),
            "selftest: after tray Show action"
        );
    });
}

#[cfg(test)]
mod tests {
    use super::parse_link;

    #[test]
    fn parses_deep_links() {
        let n = parse_link("harness://bot/3/").unwrap();
        assert_eq!((n.kind.as_str(), n.id), ("bot", Some(3)));
        let n = parse_link("harness://task/7").unwrap();
        assert_eq!((n.kind.as_str(), n.id), ("task", Some(7)));
        assert_eq!(parse_link("harness://stats").unwrap().id, None);
        assert!(parse_link("harness://foo/1").is_none());
        assert!(parse_link("harness://issue/12").is_none());
        assert!(parse_link("https://task/1").is_none());
        assert!(parse_link("harness://task/x").is_none());
    }
}
