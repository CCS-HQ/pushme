import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { OsUiaElement, OsWindowInfo } from '../types.js';

function assertWindows(): void {
  if (process.platform !== 'win32') {
    throw new Error('Windows UI Automation driver is only available on Windows.');
  }
}

function buildWorkerEnv(): { psExe: string; env: NodeJS.ProcessEnv; tempDir: string } {
  const env: Record<string, string> = {};
  const lowerKeys = new Set<string>();

  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v !== 'string') continue;
    env[k] = v;
    lowerKeys.add(k.toLowerCase());
  }

  const getAny = (name: string): string | undefined => {
    const lower = name.toLowerCase();
    for (const [k, v] of Object.entries(env)) {
      if (k.toLowerCase() === lower && v) return v;
    }
    return undefined;
  };

  const setIfMissing = (name: string, fallback: string): void => {
    if (!lowerKeys.has(name.toLowerCase()) && fallback) {
      env[name] = fallback;
      lowerKeys.add(name.toLowerCase());
    }
  };

  const systemDrive = getAny('SystemDrive') || 'C:';
  const systemRoot = getAny('SystemRoot') || `${systemDrive}\\Windows`;
  const programData = getAny('ProgramData') || `${systemDrive}\\ProgramData`;
  const tempDir = getAny('TEMP') || getAny('TMP') || os.tmpdir();

  setIfMissing('SystemDrive', systemDrive);
  setIfMissing('SystemRoot', systemRoot);
  setIfMissing('windir', systemRoot);
  setIfMissing('ComSpec', `${systemRoot}\\System32\\cmd.exe`);
  setIfMissing('PATHEXT', '.COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC');
  setIfMissing('ProgramData', programData);
  setIfMissing('ALLUSERSPROFILE', programData);
  setIfMissing('ProgramFiles', `${systemDrive}\\Program Files`);
  setIfMissing('ProgramFiles(x86)', `${systemDrive}\\Program Files (x86)`);
  setIfMissing('CommonProgramFiles', `${systemDrive}\\Program Files\\Common Files`);
  setIfMissing('OS', 'Windows_NT');
  setIfMissing('TEMP', tempDir);
  setIfMissing('TMP', tempDir);

  for (const k of Object.keys(env)) {
    if (k.toLowerCase() === 'psmodulepath') {
      delete env[k];
    }
  }
  env.PSModulePath = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules');

  const psExe = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return { psExe, env, tempDir };
}

const RES_PREFIX = '__PUSHME_UIA_RES__';
const READY_MARKER = '__PUSHME_UIA_READY__';

const WORKER_PRELUDE = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

function Invoke-PushmeList($argsObj) {
  $cr = New-Object System.Windows.Automation.CacheRequest
  $cr.TreeScope = [System.Windows.Automation.TreeScope]::Element
  $cr.Add([System.Windows.Automation.AutomationElement]::NameProperty)
  $cr.Add([System.Windows.Automation.AutomationElement]::ClassNameProperty)
  $cr.Add([System.Windows.Automation.AutomationElement]::ProcessIdProperty)
  $cr.Add([System.Windows.Automation.AutomationElement]::NativeWindowHandleProperty)
  $cr.Add([System.Windows.Automation.AutomationElement]::BoundingRectangleProperty)
  $cr.Add([System.Windows.Automation.AutomationElement]::IsOffscreenProperty)
  $cr.Add([System.Windows.Automation.AutomationElement]::ControlTypeProperty)

  $script:listResults = @()
  $scope = $cr.Activate()
  try {
    $root = [System.Windows.Automation.AutomationElement]::RootElement
    $cond = [System.Windows.Automation.Condition]::TrueCondition
    $children = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $cond)

    function Add-Win($el) {
      try {
        $cur = $el.Cached
        if ($cur.IsOffscreen) { return }
        $rect = $cur.BoundingRectangle
        if ([double]::IsInfinity($rect.Width) -or $rect.Width -le 0 -or $rect.Height -le 0) { return }
        if ($argsObj.pid -and $cur.ProcessId -ne [int]$argsObj.pid) { return }
        if ($argsObj.titleIncludes -and ($cur.Name -notlike "*$($argsObj.titleIncludes)*")) { return }
        if ($argsObj.className -and ($cur.ClassName -ne $argsObj.className)) { return }
        $script:listResults += [pscustomobject]@{
          handle = ('0x{0:X}' -f $cur.NativeWindowHandle)
          pid = $cur.ProcessId
          title = [string]$cur.Name
          className = [string]$cur.ClassName
          controlType = ($cur.ControlType.ProgrammaticName -replace '^ControlType\\.', '')
          bbox = [pscustomobject]@{
            x = [int][Math]::Round($rect.X)
            y = [int][Math]::Round($rect.Y)
            width = [int][Math]::Round($rect.Width)
            height = [int][Math]::Round($rect.Height)
          }
        }
      } catch {}
    }

    for ($i = 0; $i -lt $children.Count; $i++) {
      $w = $children.Item($i)
      Add-Win $w
      if ($argsObj.pid -and $w.Cached.ProcessId -eq [int]$argsObj.pid) {
        $dlgCond = New-Object System.Windows.Automation.PropertyCondition(
          [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
          [System.Windows.Automation.ControlType]::Window
        )
        $subWins = $w.FindAll([System.Windows.Automation.TreeScope]::Children, $dlgCond)
        for ($j = 0; $j -lt $subWins.Count; $j++) {
          Add-Win $subWins.Item($j)
        }
      }
    }
  } finally {
    $scope.Dispose()
  }
  return [pscustomobject]@{ items = @($script:listResults) }
}

