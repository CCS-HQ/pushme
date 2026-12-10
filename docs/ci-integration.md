# CI Integration Guide

Use PushMe in GitHub Actions (or any CI runner) to run zero-screenshot smoke tests, sandboxed E2E flows, and multi-view performance/IPC/UX regression gates on Tauri v2 apps.

---

## 1. Windows Zero-Intrusion Mode (WebView2 CDP)

No changes to your Tauri app's Rust code are required on Windows. PushMe launches your `.exe` or dev server with `--remote-debugging-port` and an isolated WebView2 profile.

```yaml
name: Tauri Smoke & Audit (Windows)

on: [push, pull_request]

jobs:
  e2e-windows:
    runs-on: windows-latest
    steps:
      - uses: actions/checkout@v4
      - uses: pnpm/action-setup@v4
        with:
          version: 10
      - uses: actions/setup-node@v4
        with:
          node-version: 22
          cache: pnpm
      - uses: dtolnay/rust-toolchain@stable

      - run: pnpm install --frozen-lockfile
      - run: pnpm tauri build --debug

      - name: Clone & build PushMe CLI locally
        run: |
          git clone --depth 1 https://github.com/CCS-HQ/pushme.git .pushme-cli
          pnpm --dir .pushme-cli install --frozen-lockfile
          pnpm --dir .pushme-cli build

      - name: Run PushMe smoke flow in sandbox
        run: |
          node .pushme-cli/dist/cli.js run ./tests/e2e/smoke.yaml `
            --exe ./src-tauri/target/debug/your-app.exe `
            --project . `
            --sandbox `
            --report ./reports/smoke.html

      - name: Run PushMe audit against baseline
        run: |
          node .pushme-cli/dist/cli.js audit `
            --name "My Tauri App" `
            --views "Home,Settings" `
            --exe ./src-tauri/target/debug/your-app.exe `
            --sandbox `
            --baseline ./tests/e2e/baseline-audit.json `
            --fail-on-regression `
            --html ./reports/audit-diff.html

      - if: always()
        uses: actions/upload-artifact@v4
        with:
          name: pushme-reports-windows
          path: reports/
```

---

## 2. macOS & Linux Cross-Platform Mode (`tauri-plugin-pushme`)

On macOS (`WKWebView`) and Linux (`WebKitGTK`), enable the test-only `pushme-test` Cargo feature in your Tauri app and connect PushMe via `--bridge ws://127.0.0.1:19876`.

> On Linux headless CI runners, wrap the Tauri launch command with `xvfb-run -a`.

```yaml
name: Tauri Smoke Test (Linux / macOS)

on: [push, pull_request]

jobs:
  e2e-bridge:
    runs-on: ${{ matrix.os }}
    strategy:
      matrix:
        os: [ubuntu-latest, macos-latest]
    steps:
      - uses: actions/checkout@v4

      - name: Install Linux Tauri dependencies
        if: matrix.os == 'ubuntu-latest'
        run: |
          sudo apt-get update
          sudo apt-get install -y \
            libwebkit2gtk-4.1-dev \
            libgtk-3-dev \
            libayatana-appindicator3-dev \
            librsvg2-dev \
            pkg-config \
            xvfb

      - uses: pnpm/action-setup@v4
        with:
          version: 10
      - uses: actions/setup-node@v4
        with:
          node-version: 22
          cache: pnpm
      - uses: dtolnay/rust-toolchain@stable

      - run: pnpm install --frozen-lockfile
      - run: pnpm tauri build --debug -- --features pushme-test

      - name: Clone & build PushMe CLI locally
        run: |
          git clone --depth 1 https://github.com/CCS-HQ/pushme.git .pushme-cli
          pnpm --dir .pushme-cli install --frozen-lockfile
          pnpm --dir .pushme-cli build

      - name: Start Tauri app with PushMe bridge & run smoke flow
        shell: bash
        run: |
          APP_BIN="./src-tauri/target/debug/your-app"
          if [ "${{ matrix.os }}" = "ubuntu-latest" ]; then
            xvfb-run -a "$APP_BIN" &
          else
            "$APP_BIN" &
          fi
          APP_PID=$!
          trap "kill $APP_PID 2>/dev/null || true" EXIT

          # Wait briefly for bridge port 19876
          for i in $(seq 1 30); do
            if nc -z 127.0.0.1 19876 2>/dev/null; then break; fi
            sleep 1
          done

          node .pushme-cli/dist/cli.js run ./tests/e2e/smoke.yaml \
            --bridge ws://127.0.0.1:19876 \
            --project . \
            --report ./reports/smoke.html

      - if: always()
        uses: actions/upload-artifact@v4
        with:
          name: pushme-reports-${{ matrix.os }}
          path: reports/
```

---

## 3. Generating & Updating a Regression Baseline

Generate an initial baseline JSON on a clean `main` build:

```bash
pushme audit \
  --name "My Tauri App" \
  --views "Claude Code,MCP,Skills,Settings" \
  --bridge ws://127.0.0.1:19876 \
  --json ./tests/e2e/baseline-audit.json \
  --html ./reports/baseline-audit.html
```

Commit `tests/e2e/baseline-audit.json` to your repository. In CI, pass:

```bash
--baseline ./tests/e2e/baseline-audit.json \
--fail-on-regression \
--max-ipc-increase-pct 15
```

PushMe fails with exit code `1` if startup IPC/HTTP calls increase beyond the threshold, new duplicate request bursts appear, or new console/IPC/layout errors are introduced.

---

## 4. Web / SPA & Electron Mode (Headless CDP)

For pure Web/SPA apps or Electron desktop apps, pass `--url` with `--headless` (or `--app-type electron --exe <path>`):

```bash
pushme audit \
  --name "Web App" \
  --url http://127.0.0.1:3000 \
  --headless \
  --app-type web \
  --views "Dashboard,Settings" \
  --baseline ./tests/e2e/baseline-audit.json \
  --fail-on-regression \
  --html ./reports/web-audit.html
```
