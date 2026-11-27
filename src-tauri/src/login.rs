//! Bridges router's `LoginUi` to the webview: URLs open in the browser, device codes and paste prompts show in a dialog.

use std::collections::HashMap;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

use futures::future::BoxFuture;
use ioti_router::auth::LoginUi;
use serde::Serialize;
use tauri::{AppHandle, Emitter};
use tauri_plugin_opener::OpenerExt;
use tokio::sync::oneshot;

use crate::shell::MAIN;

/// Payload of the `login-ui` event.
#[derive(Clone, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum LoginUiEvent {
    OpenUrl {
        provider: String,
        url: String,
    },
    DeviceCode {
        provider: String,
        code: String,
        url: String,
    },
    /// Answer with `login_prompt_reply(id, value)`; `value: null` cancels.
    Prompt {
        provider: String,
        id: u64,
        message: String,
    },
    /// The prompt is no longer needed (e.g. the browser callback arrived first).
    PromptClosed {
        provider: String,
        id: u64,
    },
    /// The login flow ended (success or failure); the UI closes its dialog.
    Done {
        provider: String,
    },
}

/// Pending paste-code prompts, keyed by prompt id.
#[derive(Default)]
pub struct Prompts {
    next: AtomicU64,
    pending: Mutex<HashMap<u64, oneshot::Sender<Option<String>>>>,
}

impl Prompts {
    pub fn reply(&self, id: u64, value: Option<String>) -> bool {
        match self.pending.lock().unwrap().remove(&id) {
            Some(tx) => tx.send(value).is_ok(),
            None => false,
        }
    }
}

pub struct WebviewLoginUi<'a> {
    pub app: AppHandle,
    pub provider: String,
    pub prompts: &'a Prompts,
}

impl WebviewLoginUi<'_> {
    pub fn emit(&self, ev: LoginUiEvent) {
        let _ = self.app.emit_to(MAIN, "login-ui", ev);
    }
}

/// Removes a pending prompt and tells the UI to close it when the prompt future is dropped unanswered.
struct PromptGuard<'a, 'b> {
    ui: &'a WebviewLoginUi<'b>,
    id: u64,
}

impl Drop for PromptGuard<'_, '_> {
    fn drop(&mut self) {
        if self
            .ui
            .prompts
            .pending
            .lock()
            .unwrap()
            .remove(&self.id)
            .is_some()
        {
            self.ui.emit(LoginUiEvent::PromptClosed {
                provider: self.ui.provider.clone(),
                id: self.id,
            });
        }
    }
}

impl LoginUi for WebviewLoginUi<'_> {
    fn open_url(&self, url: &str) {
        if let Err(e) = self.app.opener().open_url(url, None::<&str>) {
            tracing::warn!("open login url: {e}");
        }
        self.emit(LoginUiEvent::OpenUrl {
            provider: self.provider.clone(),
            url: url.to_string(),
        });
    }

    fn show_device_code(&self, code: &str, url: &str) {
        if let Err(e) = self.app.opener().open_url(url, None::<&str>) {
            tracing::warn!("open device url: {e}");
        }
        self.emit(LoginUiEvent::DeviceCode {
            provider: self.provider.clone(),
            code: code.to_string(),
            url: url.to_string(),
        });
    }

    fn prompt<'a>(&'a self, message: &'a str) -> BoxFuture<'a, anyhow::Result<String>> {
        Box::pin(async move {
            let id = self.prompts.next.fetch_add(1, Ordering::Relaxed);
            let (tx, rx) = oneshot::channel();
            self.prompts.pending.lock().unwrap().insert(id, tx);
            let _guard = PromptGuard { ui: self, id };
            self.emit(LoginUiEvent::Prompt {
                provider: self.provider.clone(),
                id,
                message: message.to_string(),
            });
            match rx.await {
                Ok(Some(v)) => Ok(v),
                _ => anyhow::bail!("login cancelled"),
            }
        })
    }
}
