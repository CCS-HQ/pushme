import { execFile } from 'node:child_process';
import type { OsUiaElement, OsWindowInfo } from '../types.js';

function assertWindows(): void {
  if (process.platform !== 'win32') {
    throw new Error('Windows UI Automation driver is only available on Windows.');
  }
}

function runPowerShellJson<T>(script: string, payload: Record<string, unknown>, timeoutMs = 15_000): Promise<T> {
  assertWindows();
  const fullScript = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Windows.Forms
$argsObj = $env:PUSHME_UIA_ARGS | ConvertFrom-Json
${script}
`;

  const encoded = Buffer.from(fullScript, 'utf16le').toString('base64');

  return new Promise<T>((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      {
        env: {
          ...process.env,
          PUSHME_UIA_ARGS: JSON.stringify(payload),
        },
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (err) {
          const detail = (stderr || stdout || err.message).trim();
          reject(new Error(`Windows UIA command failed: ${detail}`));
          return;
        }
        const raw = stdout.trim();
        if (!raw) {
          resolve([] as unknown as T);
          return;
        }
        try {
          resolve(JSON.parse(raw) as T);
        } catch (parseErr) {
          reject(
            new Error(
              `Failed to parse Windows UIA JSON output: ${
                parseErr instanceof Error ? parseErr.message : String(parseErr)
              }\nRaw output: ${raw.slice(0, 400)}`
            )
          );
        }
      }
    );
  });
}

export async function listOsWindows(
  filter: {
    pid?: number;
    titleIncludes?: string;
    className?: string;
  } = {}
): Promise<OsWindowInfo[]> {
  const script = `
$root = [System.Windows.Automation.AutomationElement]::RootElement
$cond = [System.Windows.Automation.Condition]::TrueCondition
$children = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $cond)
$results = @()

function Add-Win($el) {
  try {
    $cur = $el.Current
    if ($cur.IsOffscreen) { return }
    $rect = $cur.BoundingRectangle
    if ([double]::IsInfinity($rect.Width) -or $rect.Width -le 0 -or $rect.Height -le 0) { return }
    if ($argsObj.pid -and $cur.ProcessId -ne [int]$argsObj.pid) { return }
    if ($argsObj.titleIncludes -and ($cur.Name -notlike "*$($argsObj.titleIncludes)*")) { return }
    if ($argsObj.className -and ($cur.ClassName -ne $argsObj.className)) { return }
    $script:results += [pscustomobject]@{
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
  # Also surface child native dialogs (e.g. Win32 Open/Save file dialog #32770 owned by a Tauri window)
  if ($argsObj.pid -and $w.Current.ProcessId -eq [int]$argsObj.pid) {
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

ConvertTo-Json -InputObject @($results) -Depth 5 -Compress
`;

  const raw = await runPowerShellJson<OsWindowInfo | OsWindowInfo[]>(script, filter);
  return Array.isArray(raw) ? raw : raw ? [raw] : [];
}

export async function inspectOsWindow(options: {
  handle?: string;
  pid?: number;
  titleIncludes?: string;
  maxElements?: number;
  maxDepth?: number;
}): Promise<{ window: OsWindowInfo; elements: OsUiaElement[]; formatted: string }> {
  const script = `
$root = [System.Windows.Automation.AutomationElement]::RootElement
$target = $null

if ($argsObj.handle) {
  $hInt = [Convert]::ToInt32($argsObj.handle, 16)
  $target = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$hInt)
} else {
  $children = $root.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)
  for ($i = 0; $i -lt $children.Count; $i++) {
    $w = $children.Item($i)
    try {
      $c = $w.Current
      if ($argsObj.pid -and $c.ProcessId -ne [int]$argsObj.pid) { continue }
      if ($argsObj.titleIncludes -and ($c.Name -notlike "*$($argsObj.titleIncludes)*")) { continue }
      $target = $w
      break
    } catch {}
  }
}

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
$els = @()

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
      # Avoid descending deep into Chromium/WebView2 internal web document (CDP handles that much faster)
      if ($c.ClassName -ne 'Chrome_RenderWidgetHostHWND') {
        Walk-Uia $child ($depth + 1)
      }
    } catch {}
    $child = $walker.GetNextSibling($child)
  }
}

Walk-Uia $target 0

$out = [pscustomobject]@{
  window = $winInfo
  elements = @($els)
}
ConvertTo-Json -InputObject $out -Depth 6 -Compress
`;

  const res = await runPowerShellJson<{ window: OsWindowInfo; elements: OsUiaElement[] }>(script, options);
  const elements = Array.isArray(res.elements) ? res.elements : res.elements ? [res.elements] : [];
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
  const script = `
$root = [System.Windows.Automation.AutomationElement]::RootElement
$win = $null

if ($argsObj.handle) {
  $hInt = [Convert]::ToInt32($argsObj.handle, 16)
  $win = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$hInt)
} else {
  $children = $root.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)
  for ($i = 0; $i -lt $children.Count; $i++) {
    $w = $children.Item($i)
    try {
      $c = $w.Current
      if ($argsObj.pid -and $c.ProcessId -ne [int]$argsObj.pid) { continue }
      if ($argsObj.titleIncludes -and ($c.Name -notlike "*$($argsObj.titleIncludes)*")) { continue }
      $win = $w
      break
    } catch {}
  }
}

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
    $target.SetFocus()
    Start-Sleep -Milliseconds 100
    [System.Windows.Forms.SendKeys]::SendWait([string]$argsObj.value)
    $detail = "Sent keys"
  }
  default {
    throw "Unsupported OS action: $act"
  }
}

ConvertTo-Json -InputObject ([pscustomobject]@{ ok = $true; matched = $matchedName; detail = $detail }) -Compress
`;

  return await runPowerShellJson<{ ok: boolean; matched?: string; detail: string }>(script, options);
}
