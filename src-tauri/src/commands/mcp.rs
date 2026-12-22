use ioti_core::mcp_config::{self, Config, Connection, ServerConfig};
use ioti_router::auth::SignInStatus;
use tauri::{AppHandle, State};

use super::{Res, blocking};
use crate::AppState;
use crate::login::{LoginUiEvent, WebviewLoginUi};

/// Where Duralu (`md.duralu`) writes its MCP endpoint, in that app's data directory on this system.
#[tauri::command]
pub fn mcp_default_discovery_path() -> String {
    ioti_platform::dirs::data("md.duralu")
        .map(|dir| dir.join("mcp-endpoint.json").to_string_lossy().into_owned())
        .unwrap_or_default()
}

#[tauri::command]
pub async fn mcp_config_get(state: State<'_, AppState>) -> Res<Config> {
    blocking(&state, |core| mcp_config::get(core)).await
}

/// A saved server the edit renamed: its credentials go with it to the new name.
#[derive(serde::Deserialize)]
pub struct Rename {
    old: String,
    new: String,
}

/// Saves the whole MCP config (the settings save it without a button, each time a field is left).
#[tauri::command]
pub async fn mcp_config_set(
    state: State<'_, AppState>,
    config: Config,
    renames: Option<Vec<Rename>>,
) -> Res<()> {
    let renames = renames.unwrap_or_default();
    // An in-memory credential store would lose the secret at the next start.
    if state.auth_error.is_some() && (has_secrets(&config) || !renames.is_empty()) {
        return Err(anyhow::anyhow!(
            "the credential store is unavailable, so MCP credentials cannot be saved"
        )
        .into());
    }
    Ok(set_renaming(&state.core, config, &renames).await?)
}

fn has_secrets(config: &Config) -> bool {
    config.servers.iter().any(|s| match &s.connection {
        Connection::Http { token, .. } => token.as_deref().is_some_and(|t| !t.is_empty()),
        Connection::Stdio { env, .. } => !env.is_empty(),
        Connection::Discovery { .. } => false,
    })
}

const fn secret_kind(connection: &Connection) -> Option<&'static str> {
    match connection {
        Connection::Http { .. } => Some("token"),
        Connection::Stdio { .. } => Some("env"),
        Connection::Discovery { .. } => None,
    }
}

/// `mcp_config::set` with each renamed server's stored token or env moved to its new name (copied into the
/// config, which stores it under the new name, then taken off the old one). An empty token in `config` never
/// reaches `set` (which would remove the stored one): removing a credential is not an edit of the form.
async fn set_renaming(
    core: &ioti_core::Core,
    mut config: Config,
    renames: &[Rename],
) -> anyhow::Result<()> {
    for server in &mut config.servers {
        if let Connection::Http { token, .. } = &mut server.connection
            && token.as_deref() == Some("")
        {
            *token = None;
        }
    }
    let previous = mcp_config::get(core)?;
    let mut moved = Vec::new();
    for rename in renames {
        anyhow::ensure!(
            previous.servers.iter().any(|s| s.name == rename.old),
            "MCP server `{}` is not saved",
            rename.old
        );
        anyhow::ensure!(
            !previous.servers.iter().any(|s| s.name == rename.new),
            "MCP server `{}` already exists",
            rename.new
        );
        let server = config
            .servers
            .iter_mut()
            .find(|s| s.name == rename.new)
            .ok_or_else(|| {
                anyhow::anyhow!("renamed MCP server `{}` is not in the config", rename.new)
            })?;
        let Some(kind) = secret_kind(&server.connection) else {
            continue;
        };
        // A credential left under the new name (by a removed server) would silently attach to this one.
        anyhow::ensure!(
            core.auth
                .credential(&format!("mcp:{}:{kind}", rename.new))
                .await
                .is_none(),
            "credentials of an earlier MCP server named `{}` are still stored; pick another name",
            rename.new
        );
        let Some(secret) = core
            .auth
            .credential(&format!("mcp:{}:{kind}", rename.old))
            .await
        else {
            continue;
        };
        match &mut server.connection {
            Connection::Http { token, .. } if token.is_none() => *token = Some(secret),
            Connection::Stdio { env, .. } if env.is_empty() => {
                *env = serde_json::from_str(&secret)?
            }
            _ => {}
        }
        moved.push(format!("mcp:{}:{kind}", rename.old));
    }
    mcp_config::set(core, &config)?;
    for key in moved {
        core.auth.remove(&key)?;
    }
    // A sign-in cannot move (its client secret is not readable): the renamed server signs in again, and the old
    // name keeps nothing a later server of that name would pick up.
    for rename in renames {
        let signed = previous.servers.iter().any(|s| {
            s.name == rename.old && matches!(s.connection, Connection::Http { oauth: Some(_), .. })
        });
        if signed {
            mcp_config::sign_out(core, &rename.old)?;
            core.auth
                .set_client_secret(&format!("mcp:{}", rename.old), None)?;
        }
    }
    Ok(())
}

