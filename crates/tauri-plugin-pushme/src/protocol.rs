use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Mutex;
use tokio::sync::oneshot;

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct BridgeRequest {
    pub id: u64,
    pub method: String,
    #[serde(default)]
    pub params: Value,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct BridgeResponse {
    pub id: u64,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl BridgeResponse {
    pub fn success(id: u64, result: Value) -> Self {
        Self {
            id,
            ok: true,
            result: Some(result),
            error: None,
        }
    }

    pub fn failure(id: u64, err: impl Into<String>) -> Self {
        Self {
            id,
            ok: false,
            result: None,
            error: Some(err.into()),
        }
    }
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
pub struct WindowDescriptor {
    pub label: String,
    pub title: String,
    pub url: String,
    pub visible: bool,
    pub focused: bool,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct EvalResultPayload {
    #[serde(alias = "requestId")]
    pub request_id: String,
    pub ok: bool,
    pub value: Option<Value>,
    pub error: Option<String>,
}

#[derive(Default)]
pub struct PendingEvalRegistry {
    pending: Mutex<HashMap<String, oneshot::Sender<EvalResultPayload>>>,
}

impl PendingEvalRegistry {
    pub fn register(&self, request_id: String) -> oneshot::Receiver<EvalResultPayload> {
        let (tx, rx) = oneshot::channel();
        if let Ok(mut map) = self.pending.lock() {
            map.insert(request_id, tx);
        }
        rx
    }

    pub fn resolve(&self, payload: EvalResultPayload) -> bool {
        if let Ok(mut map) = self.pending.lock() {
            if let Some(tx) = map.remove(&payload.request_id) {
                return tx.send(payload).is_ok();
            }
        }
        false
    }

    pub fn cancel(&self, request_id: &str) {
        if let Ok(mut map) = self.pending.lock() {
            map.remove(request_id);
        }
    }
}

pub fn wrap_eval_script(request_id: &str, expression: &str) -> String {
    wrap_eval_script_with_port(request_id, expression, None)
}

pub fn wrap_eval_script_with_port(request_id: &str, expression: &str, port: Option<u16>) -> String {
    let req_json = serde_json::to_string(request_id).unwrap_or_else(|_| "\"\"".to_string());
    let http_url = port
        .map(|p| format!("\"http://127.0.0.1:{p}/__pushme_eval_result\""))
        .unwrap_or_else(|| "null".to_string());
    format!(
        r#"(async () => {{
  const __pushmeReqId = {req_json};
  const __pushmeHttpUrl = {http_url};
  const __sendViaIpc = (ok, value, error) => {{
    try {{
      const inv = (window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke) || (window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke);
      if (typeof inv === 'function') {{
        inv('plugin:pushme|__pushme_eval_result', {{
          requestId: __pushmeReqId,
          ok,
          value: value === undefined ? null : value,
          error: error == null ? null : String(error)
        }}).catch(() => {{}});
      }}
    }} catch (_) {{}}
  }};
  const __sendResult = (ok, value, error) => {{
    const payload = {{
      request_id: __pushmeReqId,
      ok,
      value: value === undefined ? null : value,
      error: error == null ? null : String(error)
    }};
    if (__pushmeHttpUrl && typeof fetch === 'function') {{
      fetch(__pushmeHttpUrl, {{
        method: 'POST',
        body: JSON.stringify(payload)
      }}).then((r) => {{
        if (!r.ok) __sendViaIpc(ok, value, error);
      }}).catch(() => {{
        __sendViaIpc(ok, value, error);
      }});
      return;
    }}
    __sendViaIpc(ok, value, error);
  }};
  try {{
    const __res = await (0, eval)({expr_json});
    __sendResult(true, __res, null);
  }} catch (err) {{
    __sendResult(false, null, err && err.stack ? err.stack : String(err));
  }}
}})();"#,
        req_json = req_json,
        http_url = http_url,
        expr_json = serde_json::to_string(expression).unwrap_or_else(|_| "\"null\"".to_string()),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn roundtrips_bridge_request_and_response() {
        let raw = r#"{"id":7,"method":"eval","params":{"window":"main","expression":"1+1"}}"#;
        let req: BridgeRequest = serde_json::from_str(raw).expect("valid request");
        assert_eq!(req.id, 7);
        assert_eq!(req.method, "eval");
        assert_eq!(req.params["window"], "main");

        let ok_resp = BridgeResponse::success(7, json!({"sum": 2}));
        let serialized = serde_json::to_string(&ok_resp).unwrap();
        assert!(serialized.contains("\"ok\":true"));
        assert!(serialized.contains("\"sum\":2"));

        let err_resp = BridgeResponse::failure(8, "window missing");
        let serialized_err = serde_json::to_string(&err_resp).unwrap();
        assert!(serialized_err.contains("\"ok\":false"));
        assert!(serialized_err.contains("window missing"));
    }

    #[tokio::test]
    async fn correlates_pending_eval_results() {
        let registry = PendingEvalRegistry::default();
        let rx = registry.register("eval-42".to_string());

        let resolved = registry.resolve(EvalResultPayload {
            request_id: "eval-42".to_string(),
            ok: true,
            value: Some(json!({"title": "CC Switch"})),
            error: None,
        });
        assert!(resolved);

        let payload = rx.await.expect("oneshot result");
        assert!(payload.ok);
        assert_eq!(payload.value.unwrap()["title"], "CC Switch");
    }

    #[test]
    fn wraps_eval_expression_safely() {
        let script = wrap_eval_script("req-1", "document.title");
        assert!(script.contains("plugin:pushme|__pushme_eval_result"));
        assert!(script.contains("\"req-1\""));
        assert!(script.contains("\"document.title\""));
    }

    #[test]
    fn wraps_eval_expression_with_http_callback_and_ipc_fallback() {
        let script = wrap_eval_script_with_port("req-2", "1 + 1", Some(19876));
        assert!(script.contains("http://127.0.0.1:19876/__pushme_eval_result"));
        assert!(script.contains("plugin:pushme|__pushme_eval_result"));
        assert!(script.contains("\"req-2\""));
    }

    #[test]
    fn deserializes_eval_result_payload_snake_and_camel_case() {
        let snake: EvalResultPayload =
            serde_json::from_str(r#"{"request_id":"eval-1","ok":true,"value":42,"error":null}"#)
                .expect("snake_case");
        assert_eq!(snake.request_id, "eval-1");
        assert_eq!(snake.value, Some(json!(42)));

        let camel: EvalResultPayload =
            serde_json::from_str(r#"{"requestId":"eval-2","ok":false,"value":null,"error":"boom"}"#)
                .expect("camelCase");
        assert_eq!(camel.request_id, "eval-2");
        assert_eq!(camel.error.as_deref(), Some("boom"));
    }
}
