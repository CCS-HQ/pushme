# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- npm package (`pushme-tauri-mcp`) and crates.io (`tauri-plugin-pushme`) release metadata and `LICENSE` files.
- Single-source package versioning (`src/version.ts`) synced across CLI `--version` and MCP server handshake.
- Cross-platform GitHub Actions CI matrix (`.github/workflows/ci.yml`) covering Ubuntu, macOS, and Windows for both Node/TypeScript and Rust Bridge.
- Automated tag-driven release workflow (`.github/workflows/release.yml`) with version consistency gate, GitHub Release asset uploads, and conditional npm / crates.io publishing.
- Bilingual documentation (`README.md` in English, `README_ZH.md` in Simplified Chinese), `CONTRIBUTING.md`, `docs/ci-integration.md`, and `docs/releasing.md`.

### Fixed
- Corrected CLI `--help` output and `README` directory documentation to reflect all 26 MCP tools.

## [0.1.0] - 2026-12-04

### Added
- **Zero-screenshot semantic probe**: Compact ARIA/DOM + Shadow DOM interaction tree (`@e1` ~ `@eN`), top-layer modal prioritization, incremental snapshot diffs, and complex widget support (`@dnd-kit`, `@tanstack/react-virtual`, Radix/shadcn selects, CodeMirror 6 / Monaco).
- **MCP Server (26 Tools)**: Lifecycle/connection, multi-window switching, semantic querying, UI/UX inspection & 10-dimension UX audit, viewport/theme toggling, on-demand screenshots, event-driven waits, IPC mocking, static analyzer, autonomous explorer, YAML flow export/replay, and Windows UIA native dialog automation.
- **Cross-Platform Bridge (`tauri-plugin-pushme`)**: 2-line test-feature WebSocket + loopback HTTP eval callback server supporting macOS (`WKWebView`), Linux (`WebKitGTK`), and Windows (`WebView2`) without relaxing Tauri v2 `capabilities`.
- **Windows Zero-Intrusion CDP & Persistent UIA Worker**: Automatic WebView2 debug port injection, isolated profiles, user directory sandbox with backup/restore, and warm PowerShell UIA worker for Win32 dialogs.
- **Standalone CLI Runner**: `analyze`, `explore`, `run`, and `audit` commands with proactive zero-token + optional LLM self-healing, baseline diffing, `--fail-on-regression` CI gate, and zero-screenshot HTML trace reports.
