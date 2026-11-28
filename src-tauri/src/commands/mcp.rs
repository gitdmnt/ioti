use ioti_core::mcp_config::{self, Config, Connection, ServerConfig};
use tauri::State;

use super::Res;
use crate::AppState;

#[tauri::command]
pub fn mcp_default_discovery_path() -> String {
    #[cfg(target_os = "macos")]
    if let Some(home) = std::env::var_os("HOME") {
        return std::path::PathBuf::from(home)
            .join("Library/Application Support/md.duralu/mcp-endpoint.json")
            .to_string_lossy()
            .into_owned();
    }
    String::new()
}

#[tauri::command]
pub fn mcp_config_get(state: State<'_, AppState>) -> Res<Config> {
    Ok(mcp_config::get(&state.core)?)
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
        if let Connection::Http { token, .. } = &mut server.connection {
            if token.as_deref() == Some("") {
                *token = None;
            }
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
    Ok(())
}

#[tauri::command]
pub async fn mcp_test(state: State<'_, AppState>, server: ServerConfig) -> Res<Vec<String>> {
    Ok(mcp_config::test_connection(&state.core, &server).await?)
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
}
