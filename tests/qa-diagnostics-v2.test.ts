import { spawn, execFile, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  buildStepHealUnifiedDiff,
  classifyHealRisk,
  formatHealReviewMarkdown,
} from '../src/ai/auto-healer.js';
import { compareAuditReports } from '../src/audit/baseline-diff.js';
import { computeMemoryGrowth } from '../src/audit/perf-collector.js';
import { findFreePort, waitForCdpTargets } from '../src/cdp/launcher.js';
import { parseFlowYaml, replayFlow } from '../src/flow/flow-engine.js';
import { exportFlowToPlaywright } from '../src/flow/playwright-exporter.js';
import { generatePrCommentMarkdown } from '../src/report/pr-comment.js';
import { createSandbox, snapshotSandboxDir } from '../src/sandbox/sandbox-manager.js';
import { SessionManager } from '../src/session/session-manager.js';
import type { AppAuditReport, FlowDefinition } from '../src/types.js';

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

const FIXTURE_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>PushMe QA v2 Fixture</title>
  <style>
    @keyframes spin {
      from { transform: rotate(0deg); }
      to { transform: rotate(360deg); }
    }
    body { font-family: sans-serif; margin: 0; padding: 20px; background: #ffffff; color: #111827; }
    .no-focus-outline:focus, .no-focus-outline:focus-visible { outline: none !important; box-shadow: none !important; }
    .always-animating { width: 24px; height: 24px; background: #2563eb; animation: spin 1.2s linear infinite; display: inline-block; }
    .spinner { display: none; padding: 6px 10px; background: #fef3c7; border: 1px solid #f59e0b; }
    .spinner.active { display: inline-block; }
    .div-btn { display: inline-block; padding: 8px 12px; background: #e2e8f0; cursor: pointer; }
  </style>
</head>
<body>
  <main id="app-root">
    <h1>QA v2 Workbench</h1>
    <div id="auth-status">guest</div>

    <div style="margin: 12px 0; display: flex; gap: 8px; flex-wrap: wrap;">
      <button id="login-btn" data-testid="login-btn">Sign In Demo</button>
      <button id="save-prefs-btn" data-testid="save-prefs-btn" class="no-focus-outline">Save Preferences</button>
      <button id="delete-cfg-btn" data-testid="delete-cfg-btn">Delete Config Settings</button>
      <button id="load-items-btn" data-testid="load-items-btn">Load Items</button>
      <button id="crash-btn" data-testid="crash-btn">Trigger Crash</button>
      <div role="button" class="div-btn" onclick="window.__divClicked = true">Unreachable Div</div>
    </div>

    <div id="trap-box" style="margin: 12px 0; padding: 8px; border: 1px solid #cbd5e1;">
      <input id="trap-input" aria-label="Trapped Field" />
      <span class="always-animating" aria-label="Spinning Badge"></span>
    </div>

    <div id="loading-spinner" class="spinner" aria-busy="true">Loading...</div>
    <ul id="items-list"></ul>
  </main>

  <script>
    function refreshAuthUi() {
      const tok = localStorage.getItem('auth_token');
      const draft = sessionStorage.getItem('draft_id');
      const hasCookie = document.cookie.includes('session_tok=xyz');
      document.getElementById('auth-status').textContent =
        tok ? ('authed:' + tok + '|draft:' + (draft || 'none') + '|cookie:' + hasCookie) : 'guest';
    }
    refreshAuthUi();

    document.getElementById('login-btn').addEventListener('click', () => {
      document.cookie = 'session_tok=xyz; path=/';
      localStorage.setItem('auth_token', 'tok_secret_123');
      sessionStorage.setItem('draft_id', 'draft_99');
      refreshAuthUi();
    });

    document.getElementById('trap-input').addEventListener('keydown', (e) => {
      if (e.key === 'Tab') {
        e.preventDefault();
        e.currentTarget.focus();
      }
    });

    document.getElementById('load-items-btn').addEventListener('click', async () => {
      const sp = document.getElementById('loading-spinner');
      const list = document.getElementById('items-list');
      sp.classList.add('active');
      try {
        const res = await fetch('/api/items');
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();
        list.innerHTML = '';
        for (const it of (Array.isArray(data) ? data.slice(0, 20) : [])) {
          const li = document.createElement('li');
          li.textContent = it.name || it.title || String(it.id);
          list.appendChild(li);
        }
        sp.classList.remove('active');
      } catch (err) {
        console.error('Load items failed:', err.message);
        // Intentionally leave spinner active on failure to simulate stuck loading
      }
    });

    document.getElementById('crash-btn').addEventListener('click', () => {
      document.body.innerHTML = '';
      setTimeout(() => { throw new Error('Simulated uncaught crash'); }, 10);
    });
  </script>
</body>
</html>`;

describe('PushMe QA & Deep Diagnostics v2 (Unit)', () => {
  it('classifies safe vs high-risk heals and builds unified diffs (Heal-as-Diff)', () => {
    const safeI18n = classifyHealRisk({
      step: { action: 'click', name: 'click Settings', locator: { role: 'button', name: 'Settings' } },
      layer: 'local-i18n',
      score: 0.98,
      originalLocator: { role: 'button', name: 'Settings' },
      healedLocator: { role: 'button', name: '设置' },
    });
    expect(safeI18n.risk).toBe('safe');
    expect(safeI18n.category).toBe('i18n_alias');

    const safeCopy = classifyHealRisk({
      step: { action: 'click', name: 'click Save Config', locator: { role: 'button', name: 'Save Config' } },
      layer: 'local-fuzzy',
      score: 0.84,
      originalLocator: { role: 'button', name: 'Save Config' },
      healedLocator: { role: 'button', name: 'Save Preferences' },
    });
    expect(safeCopy.risk).toBe('safe');
    expect(safeCopy.category).toBe('copy_tweak');

    const flip = classifyHealRisk({
      step: { action: 'click', name: 'click Save Config', locator: { role: 'button', name: 'Save Config' } },
      layer: 'local-fuzzy',
      score: 0.72,
      originalLocator: { role: 'button', name: 'Save Config' },
      healedLocator: { role: 'button', name: 'Delete Config' },
    });
    expect(flip.risk).toBe('high_risk');
    expect(flip.category).toBe('semantic_drift');

    const assertHeal = classifyHealRisk({
      step: { action: 'assert_element', name: 'check Save', locator: { role: 'button', name: 'Save' } },
      layer: 'local-fuzzy',
      score: 0.88,
      originalLocator: { role: 'button', name: 'Save' },
      healedLocator: { role: 'button', name: 'Save Draft' },
    });
    expect(assertHeal.risk).toBe('high_risk');
    expect(assertHeal.category).toBe('assertion_failure');

    const diff = buildStepHealUnifiedDiff(
      2,
      { role: 'button', name: 'Save Config' },
      { role: 'button', name: 'Delete Config' },
      'Save settings'
    );
    expect(diff).toContain('-   "name": "Save Config"');
    expect(diff).toContain('+   "name": "Delete Config"');

    const md = formatHealReviewMarkdown([
      {
        stepIndex: 2,
        stepName: 'Save settings',
        action: 'click',
        layer: 'local-fuzzy',
        risk: flip.risk,
        category: flip.category,
        confidence: flip.confidence,
        applied: false,
        reason: 'Fuzzy matched',
        riskRationale: flip.riskRationale,
        unifiedDiff: diff,
      },
    ]);
    expect(md).toContain('[HIGH-RISK]');
    expect(md).toContain('```diff');
  });

  it('exports PushMe YAML flows to idiomatic Playwright .spec.ts with storageState and routes', () => {
    const flow: FlowDefinition = {
      name: 'Checkout Smoke',
      description: 'Verify login seed, mock route, and form submit',
      startRoute: '/dashboard',
      seedPath: './auth-seed.json',
      steps: [
        {
          name: 'Mock items API',
          action: 'mock_ipc',
          mock: { command: 'GET /api/items', transport: 'fetch', statusCode: 200, response: [{ id: 1 }] },
        },
        {
          name: 'Fill search',
          action: 'fill',
          locator: { testId: 'search-input', role: 'searchbox', name: 'Search' },
          value: 'widgets',
        },
        {
          name: 'Click save',
          action: 'click',
          locator: { role: 'button', name: 'Save' },
        },
        {
          name: 'Check text',
          action: 'assert_text',
          expected: 'Saved',
        },
        {
          name: 'Native file dialog',
          action: 'switch_surface',
          surface: 'native',
          titleIncludes: 'Open',
        },
      ],
    };

    const code = exportFlowToPlaywright(flow, { baseUrl: 'http://127.0.0.1:3000/dashboard' });
    expect(code).toContain("import { test, expect } from '@playwright/test';");
    expect(code).toContain('test.use({ storageState: "./auth-seed.json" });');
    expect(code).toContain('await page.route("**/api/items"');
    expect(code).toContain('await page.getByTestId("search-input").fill("widgets");');
    expect(code).toContain('await page.getByRole("button" as never, { name: "Save" }).click();');
    expect(code).toContain('await expect(page.locator(\'body\')).toContainText("Saved");');
    expect(code).toContain('TODO(pushme-desktop)');
  });

  it('enforces Performance, Memory Growth, and A11y baseline regression gates and renders PR comments', async () => {
    const mkAudit = (opts: {
      lcpMs: number;
      cls: number;
      heap: number;
      domNodes: number;
      ipcP95: number;
      a11yIssue?: boolean;
    }): AppAuditReport => ({
      target: 'DemoApp',
      auditedAt: '2026-12-14T10:00:00.000Z',
      durationMs: 1200,
      startupIpcCalls: [],
      startupDuplicateIpcBursts: [],
      processStderr: [],
      processStdoutWarnings: [],
      performance: {
        capturedAt: Date.now(),
        lcpMs: opts.lcpMs,
        cls: opts.cls,
        inpMs: 40,
        longTaskCount: 1,
        maxLongTaskMs: 65,
        totalBlockingTimeMs: 15,
        jsHeapUsedMb: opts.heap,
        domNodes: opts.domNodes,
        ipcLatencyP50Ms: 20,
        ipcLatencyP95Ms: opts.ipcP95,
      },
      memoryGrowth: computeMemoryGrowth(
        {
          capturedAt: 1,
          longTaskCount: 0,
          maxLongTaskMs: 0,
          totalBlockingTimeMs: 0,
          jsHeapUsedMb: 10,
          domNodes: 200,
        },
        {
          capturedAt: 2,
          longTaskCount: 1,
          maxLongTaskMs: 65,
          totalBlockingTimeMs: 15,
          jsHeapUsedMb: opts.heap,
          domNodes: opts.domNodes,
        },
        3
      ),
      views: [
        {
          viewName: 'Home',
          clicked: false,
          durationMs: 200,
          route: '/',
          interactiveCount: 12,
          unlabeledInteractive: [],
          layoutIssues: opts.a11yIssue
            ? [{ type: 'focus_trap', severity: 'error', target: '#trap', detail: 'trapped' }]
            : [],
          ipcCalls: [],
          ipcErrors: [],
          slowIpcCalls: [],
          duplicateIpcBursts: [],
          consoleErrors: [],
          consoleWarnings: [],
          snapshotText: 'Home',
        },
      ],
    });

    const baseline = mkAudit({ lcpMs: 600, cls: 0.01, heap: 12, domNodes: 220, ipcP95: 45 });
    const regressed = mkAudit({
      lcpMs: 1850,
      cls: 0.28,
      heap: 42,
      domNodes: 950,
      ipcP95: 320,
      a11yIssue: true,
    });

    const diff = compareAuditReports(baseline, regressed, {
      maxLcpMs: 1200,
      maxCls: 0.1,
      maxHeapGrowthMb: 15,
      maxDomNodeGrowth: 300,
      maxIpcP95Ms: 200,
      maxNewA11yIssues: 0,
    });
    expect(diff.gatePassed).toBe(false);
    expect(diff.violations.length).toBe(7);
    const joinedViolations = diff.violations.join('\n');
    expect(joinedViolations).toContain('LCP');
    expect(joinedViolations).toContain('CLS');
    expect(joinedViolations).toContain('Heap growth');
    expect(joinedViolations).toContain('DOM node growth');
    expect(joinedViolations).toContain('IPC P95');
    expect(joinedViolations).toContain('A11y');

    const prMd = await generatePrCommentMarkdown({
      changedFiles: ['src/pages/Home.tsx'],
      auditReport: regressed,
      baselineDiff: diff,
      flowReports: [
        {
          flowName: 'Smoke',
          startedAt: '2026-12-14T10:00:00.000Z',
          passed: true,
          completedSteps: 3,
          totalSteps: 3,
          healedStepsCount: 1,
          highRiskHealsCount: 1,
          durationMs: 420,
          outcomes: [],
          healReviews: [
            {
              stepIndex: 2,
              stepName: 'Click Save',
              action: 'click',
              layer: 'local-fuzzy',
              risk: 'high_risk',
              category: 'semantic_drift',
              confidence: 0.3,
              applied: true,
              reason: 'Matched Delete',
              riskRationale: 'Polarity flip',
              unifiedDiff: '- "Save"\n+ "Delete"',
            },
          ],
        },
      ],
    });
    expect(prMd).toContain('**FAIL**');
    expect(prMd).toContain('src/pages/Home.tsx');
    expect(prMd).toContain('LCP=1850ms');
    expect(prMd).toContain('[HIGH-RISK]');
  });

  it('snapshots and restores sandbox directory cleanly while skipping browser cache', async () => {
    const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'pushme-seed-sbx-'));
    try {
      const sb1 = await createSandbox({ isolateUserDirs: true });
      const dataFile = path.join(sb1.rootDir!, 'appdata', 'auth.db');
      const cacheDir = path.join(sb1.rootDir!, 'appdata', 'Cache');
      await fs.mkdir(cacheDir, { recursive: true });
      await fs.writeFile(dataFile, 'session=secret', 'utf8');
      await fs.writeFile(path.join(cacheDir, 'blob.bin'), 'skip-me', 'utf8');

      const snapDir = path.join(tmpBase, 'seed-snap');
      await snapshotSandboxDir(sb1.rootDir!, snapDir);
      await sb1.restore();

      const sb2 = await createSandbox({ isolateUserDirs: true, seedSnapshotDir: snapDir });
      const restored = await fs.readFile(path.join(sb2.rootDir!, 'appdata', 'auth.db'), 'utf8');
      expect(restored).toBe('session=secret');
      await expect(fs.access(path.join(sb2.rootDir!, 'appdata', 'Cache'))).rejects.toThrow();
      await sb2.restore();
    } finally {
      await fs.rm(tmpBase, { recursive: true, force: true });
    }
  });
});

