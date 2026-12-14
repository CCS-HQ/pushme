import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { executeGoalStep } from '../src/ai/explorer.js';
import type { LlmClient } from '../src/ai/llm-client.js';
import { findChromiumBinary } from '../src/cdp/launcher.js';
import type { SurfaceDriver } from '../src/drivers/types.js';
import { parseFlowYaml, recordedStepsToFlow, serializeFlowYaml } from '../src/flow/flow-engine.js';
import {
  disposeOsUiaWorker,
  getForegroundWindowHandle,
  listOsWindows,
} from '../src/os/windows-uia.js';
import { SessionManager } from '../src/session/session-manager.js';
import type { RawUiSnapshot } from '../src/types.js';

const describeWin = process.platform === 'win32' ? describe : describe.skip;

function killPidTree(pid: number): Promise<void> {
  return new Promise((resolve) => {
    execFile('taskkill', ['/pid', String(pid), '/t', '/f'], () => resolve());
  });
}

describe('Phase 3 — Universal Zero-Screenshot Computer Use (Unit & Flow Round-Trip)', () => {
  it('preserves navigate, upload_file, click_point, and drag_point through recordedStepsToFlow YAML round-trip', () => {
    const flow = recordedStepsToFlow(
      [
        {
          index: 1,
          timestamp: 1,
          routeBefore: '/',
          routeAfter: '/page-b',
          action: 'navigate',
          url: 'http://127.0.0.1:3000/page-b',
          targetDescription: 'http://127.0.0.1:3000/page-b',
        },
        {
          index: 2,
          timestamp: 2,
          routeBefore: '/page-b',
          routeAfter: '/page-b',
          action: 'upload_file',
          locator: { css: '#file-input' },
          files: ['./fixtures/sample.txt'],
        },
        {
          index: 3,
          timestamp: 3,
          routeBefore: '/page-b',
          routeAfter: '/page-b',
          action: 'click_point',
          x: 150,
          y: 220,
          button: 'left',
          clickCount: 2,
        },
        {
          index: 4,
          timestamp: 4,
          routeBefore: '/page-b',
          routeAfter: '/page-b',
          action: 'drag_point',
          x: 100,
          y: 120,
          toX: 260,
          toY: 240,
        },
      ],
      { name: 'computer-use-roundtrip' }
    );

    const parsed = parseFlowYaml(serializeFlowYaml(flow));
    expect(parsed.steps).toHaveLength(4);
    expect(parsed.steps[0].url).toBe('http://127.0.0.1:3000/page-b');
    expect(parsed.steps[1].files).toEqual(['./fixtures/sample.txt']);
    expect(parsed.steps[2]).toMatchObject({ action: 'click_point', x: 150, y: 220, clickCount: 2 });
    expect(parsed.steps[3]).toMatchObject({ action: 'drag_point', x: 100, y: 120, toX: 260, toY: 240 });
  });

  it('supports coordinate fallback in executeGoalStep and aborts consecutive no-op loops', async () => {
    let canvasClicked = false;
    const makeSnap = (): RawUiSnapshot => ({
      capturedAt: Date.now(),
      title: 'Canvas App',
      url: 'http://127.0.0.1:3000/',
      route: '/',
      viewport: { width: 800, height: 600 },
      tree: [{ kind: 'text', role: 'p', text: canvasClicked ? 'Canvas clicked!' : 'Canvas idle' }],
      elements: [],
      scrollables: [],
      layoutIssues: [],
      stats: {
        totalInteractive: 0,
        visibleInteractive: 0,
        totalNodes: 1,
        coordinateFallbackHint: 'Canvas region(s) detected: board@(40,80 400x300).',
      },
    });

    const mockDriver: SurfaceDriver = {
      driverKind: 'web',
      connected: true,
      capabilities: {
        cssInspect: true,
        wcagContrast: true,
        networkMock: true,
        viewportEmulation: true,
        screenshot: true,
        focusFreeActions: true,
      },
      activeSurface: { id: 'main', kind: 'web', title: 'Canvas App' },
      async snapshot() {
        return makeSnap();
      },
      async act(req) {
        if (req.action === 'click_point' && req.x === 140 && req.y === 180) {
          canvasClicked = true;
        }
        return { ok: true, target: 'point', newIpc: [], snapshot: makeSnap() };
      },
      async queryElements() {
        return { total: 0, matches: [] };
      },
      async inspectElement() {
        return { found: false };
      },
      async auditUx() {
        throw new Error('unused');
      },
      async screenshot() {
        throw new Error('unused');
      },
      async listSurfaces() {
        return [];
      },
      async switchSurface() {
        throw new Error('unused');
      },
      async close() {},
    };

    const session = new SessionManager();
    (session as unknown as { webDriver: SurfaceDriver }).webDriver = mockDriver;

    let stepCall = 0;
    const llmClickPoint: LlmClient = {
      provider: 'openai',
      model: 'mock',
      async completeJson<T>() {
        stepCall++;
        if (stepCall === 1) {
          return {
            done: false,
            action: { action: 'click_point', x: 140, y: 180 },
            thought: 'Use coordinate fallback on canvas',
          } as T;
        }
        return { done: true, success: true, summary: 'Canvas updated via click_point' } as T;
      },
    };

    const okRes = await executeGoalStep(session, '点击画布中心', { llm: llmClickPoint });
    expect(okRes.ok).toBe(true);
    expect(okRes.executedSteps).toHaveLength(1);
    expect(okRes.executedSteps[0]).toMatchObject({ action: 'click_point', x: 140, y: 180 });

    // Consecutive no-op loop protection
    const llmLoop: LlmClient = {
      provider: 'openai',
      model: 'mock',
      async completeJson<T>() {
        return {
          done: false,
          action: { action: 'click_point', x: 99, y: 99 },
          thought: 'Repeat ineffective coordinate',
        } as T;
      },
    };
    const loopRes = await executeGoalStep(session, '死循环测试', { maxSteps: 6, llm: llmLoop });
    expect(loopRes.ok).toBe(false);
    expect(loopRes.summary).toContain('Aborted goal loop');
    expect(loopRes.executedSteps).toHaveLength(2);
  });
});

