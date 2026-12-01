# `tauri-plugin-pushme`

Cross-platform WebSocket test bridge for **PushMe** zero-screenshot Tauri automation.
Enables identical PushMe MCP / CLI / Flow / Auto-Heal / Audit workflows on **macOS (WKWebView)**, **Linux (WebKitGTK)**, and **Windows (WebView2)** without relying on CDP.

## Integration (2 lines, test-only feature)

In your Tauri app's `src-tauri/Cargo.toml`:

```toml
[features]
pushme-test = ["dep:tauri-plugin-pushme"]

[dependencies]
tauri-plugin-pushme = { path = "../../pushme/crates/tauri-plugin-pushme", optional = true }
```

In `src-tauri/src/lib.rs`:

```rust
let builder = tauri::Builder::default();

#[cfg(feature = "pushme-test")]
let builder = builder.plugin(tauri_plugin_pushme::init());
```

Launch your Tauri app with `--features pushme-test` (optional `PUSHME_BRIDGE_PORT=19876`), then connect PushMe:

```bash
pushme run ./flow.yaml --bridge ws://127.0.0.1:19876
```
