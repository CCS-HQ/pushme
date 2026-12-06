# Release Runbook

This document describes how maintainers release **PushMe** (`pushme-tauri-mcp` on npm + `tauri-plugin-pushme` on crates.io + GitHub Releases).

## 1. Pre-Release Checklist

1. Ensure `main` is green in [CI](https://github.com/CCS-HQ/pushme/actions/workflows/ci.yml).
2. Keep the version synchronized across both manifests:
   - `package.json` (`"version": "X.Y.Z"`)
   - `crates/tauri-plugin-pushme/Cargo.toml` (`version = "X.Y.Z"`)
   > `src/version.ts` reads `package.json` automatically, so the MCP server and `pushme --version` stay in sync.
3. Update `CHANGELOG.md` (move changes from `[Unreleased]` into `[X.Y.Z] - YYYY-MM-DD`).
4. Run local verification and dry-run packaging checks:

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm build
pnpm test
node dist/cli.js --version
pnpm pack:check

cargo test --manifest-path crates/tauri-plugin-pushme/Cargo.toml
cargo package --manifest-path crates/tauri-plugin-pushme/Cargo.toml --list --allow-dirty
```

## 2. Repository Secrets (One-Time Setup)

In GitHub **Settings -> Secrets and variables -> Actions**, configure:

- `NPM_TOKEN` — npm automation access token with publish permission for `pushme-tauri-mcp`
- `CARGO_REGISTRY_TOKEN` — crates.io API token with publish permission for `tauri-plugin-pushme`

> If either secret is omitted, `.github/workflows/release.yml` still verifies, builds, creates the GitHub Release, and uploads the `.tgz` / `.crate` artifacts, while logging a notice and skipping the missing registry publish step.

## 3. Cut a Release Tag

```bash
git checkout main
git pull origin main

git tag v0.1.0
git push origin v0.1.0
```

Pushing a `v*` tag triggers `.github/workflows/release.yml`:
1. Verifies `v<package.json>` and `v<Cargo.toml>` both equal the tag name.
2. Runs full Node/TypeScript and Rust Bridge test suites on Ubuntu.
3. Builds `pushme-tauri-mcp-<version>.tgz` and `tauri-plugin-pushme-<version>.crate`.
4. Creates the GitHub Release with auto-generated release notes and attached packages.
5. Publishes `pushme-tauri-mcp` to npm (`--provenance --access public`) and `tauri-plugin-pushme` to crates.io.

## 4. Dry-Run Testing Without Tagging

You can test the release pipeline at any time via **Actions -> Release -> Run workflow** with `dry_run = true`.
