pub mod protocol;

use futures_util::{SinkExt, StreamExt};
use protocol::{wrap_eval_script_with_port, BridgeRequest, BridgeResponse, EvalResultPayload, PendingEvalRegistry, WindowDescriptor};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{
    plugin::{Builder as PluginBuilder, TauriPlugin},
    AppHandle, Manager, Runtime, WebviewWindow,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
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
            let mut peek_buf = [0u8; 8];
            let n = match stream.peek(&mut peek_buf).await {
                Ok(n) if n > 0 => n,
                _ => return,
            };
            if peek_buf[..n].starts_with(b"POST ") || peek_buf[..n].starts_with(b"OPTIONS ") {
                handle_http_eval_result(stream, &state_clone).await;
                return;
            }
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
                let resp = handle_request(&app_clone, &state_clone, port, req).await;
                let _ = write
                    .send(Message::Text(serde_json::to_string(&resp).unwrap_or_default()))
                    .await;
            }
        });
    }
    Ok(())
}

async fn handle_http_eval_result(mut stream: TcpStream, state: &Arc<PushmeState>) {
    let mut buf = Vec::with_capacity(4096);
    let mut tmp = [0u8; 4096];
    let mut header_end: Option<usize> = None;
    let mut content_len: usize = 0;

    while buf.len() < 4 * 1024 * 1024 {
        let n = match tokio::time::timeout(Duration::from_secs(3), stream.read(&mut tmp)).await {
            Ok(Ok(0)) | Ok(Err(_)) | Err(_) => break,
            Ok(Ok(n)) => n,
        };
        buf.extend_from_slice(&tmp[..n]);
        if header_end.is_none() {
            if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                header_end = Some(pos + 4);
                let headers = String::from_utf8_lossy(&buf[..pos]);
                for line in headers.lines() {
                    if let Some((k, v)) = line.split_once(':') {
                        if k.trim().eq_ignore_ascii_case("content-length") {
                            content_len = v.trim().parse::<usize>().unwrap_or(0);
                        }
                    }
                }
                if buf.starts_with(b"OPTIONS ") {
                    let _ = stream
                        .write_all(
                            b"HTTP/1.1 204 No Content\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Methods: POST, OPTIONS\r\nAccess-Control-Allow-Headers: *\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                        )
                        .await;
                    return;
                }
            }
        }
        if let Some(end) = header_end {
            if buf.len() >= end + content_len {
                break;
            }
        }
    }

    if let Some(end) = header_end {
        let body_end = (end + content_len).min(buf.len());
        if let Ok(payload) = serde_json::from_slice::<EvalResultPayload>(&buf[end..body_end]) {
            state.registry.resolve(payload);
        }
    }

    let _ = stream
        .write_all(
            b"HTTP/1.1 200 OK\r\nAccess-Control-Allow-Origin: *\r\nContent-Type: text/plain\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
        )
        .await;
}

async fn handle_request<R: Runtime>(
    app: &AppHandle<R>,
    state: &Arc<PushmeState>,
    port: u16,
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
            let wrapped = wrap_eval_script_with_port(&req_id, expr, Some(port));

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

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn resolves_eval_result_over_http_post_callback() {
        let state = Arc::new(PushmeState::default());
        let rx = state.registry.register("eval-http-1".to_string());

        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let state_clone = state.clone();

        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.expect("accept");
            handle_http_eval_result(stream, &state_clone).await;
        });

        let mut client = TcpStream::connect(addr).await.expect("connect");
        let body = r#"{"request_id":"eval-http-1","ok":true,"value":{"hello":"macos"},"error":null}"#;
        let req = format!(
            "POST /__pushme_eval_result HTTP/1.1\r\nHost: {addr}\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        );
        client.write_all(req.as_bytes()).await.expect("write");

        let mut resp = Vec::new();
        client.read_to_end(&mut resp).await.expect("read");
        let resp_str = String::from_utf8_lossy(&resp);
        assert!(resp_str.starts_with("HTTP/1.1 200 OK"));
        assert!(resp_str.contains("Access-Control-Allow-Origin: *"));

        server.await.expect("server join");
        let payload = rx.await.expect("resolved payload");
        assert!(payload.ok);
        assert_eq!(payload.value.unwrap()["hello"], "macos");
    }
}
