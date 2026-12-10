# pushme-macos-ax

Persistent warm stdio JSON-RPC worker for zero-screenshot, focus-free macOS native UI automation via `AXUIElement` (`kAXPressAction` / `kAXValueAttribute`) and `CGWindowListCopyWindowInfo`.

## Build (macOS 13+)

```bash
cd crates/pushme-macos-ax
swift build -c release
```

PushMe automatically picks up `crates/pushme-macos-ax/.build/release/pushme-macos-ax` (or set `PUSHME_MACOS_AX_BIN=/path/to/pushme-macos-ax`).

## Accessibility Permission

The host process running PushMe (Terminal, iTerm2, VS Code, Cursor, or Node) must be allowed under **System Settings → Privacy & Security → Accessibility**. When permission is missing, `AXIsProcessTrusted()` returns `false` and PushMe reports an actionable instruction.
