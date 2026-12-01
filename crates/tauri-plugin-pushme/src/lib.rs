pub mod protocol;

use futures_util::{SinkExt, StreamExt};
use protocol::{wrap_eval_script, BridgeRequest, BridgeResponse, EvalResultPayload, PendingEvalRegistry, WindowDescriptor};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{
    plugin::{Builder as PluginBuilder, TauriPlugin},
    AppHandle, Manager, Runtime, WebviewWindow,
};
use tokio::net::TcpListener;
use tokio_tungstenite::{accept_async, tungstenite::Message};

pub struct PushmeState {
    registry: Arc<PendingEvalRegistry>,
    init_script: Arc<Mutex<Option<String>>>,
    eval_seq: AtomicU64,
}

impl Default for PushmeState {
    fn default() -> Self {
        Self {
            registry: Arc::new(PendingEvalRegistry::default()),
            init_script: Arc::new(Mutex::new(None)),
            eval_seq: AtomicU64::new(1),
        }
    }
}

#[tauri::command]
fn __pushme_eval_result(
    state: tauri::State<'_, Arc<PushmeState>>,
    request_id: String,
    ok: bool,
    value: Option<Value>,
    error: Option<String>,
) {
    state.registry.resolve(EvalResultPayload {
        request_id,
        ok,
        value,
        error,
    });
}

pub struct Builder {
    port: u16,
}

impl Default for Builder {
    fn default() -> Self {
        let port = std::env::var("PUSHME_BRIDGE_PORT")
            .ok()
            .and_then(|s| s.parse::<u16>().ok())
            .unwrap_or(19876);
        Self { port }
    }
}

impl Builder {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn port(mut self, port: u16) -> Self {
        self.port = port;
        self
    }

    pub fn build<R: Runtime>(self) -> TauriPlugin<R> {
        let port = self.port;
        PluginBuilder::new("pushme")
            .invoke_handler(tauri::generate_handler![__pushme_eval_result])
            .setup(move |app, _api| {
                let state = Arc::new(PushmeState::default());
                app.manage(state.clone());

                let app_handle = app.clone();
                tauri::async_runtime::spawn(async move {
                    if let Err(err) = run_ws_server(app_handle, state, port).await {
                        log::error!("[tauri-plugin-pushme] WebSocket bridge error: {err}");
                    }
                });
                Ok(())
            })
            .on_page_load(|window, _payload| {
                let app = window.app_handle();
                if let Some(state) = app.try_state::<Arc<PushmeState>>() {
                    if let Ok(guard) = state.init_script.lock() {
                        if let Some(ref script) = *guard {
                            let _ = window.eval(script);
                        }
                    }
                }
            })
            .build()
    }
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new().build()
}

fn find_window<R: Runtime>(app: &AppHandle<R>, label: Option<&str>) -> Option<WebviewWindow<R>> {
    if let Some(lbl) = label {
        if let Some(win) = app.get_webview_window(lbl) {
            return Some(win);
        }
    }
    app.get_webview_window("main")
        .or_else(|| app.webview_windows().into_values().next())
}

async fn run_ws_server<R: Runtime>(
    app: AppHandle<R>,
    state: Arc<PushmeState>,
    port: u16,
) -> Result<(), String> {
    let addr = format!("127.0.0.1:{port}");
    let listener = TcpListener::bind(&addr)
        .await
        .map_err(|e| format!("Failed to bind {addr}: {e}"))?;
    log::info!("[tauri-plugin-pushme] Listening on ws://{addr}");

    while let Ok((stream, _peer)) = listener.accept().await {
        let app_clone = app.clone();
        let state_clone = state.clone();
        tauri::async_runtime::spawn(async move {
            let Ok(ws) = accept_async(stream).await else {
                return;
            };
            let (mut write, mut read) = ws.split();
            while let Some(Ok(msg)) = read.next().await {
                if !msg.is_text() {
                    continue;
                }
                let txt = msg.into_text().unwrap_or_default();
                let req: BridgeRequest = match serde_json::from_str(&txt) {
                    Ok(r) => r,
                    Err(e) => {
                        let resp = BridgeResponse::failure(0, format!("Invalid JSON-RPC request: {e}"));
                        let _ = write
                            .send(Message::Text(serde_json::to_string(&resp).unwrap_or_default()))
                            .await;
                        continue;
                    }
                };
                let resp = handle_request(&app_clone, &state_clone, req).await;
                let _ = write
                    .send(Message::Text(serde_json::to_string(&resp).unwrap_or_default()))
                    .await;
            }
        });
    }
    Ok(())
}

