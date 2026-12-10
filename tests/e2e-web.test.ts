import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findChromiumBinary, launchElectronApp } from '../src/cdp/launcher.js';
import { SessionManager } from '../src/session/session-manager.js';

const WEB_SPA_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>PushMe Web SPA Fixture</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 0; display: flex; min-height: 100vh; }
    nav { width: 180px; background: #0f172a; color: #fff; padding: 16px; display: flex; flex-direction: column; gap: 10px; }
    nav a { color: #cbd5e1; text-decoration: none; padding: 8px 10px; border-radius: 6px; }
    nav a[aria-current="page"] { background: #2563eb; color: #fff; }
    main { flex: 1; padding: 24px; }
    .card { border: 1px solid #cbd5e1; border-radius: 8px; padding: 12px; margin-top: 12px; }
  </style>
</head>
<body>
  <nav aria-label="Main Navigation">
    <a href="#/dashboard" data-testid="nav-dashboard" aria-current="page" onclick="showView('dashboard')">Dashboard</a>
    <a href="#/settings" data-testid="nav-settings" onclick="showView('settings')">Settings</a>
  </nav>
  <main>
    <h1 id="view-title">Dashboard</h1>
    <div style="display: flex; gap: 8px; flex-wrap: wrap;">
      <button id="refresh-btn" data-testid="refresh-btn">Refresh</button>
      <button id="xhr-btn" data-testid="xhr-btn">Load Stats (XHR)</button>
      <button id="electron-btn" data-testid="electron-btn">Call Electron IPC</button>
    </div>
    <div id="items-box" class="card">No items loaded</div>
    <div id="stats-box" class="card">No stats loaded</div>
    <div id="electron-box" class="card">No electron call</div>
  </main>
  <script>
    window.__PUSHME_ELECTRON_IPC__ = {
      invoke: async (channel, args) => ({ channel, version: '33.0.0', args })
    };

    let faultMode = false;
    window.showView = function(view) {
      document.querySelectorAll('nav a').forEach((a) => a.removeAttribute('aria-current'));
      const active = document.querySelector('[data-testid="nav-' + view + '"]');
      if (active) active.setAttribute('aria-current', 'page');
      document.getElementById('view-title').textContent = view === 'settings' ? 'Settings' : 'Dashboard';
      if (view === 'settings') {
        fetch('/api/settings').then((r) => r.json()).catch(() => {});
        if (window.location.search.includes('fault=1')) {
          // Trigger duplicate burst + HTTP 500 regression
          fetch('/api/fail').catch(() => {});
          for (let i = 0; i < 4; i++) {
            fetch('/api/burst').catch(() => {});
          }
        }
      }
    };

    document.getElementById('refresh-btn').addEventListener('click', async () => {
      // Simulate Vite HMR ping (should be ignored by probe)
      fetch('/__vite_ping').catch(() => {});
      const res = await fetch('/api/items');
      const data = await res.json();
      document.getElementById('items-box').textContent = 'Items: ' + (data.items || []).map((x) => x.name || x).join(', ');
    });

    document.getElementById('xhr-btn').addEventListener('click', () => {
      const xhr = new XMLHttpRequest();
      xhr.open('GET', '/api/stats');
      xhr.addEventListener('load', () => {
        try {
          const data = JSON.parse(xhr.responseText);
          document.getElementById('stats-box').textContent = 'Stats (' + xhr.status + '): ' + (data.error || data.active);
        } catch {
          document.getElementById('stats-box').textContent = 'Stats (' + xhr.status + ')';
        }
      });
      xhr.send();
    });

    document.getElementById('electron-btn').addEventListener('click', async () => {
      const res = await window.__PUSHME_ELECTRON_IPC__.invoke('app:get-version', { source: 'ui' });
      document.getElementById('electron-box').textContent = 'Electron: ' + res.version;
    });
  </script>
</body>
</html>`;

async function runCli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return await new Promise((resolve) => {
    execFile(
      process.execPath,
      [path.resolve('dist/cli.js'), ...args],
      { timeout: 45_000 },
      (err, stdout, stderr) => {
        const code =
          err && typeof (err as { code?: number }).code === 'number'
            ? (err as { code: number }).code
            : err
            ? 1
            : 0;
        resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      }
    );
  });
}

describe('E2E Web / SPA & Electron Launchers (M1)', () => {
  let server: http.Server;
  let baseUrl = '';
  let browserBin: string | null = null;
  let mcpClient: Client;
  let tempDir = '';

  beforeAll(async () => {
    try {
      browserBin = await findChromiumBinary();
    } catch {
      browserBin = null;
    }
    if (!browserBin) return;

    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pushme-web-e2e-'));

    server = http.createServer((req, res) => {
      const reqPath = (req.url ?? '/').split('?')[0];
      if (reqPath === '/api/items') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ items: [{ id: 1, name: 'Real Item' }] }));
        return;
      }
      if (reqPath === '/api/stats') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ active: 42 }));
        return;
      }
      if (reqPath === '/api/settings' || reqPath === '/api/burst' || reqPath === '/__vite_ping') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (reqPath === '/api/fail') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Injected 500 failure' }));
        return;
      }
      if (reqPath === '/dense-scroll-test') {
        const rows = Array.from({ length: 1000 }, (_, idx) => {
          const n = idx + 1;
          return `<div class="dense-row"><span>Row ${n}</span><span>Meta ${n}</span><button data-testid="row-btn-${n}">Run ${n}</button></div>`;
        }).join('');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><title>Dense Scroll Test</title>
<style>.box { height: 240px; overflow-y: auto; border: 1px solid #cbd5e1; } .dense-row { display: flex; gap: 8px; padding: 4px; }</style>
</head>
<body><main><h1>Dense List</h1><div class="box">${rows}</div></main></body>
</html>`);
        return;
      }
      if (reqPath === '/scroll-clip-test') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>Scroll Clip & Occlusion Fixture</title>
  <style>
    body { margin: 0; font-family: sans-serif; display: flex; height: 600px; }
    aside { width: 200px; height: 260px; display: flex; flex-direction: column; border-right: 1px solid #ccc; }
    .scroll-box { height: 70px; overflow-y: auto; flex: none; }
    .scroll-item { display: block; width: 100%; height: 28px; text-align: left; }
    .footer-bar { height: 120px; background: #f1f5f9; padding: 8px; }
    .min-w-0 { display: inline-block; min-width: 0; }
    main { flex: 1; padding: 20px; position: relative; }
    .covered-stage { position: relative; width: 200px; height: 40px; }
    .covered-btn { width: 140px; height: 32px; }
    .blocker-overlay { position: absolute; inset: 0; background: rgba(0,0,0,0.5); z-index: 10; }
  </style>
</head>
<body>
  <aside>
    <div class="scroll-box" aria-label="Scrollable Apps">
      <button class="scroll-item">Item 1</button>
      <button class="scroll-item">Item 2</button>
      <button class="scroll-item">Item 3</button>
      <button class="scroll-item">Item 4</button>
      <button class="scroll-item">Item 5</button>
      <button class="scroll-item">Item 6</button>
    </div>
    <div class="footer-bar">
      <button><span class="min-w-0">Footer Action</span></button>
    </div>
  </aside>
  <main>
    <div class="covered-stage">
      <button class="covered-btn">Covered Button</button>
      <div class="blocker-overlay" aria-label="Blocking Overlay"></div>
    </div>
  </main>
</body>
</html>`);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(WEB_SPA_HTML);
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind HTTP server');
    baseUrl = `http://127.0.0.1:${addr.port}/`;

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.resolve('dist/cli.js')],
    });
    mcpClient = new Client({ name: 'pushme-web-e2e-client', version: '0.4.0' });
    await mcpClient.connect(transport);
  }, 30_000);

  afterAll(async () => {
    await mcpClient?.close().catch(() => {});
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('launches headless Web target via MCP, captures/mocks fetch+XHR+Electron IPC, filters HMR, and runs UX audit', async () => {
    if (!browserBin) return;

    const textOf = (res: Awaited<ReturnType<typeof mcpClient.callTool>>): string =>
      (res.content as Array<{ type: string; text?: string }>).map((c) => c.text ?? '').join('\n');

    const launchRes = await mcpClient.callTool({
      name: 'app_launch',
      arguments: { targetKind: 'web', url: baseUrl, headless: true },
    });
    expect(launchRes.isError, textOf(launchRes)).toBeFalsy();
    expect(textOf(launchRes)).toContain('Launched web target');
    expect(textOf(launchRes)).toContain('link "Dashboard"');

    // Verify status reports targetKind: "web"
    const statusRes = await mcpClient.callTool({ name: 'app_status', arguments: {} });
    expect(JSON.parse(textOf(statusRes)).targetKind).toBe('web');

    // 1. Real fetch + HMR noise filtering
    const realFetchRes = await mcpClient.callTool({
      name: 'ui_act',
      arguments: { action: 'click', locator: { testId: 'refresh-btn' }, settleMs: 200 },
    });
    expect(realFetchRes.isError).toBeFalsy();
    expect(textOf(realFetchRes)).toContain('GET /api/items [ok fetch 200');
    expect(textOf(realFetchRes)).not.toContain('__vite_ping');

    // 2. Mock fetch via ipc_mock (transport: "fetch")
    await mcpClient.callTool({
      name: 'ipc_mock',
      arguments: {
        command: 'GET /api/items',
        transport: 'fetch',
        response: { items: [{ id: 9, name: 'Mocked Web Item' }] },
      },
    });
    const mockedFetchRes = await mcpClient.callTool({
      name: 'ui_act',
      arguments: { action: 'click', locator: { testId: 'refresh-btn' }, settleMs: 150 },
    });
    expect(textOf(mockedFetchRes)).toContain('GET /api/items [ok mocked fetch 200');
    const itemsCheck = await mcpClient.callTool({ name: 'ui_snapshot', arguments: {} });
    expect(textOf(itemsCheck)).toContain('Mocked Web Item');

    // 3. Mock XHR with statusCode 503 + once: true, then verify real XHR recovers
    await mcpClient.callTool({
      name: 'ipc_mock',
      arguments: {
        command: '/api/stats',
        transport: 'fetch',
        statusCode: 503,
        error: 'Simulated XHR 503',
        once: true,
      },
    });
    const mockedXhrRes = await mcpClient.callTool({
      name: 'ui_act',
      arguments: { action: 'click', locator: { testId: 'xhr-btn' }, settleMs: 150 },
    });
    expect(textOf(mockedXhrRes)).toContain('GET /api/stats [error mocked xhr 503');

    const realXhrRes = await mcpClient.callTool({
      name: 'ui_act',
      arguments: { action: 'click', locator: { testId: 'xhr-btn' }, settleMs: 200 },
    });
    expect(textOf(realXhrRes)).toContain('GET /api/stats [ok xhr 200');

    // 4. Mock Electron IPC via window.__PUSHME_ELECTRON_IPC__
    await mcpClient.callTool({
      name: 'ipc_mock',
      arguments: {
        command: 'app:get-version',
        transport: 'electron',
        response: { channel: 'app:get-version', version: '99.0.0-mock' },
      },
    });
    const elClick = await mcpClient.callTool({
      name: 'ui_act',
      arguments: { action: 'click', locator: { testId: 'electron-btn' }, settleMs: 150 },
    });
    expect(textOf(elClick)).toContain('app:get-version [ok mocked electron');
    await mcpClient.callTool({ name: 'ipc_mock_clear', arguments: {} });

    // 5. UX audit & viewport reuse on pure Web target
    const uxRes = await mcpClient.callTool({ name: 'ui_ux_audit', arguments: {} });
    expect(uxRes.isError).toBeFalsy();
    expect(textOf(uxRes)).toContain('## UI/UX Audit (Score:');

    const vpRes = await mcpClient.callTool({
      name: 'ui_viewport',
      arguments: { width: 390, height: 844, colorScheme: 'dark' },
    });
    expect(vpRes.isError).toBeFalsy();
    expect(textOf(vpRes)).toContain('390x844');

    await mcpClient.callTool({ name: 'app_close', arguments: { terminateApp: true } });
  }, 45_000);

  it('runs CLI explore -> run -> audit --fail-on-regression end-to-end on headless Web SPA', async () => {
    if (!browserBin) return;

    const smokeYaml = path.join(tempDir, 'web-smoke.yaml');
    const baselineJson = path.join(tempDir, 'baseline-audit.json');

    // 1. Explore Web app
    const exploreRes = await runCli([
      'explore',
      '--url',
      baseUrl,
      '--headless',
      '--max-views',
      '4',
      '--settle-ms',
      '150',
      '--out-flow',
      smokeYaml,
    ]);
    expect(exploreRes.code, exploreRes.stderr).toBe(0);
    expect(exploreRes.stdout).toContain('Settings');

    // 2. Replay generated smoke YAML
    const runRes = await runCli(['run', smokeYaml, '--url', baseUrl, '--headless']);
    expect(runRes.code, `${runRes.stdout}\n${runRes.stderr}`).toBe(0);
    expect(runRes.stdout).toContain('PASS');

    // 3. Generate clean baseline audit (clicking <a href> link "Settings")
    const baseAuditRes = await runCli([
      'audit',
      '--url',
      baseUrl,
      '--headless',
      '--views',
      'Settings',
      '--settle-ms',
      '150',
      '--json',
      baselineJson,
    ]);
    expect(baseAuditRes.code, baseAuditRes.stderr).toBe(0);
    expect(baseAuditRes.stdout).toContain('Settings');

    // 4. Trigger HTTP 500 + duplicate burst regression via ?fault=1 and enforce CI gate exit code 1
    const regAuditRes = await runCli([
      'audit',
      '--url',
      `${baseUrl}?fault=1`,
      '--headless',
      '--views',
      'Settings',
      '--settle-ms',
      '200',
      '--baseline',
      baselineJson,
      '--fail-on-regression',
    ]);
    expect(regAuditRes.code).toBe(1);
    expect(regAuditRes.stdout).toContain('FAIL');
    expect(regAuditRes.stdout).toContain('GET /api/burst');
  }, 60_000);

  it('injects --remote-debugging-port and isolated --user-data-dir when launching Electron target', async () => {
    if (!browserBin) return;

    // Launch real Chromium via launchElectronApp to verify flag injection & DevTools target filtering
    const handle = await launchElectronApp({
      exePath: browserBin,
      args: ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', baseUrl],
      startupTimeoutMs: 15_000,
    });
    try {
      expect(handle.targetKind).toBe('electron');
      expect(handle.cdpPort).toBeGreaterThan(0);
      expect(handle.tempProfileDir).toContain('pushme-electron-');
      expect(handle.targets.length).toBeGreaterThan(0);
      expect(handle.targets[0].url).toContain('127.0.0.1');
    } finally {
      await handle.terminate();
    }
  }, 30_000);

  it('marks scroll-clipped items offscreen without false-positive occluded alerts while still catching real occlusion', async () => {
    if (!browserBin) return;

    const textOf = (res: Awaited<ReturnType<typeof mcpClient.callTool>>): string =>
      (res.content as Array<{ type: string; text?: string }>).map((c) => c.text ?? '').join('\n');

    const launchRes = await mcpClient.callTool({
      name: 'app_launch',
      arguments: { targetKind: 'web', url: `${baseUrl}scroll-clip-test`, headless: true },
    });
    expect(launchRes.isError, textOf(launchRes)).toBeFalsy();

    try {
      const snapRes = await mcpClient.callTool({
        name: 'ui_snapshot',
        arguments: { includeLayoutAudit: true },
      });
      const snapText = textOf(snapRes);

      expect(snapText).toContain('button "Item 4" [@e4, offscreen]');
      expect(snapText).toContain('button "Item 5" [@e5, offscreen]');
      expect(snapText).toContain('button "Item 6" [@e6, offscreen]');
      expect(snapText).not.toContain('[occluded] @e4');
      expect(snapText).not.toContain('[occluded] @e5');
      expect(snapText).not.toContain('[occluded] @e6');
      expect(snapText).not.toContain('Covered by span.min-w-0');

      // Real occlusion on visible button is still detected
      expect(snapText).toContain('[occluded] @e8 button "Covered Button": Covered by Blocking Overlay');
    } finally {
      await mcpClient.callTool({ name: 'app_close', arguments: { terminateApp: true } });
    }
  }, 30_000);

  it('bounds snapshot text nodes in 1000-row scroll lists while keeping fastCheckText working', async () => {
    if (!browserBin) return;

    const session = new SessionManager();
    try {
      await session.launch({
        targetKind: 'web',
        url: `${baseUrl}dense-scroll-test`,
        headless: true,
        browserPath: browserBin,
      });
      const snap = await session.captureSnapshot({ includeLayoutAudit: false });
      expect(snap.raw.stats.omittedTextNodes ?? 0).toBeGreaterThan(0);
      expect(Buffer.byteLength(snap.formatted, 'utf8')).toBeLessThan(25_000);
      expect(snap.formatted).toContain('offscreen/excess text nodes omitted');
      expect(await session.fastCheckText('Row 999')).toBe(true);
    } finally {
      await session.close(true);
    }
  }, 30_000);
});
