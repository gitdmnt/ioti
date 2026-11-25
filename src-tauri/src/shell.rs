//! Desktop shell: tray residency, hide-on-close, deep links, CoreEvent forwarding, OS notifications and Dock badge.

use std::sync::Arc;

use core_lib::{Core, CoreEvent, Notification};
use serde::Serialize;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Manager, WebviewWindow, WindowEvent};
use tauri_plugin_deep_link::DeepLinkExt;
use tauri_plugin_notification::NotificationExt;

pub const MAIN: &str = "main";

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

pub fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "Show my-harness", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &quit])?;
    let mut tray = TrayIconBuilder::with_id("main")
        .tooltip("my-harness")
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

/// Closing the main window hides it; the app keeps consuming issues in the tray.
pub fn on_window_event(window: &tauri::Window, event: &WindowEvent) {
    if let WindowEvent::CloseRequested { api, .. } = event
        && window.label() == MAIN
    {
        api.prevent_close();
        let _ = window.hide();
    }
}

/// `harness://issue/<id>`, `harness://bot/<id>`, `harness://task/<id>`, `harness://stats`.
/// The misspelled `herness://` of earlier releases is still accepted (old notifications).
pub fn parse_link(url: &str) -> Option<Navigate> {
    let rest = url
        .strip_prefix("harness://")
        .or_else(|| url.strip_prefix("herness://"))?
        .trim_end_matches('/');
    if rest == "stats" {
        return Some(Navigate {
            kind: rest.to_string(),
            id: None,
        });
    }
    let (kind, id) = rest.split_once('/')?;
    if !matches!(kind, "issue" | "bot" | "task") {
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
pub fn forward_events(app: AppHandle, core: Arc<Core>) {
    let mut rx = core.events.subscribe();
    tauri::async_runtime::spawn(async move {
        loop {
            let ev = match rx.recv().await {
                Ok(ev) => ev,
                Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                    tracing::warn!(n, "core-event forwarder lagged");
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
}

fn window_focused(app: &AppHandle) -> bool {
    main_window(app)
        .is_some_and(|w| w.is_visible().unwrap_or(false) && w.is_focused().unwrap_or(false))
}

/// OS notification with sound, or an in-app toast while the user is looking at the app.
pub fn notify(app: &AppHandle, n: &Notification) {
    if window_focused(app) {
        tracing::debug!(
            title = n.title,
            "notification -> in-app toast (window focused)"
        );
        let _ = app.emit_to(MAIN, "toast", n);
        return;
    }
    let sound = if cfg!(target_os = "macos") {
        "NSUserNotificationDefaultSoundName"
    } else {
        "default"
    };
    match app
        .notification()
        .builder()
        .title(&n.title)
        .body(&n.body)
        .sound(sound)
        .show()
    {
        Ok(()) => tracing::debug!(title = n.title, "notification -> OS"),
        Err(e) => tracing::warn!("os notification failed: {e}"),
    }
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
    if router::env_var("HARNESS_SELFTEST").is_none() {
        return;
    }
    tauri::async_runtime::spawn(async move {
        let pause = || tokio::time::sleep(std::time::Duration::from_secs(3));
        pause().await;
        core.emit(CoreEvent::Notification(Notification {
            kind: core_lib::NotificationKind::RoutineResult,
            title: "my-harness selftest".into(),
            body: "OS notification + Dock badge check".into(),
            link: Some("harness://stats".into()),
            issue_id: None,
            bot_id: None,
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
        let n = parse_link("harness://issue/12").unwrap();
        assert_eq!((n.kind.as_str(), n.id), ("issue", Some(12)));
        let n = parse_link("harness://bot/3/").unwrap();
        assert_eq!((n.kind.as_str(), n.id), ("bot", Some(3)));
        let n = parse_link("harness://task/7").unwrap();
        assert_eq!((n.kind.as_str(), n.id), ("task", Some(7)));
        assert_eq!(parse_link("harness://stats").unwrap().id, None);
        assert!(parse_link("harness://foo/1").is_none());
        assert!(parse_link("https://issue/1").is_none());
        assert!(parse_link("harness://issue/x").is_none());
        assert_eq!(parse_link("herness://issue/5").unwrap().id, Some(5));
    }
}
