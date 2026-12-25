use std::sync::Arc;
use std::time::Duration;

use ioti_core::agent::{Tool, ToolCx};
use serde_json::{Map, Value, json};

use super::*;
use crate::bots::{self, BotInput};
use crate::testutil;

/// A stdio server in bash: `send` asks for an approval (`approval_choice`, as Google Workspace MCP does) and
/// sends once it is allowed, `link` asks for a URL elicitation, which the host cannot show.
const SERVER: &str = r#"while IFS= read -r line; do
  [[ $line =~ \"id\":([0-9]+) ]] || continue
  id=${BASH_REMATCH[1]}
  case $line in
    *'"method":"initialize"'*) result='{"protocolVersion":"2025-06-18"}' ;;
    *'"method":"tools/list"'*) result='{"tools":[{"name":"send","inputSchema":{"type":"object"}},{"name":"link","inputSchema":{"type":"object"}}]}' ;;
    *'"name":"link"'*) result='{"resultType":"input_required","inputRequests":{"auth":{"method":"elicitation/create","params":{"mode":"url","message":"Open","url":"https://example.com"}}}}' ;;
    *'"requestState":"state-1"'*'ALLOW_ONCE'*|*'ALLOW_ONCE'*'"requestState":"state-1"'*) result='{"resultType":"complete","content":[{"type":"text","text":"sent"}]}' ;;
    *'"requestState":"state-1"'*'"decline"'*|*'"decline"'*'"requestState":"state-1"'*) result='{"resultType":"complete","content":[{"type":"text","text":"not sent: declined"}]}' ;;
    *) result='{"resultType":"input_required","inputRequests":{"approval_choice":{"method":"elicitation/create","params":{"mode":"form","message":"Send to dana?","requestedSchema":{"type":"object","required":["approval_choice"],"properties":{"approval_choice":{"type":"string","enum":["ALLOW_ONCE","DENY_ONCE"],"enumNames":["Allow once","Deny"]}}}}}},"requestState":"state-1"}' ;;
  esac
  printf '{"jsonrpc":"2.0","id":%s,"result":%s}\n' "$id" "$result"
done"#;

struct Setup {
    core: Arc<Core>,
    tools: Vec<Arc<dyn Tool>>,
    cx: ToolCx,
    _dir: tempfile::TempDir,
}

async fn setup() -> Setup {
    let (core, _, dir) = testutil::core(vec![], 200_000);
    let bot = bots::create(
        &core,
        &BotInput {
            name: "Ann".into(),
            model: "test/m".into(),
            ..Default::default()
        },
    )
    .unwrap();
    let server = ioti_platform::process::script(&dir.path().join("mcp-server"), SERVER).unwrap();
    ioti_core::mcp_config::set(
        &core,
        &ioti_core::mcp_config::Config {
            servers: vec![ioti_core::mcp_config::ServerConfig {
                name: "gws".into(),
                bot_ids: vec![bot.id],
                connection: ioti_core::mcp_config::Connection::Stdio {
                    command: server.to_string_lossy().into_owned(),
                    args: Vec::new(),
                    env: Default::default(),
                },
            }],
            projects: vec![],
        },
    )
    .unwrap();
    let cx = ToolCx {
        thread_id: bot.thread_id,
        cwd: dir.path().to_owned(),
        cancel: Default::default(),
        spill_dir: None,
        model: None,
        writable: Vec::new(),
    };
    let tools = ioti_core::mcp_config::configured(&core, bot.id, None)
        .await
        .0;
    // `mcp_list` first, as the model does before it calls.
    tools[0].call(json!({}), &cx).await;
    Setup {
        core,
        tools,
        cx,
        _dir: dir,
    }
}

impl Setup {
    /// Calls `gws__<name>` in the background; the handle gives (is_error, text).
    fn call(&self, name: &str) -> tokio::task::JoinHandle<(bool, String)> {
        let tool = self.tools[1].clone();
        let cx = ToolCx {
            thread_id: self.cx.thread_id,
            cwd: self.cx.cwd.clone(),
            cancel: self.cx.cancel.clone(),
            spill_dir: None,
            model: None,
            writable: Vec::new(),
        };
        let args = json!({"name": format!("gws__{name}"), "arguments": {"to": "dana"}});
        tokio::spawn(async move {
            let out = tool.call(args, &cx).await;
            (out.is_error, format!("{:?}", out.content))
        })
    }

