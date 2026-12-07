# Release Runbook

## 1. Pre-Release Steps

1. Update the version identically in `package.json` and `crates/tauri-plugin-pushme/Cargo.toml`, and move `[Unreleased]` notes into `[X.Y.Z] - YYYY-MM-DD` in `CHANGELOG.md`.
2. Run local release checks (version parity is checked automatically by `pnpm test`):
   ```bash
   pnpm prepublishOnly && pnpm test:rust && pnpm lint:rust && pnpm pack:check
   ```

## 2. Repository Secrets (One-Time Setup)

In GitHub **Settings -> Secrets and variables -> Actions**, configure:
- `NPM_TOKEN` — npm automation token for `pushme-tauri-mcp`
- `CARGO_REGISTRY_TOKEN` — crates.io token for `tauri-plugin-pushme`

If either secret is absent, the release workflow still builds and attaches `.tgz` / `.crate` artifacts to the GitHub Release and skips publishing to the missing registry.

## 3. Publish or Dry-Run

- Tag and push `vX.Y.Z` on `main` to run [release.yml](../.github/workflows/release.yml):
  ```bash
  git checkout main && git pull origin main
  git tag vX.Y.Z && git push origin vX.Y.Z
  ```
- Test the pipeline without publishing via **Actions -> Release -> Run workflow** with `dry_run = true`.