describe('Phase 3 — Web/CDP Computer Use E2E (navigate, upload_file, canvas coordinate fallback, newSurfaces)', () => {
  let server: http.Server;
  let baseUrl = '';
  let tmpDir = '';
  let fixtureFile = '';
  let chromium: string | null = null;

  beforeAll(async () => {
    chromium = await findChromiumBinary();
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pushme-p3-web-'));
    fixtureFile = path.join(tmpDir, 'hello-upload.txt');
    await fs.writeFile(fixtureFile, 'pushme-phase3-upload-content', 'utf8');

    server = http.createServer((req, res) => {
      const reqUrl = req.url || '/';
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      if (reqUrl.startsWith('/page-b')) {
        res.end(`<!DOCTYPE html>
<html><head><title>Page B</title></head>
<body>
  <main>
    <h1>Page B</h1>
    <input id="file-input" type="file" data-testid="file-input" onchange="document.getElementById('file-out').textContent = this.files[0]?.name || 'none'" />
    <div id="file-out">none</div>
    <button id="popup-btn" onclick="window.open('/popup', '_blank')">Open Popup</button>
  </main>
</body></html>`);
        return;
      }
      if (reqUrl.startsWith('/popup')) {
        res.end('<!DOCTYPE html><html><head><title>Popup Child Window</title></head><body><h1>Popup</h1></body></html>');
        return;
      }
      res.end(`<!DOCTYPE html>
<html><head><title>Page A Canvas</title>
<style>body{margin:0;padding:20px;font-family:sans-serif;} #board{display:block;border:1px solid #334155;}</style>
</head>
<body>
  <h1>Page A</h1>
  <canvas id="board" aria-label="Drawing Board" width="320" height="180"></canvas>
  <div id="canvas-log">idle</div>
  <script>
    const c = document.getElementById('board');
    const log = document.getElementById('canvas-log');
    let downPt = null;
    c.addEventListener('mousedown', (e) => { downPt = Math.round(e.clientX) + ',' + Math.round(e.clientY); });
    c.addEventListener('mouseup', (e) => {
      const upPt = Math.round(e.clientX) + ',' + Math.round(e.clientY);
      log.textContent = downPt === upPt ? 'click:' + upPt : 'drag:' + downPt + '->' + upPt;
    });
  </script>
</body></html>`);
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind HTTP server');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  it('executes navigate/go_back/go_forward/reload, DOM upload_file, canvas click_point/drag_point, and detects newSurfaces', async () => {
    if (!chromium) return;
    const session = new SessionManager();
    try {
      await session.launch({
        targetKind: 'web',
        url: `${baseUrl}/`,
        headless: true,
        browserPath: chromium,
        isolateProfile: true,
      });

      const snapA = await session.captureSnapshot({ includeLayoutAudit: false });
      expect(snapA.raw.stats.canvasRegions?.length).toBe(1);
      expect(snapA.raw.stats.coordinateFallbackHint).toContain('Drawing Board');
      expect(snapA.formatted).toContain('coordinate_hint:');

      const box = snapA.raw.stats.canvasRegions![0];
      const cx = box.x + 60;
      const cy = box.y + 40;
      await session.act({ action: 'click_point', x: cx, y: cy });
      expect(await session.fastCheckText(`click:${cx},${cy}`)).toBe(true);

      await session.act({ action: 'drag_point', x: cx, y: cy, toX: cx + 80, toY: cy + 30 });
      expect(await session.fastCheckText(`drag:${cx},${cy}->${cx + 80},${cy + 30}`)).toBe(true);

      // Navigate to Page B, test go_back / go_forward / reload
      const navRes = await session.act({ action: 'navigate', url: `${baseUrl}/page-b` });
      expect(navRes.ok).toBe(true);
      expect(navRes.snapshot.route).toBe('/page-b');

      const backRes = await session.act({ action: 'go_back' });
      expect(backRes.ok).toBe(true);
      expect(backRes.snapshot.route).toBe('/');

      const fwdRes = await session.act({ action: 'go_forward' });
      expect(fwdRes.ok).toBe(true);
      expect(fwdRes.snapshot.route).toBe('/page-b');

      const reloadRes = await session.act({ action: 'reload' });
      expect(reloadRes.ok).toBe(true);
      expect(reloadRes.snapshot.route).toBe('/page-b');

      // Zero-dialog file upload via DOM.setFileInputFiles
      const upRes = await session.act({
        action: 'upload_file',
        locator: { testId: 'file-input' },
        files: [fixtureFile],
      });
      expect(upRes.ok).toBe(true);
      expect(await session.fastCheckText('hello-upload.txt')).toBe(true);

      // New popup window detection in diff.newSurfaces
      const popRes = await session.act({
        action: 'click',
        locator: { role: 'button', name: 'Open Popup' },
        settleMs: 350,
      });
      expect(popRes.ok).toBe(true);
      expect(popRes.diff.newSurfaces?.length).toBeGreaterThanOrEqual(1);
      expect(popRes.diffText).toContain('+ surfaces:');
    } finally {
      await session.close(true).catch(() => {});
    }
  }, 30_000);
});

describeWin('Phase 3 — Windows Native Zero-Screenshot Coordinate Fallback & Hotkey E2E', () => {
  let tmpDir = '';
  let child: ChildProcess | null = null;
  let winPid = 0;
  let winHandle = '';
  const winTitle = `PushMeP3Native_${Date.now()}`;

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pushme-p3-win-'));
    const psPath = path.join(tmpDir, 'native-p3.ps1');
    await fs.writeFile(
      psPath,
      `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies System.Windows.Forms,System.Drawing -TypeDefinition @"
using System;
using System.Windows.Forms;
public class P3NoActivateForm : Form {
  protected override bool ShowWithoutActivation { get { return true; } }
}
"@

$form = New-Object P3NoActivateForm
$form.Text = "${winTitle}"
$form.Size = New-Object System.Drawing.Size(440, 280)
$form.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
$form.Location = New-Object System.Drawing.Point(60, 60)

$panel = New-Object System.Windows.Forms.Panel
$panel.Name = "canvasPanel"
$panel.Location = New-Object System.Drawing.Point(20, 20)
$panel.Size = New-Object System.Drawing.Size(380, 120)
$panel.BorderStyle = [System.Windows.Forms.BorderStyle]::FixedSingle
$form.Controls.Add($panel)

$btn = New-Object System.Windows.Forms.Button
$btn.Name = "btnTarget"
$btn.Text = "Hover Target"
$btn.Location = New-Object System.Drawing.Point(20, 150)
$btn.Size = New-Object System.Drawing.Size(140, 28)
$form.Controls.Add($btn)

$lbl = New-Object System.Windows.Forms.Label
$lbl.Name = "lblEvents"
$lbl.Text = "Events: none"
$lbl.Location = New-Object System.Drawing.Point(20, 190)
$lbl.Size = New-Object System.Drawing.Size(380, 30)
$form.Controls.Add($lbl)

$panel.Add_MouseClick({
  param($s, $e)
  $lbl.Text = "Click:" + $e.Button.ToString() + ":" + $e.X + "," + $e.Y
})
$btn.Add_MouseEnter({
  $lbl.Text = "Hovered:Button"
})
$panel.Add_MouseMove({
  param($s, $e)
  if ($e.Button -eq [System.Windows.Forms.MouseButtons]::None) {
    $script:lastHover = "Hover:" + $e.X + "," + $e.Y
  }
})
$form.KeyPreview = $true
$form.Add_KeyDown({
  param($s, $e)
  $lbl.Text = "Key:" + $e.KeyCode.ToString()
})
$form.Add_FormClosed({ [System.Windows.Forms.Application]::ExitThread() })
$form.Show()
[System.Windows.Forms.Application]::Run($form)
`,
      'utf8'
    );

    child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-STA', '-File', psPath], {
      stdio: 'ignore',
      windowsHide: false,
    });
    winPid = child.pid ?? 0;

    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const wins = await listOsWindows({ pid: winPid, titleIncludes: winTitle }).catch(() => []);
      if (wins.length > 0) {
        winHandle = wins[0].handle;
        break;
      }
      await new Promise((r) => setTimeout(r, 120));
    }
    if (!winHandle) throw new Error('Phase 3 WinForms test fixture did not appear');
  }, 20_000);

  afterAll(async () => {
    if (winPid) await killPidTree(winPid);
    disposeOsUiaWorker();
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  it('keeps capabilities.screenshot=false and executes focus-free click_point, right_click, hover, and press_key', async () => {
    const fgBefore = await getForegroundWindowHandle();
    const session = new SessionManager();
    try {
      await session.connectNative({ handle: winHandle });
      expect(session.capabilities.screenshot).toBe(false);

      const hoverRes = await session.act({
        action: 'hover',
        locator: { role: 'button', name: 'Hover Target' },
        settleMs: 60,
      });
      expect(hoverRes.ok, hoverRes.error).toBe(true);

      const rightBtnRes = await session.act({
        action: 'right_click',
        locator: { role: 'button', name: 'Hover Target' },
        settleMs: 60,
      });
      expect(rightBtnRes.ok, rightBtnRes.error).toBe(true);

      // Left click_point inside custom Panel (no UIA patterns -> coordinate fallback)
      const clickRes = await session.act({
        action: 'click_point',
        x: 120,
        y: 90,
        button: 'left',
        settleMs: 60,
      });
      expect(clickRes.ok, clickRes.error).toBe(true);
      expect(await session.fastCheckText('Click:Left:')).toBe(true);

      // Right click_point inside panel
      const rightRes = await session.act({
        action: 'click_point',
        x: 130,
        y: 95,
        button: 'right',
        settleMs: 60,
      });
      expect(rightRes.ok).toBe(true);
      expect(await session.fastCheckText('Click:Right:')).toBe(true);

      // Focus-free press_key with Control modifier
      const keyRes = await session.act({
        action: 'press_key',
        key: 'S',
        modifiers: ['Control'],
        settleMs: 60,
      });
      expect(keyRes.ok).toBe(true);
      expect(await session.fastCheckText('Key:S')).toBe(true);

      const fgAfter = await getForegroundWindowHandle();
      expect(fgAfter).toBe(fgBefore);
    } finally {
      await session.close(false).catch(() => {});
    }
  }, 25_000);
});
