//! Catalog and credential commands.

use ioti_router::auth::{CredentialStatus, OAUTH_PROVIDERS, OAuthProviderInfo};
use ioti_router::{Effort, Model, model_ref};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, State};

use super::Res;
use crate::AppState;
use crate::login::{LoginUiEvent, WebviewLoginUi};

#[derive(Serialize)]
pub struct ModelInfo {
    #[serde(flatten)]
    pub model: Model,
    #[serde(rename = "ref")]
    pub model_ref: String,
    pub custom: bool,
    /// Reasoning efforts the model serves, least to most intensive (empty: none to pick).
    pub efforts: Vec<Effort>,
}

fn info(state: &AppState, model: Model) -> ModelInfo {
    let model_ref = model_ref(&model);
    ModelInfo {
        custom: state.catalog.is_custom(&model_ref),
        efforts: state.catalog.efforts(&model),
        model,
        model_ref,
    }
}

/// All filters are optional; `text` matches every whitespace-separated term against provider/id/name.
#[derive(Deserialize, Default)]
#[serde(default)]
pub struct ModelQuery {
    pub text: String,
    pub provider: Option<String>,
    pub reasoning: Option<bool>,
    pub image: Option<bool>,
    pub min_context: Option<u64>,
    /// USD per million input tokens.
    pub max_input_cost: Option<f64>,
    pub limit: Option<usize>,
    /// Only models usable with the credentials configured in Settings (custom models always count).
    pub configured: Option<bool>,
    /// What the picker lists: "image" image generation models only, "judge" chat and judge-only models (what
    /// the `judge` role takes), "any" every model, anything else (or unset) chat models only.
    pub kind: Option<String>,
}

/// Chat pickers offer neither image nor judge-only models; the `image` role picker offers only image
/// models, and the `judge` role picker chat and judge-only models.
fn kind_matches(m: &Model, kind: Option<&str>) -> bool {
    match kind {
        Some("image") => m.is_image(),
        Some("judge") => !m.is_image(),
        Some("any") => true,
        _ => !m.is_image() && !m.is_judge(),
    }
}

fn matches(m: &Model, q: &ModelQuery, terms: &[String]) -> bool {
    let hay = format!("{}/{} {}", m.provider, m.id, m.name).to_lowercase();
    terms.iter().all(|t| hay.contains(t))
        && kind_matches(m, q.kind.as_deref())
        && q.provider.as_ref().is_none_or(|p| &m.provider == p)
        && q.reasoning.is_none_or(|r| m.reasoning == r)
        && q.image
            .is_none_or(|i| m.input.iter().any(|x| x == "image") == i)
        && q.min_context.is_none_or(|c| m.context_window >= c)
        && q.max_input_cost.is_none_or(|c| m.cost.input <= c)
}

#[tauri::command]
pub fn catalog_search(state: State<'_, AppState>, query: ModelQuery) -> Vec<ModelInfo> {
    let terms: Vec<String> = query
        .text
        .split_whitespace()
        .map(str::to_lowercase)
        .collect();
    state
        .catalog
        .all_newest_first()
        .into_iter()
        .filter(|m| matches(m, &query, &terms))
        .filter(|m| query.configured != Some(true) || usable(&state, m))
        .take(query.limit.unwrap_or(usize::MAX))
        .map(|model| info(&state, model))
        .collect()
}

/// One model by `provider/id` (None when the catalog has no such model).
#[tauri::command]
pub fn catalog_get(state: State<'_, AppState>, model_ref: String) -> Option<ModelInfo> {
    state.catalog.get(&model_ref).map(|m| info(&state, m))
}

fn usable(state: &AppState, m: &Model) -> bool {
    state.auth.has_credentials(m) || state.catalog.is_custom(&model_ref(m))
}