describe('PushMe QA & Deep Diagnostics v2 (Real Headless Edge CDP)', () => {
  let server: http.Server;
  let appUrl = '';
  let cdpPort = 0;
  let edgeProc: ChildProcess | null = null;
  let tempProfile = '';
  let tempArtifacts = '';
  let edgeBinary: string | null = null;

  beforeAll(async () => {
    edgeBinary = await findEdgeBinary();
    if (!edgeBinary) return;

    server = http.createServer((req, res) => {
      if (req.url === '/api/items') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify([{ id: 1, name: 'Real Item 1' }]));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(FIXTURE_HTML);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind test HTTP server');
    appUrl = `http://127.0.0.1:${addr.port}/`;

    cdpPort = await findFreePort('127.0.0.1');
    tempProfile = await fs.mkdtemp(path.join(os.tmpdir(), 'pushme-v2-edge-'));
    tempArtifacts = await fs.mkdtemp(path.join(os.tmpdir(), 'pushme-v2-art-'));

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
  }, 30_000);

  afterAll(async () => {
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
    if (tempArtifacts) {
      await fs.rm(tempArtifacts, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('saves and restores Session Seed (cookies + localStorage + sessionStorage), enforces Heal-as-Diff safe_only, collects Perf/CWV, injects chaos faults, and detects WCAG 2.2 AA issues', async () => {
    if (!edgeBinary) return;

    const session = new SessionManager();
    const seedPath = path.join(tempArtifacts, 'auth-seed.json');

    try {
      await session.connect({ port: cdpPort, urlIncludes: '127.0.0.1' });

      // 1. Session Seed: Sign in, save seed, clear state & reload, then restore seed
      await session.act({ action: 'click', locator: { testId: 'login-btn' }, settleMs: 100 });
      const afterLogin = await session.captureSnapshot({ includeLayoutAudit: false });
      expect(afterLogin.formatted).toContain('authed:tok_secret_123|draft:draft_99|cookie:true');

      const savedSeed = await session.saveSessionSeed(seedPath, { name: 'logged-in' });
      expect(savedSeed.bundle.cookies.some((c) => c.name === 'session_tok')).toBe(true);
      expect(savedSeed.bundle.origins[0]?.localStorage.auth_token).toBe('tok_secret_123');

      await session.evalProbePublic(
        'localStorage.clear(); sessionStorage.clear(); document.cookie = "session_tok=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/";',
        false
      );
      await session.act({ action: 'reload', settleMs: 150 });
      const guestSnap = await session.captureSnapshot({ includeLayoutAudit: false });
      expect(guestSnap.formatted).toContain('guest');

      const loadedSeed = await session.loadSessionSeed(seedPath, { reloadAfter: true });
      expect(loadedSeed.appliedOrigins).toBe(1);
      // loadSessionSeed's internal reload should not pollute recordedSteps
      expect(session.getRecordedSteps().map((s) => s.action)).toEqual(['click', 'reload']);
      const restoredSnap = await session.captureSnapshot({ includeLayoutAudit: false });
      expect(restoredSnap.formatted).toContain('authed:tok_secret_123|draft:draft_99|cookie:true');

      // 2. Deep WCAG 2.2 AA Audit (also verify previously emulated colorScheme is preserved and multi-anim is deduplicated!)
      await session.setViewport({ colorScheme: 'dark' });
      await session.evalProbePublic(
        `(() => {
          const btn = document.getElementById("save-prefs-btn");
          if (btn && typeof btn.animate === "function") {
            btn.animate([{ opacity: 0.9 }, { opacity: 1 }], { duration: 400, iterations: 1 });
            btn.animate([{ transform: "scale(1)" }, { transform: "scale(1.01)" }], { duration: 400, iterations: 1 });
          }
        })()`,
        false
      );
      const ux = await session.auditUx({ includeA11yDeep: true, maxTabSteps: 12 });
      const stillDark = await session.evalProbePublic<boolean>(
        'window.matchMedia("(prefers-color-scheme: dark)").matches',
        false
      );
      expect(stillDark).toBe(true);
      await session.setViewport({ reset: true });

      expect(ux.a11y).toBeDefined();
      expect(ux.a11y!.wcag22AaPassed).toBe(false);
      expect(ux.a11y!.focusTrapDetected).toBe(true);
      expect(ux.a11y!.missingFocusIndicatorCount).toBeGreaterThan(0);
      expect(ux.a11y!.keyboardUnreachableCount).toBeGreaterThan(0);
      expect(ux.a11y!.reducedMotionViolations).toBeGreaterThan(0);
      expect(ux.issues.some((i) => i.type === 'focus_trap')).toBe(true);
      expect(ux.issues.some((i) => i.type === 'keyboard_unreachable')).toBe(true);
      expect(ux.issues.some((i) => i.type === 'reduced_motion_violation')).toBe(true);
      const rmTargets = ux.issues
        .filter((i) => i.type === 'reduced_motion_violation')
        .map((i) => i.ref || i.target);
      expect(new Set(rmTargets).size).toBe(rmTargets.length);

      // 3. Heal-as-Diff: safe copy tweak passes under safe_only, polarity flip is blocked under safe_only
      const safeFlow = parseFlowYaml(`
name: Safe Copy Heal Flow
steps:
  - name: Click Save Preferencess
    action: click
    locator:
      role: button
      name: Save Preferencess
`);
      const safeRep = await replayFlow(session, safeFlow, { healPolicy: 'safe_only' });
      expect(safeRep.passed).toBe(true);
      expect(safeRep.healedStepsCount).toBe(1);
      expect(safeRep.highRiskHealsCount).toBe(0);
      expect(safeRep.healReviews?.[0]?.risk).toBe('safe');

      const riskyFlow = parseFlowYaml(`
name: Risky Polarity Flip Flow
steps:
  - name: Click Save Config Settings
    action: click
    locator:
      role: button
      name: Save Config Settings
`);
      // Rename Save Preferences temporarily so Delete Config Settings is matched -> triggers polarity flip block
      await session.evalProbePublic(
        'document.getElementById("save-prefs-btn").textContent = "Unrelated";',
        false
      );
      const riskyRep = await replayFlow(session, riskyFlow, { healPolicy: 'safe_only' });
      expect(riskyRep.passed).toBe(false);
      expect(riskyRep.outcomes[0]?.error).toContain('HEAL BLOCKED');
      await session.evalProbePublic(
        'document.getElementById("save-prefs-btn").textContent = "Save Preferences";',
        false
      );

      // 4. Chaos Fault Injection + Resilience Health Probe
      await session.mockIpc({ command: '/api/items', transport: 'fetch', fault: 'empty_list' });
      await session.act({ action: 'click', locator: { testId: 'load-items-btn' }, settleMs: 120 });
      const emptyCount = await session.evalProbePublic<number>(
        'document.querySelectorAll("#items-list li").length',
        false
      );
      expect(emptyCount).toBe(0);

      await session.mockIpc({ command: '/api/items', transport: 'fetch', fault: 'large_list', listSize: 250 });
      await session.act({ action: 'click', locator: { testId: 'load-items-btn' }, settleMs: 150 });
      const largeSnap = await session.captureSnapshot({ includeLayoutAudit: false });
      expect(largeSnap.formatted).toContain('Chaos Item #1');

      await Promise.all([
        session.mockIpc({ command: '/api/items', transport: 'fetch', fault: 'offline', once: true }),
        session.act({ action: 'click', locator: { testId: 'load-items-btn' }, settleMs: 100 }),
      ]);
      const offlineDiag = await session.getDiagnostics({ includeLogs: false, limit: 20 });
      expect(offlineDiag.ipcTraces.some((t) => t.status === 'error' && t.mocked)).toBe(true);
      await session.clearIpcMocks();

      await session.mockIpc({ command: '/api/items', transport: 'fetch', fault: 'http_500' });
      await session.act({ action: 'click', locator: { testId: 'load-items-btn' }, settleMs: 100 });
      const stuckHealth = await session.checkResilienceHealth({ loadingStuckThresholdMs: 300 });
      expect(stuckHealth.healthy).toBe(false);
      expect(stuckHealth.stuckLoading).toBe(true);
      await session.clearIpcMocks();

      // 5. Performance & Memory Collector
      const perf = await session.collectPerformanceMetrics({ collectGc: true });
      expect(typeof perf.domNodes).toBe('number');
      expect((perf.domNodes ?? 0)).toBeGreaterThan(5);
      expect(typeof perf.jsHeapUsedMb).toBe('number');
      expect(perf.ipcWaterfall && perf.ipcWaterfall.length).toBeGreaterThan(0);

      // 6. White screen & uncaught error detection
      await session.act({ action: 'click', locator: { testId: 'crash-btn' }, settleMs: 120 });
      const crashHealth = await session.checkResilienceHealth({ loadingStuckThresholdMs: 100 });
      expect(crashHealth.healthy).toBe(false);
      expect(crashHealth.whiteScreen).toBe(true);
      expect(crashHealth.uncaughtErrors).toBeGreaterThan(0);
    } finally {
      await session.close(false).catch(() => {});
    }
  }, 45_000);
});