/// Gives bot `bot_id` the saved server `server` (`on`) or takes it away, leaving the rest of the config as saved.
#[tauri::command]
pub async fn mcp_bot_server_set(
    state: State<'_, AppState>,
    bot_id: i64,
    server: String,
    on: bool,
) -> Res<()> {
    blocking(&state, move |core| {
        set_bot_server(core, bot_id, &server, on)
    })
    .await
}

fn set_bot_server(
    core: &ioti_core::Core,
    bot_id: i64,
    server: &str,
    on: bool,
) -> anyhow::Result<()> {
    let mut config = mcp_config::get(core)?;
    let s = config
        .servers
        .iter_mut()
        .find(|s| s.name == server)
        .ok_or_else(|| anyhow::anyhow!("MCP server `{server}` is not saved"))?;
    s.bot_ids.retain(|id| *id != bot_id);
    if on {
        s.bot_ids.push(bot_id);
    }
    mcp_config::set(core, &config)
}

#[tauri::command]
pub async fn mcp_test(state: State<'_, AppState>, server: ServerConfig) -> Res<Vec<String>> {
    Ok(mcp_config::test_connection(&state.core, &server).await?)
}

/// Signs in to the saved HTTP server `name` with its OAuth client; progress reaches the webview as `login-ui`
/// events, ending with `done`.
#[tauri::command]
pub async fn mcp_sign_in(
    app: AppHandle,
    state: State<'_, AppState>,
    name: String,
) -> Res<SignInStatus> {
    let ui = WebviewLoginUi {
        app,
        provider: name.clone(),
        prompts: &state.prompts,
    };
    let res = mcp_config::sign_in(&state.core, &name, &ui).await;
    ui.emit(LoginUiEvent::Done { provider: name });
    Ok(res?)
}

/// The sign-in of server `name`, or `null` when it is not signed in.
#[tauri::command]
pub async fn mcp_sign_in_status(
    state: State<'_, AppState>,
    name: String,
) -> Res<Option<SignInStatus>> {
    blocking(&state, move |core| mcp_config::sign_in_status(core, &name)).await
}