/// `configured`: only providers with at least one usable model (see `ModelQuery::configured`).
#[tauri::command]
pub fn catalog_providers(
    state: State<'_, AppState>,
    configured: Option<bool>,
    kind: Option<String>,
) -> Vec<String> {
    let mut v: Vec<String> = state
        .catalog
        .all()
        .into_iter()
        .filter(|m| kind_matches(m, kind.as_deref()))
        .filter(|m| configured != Some(true) || usable(&state, m))
        .map(|m| m.provider)
        .collect();
    v.sort();
    v.dedup();
    v
}

#[tauri::command]
pub fn custom_models(state: State<'_, AppState>) -> Vec<Model> {
    state.catalog.custom()
}

#[tauri::command]
pub async fn custom_model_save(state: State<'_, AppState>, model: Model) -> Res<()> {
    let catalog = state.catalog.clone();
    Ok(tauri::async_runtime::spawn_blocking(move || catalog.save_custom(model)).await??)
}

#[tauri::command]
pub async fn custom_model_remove(state: State<'_, AppState>, model_ref: String) -> Res<bool> {
    let catalog = state.catalog.clone();
    Ok(tauri::async_runtime::spawn_blocking(move || catalog.remove_custom(&model_ref)).await??)
}

#[tauri::command]
pub fn auth_status(state: State<'_, AppState>) -> Vec<CredentialStatus> {
    state.auth.status()
}

/// Set when the persistent credential store (Keychain) could not be opened; credentials are then in-memory only.
#[tauri::command]
pub fn auth_store_error(state: State<'_, AppState>) -> Option<String> {
    state.auth_error.clone()
}

#[tauri::command]
pub fn auth_oauth_providers() -> &'static [OAuthProviderInfo] {
    OAUTH_PROVIDERS
}

#[tauri::command]
pub async fn auth_set_api_key(
    state: State<'_, AppState>,
    provider: String,
    key: String,
) -> Res<()> {
    let auth = state.auth.clone();
    Ok(
        tauri::async_runtime::spawn_blocking(move || auth.set_api_key(&provider, key.trim()))
            .await??,
    )
}

#[tauri::command]
pub async fn auth_remove(state: State<'_, AppState>, provider: String) -> Res<()> {
    let auth = state.auth.clone();
    Ok(tauri::async_runtime::spawn_blocking(move || auth.remove(&provider)).await??)
}

/// Runs the provider's OAuth flow; progress reaches the webview as `login-ui` events, ending with `done`.
#[tauri::command]
pub async fn auth_login(app: AppHandle, state: State<'_, AppState>, provider: String) -> Res<()> {
    let ui = WebviewLoginUi {
        app,
        provider: provider.clone(),
        prompts: &state.prompts,
    };
    let res = state.auth.login(&provider, &ui).await;
    ui.emit(LoginUiEvent::Done { provider });
    Ok(res?)
}

/// `value: null` cancels the prompt.
#[tauri::command]
pub fn login_prompt_reply(state: State<'_, AppState>, id: u64, value: Option<String>) -> bool {
    state.prompts.reply(id, value)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn model(kind: Option<&str>) -> Model {
        Model {
            provider: "p".into(),
            id: "m".into(),
            name: "m".into(),
            api: "openai-completions".into(),
            base_url: String::new(),
            reasoning: false,
            input: vec!["text".into()],
            cost: Default::default(),
            context_window: 1,
            max_tokens: 1,
            headers: Default::default(),
            kind: kind.map(Into::into),
        }
    }

    #[test]
    fn only_the_judge_picker_offers_judge_models() {
        let (chat, image, judge) = (model(None), model(Some("image")), model(Some("judge")));
        let shown = |kind| [&chat, &image, &judge].map(|m| kind_matches(m, kind));
        assert_eq!(shown(None), [true, false, false]);
        assert_eq!(shown(Some("image")), [false, true, false]);
        assert_eq!(shown(Some("judge")), [true, false, true]);
        assert_eq!(shown(Some("any")), [true, true, true]);
    }
}
