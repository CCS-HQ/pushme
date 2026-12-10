import { spawn, execFile, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findChromiumBinary } from '../src/cdp/launcher.js';
import { parseFlowYaml, replayFlow } from '../src/flow/flow-engine.js';
import {
  disposeOsUiaWorker,
  getForegroundWindowHandle,
  listOsWindows,
} from '../src/os/windows-uia.js';
import { SessionManager } from '../src/session/session-manager.js';

const describeWin = process.platform === 'win32' ? describe : describe.skip;

function killPidTree(pid: number): Promise<void> {
  return new Promise((resolve) => {
    execFile('taskkill', ['/pid', String(pid), '/t', '/f'], () => resolve());
  });
}

describeWin('PushMe M2 — Windows Native UIA & Hybrid Web+Native E2E (zero focus stealing)', () => {
  let tmpDir: string;
  let winFormsChild: ChildProcess | null = null;
  let winFormsPid = 0;
  let winFormsHandle = '';
  let httpServer: http.Server | null = null;
  let webUrl = '';
  const windowTitle = `PushMeM2NativeFixture_${Date.now()}`;

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pushme-m2-win-'));

    // 1. Start local lightweight HTTP server for the Web surface
    httpServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><title>PushMe Hybrid Web Surface</title></head>
<body>
  <main>
    <h1>Web Surface Console</h1>
    <button id="pingBtn" onclick="document.getElementById('webOut').textContent='Web Pong'">Ping Web</button>
    <div id="webOut">Waiting</div>
  </main>
</body>
</html>`);
    });
    await new Promise<void>((resolve) => httpServer!.listen(0, '127.0.0.1', () => resolve()));
    const addr = httpServer.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind local test HTTP server');
    webUrl = `http://127.0.0.1:${addr.port}/`;

    // 2. Launch a real Windows WinForms app with ShowWithoutActivation = true so it opens in the background
    const psScriptPath = path.join(tmpDir, 'winforms-fixture.ps1');
    const psScript = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies System.Windows.Forms,System.Drawing -TypeDefinition @"
using System;
using System.Windows.Forms;
public class NoActivateTestForm : Form {
  protected override bool ShowWithoutActivation { get { return true; } }
}
"@

$form = New-Object NoActivateTestForm
$form.Text = "${windowTitle}"
$form.Size = New-Object System.Drawing.Size(440, 260)
$form.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
$form.Location = New-Object System.Drawing.Point(40, 40)

$txt = New-Object System.Windows.Forms.TextBox
$txt.Name = "txtEndpoint"
$txt.Location = New-Object System.Drawing.Point(20, 20)
$txt.Size = New-Object System.Drawing.Size(260, 26)
$form.Controls.Add($txt)

$chk = New-Object System.Windows.Forms.CheckBox
$chk.Name = "chkSync"
$chk.Text = "Enable Sync"
$chk.Location = New-Object System.Drawing.Point(20, 60)
$chk.Size = New-Object System.Drawing.Size(160, 26)
$form.Controls.Add($chk)

$btn = New-Object System.Windows.Forms.Button
$btn.Name = "btnApply"
$btn.Text = "Apply Settings"
$btn.Location = New-Object System.Drawing.Point(20, 100)
$btn.Size = New-Object System.Drawing.Size(140, 30)
$form.Controls.Add($btn)

# Intentional small & unlabeled control so native UX audit catches accessibility + hit-target issues
$tiny = New-Object System.Windows.Forms.Button
$tiny.Text = ""
$tiny.AccessibleName = ""
$tiny.Location = New-Object System.Drawing.Point(320, 20)
$tiny.Size = New-Object System.Drawing.Size(14, 14)
$form.Controls.Add($tiny)

$lbl = New-Object System.Windows.Forms.Label
$lbl.Name = "lblStatus"
$lbl.Text = "Status: Idle"
$lbl.Location = New-Object System.Drawing.Point(20, 150)
$lbl.Size = New-Object System.Drawing.Size(380, 28)
$form.Controls.Add($lbl)

$btn.Add_Click({
  $suffix = if ($chk.Checked) { " [sync]" } else { " [nosync]" }
  $lbl.Text = "Status: " + $txt.Text + $suffix
})

$form.Add_FormClosed({ [System.Windows.Forms.Application]::ExitThread() })
$form.Show()
[System.Windows.Forms.Application]::Run($form)
`;
    await fs.writeFile(psScriptPath, psScript, 'utf8');

    winFormsChild = spawn(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-STA', '-File', psScriptPath],
      { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: false }
    );
    winFormsPid = winFormsChild.pid ?? 0;

    // Wait until WinForms window appears in Windows UIA
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      const wins = await listOsWindows({ pid: winFormsPid, titleIncludes: windowTitle }).catch(() => []);
      if (wins.length > 0) {
        winFormsHandle = wins[0].handle;
        break;
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    if (!winFormsHandle) {
      throw new Error(`WinForms native fixture window "${windowTitle}" did not appear in UIA.`);
    }
  }, 30000);

  afterAll(async () => {
    if (winFormsPid > 0) {
      await killPidTree(winFormsPid);
    }
    if (httpServer) {
      await new Promise<void>((resolve) => httpServer!.close(() => resolve()));
    }
    disposeOsUiaWorker();
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  it('controls native WinForms UI in background without stealing foreground focus and audits native UX', async () => {
    const fgBefore = await getForegroundWindowHandle();
    const session = new SessionManager();

    try {
      const conn = await session.connectNative({
        handle: winFormsHandle,
        pid: winFormsPid,
      });

      expect(conn.window.kind).toBe('native');
      expect(session.status.activeSurfaceKind).toBe('native');
      expect(session.status.capabilities.focusFreeActions).toBe(true);
      expect(session.status.capabilities.cssInspect).toBe(false);
      expect(session.status.capabilities.wcagContrast).toBe(false);

      await session.act({
        action: 'fill',
        locator: { role: 'textbox', testId: 'txtEndpoint' },
        value: 'https://win-uia.local',
      });
      await session.act({
        action: 'check',
        locator: { role: 'checkbox', name: 'Enable Sync' },
      });
      await session.act({
        action: 'click',
        locator: { role: 'button', name: 'Apply Settings' },
      });

      const okText = await session.fastCheckText('Status: https://win-uia.local [sync]');
      expect(okText).toBe(true);

      // Foreground window must never become our background WinForms window
      const fgAfter = await getForegroundWindowHandle();
      expect(fgAfter.toLowerCase()).not.toBe(winFormsHandle.toLowerCase());
      if (fgBefore) {
        expect(fgAfter.toLowerCase()).toBe(fgBefore.toLowerCase());
      }

      // Native capability inspection & UX audit
      const inspected = await session.inspectElement({
        locator: { role: 'button', name: 'Apply Settings' },
      });
      expect(inspected.found).toBe(true);
      expect(inspected.contrast).toBeUndefined();
      expect(inspected.bbox?.width).toBeGreaterThanOrEqual(100);

      const audit = await session.auditUx();
      const types = new Set(audit.issues.map((i) => i.type));
      expect(types.has('small_target')).toBe(true);
      expect(audit.summary.unlabeledInteractive).toBeGreaterThanOrEqual(1);
      expect(audit.summary.lowContrastCount).toBe(0);

      // Explicit capability degradation errors on native surface
      await expect(session.setViewport({ width: 800, height: 600 })).rejects.toThrow(
        /capabilities\.viewportEmulation=false/
      );
      await expect(session.captureScreenshot()).rejects.toThrow(/capabilities\.screenshot=false/);
      await expect(session.mockIpc({ command: 'get_cfg', response: {} })).rejects.toThrow(
        /capabilities\.networkMock=false/
      );
      await expect(session.clearIpcMocks()).rejects.toThrow(/capabilities\.networkMock=false/);
      await expect(session.getEditorContent()).rejects.toThrow(/native/i);
    } finally {
      await session.close(false);
    }
  }, 25000);

  it('replays a single Hybrid Web + Native YAML flow via switch_surface', async () => {
    const browser = await findChromiumBinary();
    expect(browser).toBeTruthy();

    const session = new SessionManager();
    try {
      await session.launch({
        targetKind: 'web',
        url: webUrl,
        headless: true,
        browserPath: browser!,
      });

      const flowYaml = `
name: Hybrid Web and Windows UIA Flow
steps:
  - name: Check Web heading
    action: assert_text
    surface: web
    expected: Web Surface Console
  - name: Trigger Web action
    action: click
    surface: web
    locator:
      role: button
      name: Ping Web
  - name: Check Web state updated
    action: assert_text
    surface: web
    expected: Web Pong
  - name: Switch to Native WinForms window
    action: switch_surface
    surface: native
    handle: "${winFormsHandle}"
    pid: ${winFormsPid}
  - name: Fill Native TextBox via ValuePattern
    action: fill
    locator:
      role: textbox
      testId: txtEndpoint
    value: https://hybrid-ok.local
  - name: Click Native Apply button via InvokePattern
    action: click
    locator:
      role: button
      name: Apply Settings
  - name: Verify Native label updated
    action: assert_text
    expected: "Status: https://hybrid-ok.local"
  - name: Switch back to Web surface
    action: switch_surface
    surface: web
  - name: Verify Web state remained intact
    action: assert_text
    expected: Web Pong
`;
      const flow = parseFlowYaml(flowYaml);
      const result = await replayFlow(session, flow);

      expect(result.passed).toBe(true);
      expect(result.failedAtStep).toBeUndefined();
      expect(result.completedSteps).toBe(9);
      expect(result.totalSteps).toBe(9);
      expect(session.status.activeSurfaceKind).toBe('web');
      expect(session.status.capabilities.wcagContrast).toBe(true);
    } finally {
      await session.close(true);
    }
  }, 35000);

  it('fills and submits a real Windows #32770 file dialog inside a Hybrid Web+Native flow', async () => {
    const browser = await findChromiumBinary();
    expect(browser).toBeTruthy();

    const sampleFilePath = path.join(tmpDir, 'hybrid-32770-sample.txt');
    await fs.writeFile(sampleFilePath, 'pushme-32770-ok', 'utf8');

    const dlgTitle = `PushMe32770E2E_${Date.now()}`;
    const dlgPsPath = path.join(tmpDir, 'open-32770.ps1');
    await fs.writeFile(
      dlgPsPath,
      `
Add-Type -AssemblyName System.Windows.Forms
$dlg = New-Object System.Windows.Forms.OpenFileDialog
$dlg.Title = "${dlgTitle}"
$dlg.AutoUpgradeEnabled = $false
$dlg.CheckFileExists = $true
$res = $dlg.ShowDialog()
if ($res -eq [System.Windows.Forms.DialogResult]::OK) {
  Write-Output $dlg.FileName
}
`,
      'utf8'
    );

    let dialogPid = 0;
    const dlgServer = http.createServer((req, res) => {
      if (req.url === '/api/open-dialog') {
        const dlgChild = spawn(
          'powershell.exe',
          ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-STA', '-File', dlgPsPath],
          { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: false }
        );
        dialogPid = dlgChild.pid ?? 0;
        let out = '';
        dlgChild.stdout.setEncoding('utf8');
        dlgChild.stdout.on('data', (chunk: string) => {
          out += chunk;
        });
        dlgChild.once('close', () => {
          dialogPid = 0;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ picked: out.trim() }));
        });
        return;
      }

      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><title>Hybrid #32770 Host</title></head>
<body>
  <main>
    <h1>Import Workspace File</h1>
    <button id="importBtn" onclick="fetch('/api/open-dialog').then(r=>r.json()).then(d=>{document.getElementById('result').textContent='Picked: '+d.picked})">Import File</button>
    <div id="result">Waiting</div>
  </main>
</body>
</html>`);
    });

    await new Promise<void>((resolve) => dlgServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = dlgServer.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind #32770 server');
    const dlgHostUrl = `http://127.0.0.1:${addr.port}/`;

    const session = new SessionManager();
    try {
      await session.launch({
        targetKind: 'web',
        url: dlgHostUrl,
        headless: true,
        browserPath: browser!,
      });

      const flowYaml = `
name: Hybrid Web + Real #32770 OpenFileDialog Flow
steps:
  - name: Trigger native #32770 OpenFileDialog from Web button
    action: click
    surface: web
    locator:
      role: button
      name: Import File
    settleMs: 40
  - name: Switch surface to #32770 OpenFileDialog
    action: switch_surface
    surface: native
    className: "#32770"
    titleIncludes: "${dlgTitle}"
  - name: Type file path into File name Edit (AutomationId 1148)
    action: fill
    locator:
      role: textbox
      testId: "1148"
    value: ${JSON.stringify(sampleFilePath)}
    settleMs: 30
  - name: Click Open button (AutomationId 1)
    action: click
    locator:
      role: button
      testId: "1"
    settleMs: 30
  - name: Switch back to Web surface
    action: switch_surface
    surface: web
  - name: Wait for Web UI to receive selected file path
    action: wait
    expected: "Picked:"
    timeoutMs: 8000
  - name: Assert exact imported filename rendered
    action: assert_text
    expected: ${JSON.stringify(`Picked: ${sampleFilePath}`)}
`;
      const flow = parseFlowYaml(flowYaml);
      const report = await replayFlow(session, flow);
      expect(report.passed, JSON.stringify(report.outcomes, null, 2)).toBe(true);
      expect(report.completedSteps).toBe(7);
      expect(report.totalSteps).toBe(7);
    } finally {
      if (dialogPid > 0) {
        await killPidTree(dialogPid);
      }
      await session.close(true);
      await new Promise<void>((resolve) => dlgServer.close(() => resolve()));
    }
  }, 35000);
});