function Resolve-PushmeWindow($argsObj) {
  $root = [System.Windows.Automation.AutomationElement]::RootElement
  if ($argsObj.handle) {
    $hInt = [Convert]::ToInt32($argsObj.handle, 16)
    return [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$hInt)
  }
  $children = $root.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)
  for ($i = 0; $i -lt $children.Count; $i++) {
    $w = $children.Item($i)
    try {
      $c = $w.Current
      if ($argsObj.pid -and $c.ProcessId -ne [int]$argsObj.pid) { continue }
      if ($argsObj.titleIncludes -and ($c.Name -notlike "*$($argsObj.titleIncludes)*")) { continue }
      return $w
    } catch {}
  }
  return $null
}

function Invoke-PushmeInspect($argsObj) {
  $target = Resolve-PushmeWindow $argsObj
  if ($null -eq $target) {
    throw "No matching OS window found for UIA inspection."
  }
  $curW = $target.Current
  $wRect = $curW.BoundingRectangle
  $winInfo = [pscustomobject]@{
    handle = ('0x{0:X}' -f $curW.NativeWindowHandle)
    pid = $curW.ProcessId
    title = [string]$curW.Name
    className = [string]$curW.ClassName
    controlType = ($curW.ControlType.ProgrammaticName -replace '^ControlType\\.', '')
    bbox = [pscustomobject]@{
      x = [int][Math]::Round($wRect.X)
      y = [int][Math]::Round($wRect.Y)
      width = [int][Math]::Round($wRect.Width)
      height = [int][Math]::Round($wRect.Height)
    }
  }
  $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
  $maxEl = if ($argsObj.maxElements) { [int]$argsObj.maxElements } else { 150 }
  $maxDepth = if ($argsObj.maxDepth) { [int]$argsObj.maxDepth } else { 8 }
  $script:els = @()

  function Walk-Uia($el, $depth) {
    if ($script:els.Count -ge $maxEl -or $depth -gt $maxDepth) { return }
    $child = $walker.GetFirstChild($el)
    while ($null -ne $child -and $script:els.Count -lt $maxEl) {
      try {
        $c = $child.Current
        $ct = ($c.ControlType.ProgrammaticName -replace '^ControlType\\.', '')
        $r = $c.BoundingRectangle
        $pats = @()
        foreach ($p in $child.GetSupportedPatterns()) {
          $pn = ($p.ProgrammaticName -replace 'PatternIdentifiers\\.Pattern$', '')
          if ($pn -in @('Invoke','Value','Toggle','SelectionItem','ExpandCollapse','Scroll')) {
            $pats += $pn
          }
        }
        $val = $null
        if ($pats -contains 'Value') {
          try {
            $vp = $child.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
            $val = [string]$vp.Current.Value
          } catch {}
        }
        $keep = ($pats.Count -gt 0) -or ($c.Name -and $ct -in @('Button','Edit','ComboBox','CheckBox','RadioButton','MenuItem','ListItem','TreeItem','TabItem','Hyperlink','Text','Window','ToolBar','Menu'))
        if ($keep -and -not [double]::IsInfinity($r.Width) -and $r.Width -gt 0 -and $r.Height -gt 0) {
          $ref = '@os' + ($script:els.Count + 1)
          $script:els += [pscustomobject]@{
            ref = $ref
            controlType = $ct
            name = [string]$c.Name
            automationId = [string]$c.AutomationId
            className = [string]$c.ClassName
            value = $val
            enabled = [bool]$c.IsEnabled
            offscreen = [bool]$c.IsOffscreen
            patterns = @($pats)
            depth = $depth
            bbox = [pscustomobject]@{
              x = [int][Math]::Round($r.X)
              y = [int][Math]::Round($r.Y)
              width = [int][Math]::Round($r.Width)
              height = [int][Math]::Round($r.Height)
            }
          }
        }
        if ($c.ClassName -ne 'Chrome_RenderWidgetHostHWND') {
          Walk-Uia $child ($depth + 1)
        }
      } catch {}
      $child = $walker.GetNextSibling($child)
    }
  }

  Walk-Uia $target 0
  return [pscustomobject]@{
    window = $winInfo
    elements = @($script:els)
  }
}