#[tauri::command]
pub async fn mcp_sign_out(state: State<'_, AppState>, name: String) -> Res<()> {
    blocking(&state, move |core| mcp_config::sign_out(core, &name)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    fn core() -> Arc<ioti_core::Core> {
        let dir = std::env::temp_dir().join(format!(
            "ioti-mcp-test-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let llm = Arc::new(ioti_router::ScriptedLlm::default());
        crate::testutil::open(
            dir,
            llm,
            Arc::new(ioti_router::Catalog::from_models(vec![])),
        )
        .unwrap()
    }

    fn http(name: &str, token: Option<&str>) -> Config {
        Config {
            servers: vec![ServerConfig {
                name: name.into(),
                bot_ids: vec![],
                connection: Connection::Http {
                    url: "http://127.0.0.1:1234/mcp".into(),
                    token: token.map(Into::into),
                    oauth: None,
                },
            }],
            projects: vec![],
        }
    }

    fn rename(old: &str, new: &str) -> Vec<Rename> {
        vec![Rename {
            old: old.into(),
            new: new.into(),
        }]
    }

    #[tokio::test]
    async fn a_rename_moves_the_token() {
        let core = core();
        set_renaming(&core, http("old", Some("secret")), &[])
            .await
            .unwrap();
        set_renaming(&core, http("new", None), &rename("old", "new"))
            .await
            .unwrap();
        assert_eq!(
            core.auth.credential("mcp:new:token").await.as_deref(),
            Some("secret")
        );
        assert_eq!(core.auth.credential("mcp:old:token").await, None);
        assert_eq!(mcp_config::get(&core).unwrap().servers[0].name, "new");
    }

    #[tokio::test]
    async fn an_empty_token_keeps_the_stored_one() {
        let core = core();
        set_renaming(&core, http("s", Some("secret")), &[])
            .await
            .unwrap();
        set_renaming(&core, http("s", Some("")), &[]).await.unwrap();
        assert_eq!(
            core.auth.credential("mcp:s:token").await.as_deref(),
            Some("secret")
        );
    }

    #[tokio::test]
    async fn a_rename_onto_left_credentials_or_a_saved_name_fails_and_keeps_everything() {
        let core = core();
        core.auth.set_api_key("mcp:taken:token", "stale").unwrap();
        set_renaming(&core, http("old", Some("secret")), &[])
            .await
            .unwrap();
        assert!(
            set_renaming(&core, http("taken", None), &rename("old", "taken"))
                .await
                .is_err()
        );
        assert!(
            set_renaming(&core, http("old", None), &rename("gone", "old"))
                .await
                .is_err()
        );
        assert_eq!(
            core.auth.credential("mcp:old:token").await.as_deref(),
            Some("secret")
        );
        assert_eq!(mcp_config::get(&core).unwrap().servers[0].name, "old");
    }

    /// What the bot editor does: one bot's check changes only that bot's access, and the token stays.
    #[tokio::test]
    async fn a_bot_check_changes_only_that_bot() {
        let core = core();
        let bot = |name: &str| {
            crate::bots::create(
                &core,
                &crate::bots::BotInput {
                    name: name.into(),
                    model: "test/m".into(),
                    ..Default::default()
                },
            )
            .unwrap()
            .id
        };
        let (a, b) = (bot("A"), bot("B"));
        let mut config = http("s", Some("secret"));
        config.servers[0].bot_ids = vec![a];
        set_renaming(&core, config, &[]).await.unwrap();
        let ids = || mcp_config::get(&core).unwrap().servers[0].bot_ids.clone();

        set_bot_server(&core, b, "s", true).unwrap();
        assert_eq!(ids(), vec![a, b]);
        set_bot_server(&core, b, "s", true).unwrap();
        assert_eq!(ids(), vec![a, b]);
        set_bot_server(&core, a, "s", false).unwrap();
        assert_eq!(ids(), vec![b]);
        assert!(set_bot_server(&core, a, "gone", true).is_err());
        assert_eq!(
            core.auth.credential("mcp:s:token").await.as_deref(),
            Some("secret")
        );
    }

    /// A stand-in authorization server and MCP resource at `http://127.0.0.1:<port>`: metadata, and a token
    /// endpoint that checks the client secret and answers with an ID token naming `me@example.com`.
    async fn auth_server() -> String {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let issuer = base.clone();
        tokio::spawn(async move {
            loop {
                let (mut sock, _) = listener.accept().await.unwrap();
                let issuer = issuer.clone();
                tokio::spawn(async move {
                    let mut buf = Vec::new();
                    let mut chunk = [0u8; 4096];
                    // Head, then the body its Content-Length announces.
                    let request = loop {
                        let n = sock.read(&mut chunk).await.unwrap();
                        buf.extend_from_slice(&chunk[..n]);
                        let text = String::from_utf8_lossy(&buf).to_string();
                        if let Some((head, body)) = text.split_once("\r\n\r\n") {
                            let len = head
                                .lines()
                                .find_map(|l| {
                                    l.to_ascii_lowercase()
                                        .strip_prefix("content-length:")
                                        .map(|v| v.trim().parse::<usize>().unwrap())
                                })
                                .unwrap_or(0);
                            if body.len() >= len || n == 0 {
                                break text;
                            }
                        }
                    };
                    let line = request.lines().next().unwrap_or_default().to_string();
                    let body = request.split_once("\r\n\r\n").unwrap().1;
                    let (status, json) =
                        if line.starts_with("GET /.well-known/oauth-protected-resource/mcp ") {
                            (200, serde_json::json!({"authorization_servers": [issuer]}))
                        } else if line.starts_with("GET /.well-known/oauth-authorization-server ") {
                            (
                                200,
                                serde_json::json!({
                                    "authorization_endpoint": format!("{issuer}/authorize"),
                                    "token_endpoint": format!("{issuer}/token"),
                                }),
                            )
                        } else if line.starts_with("POST /token ")
                            && body.contains("client_secret=client-secret")
                        {
                            (
                                200,
                                serde_json::json!({
                                    "access_token": "access-1",
                                    "refresh_token": "refresh-1",
                                    "expires_in": 3600,
                                    // Payload: {"email":"me@example.com"}
                                    "id_token": "e30.eyJlbWFpbCI6Im1lQGV4YW1wbGUuY29tIn0.sig",
                                }),
                            )
                        } else {
                            (400, serde_json::json!({"error": "invalid_request"}))
                        };
                    let json = json.to_string();
                    let response = format!(
                        "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{json}",
                        json.len()
                    );
                    let _ = sock.write_all(response.as_bytes()).await;
                });
            }
        });
        base
    }

    /// Plays the browser: follows the authorization URL back to the loopback redirect with a code.
    struct Browser;

    impl ioti_router::auth::LoginUi for Browser {
        fn open_url(&self, url: &str) {
            let q: std::collections::HashMap<String, String> = reqwest::Url::parse(url)
                .unwrap()
                .query_pairs()
                .into_owned()
                .collect();
            let target = format!("{}?code=code-1&state={}", q["redirect_uri"], q["state"]);
            tokio::spawn(async move { reqwest::get(target).await.unwrap() });
        }
        fn show_device_code(&self, _: &str, _: &str) {}
        fn prompt<'a>(
            &'a self,
            _: &'a str,
        ) -> futures::future::BoxFuture<'a, anyhow::Result<String>> {
            Box::pin(std::future::pending())
        }
    }

    fn signed(name: &str, url: &str, secret: Option<&str>) -> Config {
        Config {
            servers: vec![ServerConfig {
                name: name.into(),
                bot_ids: vec![],
                connection: Connection::Http {
                    url: format!("{url}/mcp"),
                    token: None,
                    oauth: Some(mcp_config::OAuth {
                        client_id: "client-1".into(),
                        scopes: vec!["mail.read".into()],
                        client_secret: secret.map(Into::into),
                    }),
                },
            }],
            projects: vec![],
        }
    }

    /// What the settings screen does: save the client, sign in, show the status, rename, sign out.
    #[tokio::test]
    async fn signs_in_shows_the_account_and_a_rename_or_sign_out_forgets_it() {
        let core = core();
        let url = auth_server().await;
        set_renaming(&core, signed("mail", &url, Some("client-secret")), &[])
            .await
            .unwrap();
        assert!(mcp_config::sign_in_status(&core, "mail").unwrap().is_none());

        let status = mcp_config::sign_in(&core, "mail", &Browser).await.unwrap();
        assert_eq!(status.email.as_deref(), Some("me@example.com"));
        assert_eq!(
            mcp_config::sign_in_status(&core, "mail").unwrap(),
            Some(status)
        );
        // The client secret stays out of the saved config.
        let saved = mcp_config::get(&core).unwrap();
        assert!(
            matches!(&saved.servers[0].connection, Connection::Http { oauth: Some(o), .. } if o.client_secret.is_none())
        );

        // Saving the form again (no secret typed) keeps the sign-in.
        set_renaming(&core, signed("mail", &url, None), &[])
            .await
            .unwrap();
        assert!(mcp_config::sign_in_status(&core, "mail").unwrap().is_some());

        mcp_config::sign_out(&core, "mail").unwrap();
        assert!(mcp_config::sign_in_status(&core, "mail").unwrap().is_none());

        // A rename forgets the sign-in and the client secret of the old name: a server that takes the old name
        // again cannot sign in until its own secret is saved (the token endpoint wants it).
        mcp_config::sign_in(&core, "mail", &Browser).await.unwrap();
        set_renaming(&core, signed("post", &url, None), &rename("mail", "post"))
            .await
            .unwrap();
        assert!(mcp_config::sign_in_status(&core, "mail").unwrap().is_none());
        assert!(mcp_config::sign_in_status(&core, "post").unwrap().is_none());
        set_renaming(&core, signed("mail", &url, None), &rename("post", "mail"))
            .await
            .unwrap();
        assert!(mcp_config::sign_in(&core, "mail", &Browser).await.is_err());
        set_renaming(&core, signed("mail", &url, Some("client-secret")), &[])
            .await
            .unwrap();
        mcp_config::sign_in(&core, "mail", &Browser).await.unwrap();
        assert!(mcp_config::sign_in_status(&core, "mail").unwrap().is_some());
    }
}

/// The approvals MCP servers wait for in the middle of a tool call (`crate::mcp_input`): the form panel.
#[tauri::command]
pub fn mcp_approvals(state: State<'_, AppState>) -> Vec<crate::mcp_input::Approval> {
    crate::mcp_input::list(&state.core)
}

/// The user's answer to an approval (`accept` with the filled fields keyed by elicitation, `decline`,
/// `cancel`); the core sends the call again with it. Only the app answers: no bot tool reaches it.
#[tauri::command]
pub async fn mcp_approval_answer(
    state: State<'_, AppState>,
    id: u64,
    action: String,
    content: serde_json::Map<String, serde_json::Value>,
) -> Res<()> {
    blocking(&state, move |core| {
        crate::mcp_input::answer(core, id, &action, &content)
    })
    .await
}