async fn handle_request<R: Runtime>(
    app: &AppHandle<R>,
    state: &Arc<PushmeState>,
    req: BridgeRequest,
) -> BridgeResponse {
    let id = req.id;
    match req.method.as_str() {
        "ping" => BridgeResponse::success(
            id,
            json!({
                "version": env!("CARGO_PKG_VERSION"),
                "platform": std::env::consts::OS,
            }),
        ),
        "window_list" => {
            let wins: Vec<WindowDescriptor> = app
                .webview_windows()
                .into_iter()
                .map(|(label, w)| WindowDescriptor {
                    label,
                    title: w.title().unwrap_or_default(),
                    url: w.url().map(|u| u.to_string()).unwrap_or_default(),
                    visible: w.is_visible().unwrap_or(false),
                    focused: w.is_focused().unwrap_or(false),
                })
                .collect();
            BridgeResponse::success(id, serde_json::to_value(wins).unwrap_or(json!([])))
        }
        "window_focus" => {
            let label = req.params.get("window").and_then(|v| v.as_str());
            match find_window(app, label) {
                Some(win) => {
                    let _ = win.show();
                    let _ = win.set_focus();
                    BridgeResponse::success(id, json!({ "focused": win.label() }))
                }
                None => BridgeResponse::failure(id, "Window not found"),
            }
        }
        "set_init_script" => {
            let source = req.params.get("source").and_then(|v| v.as_str()).unwrap_or("");
            if let Ok(mut guard) = state.init_script.lock() {
                *guard = Some(source.to_string());
            }
            BridgeResponse::success(id, json!({ "ok": true }))
        }
        "eval" => {
            let label = req.params.get("window").and_then(|v| v.as_str());
            let expr = match req.params.get("expression").and_then(|v| v.as_str()) {
                Some(e) => e,
                None => return BridgeResponse::failure(id, "Missing params.expression"),
            };
            let win = match find_window(app, label) {
                Some(w) => w,
                None => return BridgeResponse::failure(id, "Target WebviewWindow not found"),
            };

            let seq = state.eval_seq.fetch_add(1, Ordering::Relaxed);
            let req_id = format!("eval-{seq}");
            let rx = state.registry.register(req_id.clone());
            let wrapped = wrap_eval_script(&req_id, expr);

            if let Err(e) = win.eval(&wrapped) {
                state.registry.cancel(&req_id);
                return BridgeResponse::failure(id, format!("window.eval failed: {e}"));
            }

            match tokio::time::timeout(Duration::from_secs(12), rx).await {
                Ok(Ok(payload)) => {
                    if payload.ok {
                        BridgeResponse::success(id, payload.value.unwrap_or(Value::Null))
                    } else {
                        BridgeResponse::failure(id, payload.error.unwrap_or_else(|| "JS eval error".into()))
                    }
                }
                Ok(Err(_)) => BridgeResponse::failure(id, "Eval result channel dropped"),
                Err(_) => {
                    state.registry.cancel(&req_id);
                    BridgeResponse::failure(id, "Eval timed out waiting for __pushme_eval_result")
                }
            }
        }
        other => BridgeResponse::failure(id, format!("Unknown bridge method: {other}")),
    }
}