function Invoke-PushmeAct($argsObj) {
  $win = Resolve-PushmeWindow $argsObj
  if ($null -eq $win) { throw "No matching OS window found." }
  $target = $win
  if ($argsObj.automationId -or $argsObj.name -or $argsObj.controlType) {
    $conds = @()
    if ($argsObj.automationId) {
      $conds += New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::AutomationIdProperty, [string]$argsObj.automationId)
    }
    if ($argsObj.name) {
      $conds += New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, [string]$argsObj.name)
    }
    if ($argsObj.controlType) {
      $ctProp = [System.Windows.Automation.ControlType]::($argsObj.controlType)
      if ($null -ne $ctProp) {
        $conds += New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, $ctProp)
      }
    }
    $finalCond = if ($conds.Count -eq 1) { $conds[0] } else { New-Object System.Windows.Automation.AndCondition($conds) }
    $target = $win.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $finalCond)
    if ($null -eq $target) {
      throw "OS UIA control not found (name=$($argsObj.name), id=$($argsObj.automationId), type=$($argsObj.controlType))."
    }
  }
  $act = [string]$argsObj.action
  $matchedName = "$($target.Current.ControlType.ProgrammaticName -replace '^ControlType\\.','') ""$($target.Current.Name)"""
  $detail = ""
  switch ($act) {
    'invoke' {
      $p = $target.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
      $p.Invoke()
      $detail = "Invoked via UIA InvokePattern"
    }
    'set_value' {
      $p = $target.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
      $p.SetValue([string]$argsObj.value)
      $detail = "Set value via UIA ValuePattern"
    }
    'toggle' {
      $p = $target.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern)
      $p.Toggle()
      $detail = "Toggled (state=$($p.Current.ToggleState))"
    }
    'select' {
      $p = $target.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern)
      $p.Select()
      $detail = "Selected via UIA SelectionItemPattern"
    }
    'focus' {
      $target.SetFocus()
      $detail = "Focused element"
    }
    'send_keys' {
      if (-not $script:winFormsLoaded) {
        Add-Type -AssemblyName System.Windows.Forms
        $script:winFormsLoaded = $true
      }
      $target.SetFocus()
      Start-Sleep -Milliseconds 60
      [System.Windows.Forms.SendKeys]::SendWait([string]$argsObj.value)
      $detail = "Sent keys"
    }
    default {
      throw "Unsupported OS action: $act"
    }
  }
  return [pscustomobject]@{ ok = $true; matched = $matchedName; detail = $detail }
}

$__utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$__reader = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), [System.Text.Encoding]::UTF8)
$__writer = New-Object System.IO.StreamWriter([Console]::OpenStandardOutput(), $__utf8NoBom)
$__writer.AutoFlush = $true
$__writer.WriteLine("${READY_MARKER}")

