import { spawn, execFile, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findFreePort, waitForCdpTargets } from '../src/cdp/launcher.js';
import { disposeOsUiaWorker, listOsWindows } from '../src/os/windows-uia.js';

const EDGE_PATHS = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];

async function findEdgeBinary(): Promise<string | null> {
  for (const p of EDGE_PATHS) {
    try {
      await fs.access(p);
      return p;
    } catch {
      // continue
    }
  }
  return null;
}

function buildPerfAndUxHtml(): string {
  // Generate 1,500+ DOM nodes and 120 interactive controls for dense-DOM benchmark
  const denseRows: string[] = [];
  for (let i = 1; i <= 120; i++) {
    denseRows.push(
      `<div class="dense-row"><span>Row ${i}</span><span>Meta ${i}</span><span>Status OK</span><button type="button" data-testid="dense-btn-${i}">Action ${i}</button></div>`
    );
  }

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>PushMe Perf & UI/UX Test Suite</title>
  <style>
    :root {
      --bg: #ffffff;
      --fg: #111827;
      --muted: #cccccc;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0f172a;
        --fg: #f8fafc;
        --muted: #64748b;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 20px;
      font-family: "Segoe UI", system-ui, sans-serif;
      background: var(--bg);
      color: var(--fg);
    }
    .toolbar {
      display: flex;
      align-items: flex-start;
      gap: 12px;
      margin-bottom: 16px;
    }
    .primary-btn {
      background: #2563eb;
      color: #ffffff;
      border: 1px solid #1d4ed8;
      padding: 8px 16px;
      font-size: 14px;
      border-radius: 6px;
      cursor: pointer;
    }
    .primary-btn:hover {
      background: #1d4ed8;
    }
    .primary-btn:focus {
      outline: 3px solid #f59e0b;
    }
    .misaligned-btn {
      margin-top: 8px;
      padding: 8px 12px;
      background: #0f766e;
      color: #ffffff;
      border: none;
      border-radius: 6px;
    }
    .small-icon-btn {
      width: 16px;
      height: 16px;
      padding: 0;
      font-size: 10px;
    }
    .low-contrast-note {
      color: var(--muted);
      background: var(--bg);
      font-size: 14px;
      margin: 8px 0;
    }
    .truncated-title {
      width: 80px;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      font-size: 16px;
      margin: 8px 0;
    }
    .overlap-stage {
      position: relative;
      height: 44px;
      margin: 10px 0;
    }
    .overlap-a, .overlap-b {
      position: absolute;
      top: 0;
      width: 120px;
      height: 34px;
      background: #334155;
      color: #ffffff;
      border: none;
    }
    .overlap-a { left: 0; }
    .overlap-b { left: 40px; }
    .wide-responsive-card {
      width: 680px;
      padding: 10px;
      background: #1e293b;
      color: #f8fafc;
      margin: 12px 0;
    }
    .radix-listbox {
      position: absolute;
      background: #ffffff;
      color: #111827;
      border: 1px solid #cbd5e1;
      padding: 4px;
      display: none;
      z-index: 40;
    }
    .radix-listbox.open { display: block; }
    .dense-container {
      height: 240px;
      overflow-y: auto;
      border: 1px solid #475569;
      padding: 6px;
    }
    .dense-row {
      display: flex;
      gap: 8px;
      padding: 4px 0;
    }
  </style>
</head>
<body>
  <main>
    <h1>UX Benchmark Dashboard</h1>
    <div class="toolbar">
      <button id="primary-btn" data-testid="primary-btn" class="primary-btn">Save Changes</button>
      <button id="aligned-btn" data-testid="aligned-btn" class="primary-btn">Cancel</button>
      <button id="misaligned-btn" class="misaligned-btn">Offset Item</button>
      <button id="tiny-btn" class="small-icon-btn" aria-label="Tiny Icon">x</button>
    </div>

    <div class="low-contrast-note" data-testid="low-contrast">Hard to read muted label</div>
    <h2 class="truncated-title">Extremely Long Heading That Will Definitely Truncate</h2>

    <div class="overlap-stage">
      <button class="overlap-a">Overlap One</button>
      <button class="overlap-b">Overlap Two</button>
    </div>

    <div class="wide-responsive-card">Wide Card Requiring 680px Width</div>

    <div>
      <button id="custom-select-btn" role="combobox" aria-expanded="false" aria-label="Region Selector">Select Region</button>
      <div id="custom-listbox" role="listbox" class="radix-listbox">
        <div role="option" data-value="us">US East</div>
        <div role="option" data-value="jp">Tokyo</div>
      </div>
    </div>

    <div id="async-area" style="margin: 10px 0;">
      <button id="async-trigger" data-testid="async-trigger">Trigger Async Update</button>
      <span id="async-status">Idle</span>
    </div>

    <div id="inert-collapsed" inert style="display: grid; grid-template-rows: 0fr;">
      <div><button>Hidden Inert Button</button></div>
    </div>

    <section aria-label="Dense List" class="dense-container">
      ${denseRows.join('\n      ')}
    </section>
  </main>

  <script>
    const combo = document.getElementById('custom-select-btn');
    const listbox = document.getElementById('custom-listbox');
    combo.addEventListener('click', () => {
      const open = listbox.classList.toggle('open');
      combo.setAttribute('aria-expanded', String(open));
    });
    listbox.querySelectorAll('[role="option"]').forEach((opt) => {
      opt.addEventListener('click', () => {
        combo.textContent = opt.textContent;
        listbox.classList.remove('open');
        combo.setAttribute('aria-expanded', 'false');
      });
    });

    document.getElementById('async-trigger').addEventListener('click', () => {
      setTimeout(() => {
        document.getElementById('async-status').textContent = 'Async Complete!';
      }, 25);
    });
  </script>
</body>
</html>`;
}

describe('Performance Benchmarks & UI/UX Engine (Real CDP + MCP)', () => {
  let server: http.Server;
  let appUrl = '';
  let cdpPort = 0;
  let edgeProc: ChildProcess | null = null;
  let tempProfile = '';
  let mcpClient: Client;
  let edgeBinary: string | null = null;

  beforeAll(async () => {
    edgeBinary = await findEdgeBinary();
    if (!edgeBinary) return;

    const html = buildPerfAndUxHtml();
    server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind test HTTP server');
    appUrl = `http://127.0.0.1:${addr.port}/`;

    cdpPort = await findFreePort('127.0.0.1');
    tempProfile = await fs.mkdtemp(path.join(os.tmpdir(), 'pushme-perf-ux-'));

    edgeProc = spawn(
      edgeBinary,
      [
        '--headless=new',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        '--window-size=1280,800',
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${tempProfile}`,
        appUrl,
      ],
      { stdio: 'ignore' }
    );

    await waitForCdpTargets(cdpPort, { timeoutMs: 15_000, urlIncludes: '127.0.0.1' });

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.resolve('dist/cli.js')],
    });
    mcpClient = new Client({ name: 'pushme-perf-ux-client', version: '0.3.0' });
    await mcpClient.connect(transport);
  }, 30_000);

  afterAll(async () => {
    disposeOsUiaWorker();
    await mcpClient?.close().catch(() => {});
    if (edgeProc?.pid) {
      await new Promise<void>((resolve) => {
        execFile('taskkill', ['/pid', String(edgeProc!.pid), '/t', '/f'], () => resolve());
      });
    }
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    if (tempProfile) {
      await new Promise((r) => setTimeout(r, 300));
      await fs.rm(tempProfile, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('registers all 28 MCP tools including ui_inspect, ui_ux_audit, ui_viewport, ui_screenshot, intent_plan, session_seed', async () => {
    if (!edgeBinary) return;
    const { tools } = await mcpClient.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toEqual(
      expect.arrayContaining(['ui_inspect', 'ui_ux_audit', 'ui_viewport', 'ui_screenshot', 'intent_plan', 'session_seed'])
    );
    expect(names.length).toBe(28);
  });

  it('verifies UI/UX inspection, 10-dim UX audit, viewport/theme switching, screenshots, custom select, and UI/UX YAML flows', async () => {
    if (!edgeBinary) return;

    const textOf = (res: Awaited<ReturnType<typeof mcpClient.callTool>>): string => {
      const content = res.content as Array<{ type: string; text?: string }>;
      return content.filter((c) => c.type === 'text').map((c) => c.text ?? '').join('\n');
    };

    const connRes = await mcpClient.callTool({
      name: 'app_connect',
      arguments: { port: cdpPort, urlIncludes: '127.0.0.1' },
    });
    expect(connRes.isError, textOf(connRes)).toBeFalsy();

    // 1. ui_inspect with contrast, compareWith alignment, and hover/focus state diffs
    const inspectRes = await mcpClient.callTool({
      name: 'ui_inspect',
      arguments: {
        locator: { testId: 'primary-btn' },
        compareWithLocator: { testId: 'aligned-btn' },
        checkHover: true,
        checkFocus: true,
      },
    });
    const inspectText = textOf(inspectRes);
    expect(inspectRes.isError, inspectText).toBeFalsy();
    expect(inspectText).toContain('WCAG Contrast');
    expect(inspectText).toContain('AA: PASS');
    expect(inspectText).toContain('aligned=[top, centerY, bottom]');
    expect(inspectText).toContain('Hover State Diff');
    expect(inspectText).toContain('backgroundColor');
    expect(inspectText).toContain('Focus State Diff');
    expect(inspectText).toContain('outline');

    // 2. ui_ux_audit detects all planted UI/UX issues
    const auditRes = await mcpClient.callTool({
      name: 'ui_ux_audit',
      arguments: {},
    });
    const auditText = textOf(auditRes);
    expect(auditRes.isError, auditText).toBeFalsy();
    expect(auditText).toContain('light theme');
    expect(auditText).toContain('low_contrast');
    expect(auditText).toContain('overlap');
    expect(auditText).toContain('misaligned');
    expect(auditText).toContain('truncated');
    expect(auditText).toContain('small_target');
    expect(auditText).toContain('horizontalOverflow=false');

    // 3. ui_viewport responsive narrow width (480px) triggers horizontal_overflow + dark theme emulation
    const narrowDarkRes = await mcpClient.callTool({
      name: 'ui_viewport',
      arguments: {
        width: 480,
        height: 600,
        colorScheme: 'dark',
        auditAfter: true,
      },
    });
    const narrowDarkText = textOf(narrowDarkRes);
    expect(narrowDarkRes.isError, narrowDarkText).toBeFalsy();
    expect(narrowDarkText).toContain('480x600');
    expect(narrowDarkText).toContain('dark theme');
    expect(narrowDarkText).toContain('horizontal_overflow');
    expect(narrowDarkText).toContain('horizontalOverflow=true');

    // Reset viewport back to 1280x800 light
    await mcpClient.callTool({
      name: 'ui_viewport',
      arguments: { width: 1280, height: 800, colorScheme: 'light' },
    });

    // 4. ui_screenshot (element cropped + viewport)
    const elemShot = await mcpClient.callTool({
      name: 'ui_screenshot',
      arguments: { locator: { testId: 'primary-btn' }, padding: 8, format: 'jpeg', quality: 80 },
    });
    const elemContent = elemShot.content as Array<{ type: string; data?: string; mimeType?: string }>;
    const imgBlock = elemContent.find((c) => c.type === 'image');
    expect(imgBlock).toBeDefined();
    expect(imgBlock?.mimeType).toBe('image/jpeg');
    expect((imgBlock?.data ?? '').length).toBeGreaterThan(200);

    // 5. Custom Radix/ARIA combobox select_option
    const customSelectRes = await mcpClient.callTool({
      name: 'ui_act',
      arguments: {
        action: 'select_option',
        locator: { role: 'combobox', name: 'Region Selector' },
        value: 'Tokyo',
      },
    });
    expect(customSelectRes.isError, textOf(customSelectRes)).toBeFalsy();

    // 6. UI/UX YAML flow assertions (set_viewport, assert_style, assert_contrast, assert_ux)
    const uxFlow = `
name: ux-verification-flow
steps:
  - name: Ensure desktop light viewport
    action: set_viewport
    viewport:
      width: 1280
      height: 800
      colorScheme: light
  - name: Check primary button style and contrast
    action: assert_style
    locator:
      testId: primary-btn
    expectedStyle:
      fontSize: 14px
      display: block
  - name: Check primary button WCAG AA contrast
    action: assert_contrast
    locator:
      testId: primary-btn
    contrastLevel: AA
  - name: Verify no horizontal overflow at desktop width
    action: assert_ux
    failOnTypes:
      - horizontal_overflow
    maxUxIssues: 0
`;
    const uxFlowRes = await mcpClient.callTool({
      name: 'flow_replay',
      arguments: { yaml: uxFlow },
    });
    expect(uxFlowRes.isError, textOf(uxFlowRes)).toBeFalsy();
    expect(textOf(uxFlowRes)).toContain('PASSED');

    // 7. Dense-DOM Performance Benchmarks (1,500+ DOM nodes, 120+ interactive controls)
    const tSnap0 = performance.now();
    await mcpClient.callTool({
      name: 'ui_snapshot',
      arguments: { includeLayoutAudit: false, mode: 'ux' },
    });
    const snapNoAuditMs = Math.round(performance.now() - tSnap0);

    const tSnap1 = performance.now();
    await mcpClient.callTool({
      name: 'ui_snapshot',
      arguments: { includeLayoutAudit: true },
    });
    const snapWithAuditMs = Math.round(performance.now() - tSnap1);

    const tAct0 = performance.now();
    const actRes = await mcpClient.callTool({
      name: 'ui_act',
      arguments: { action: 'click', locator: { testId: 'async-trigger' }, settleMs: 150 },
    });
    const actRoundTripMs = Math.round(performance.now() - tAct0);
    expect(actRes.isError).toBeFalsy();

    const tWait0 = performance.now();
    const waitRes = await mcpClient.callTool({
      name: 'ui_wait',
      arguments: { type: 'text_appear', text: 'Async Complete!', timeoutMs: 3000 },
    });
    const waitMs = Math.round(performance.now() - tWait0);
    expect(waitRes.isError).toBeFalsy();

    console.log(
      `\n[PushMe Benchmark] Dense DOM (120+ interactive): snapshot(no-audit)=${snapNoAuditMs}ms, snapshot(audit)=${snapWithAuditMs}ms, act(click)=${actRoundTripMs}ms, waitFor(event)=${waitMs}ms`
    );

    const ciFactor = process.env.CI ? 3 : 1;
    expect(snapNoAuditMs).toBeLessThan(120 * ciFactor);
    expect(snapWithAuditMs).toBeLessThan(200 * ciFactor);
    expect(actRoundTripMs).toBeLessThan(250 * ciFactor);
    expect(waitMs).toBeLessThan(200 * ciFactor);

    await mcpClient.callTool({ name: 'app_close', arguments: { terminateApp: false } });
  }, 40_000);

  it('benchmarks persistent warm Windows UIA worker', async () => {
    if (process.platform !== 'win32') return;
    const tCold = performance.now();
    const first = await listOsWindows();
    const coldMs = Math.round(performance.now() - tCold);

    const tWarm1 = performance.now();
    const second = await listOsWindows();
    const warm1Ms = Math.round(performance.now() - tWarm1);

    const tWarm2 = performance.now();
    await listOsWindows();
    const warm2Ms = Math.round(performance.now() - tWarm2);

    const empty = await listOsWindows({ titleIncludes: '__pushme_nonexistent_window__' });
    expect(empty).toEqual([]);

    console.log(
      `[PushMe Benchmark] Windows UIA listOsWindows: cold=${coldMs}ms, warm1=${warm1Ms}ms, warm2=${warm2Ms}ms (windows=${first.length}/${second.length})`
    );
    const ciFactor = process.env.CI ? 3 : 1;
    expect(Array.isArray(second)).toBe(true);
    expect(warm2Ms).toBeLessThan(300 * ciFactor);
  }, 40_000);
});
