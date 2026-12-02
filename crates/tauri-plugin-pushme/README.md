# `tauri-plugin-pushme`

Cross-platform WebSocket + HTTP test bridge plugin for **PushMe** zero-screenshot Tauri automation.  
Enables identical PushMe MCP / CLI / Flow / Auto-Heal / Audit workflows on **macOS (WKWebView)**, **Linux (WebKitGTK)**, and **Windows (WebView2)** without relying on CDP or modifying Tauri v2 `capabilities`.

## Integration (2 lines, test-only feature)

In your Tauri app's `src-tauri/Cargo.toml`:

```toml
[features]
pushme-test = ["dep:tauri-plugin-pushme"]

[dependencies]
tauri-plugin-pushme = { path = "/path/to/pushme/crates/tauri-plugin-pushme", optional = true }
```

In `src-tauri/src/lib.rs`:

```rust
let mut builder = tauri::Builder::default();

#[cfg(feature = "pushme-test")]
{
    builder = builder.plugin(tauri_plugin_pushme::init());
}
```

Launch your Tauri app with `--features pushme-test` (optional `PUSHME_BRIDGE_PORT=19876`), then connect PushMe:

```bash
pushme run ./flow.yaml --bridge ws://127.0.0.1:19876
```

## How Eval Results Bypass Tauri v2 ACL

`tauri-plugin-pushme` multiplexes WebSocket JSON-RPC and a lightweight `POST /__pushme_eval_result` HTTP callback on `127.0.0.1:<port>` (falling back to `plugin:pushme|__pushme_eval_result` IPC if HTTP is unavailable). This allows `window.eval()` results to round-trip cleanly under Tauri v2's default strict ACL without adding plugin permissions to the host app's `capabilities/default.json`.