while (($__line = $__reader.ReadLine()) -ne $null) {
  if ([string]::IsNullOrWhiteSpace($__line)) { continue }
  $__id = 0
  try {
    $__req = $__line | ConvertFrom-Json
    $__id = [int]$__req.id
    $__op = [string]$__req.op
    $__args = $__req.args
    $__res = switch ($__op) {
      'list' { Invoke-PushmeList $__args }
      'inspect' { Invoke-PushmeInspect $__args }
      'act' { Invoke-PushmeAct $__args }
      default { throw "Unknown UIA op: $__op" }
    }
    $__out = [pscustomobject]@{ id = $__id; ok = $true; result = $__res } | ConvertTo-Json -Depth 7 -Compress
    $__writer.WriteLine("${RES_PREFIX}" + $__out)
  } catch {
    $__err = $_.Exception.Message
    $__out = [pscustomobject]@{ id = $__id; ok = $false; error = $__err } | ConvertTo-Json -Depth 3 -Compress
    $__writer.WriteLine("${RES_PREFIX}" + $__out)
  }
}
`;

interface PendingWorkerReq {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

class PersistentUiaWorker {
  private child: ChildProcess | null = null;
  private scriptPath: string | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingWorkerReq>();
  private stdoutBuf = '';
  private stderrBuf = '';
  private exitHooked = false;
  private isWarm = false;
  private ready = false;
  private readyWaiters: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];

  private cleanupScriptFile(filePath: string | null): void {
    if (!filePath) return;
    try {
      fs.unlinkSync(filePath);
    } catch {}
    if (this.scriptPath === filePath) {
      this.scriptPath = null;
    }
  }

  private rejectAll(err: Error): void {
    for (const waiter of this.readyWaiters.splice(0)) {
      waiter.reject(err);
    }
    for (const [id, req] of this.pending.entries()) {
      clearTimeout(req.timer);
      req.reject(err);
      this.pending.delete(id);
    }
  }

  private ensureStarted(): ChildProcess {
    if (this.child && this.child.exitCode === null && !this.child.killed) {
      return this.child;
    }

    assertWindows();
    const { psExe, env, tempDir } = buildWorkerEnv();
    const scriptPath = path.join(
      tempDir,
      `pushme-uia-worker-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.ps1`
    );
    fs.writeFileSync(scriptPath, WORKER_PRELUDE, 'utf8');
    this.scriptPath = scriptPath;

    const child = spawn(
      psExe,
      ['-NoProfile', '-NonInteractive', '-MTA', '-InputFormat', 'None', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
      {
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      }
    );
    child.unref();

    this.ready = false;
    this.stdoutBuf = '';
    this.stderrBuf = '';

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      this.stdoutBuf += chunk;
      let idx: number;
      while ((idx = this.stdoutBuf.indexOf('\n')) !== -1) {
        const line = this.stdoutBuf.slice(0, idx).replace(/\r$/, '');
        this.stdoutBuf = this.stdoutBuf.slice(idx + 1);
        this.handleStdoutLine(line);
      }
    });

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      this.stderrBuf = (this.stderrBuf + chunk).slice(-2000);
    });

    child.once('error', (err) => {
      if (this.child === child) {
        this.child = null;
        this.ready = false;
        this.isWarm = false;
      }
      this.cleanupScriptFile(scriptPath);
      this.rejectAll(new Error(`Failed to spawn Windows UIA worker: ${err.message}`));
    });

    child.once('exit', (code) => {
      if (this.child === child) {
        this.child = null;
        this.ready = false;
        this.isWarm = false;
      }
      this.cleanupScriptFile(scriptPath);
      const errMsg = `Windows UIA worker exited (code=${code})${this.stderrBuf ? `: ${this.stderrBuf.trim()}` : ''}`;
      this.rejectAll(new Error(errMsg));
    });

    this.child = child;

    if (!this.exitHooked) {
      this.exitHooked = true;
      process.once('exit', () => this.dispose());
    }

    return child;
  }

  private handleStdoutLine(line: string): void {
    if (line === READY_MARKER) {
      this.ready = true;
      this.isWarm = true;
      for (const waiter of this.readyWaiters.splice(0)) {
        waiter.resolve();
      }
      return;
    }
    if (!line.startsWith(RES_PREFIX)) return;
    const jsonStr = line.slice(RES_PREFIX.length);
    let msg: { id?: number; ok?: boolean; result?: unknown; error?: string };
    try {
      msg = JSON.parse(jsonStr);
    } catch {
      return;
    }
    if (typeof msg.id !== 'number') return;
    this.isWarm = true;
    const req = this.pending.get(msg.id);
    if (!req) return;
    this.pending.delete(msg.id);
    clearTimeout(req.timer);
    if (!msg.ok) {
      req.reject(new Error(`Windows UIA command failed: ${msg.error ?? 'unknown error'}`));
    } else {
      req.resolve(msg.result);
    }
  }

  private async waitUntilReady(timeoutMs: number, op: string, totalTimeoutMs: number): Promise<void> {
    if (this.ready) return;
    await new Promise<void>((resolve, reject) => {
      const waiter = {
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (err: Error) => {
          clearTimeout(timer);
          reject(err);
        },
      };
      const timer = setTimeout(() => {
        const idx = this.readyWaiters.indexOf(waiter);
        if (idx !== -1) this.readyWaiters.splice(idx, 1);
        const pidNote = `pid=${this.child?.pid ?? 'none'}`;
        const outTail = this.stdoutBuf.trim();
        const errTail = this.stderrBuf.trim();
        const outNote = outTail ? `; stdout=${outTail}` : '';
        const errNote = errTail ? `; stderr=${errTail}` : '';
        this.dispose();
        reject(
          new Error(
            `Windows UIA ${op} timed out waiting for worker startup after ${totalTimeoutMs}ms (${pidNote}${outNote}${errNote})`
          )
        );
      }, timeoutMs);
      timer.unref();
      this.readyWaiters.push(waiter);
    });
  }

  async call<T>(op: 'list' | 'inspect' | 'act', args: Record<string, unknown>, timeoutMs?: number): Promise<T> {
    const effectiveTimeoutMs = timeoutMs ?? (this.isWarm ? 15_000 : 30_000);
    const deadline = Date.now() + effectiveTimeoutMs;
    const child = this.ensureStarted();
    if (!this.ready) {
      await this.waitUntilReady(Math.max(100, deadline - Date.now()), op, effectiveTimeoutMs);
    }

    const id = this.nextId++;
    const payload = JSON.stringify({ id, op, args });
    const remainingMs = Math.max(100, deadline - Date.now());

    return await new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const stderrNote = this.stderrBuf.trim() ? `; stderr=${this.stderrBuf.trim()}` : '';
        const wasReady = this.ready;
        this.dispose();
        reject(new Error(`Windows UIA ${op} timed out after ${effectiveTimeoutMs}ms (ready=${wasReady})${stderrNote}`));
      }, remainingMs);
      timer.unref();

      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });

      child.stdin?.write(payload + '\n', 'utf8', (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(err);
        }
      });
    });
  }

  dispose(): void {
    this.ready = false;
    this.isWarm = false;
    const child = this.child;
    const scriptPath = this.scriptPath;
    this.child = null;
    this.scriptPath = null;
    if (child) {
      try {
        child.stdin?.end();
        child.kill();
      } catch {}
    }
    this.cleanupScriptFile(scriptPath);
    this.rejectAll(new Error('Windows UIA worker disposed'));
  }
}

const uiaWorker = new PersistentUiaWorker();

export function disposeOsUiaWorker(): void {
  uiaWorker.dispose();
}

export async function listOsWindows(
  filter: {
    pid?: number;
    titleIncludes?: string;
    className?: string;
  } = {}
): Promise<OsWindowInfo[]> {
  const raw = await uiaWorker.call<{ items?: OsWindowInfo[] } | OsWindowInfo | OsWindowInfo[]>('list', filter);
  const list: unknown[] =
    raw && !Array.isArray(raw) && 'items' in raw && Array.isArray(raw.items)
      ? raw.items
      : Array.isArray(raw)
        ? raw
        : raw
          ? [raw]
          : [];
  return list.filter((w): w is OsWindowInfo => {
    if (!w || typeof w !== 'object') return false;
    const rec = w as Partial<OsWindowInfo>;
    return typeof rec.handle === 'string' && Boolean(rec.bbox);
  });
}

export async function inspectOsWindow(options: {
  handle?: string;
  pid?: number;
  titleIncludes?: string;
  maxElements?: number;
  maxDepth?: number;
}): Promise<{ window: OsWindowInfo; elements: OsUiaElement[]; formatted: string }> {
  const res = await uiaWorker.call<{ window: OsWindowInfo; elements: OsUiaElement[] }>('inspect', options);
  const rawElements = Array.isArray(res.elements) ? res.elements : res.elements ? [res.elements] : [];
  const elements = rawElements.filter((el): el is OsUiaElement => Boolean(el && typeof el.ref === 'string'));
  const lines: string[] = [
    `os_window: "${res.window.title}" (${res.window.className}, handle=${res.window.handle}, pid=${res.window.pid}, ${res.window.bbox.width}x${res.window.bbox.height})`,
    `controls (${elements.length}):`,
  ];
  for (const el of elements) {
    const pad = '  '.repeat(Math.min(el.depth + 1, 8));
    const meta: string[] = [el.ref];
    if (el.automationId) meta.push(`id=${el.automationId}`);
    if (el.value) meta.push(`value=${JSON.stringify(el.value)}`);
    if (!el.enabled) meta.push('disabled');
    if (el.offscreen) meta.push('offscreen');
    if (el.patterns.length > 0) meta.push(`patterns=${el.patterns.join('|')}`);
    lines.push(`${pad}${el.controlType} ${JSON.stringify(el.name)} [${meta.join(', ')}]`);
  }

  return { window: res.window, elements, formatted: lines.join('\n') };
}

export async function actOsControl(options: {
  handle?: string;
  pid?: number;
  titleIncludes?: string;
  name?: string;
  automationId?: string;
  controlType?: string;
  action: 'invoke' | 'set_value' | 'toggle' | 'select' | 'focus' | 'send_keys';
  value?: string;
}): Promise<{ ok: boolean; matched?: string; detail: string }> {
  return await uiaWorker.call<{ ok: boolean; matched?: string; detail: string }>('act', options);
}