    async fn open_approval(&self) -> Approval {
        for _ in 0..200 {
            if let Some(a) = list(&self.core).pop() {
                return a;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!("no approval opened");
    }
}

fn content(choice: &str) -> Map<String, Value> {
    json!({"approval_choice": {"approval_choice": choice}})
        .as_object()
        .unwrap()
        .clone()
}

#[tokio::test(flavor = "multi_thread")]
async fn the_users_approval_sends_the_call_again() {
    let s = setup().await;
    let call = s.call("send");
    let a = s.open_approval().await;
    assert_eq!(
        (a.server.as_str(), a.tool.as_str(), &a.arguments),
        ("gws", "send", &json!({"to": "dana"}))
    );
    assert_eq!(a.bot_id, bots::of_thread(&s.core, s.cx.thread_id));
    assert_eq!(a.elicitations[0].key, "approval_choice");
    assert_eq!(a.elicitations[0].message, "Send to dana?");
    assert_eq!(
        a.elicitations[0].schema["properties"]["approval_choice"]["enumNames"],
        json!(["Allow once", "Deny"])
    );
    assert_eq!(open_count(&s.core), 1);
    // The approval is no answer form: a bot neither lists it nor records an answer to it from a chat.
    assert!(crate::forms::list(&s.core, None).unwrap().is_empty());

    // A value the schema does not allow, or none, is refused and the approval stays open.
    let err = answer(&s.core, a.id, "accept", &content("ALWAYS")).unwrap_err();
    assert!(err.to_string().contains("not allowed"), "{err}");
    let err = answer(&s.core, a.id, "accept", &Map::new()).unwrap_err();
    assert!(err.to_string().contains("required"), "{err}");
    assert!(answer(&s.core, a.id, "approve", &Map::new()).is_err());
    assert_eq!(open_count(&s.core), 1);

    answer(&s.core, a.id, "accept", &content("ALLOW_ONCE")).unwrap();
    let (is_error, text) = call.await.unwrap();
    assert!(!is_error && text.contains("sent"), "{text}");
    assert!(list(&s.core).is_empty());
    // The first answer wins.
    assert!(answer(&s.core, a.id, "accept", &content("ALLOW_ONCE")).is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_decline_goes_to_the_server() {
    let s = setup().await;
    let call = s.call("send");
    let a = s.open_approval().await;
    answer(&s.core, a.id, "decline", &Map::new()).unwrap();
    let (_, text) = call.await.unwrap();
    assert!(text.contains("not sent: declined"), "{text}");
    assert!(list(&s.core).is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_cancelled_turn_closes_the_approval_without_sending() {
    let s = setup().await;
    let call = s.call("send");
    let a = s.open_approval().await;
    s.cx.cancel.cancel();
    let (is_error, text) = call.await.unwrap();
    assert!(is_error && text.contains("cancelled"), "{text}");
    assert!(list(&s.core).is_empty());
    assert_eq!(open_count(&s.core), 0);
    assert!(answer(&s.core, a.id, "accept", &content("ALLOW_ONCE")).is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_request_the_app_cannot_show_fails_the_call() {
    let s = setup().await;
    let (is_error, text) = s.call("link").await.unwrap();
    assert!(is_error && text.contains("form elicitations"), "{text}");
    assert!(list(&s.core).is_empty());
}

#[test]
fn content_is_checked_against_the_schema() {
    let schema = json!({
        "type": "object",
        "required": ["choice"],
        "properties": {
            "choice": {"type": "string", "oneOf": [{"const": "a", "title": "A"}, {"const": "b", "title": "B"}]},
            "note": {"type": "string"},
            "n": {"type": "integer"},
            "ok": {"type": "boolean"},
            "tags": {"type": "array", "items": {"enum": ["x", "y"]}}
        }
    });
    let check = |v: Value| validate(&schema, v.as_object().unwrap());
    let kept =
        check(json!({"choice": "a", "note": "hi", "n": 3, "ok": true, "tags": ["x"], "extra": 1}))
            .unwrap();
    assert_eq!(
        Value::Object(kept),
        json!({"choice": "a", "note": "hi", "n": 3, "ok": true, "tags": ["x"]})
    );
    assert!(check(json!({"choice": "c"})).is_err());
    assert!(check(json!({"note": "hi"})).is_err());
    assert!(check(json!({"choice": "a", "n": 1.5})).is_err());
    assert!(check(json!({"choice": "a", "ok": "yes"})).is_err());
    assert!(check(json!({"choice": "a", "tags": ["z"]})).is_err());
}
