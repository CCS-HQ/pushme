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
if (-not ('PushmeWin32' -as [type])) {
  Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class PushmeWin32 {
  [StructLayout(LayoutKind.Sequential)]
  public struct POINT {
    public int X;
    public int Y;
  }
  [DllImport("user32.dll")]
  public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")]
  public static extern bool ScreenToClient(IntPtr hWnd, ref POINT lpPoint);
  [DllImport("user32.dll")]
  public static extern IntPtr ChildWindowFromPointEx(IntPtr hwndParent, POINT pt, uint uFlags);
  [DllImport("user32.dll")]
  public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, IntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out IntPtr lpdwResult);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam, uint fuFlags, uint uTimeout, out IntPtr lpdwResult);
}
"@
}

function Get-PushmeForeground {
  $h = [PushmeWin32]::GetForegroundWindow()
  return [pscustomobject]@{ handle = ('0x{0:X}' -f $h.ToInt64()) }
}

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
      $scanChildModals = ($argsObj.pid -and $w.Cached.ProcessId -eq [int]$argsObj.pid) -or ($argsObj.className -eq '#32770')
      if ($scanChildModals) {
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
    $hInt = [Convert]::ToInt64($argsObj.handle, 16)
    return [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$hInt)
  }
  $children = $root.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)
  $dlgCond = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
    [System.Windows.Automation.ControlType]::Window
  )
  for ($i = 0; $i -lt $children.Count; $i++) {
    $w = $children.Item($i)
    try {
      $c = $w.Current
      $pidMatch = (-not $argsObj.pid) -or ($c.ProcessId -eq [int]$argsObj.pid)
      $titleMatch = (-not $argsObj.titleIncludes) -or ($c.Name -like "*$($argsObj.titleIncludes)*")
      $classMatch = (-not $argsObj.className) -or ($c.ClassName -eq $argsObj.className)
      if ($pidMatch -and $titleMatch -and $classMatch) {
        return $w
      }
      if ($pidMatch) {
        $subWins = $w.FindAll([System.Windows.Automation.TreeScope]::Children, $dlgCond)
        for ($j = 0; $j -lt $subWins.Count; $j++) {
          $sw = $subWins.Item($j)
          $sc = $sw.Current
          $sTitle = (-not $argsObj.titleIncludes) -or ($sc.Name -like "*$($argsObj.titleIncludes)*")
          $sClass = (-not $argsObj.className) -or ($sc.ClassName -eq $argsObj.className)
          if ($sTitle -and $sClass) { return $sw }
        }
      }
    } catch {}
  }
  return $null
}

function Invoke-PushmeInspect($argsObj) {
  $target = Resolve-PushmeWindow $argsObj
  if ($null -eq $target) {
    throw "No matching OS window found for UIA inspection."
  }

  $cr = New-Object System.Windows.Automation.CacheRequest
  $cr.TreeScope = [System.Windows.Automation.TreeScope]::Element -bor [System.Windows.Automation.TreeScope]::Children
  $cr.TreeFilter = [System.Windows.Automation.Automation]::ControlViewCondition
  $cr.Add([System.Windows.Automation.AutomationElement]::NameProperty)
  $cr.Add([System.Windows.Automation.AutomationElement]::AutomationIdProperty)
  $cr.Add([System.Windows.Automation.AutomationElement]::ClassNameProperty)
  $cr.Add([System.Windows.Automation.AutomationElement]::ControlTypeProperty)
  $cr.Add([System.Windows.Automation.AutomationElement]::BoundingRectangleProperty)
  $cr.Add([System.Windows.Automation.AutomationElement]::IsEnabledProperty)
  $cr.Add([System.Windows.Automation.AutomationElement]::IsOffscreenProperty)
  $cr.Add([System.Windows.Automation.AutomationElement]::HasKeyboardFocusProperty)
  $cr.Add([System.Windows.Automation.AutomationElement]::NativeWindowHandleProperty)
  $cr.Add([System.Windows.Automation.AutomationElement]::ProcessIdProperty)
  $cr.Add([System.Windows.Automation.AutomationElement]::IsInvokePatternAvailableProperty)
  $cr.Add([System.Windows.Automation.AutomationElement]::IsValuePatternAvailableProperty)
  $cr.Add([System.Windows.Automation.AutomationElement]::IsTogglePatternAvailableProperty)
  $cr.Add([System.Windows.Automation.AutomationElement]::IsSelectionItemPatternAvailableProperty)
  $cr.Add([System.Windows.Automation.AutomationElement]::IsExpandCollapsePatternAvailableProperty)
  $cr.Add([System.Windows.Automation.AutomationElement]::IsScrollPatternAvailableProperty)

  $maxEl = if ($argsObj.maxElements) { [int]$argsObj.maxElements } else { 150 }
  $maxDepth = if ($argsObj.maxDepth) { [int]$argsObj.maxDepth } else { 8 }
  $adaptiveDepth = if ($null -ne $argsObj.adaptiveDepth) { [bool]$argsObj.adaptiveDepth } else { $true }
  $script:curMaxDepth = $maxDepth
  $script:hitDepthLimit = $false
  $script:els = @()
  $containerTypes = @('Window','Pane','Group','ToolBar','Menu','MenuBar','Tab','TabItem','List','Tree','TreeItem','Table','DataGrid','Custom','TitleBar','Document','ComboBox','Header','StatusBar')

  $walkTarget = $target
  if ($argsObj.scopeAutomationId -or $argsObj.scopeName) {
    $sConds = @()
    if ($argsObj.scopeAutomationId) {
      $sConds += New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::AutomationIdProperty, [string]$argsObj.scopeAutomationId)
    }
    if ($argsObj.scopeName) {
      $sConds += New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, [string]$argsObj.scopeName)
    }
    $sFinal = if ($sConds.Count -eq 1) { $sConds[0] } else { New-Object System.Windows.Automation.AndCondition($sConds) }
    $foundScope = $target.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $sFinal)
    if ($null -eq $foundScope) {
      throw "OS UIA scope container not found (id=$($argsObj.scopeAutomationId), name=$($argsObj.scopeName))."
    }
    $walkTarget = $foundScope
  }

  $scope = $cr.Activate()
  try {
    $cachedRoot = $target.GetUpdatedCache($cr)
    $cachedWalkRoot = if ($walkTarget -eq $target) { $cachedRoot } else { $walkTarget.GetUpdatedCache($cr) }
    $curW = $cachedRoot.Cached
    $wRect = $curW.BoundingRectangle
    $wCt = if ($curW.ControlType) { $curW.ControlType.ProgrammaticName -replace '^ControlType\\.', '' } else { '' }
    $winInfo = [pscustomobject]@{
      handle = ('0x{0:X}' -f $curW.NativeWindowHandle)
      pid = $curW.ProcessId
      title = [string]$curW.Name
      className = [string]$curW.ClassName
      controlType = $wCt
      bbox = [pscustomobject]@{
        x = [int][Math]::Round($wRect.X)
        y = [int][Math]::Round($wRect.Y)
        width = [int][Math]::Round($wRect.Width)
        height = [int][Math]::Round($wRect.Height)
      }
    }

    function Walk-Uia($el, $depth) {
      if ($script:els.Count -ge $maxEl -or $depth -gt $script:curMaxDepth) { return }
      $kids = $el.CachedChildren
      for ($i = 0; $i -lt $kids.Count -and $script:els.Count -lt $maxEl; $i++) {
        $child = $kids.Item($i)
        try {
          $c = $child.Cached
          $ct = if ($c.ControlType) { $c.ControlType.ProgrammaticName -replace '^ControlType\\.', '' } else { '' }
          $r = $c.BoundingRectangle

          $hasInvoke = ($child.GetCachedPropertyValue([System.Windows.Automation.AutomationElement]::IsInvokePatternAvailableProperty) -eq $true)
          $hasValue = ($child.GetCachedPropertyValue([System.Windows.Automation.AutomationElement]::IsValuePatternAvailableProperty) -eq $true)
          $hasToggle = ($child.GetCachedPropertyValue([System.Windows.Automation.AutomationElement]::IsTogglePatternAvailableProperty) -eq $true)
          $hasSelect = ($child.GetCachedPropertyValue([System.Windows.Automation.AutomationElement]::IsSelectionItemPatternAvailableProperty) -eq $true)
          $hasExpand = ($child.GetCachedPropertyValue([System.Windows.Automation.AutomationElement]::IsExpandCollapsePatternAvailableProperty) -eq $true)
          $hasScroll = ($child.GetCachedPropertyValue([System.Windows.Automation.AutomationElement]::IsScrollPatternAvailableProperty) -eq $true)

          $pats = @()
          if ($hasInvoke) { $pats += 'Invoke' }
          if ($hasValue) { $pats += 'Value' }
          if ($hasToggle) { $pats += 'Toggle' }
          if ($hasSelect) { $pats += 'SelectionItem' }
          if ($hasExpand) { $pats += 'ExpandCollapse' }
          if ($hasScroll) { $pats += 'Scroll' }

          $val = $null
          $isReadOnly = $null
          if ($hasValue -and ($ct -in @('Edit','ComboBox','Document','Spinner','Slider','Text'))) {
            try {
              $vp = $child.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
              $val = [string]$vp.Current.Value
              $isReadOnly = [bool]$vp.Current.IsReadOnly
            } catch {}
          }
          $isChecked = $null
          if ($hasToggle) {
            try {
              $tp = $child.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern)
              $isChecked = ($tp.Current.ToggleState -eq [System.Windows.Automation.ToggleState]::On)
            } catch {}
          }
          $isSelected = $null
          if ($hasSelect) {
            try {
              $sp = $child.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern)
              $isSelected = [bool]$sp.Current.IsSelected
            } catch {}
          }
          $isExpanded = $null
          if ($hasExpand) {
            try {
              $ep = $child.GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern)
              $es = $ep.Current.ExpandCollapseState
              if ($es -eq [System.Windows.Automation.ExpandCollapseState]::Expanded) { $isExpanded = $true }
              elseif ($es -eq [System.Windows.Automation.ExpandCollapseState]::Collapsed) { $isExpanded = $false }
            } catch {}
          }

          $keep = ($pats.Count -gt 0) -or ($c.Name -and $ct -in @('Button','Edit','ComboBox','CheckBox','RadioButton','MenuItem','ListItem','TreeItem','TabItem','Hyperlink','Text','Window','ToolBar','Menu','Table','DataGrid','DataItem','Slider','Spinner'))
          if ($keep -and -not [double]::IsInfinity($r.Width) -and $r.Width -gt 0 -and $r.Height -gt 0) {
            $ref = '@os' + ($script:els.Count + 1)
            $itemObj = [ordered]@{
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
            if ($null -ne $isChecked) { $itemObj['checked'] = $isChecked }
            if ($null -ne $isSelected) { $itemObj['selected'] = $isSelected }
            if ($null -ne $isExpanded) { $itemObj['expanded'] = $isExpanded }
            if ($isReadOnly -eq $true) { $itemObj['readonly'] = $true }
            if ($c.HasKeyboardFocus) { $itemObj['focused'] = $true }
            $script:els += [pscustomobject]$itemObj
          }

          if ($depth -lt $script:curMaxDepth -and $script:els.Count -lt $maxEl -and $c.ClassName -ne 'Chrome_RenderWidgetHostHWND' -and ($containerTypes -contains $ct)) {
            $sub = $child.GetUpdatedCache($cr)
            if ($sub.CachedChildren.Count -gt 0) {
              Walk-Uia $sub ($depth + 1)
            }
          } elseif ($depth -ge $script:curMaxDepth -and $c.ClassName -ne 'Chrome_RenderWidgetHostHWND' -and ($containerTypes -contains $ct)) {
            $script:hitDepthLimit = $true
          }
        } catch {}
      }
    }

    Walk-Uia $cachedWalkRoot 0
    if ($adaptiveDepth -and $script:hitDepthLimit -and $script:els.Count -lt 10 -and $script:curMaxDepth -lt 24) {
      $script:els = @()
      $script:hitDepthLimit = $false
      $script:curMaxDepth = [Math]::Min(24, $maxDepth + 6)
      Walk-Uia $cachedWalkRoot 0
    }
  } finally {
    $scope.Dispose()
  }

  return [pscustomobject]@{
    window = $winInfo
    elements = @($script:els)
  }
}

function Make-PushmeLParam([int]$x, [int]$y) {
  $val = (([long]($y -band 0xFFFF)) -shl 16) -bor ([long]($x -band 0xFFFF))
  return [IntPtr]$val
}

function Resolve-PushmeClientPoint($rootHwnd, $winRect, [double]$x, [double]$y, [string]$coordSpace) {
  $sx = if ($coordSpace -eq 'screen') { [int][Math]::Round($x) } else { [int][Math]::Round($winRect.X + $x) }
  $sy = if ($coordSpace -eq 'screen') { [int][Math]::Round($y) } else { [int][Math]::Round($winRect.Y + $y) }
  $curHwnd = $rootHwnd
  $curPt = New-Object PushmeWin32+POINT
  $curPt.X = $sx
  $curPt.Y = $sy
  [PushmeWin32]::ScreenToClient($curHwnd, [ref]$curPt) | Out-Null

  for ($hop = 0; $hop -lt 6; $hop++) {
    $child = [PushmeWin32]::ChildWindowFromPointEx($curHwnd, $curPt, 3)
    if ($child -eq [IntPtr]::Zero -or $child -eq $curHwnd) { break }
    $curHwnd = $child
    $nextPt = New-Object PushmeWin32+POINT
    $nextPt.X = $sx
    $nextPt.Y = $sy
    [PushmeWin32]::ScreenToClient($curHwnd, [ref]$nextPt) | Out-Null
    $curPt = $nextPt
  }

  return [pscustomobject]@{
    hwnd = $curHwnd
    lParam = (Make-PushmeLParam $curPt.X $curPt.Y)
    clientX = $curPt.X
    clientY = $curPt.Y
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
    $idx = if ($null -ne $argsObj.index) { [int]$argsObj.index } else { 0 }
    if ($idx -gt 0) {
      $all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, $finalCond)
      if ($idx -lt $all.Count) { $target = $all.Item($idx) } else { $target = $null }
    } else {
      $target = $win.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $finalCond)
    }
    if ($null -eq $target) {
      throw "OS UIA control not found (name=$($argsObj.name), id=$($argsObj.automationId), type=$($argsObj.controlType))."
    }
  }
  $act = [string]$argsObj.action
  $curT = $target.Current
  $matchedName = "$($curT.ControlType.ProgrammaticName -replace '^ControlType\\.','') ""$($curT.Name)"""
  $hwndInt = [int]$curT.NativeWindowHandle
  $cls = [string]$curT.ClassName
  $isWin32Button = ($hwndInt -ne 0) -and ($cls -match '^(Button|WindowsForms\\d+\\.BUTTON\\.)')
  $isWin32Edit = ($hwndInt -ne 0) -and ($cls -match '^(Edit|RICHEDIT|WindowsForms\\d+\\.EDIT\\.)')
  $detail = ""
  $postBmClick = {
    param($el)
    $hInt = [int]$el.Current.NativeWindowHandle
    if ($hInt -eq 0) { return $false }
    [PushmeWin32]::PostMessage([IntPtr]$hInt, 0x00F5, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null
    return $true
  }
  switch ($act) {
    'invoke' {
      if ($isWin32Button) {
        [PushmeWin32]::PostMessage([IntPtr]$hwndInt, 0x00F5, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null
        $detail = "Invoked via focus-free Win32 BM_CLICK fast-path"
      } else {
        try {
          $p = $target.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
          $p.Invoke()
          $detail = "Invoked via UIA InvokePattern"
        } catch {
          if (& $postBmClick $target) {
            $detail = "Invoked via focus-free BM_CLICK fallback"
          } else {
            throw
          }
        }
      }
    }
    'click' {
      if ($isWin32Button) {
        [PushmeWin32]::PostMessage([IntPtr]$hwndInt, 0x00F5, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null
        $detail = "Clicked via focus-free Win32 BM_CLICK fast-path"
      } else {
        $pats = @($target.GetSupportedPatterns() | ForEach-Object { $_.ProgrammaticName -replace 'PatternIdentifiers\\.Pattern$', '' })
        if ($pats -contains 'Invoke') {
          try {
            $p = $target.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
            $p.Invoke()
            $detail = "Clicked via UIA InvokePattern (focus-free)"
          } catch {
            if (& $postBmClick $target) {
              $detail = "Clicked via focus-free BM_CLICK fallback"
            } else {
              throw
            }
          }
        } elseif ($pats -contains 'Toggle') {
          $p = $target.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern)
          try {
            $p.Toggle()
            $detail = "Clicked via UIA TogglePattern (state=$($p.Current.ToggleState))"
          } catch {
            if (& $postBmClick $target) {
              $detail = "Clicked via focus-free BM_CLICK Toggle fallback"
            } else {
              throw
            }
          }
        } elseif ($pats -contains 'SelectionItem') {
          $p = $target.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern)
          $p.Select()
          $detail = "Clicked via UIA SelectionItemPattern (focus-free)"
        } elseif ($pats -contains 'ExpandCollapse') {
          $p = $target.GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern)
          if ($p.Current.ExpandCollapseState -eq [System.Windows.Automation.ExpandCollapseState]::Expanded) {
            $p.Collapse()
            $detail = "Collapsed via UIA ExpandCollapsePattern"
          } else {
            $p.Expand()
            $detail = "Expanded via UIA ExpandCollapsePattern"
          }
        } elseif (& $postBmClick $target) {
          $detail = "Clicked via focus-free BM_CLICK"
        } else {
          throw "Control does not support focus-free UIA click patterns (Invoke/Toggle/SelectionItem/ExpandCollapse)."
        }
      }
    }
    'set_value' {
      $newTxt = [string]$argsObj.value
      $doneFast = $false
      if ($isWin32Edit) {
        $ro = $false
        try { $ro = [bool]$target.GetCurrentPropertyValue([System.Windows.Automation.ValuePattern]::IsReadOnlyProperty) } catch {}
        if ($ro) { throw "Target edit control is read-only." }
        $outPtr = [IntPtr]::Zero
        $okSend = [PushmeWin32]::SendMessageTimeout([IntPtr]$hwndInt, 0x000C, [IntPtr]::Zero, $newTxt, 2, 500, [ref]$outPtr)
        if ($okSend -ne [IntPtr]::Zero) {
          $doneFast = $true
          $detail = "Set value via Win32 WM_SETTEXT (focus-free)"
        }
      }
      if (-not $doneFast) {
        $p = $target.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
        $p.SetValue($newTxt)
        $detail = "Set value via UIA ValuePattern (focus-free)"
      }
    }
    'clear' {
      $doneFast = $false
      if ($isWin32Edit) {
        $ro = $false
        try { $ro = [bool]$target.GetCurrentPropertyValue([System.Windows.Automation.ValuePattern]::IsReadOnlyProperty) } catch {}
        if ($ro) { throw "Target edit control is read-only." }
        $outPtr = [IntPtr]::Zero
        $okSend = [PushmeWin32]::SendMessageTimeout([IntPtr]$hwndInt, 0x000C, [IntPtr]::Zero, "", 2, 500, [ref]$outPtr)
        if ($okSend -ne [IntPtr]::Zero) {
          $doneFast = $true
          $detail = "Cleared value via Win32 WM_SETTEXT (focus-free)"
        }
      }
      if (-not $doneFast) {
        $p = $target.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
        $p.SetValue("")
        $detail = "Cleared value via UIA ValuePattern (focus-free)"
      }
    }
    'toggle' {
      if ($isWin32Button) {
        [PushmeWin32]::PostMessage([IntPtr]$hwndInt, 0x00F5, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null
        $detail = "Toggled via focus-free Win32 BM_CLICK fast-path"
      } else {
        $p = $target.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern)
        try {
          $p.Toggle()
          $detail = "Toggled (state=$($p.Current.ToggleState))"
        } catch {
          if (& $postBmClick $target) {
            $detail = "Toggled via focus-free BM_CLICK fallback"
          } else {
            throw
          }
        }
      }
    }
    'check' {
      if ($isWin32Button) {
        $chkOut = [IntPtr]::Zero
        [PushmeWin32]::SendMessageTimeout([IntPtr]$hwndInt, 0x00F0, [IntPtr]::Zero, [IntPtr]::Zero, 2, 500, [ref]$chkOut) | Out-Null
        $isOn = ($chkOut.ToInt64() -eq 1)
        if (-not $isOn) {
          [PushmeWin32]::PostMessage([IntPtr]$hwndInt, 0x00F5, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null
          $detail = "Checked via focus-free Win32 BM_CLICK fast-path"
        } else {
          $detail = "Checked via Win32 BM_GETCHECK (already On)"
        }
      } else {
        $pats = @($target.GetSupportedPatterns() | ForEach-Object { $_.ProgrammaticName -replace 'PatternIdentifiers\\.Pattern$', '' })
        if ($pats -contains 'Toggle') {
          $p = $target.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern)
          if ($p.Current.ToggleState -ne [System.Windows.Automation.ToggleState]::On) {
            try {
              $p.Toggle()
              $detail = "Checked via UIA TogglePattern (state=$($p.Current.ToggleState))"
            } catch {
              if (& $postBmClick $target) {
                $detail = "Checked via focus-free BM_CLICK fallback"
              } else {
                throw
              }
            }
          } else {
            $detail = "Checked via UIA TogglePattern (already On)"
          }
        } elseif ($pats -contains 'SelectionItem') {
          $p = $target.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern)
          if (-not $p.Current.IsSelected) { $p.Select() }
          $detail = "Selected via UIA SelectionItemPattern"
        } else {
          throw "Control does not support Toggle or SelectionItem pattern."
        }
      }
    }
    'uncheck' {
      if ($isWin32Button) {
        $chkOut = [IntPtr]::Zero
        [PushmeWin32]::SendMessageTimeout([IntPtr]$hwndInt, 0x00F0, [IntPtr]::Zero, [IntPtr]::Zero, 2, 500, [ref]$chkOut) | Out-Null
        $isOn = ($chkOut.ToInt64() -eq 1)
        if ($isOn) {
          [PushmeWin32]::PostMessage([IntPtr]$hwndInt, 0x00F5, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null
          $detail = "Unchecked via focus-free Win32 BM_CLICK fast-path"
        } else {
          $detail = "Unchecked via Win32 BM_GETCHECK (already Off)"
        }
      } else {
        $p = $target.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern)
        if ($p.Current.ToggleState -eq [System.Windows.Automation.ToggleState]::On) {
          try {
            $p.Toggle()
            $detail = "Unchecked via UIA TogglePattern (state=$($p.Current.ToggleState))"
          } catch {
            if (& $postBmClick $target) {
              $detail = "Unchecked via focus-free BM_CLICK fallback"
            } else {
              throw
            }
          }
        } else {
          $detail = "Unchecked via UIA TogglePattern (already Off)"
        }
      }
    }
    'select' {
      $p = $target.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern)
      $p.Select()
      $detail = "Selected via UIA SelectionItemPattern"
    }
    'select_option' {
      $valStr = [string]$argsObj.value
      $pats = @($target.GetSupportedPatterns() | ForEach-Object { $_.ProgrammaticName -replace 'PatternIdentifiers\\.Pattern$', '' })
      if ($pats -contains 'ExpandCollapse') {
        $ep = $target.GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern)
        $wasCollapsed = ($ep.Current.ExpandCollapseState -eq [System.Windows.Automation.ExpandCollapseState]::Collapsed)
        if ($wasCollapsed) { $ep.Expand(); Start-Sleep -Milliseconds 30 }
        $optCond = New-Object System.Windows.Automation.PropertyCondition(
          [System.Windows.Automation.AutomationElement]::NameProperty,
          $valStr
        )
        $opt = $target.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $optCond)
        if ($null -eq $opt) {
          $opt = $win.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $optCond)
        }
        if ($null -eq $opt) { throw "Option '$valStr' not found." }
        $sp = $opt.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern)
        $sp.Select()
        if ($wasCollapsed) { try { $ep.Collapse() } catch {} }
        $detail = "Selected option '$valStr' via UIA SelectionItemPattern"
      } elseif ($pats -contains 'SelectionItem') {
        $sp = $target.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern)
        $sp.Select()
        $detail = "Selected via UIA SelectionItemPattern"
      } else {
        throw "Control does not support ExpandCollapse or SelectionItem pattern."
      }
    }
    'scroll' {
      $sp = $target.GetCurrentPattern([System.Windows.Automation.ScrollPattern]::Pattern)
      $noAmt = [System.Windows.Automation.ScrollAmount]::NoAmount
      $hAmt = $noAmt
      $vAmt = $noAmt
      switch ([string]$argsObj.direction) {
        'up'    { $vAmt = [System.Windows.Automation.ScrollAmount]::SmallDecrement }
        'down'  { $vAmt = [System.Windows.Automation.ScrollAmount]::SmallIncrement }
        'left'  { $hAmt = [System.Windows.Automation.ScrollAmount]::SmallDecrement }
        'right' { $hAmt = [System.Windows.Automation.ScrollAmount]::SmallIncrement }
        default { $vAmt = [System.Windows.Automation.ScrollAmount]::SmallIncrement }
      }
      $sp.Scroll($hAmt, $vAmt)
      $detail = "Scrolled via UIA ScrollPattern ($($argsObj.direction))"
    }
    'post_key' {
      $hwnd = [IntPtr]$target.Current.NativeWindowHandle
      if ($hwnd -eq [IntPtr]::Zero) { $hwnd = [IntPtr]$win.Current.NativeWindowHandle }
      $vkMap = @{
        'Enter' = 0x0D; 'Escape' = 0x1B; 'Tab' = 0x09; 'Backspace' = 0x08; 'Delete' = 0x2E;
        'Space' = 0x20; ' ' = 0x20; 'ArrowUp' = 0x26; 'ArrowDown' = 0x28; 'ArrowLeft' = 0x25; 'ArrowRight' = 0x27;
        'Home' = 0x24; 'End' = 0x23; 'PageUp' = 0x21; 'PageDown' = 0x22;
        'F1' = 0x70; 'F2' = 0x71; 'F3' = 0x72; 'F4' = 0x73; 'F5' = 0x74; 'F6' = 0x75;
        'F7' = 0x76; 'F8' = 0x77; 'F9' = 0x78; 'F10' = 0x79; 'F11' = 0x7A; 'F12' = 0x7B
      }
      $modMap = @{ 'Control' = 0x11; 'Alt' = 0x12; 'Shift' = 0x10; 'Meta' = 0x5B }
      $modVks = @()
      if ($argsObj.modifiers) {
        foreach ($m in $argsObj.modifiers) {
          if ($modMap.ContainsKey([string]$m)) { $modVks += $modMap[[string]$m] }
        }
      }
      $k = [string]$argsObj.value
      $vk = if ($vkMap.ContainsKey($k)) { $vkMap[$k] } elseif ($k.Length -eq 1) { [int][char]$k.ToUpper() } else { 0x0D }
      foreach ($mvk in $modVks) {
        [PushmeWin32]::PostMessage($hwnd, 0x0100, [IntPtr]$mvk, [IntPtr]::Zero) | Out-Null
      }
      [PushmeWin32]::PostMessage($hwnd, 0x0100, [IntPtr]$vk, [IntPtr]::Zero) | Out-Null
      [PushmeWin32]::PostMessage($hwnd, 0x0101, [IntPtr]$vk, [IntPtr]::Zero) | Out-Null
      for ($mi = $modVks.Count - 1; $mi -ge 0; $mi--) {
        [PushmeWin32]::PostMessage($hwnd, 0x0101, [IntPtr]$modVks[$mi], [IntPtr]::Zero) | Out-Null
      }
      $modLabel = if ($modVks.Count -gt 0) { ($argsObj.modifiers -join '+') + '+' } else { '' }
      $detail = "Posted key '$modLabel$k' (WM_KEYDOWN/UP, focus-free)"
    }
    'hover' {
      $rootHwnd = [IntPtr]$win.Current.NativeWindowHandle
      $wRect = $win.Current.BoundingRectangle
      $coordSpace = if ($argsObj.coordSpace) { [string]$argsObj.coordSpace } else { 'screen' }
      if ($null -ne $argsObj.x -and $null -ne $argsObj.y) {
        $px = [double]$argsObj.x
        $py = [double]$argsObj.y
      } else {
        $tRect = $target.Current.BoundingRectangle
        $px = $tRect.X + $tRect.Width / 2
        $py = $tRect.Y + $tRect.Height / 2
        $coordSpace = 'screen'
      }
      $pt = Resolve-PushmeClientPoint $rootHwnd $wRect $px $py $coordSpace
      [PushmeWin32]::PostMessage($pt.hwnd, 0x0200, [IntPtr]::Zero, $pt.lParam) | Out-Null
      $detail = "Hovered at client ($($pt.clientX), $($pt.clientY)) via WM_MOUSEMOVE (focus-free)"
    }
    'right_click' {
      $rootHwnd = [IntPtr]$win.Current.NativeWindowHandle
      $wRect = $win.Current.BoundingRectangle
      $coordSpace = if ($argsObj.coordSpace) { [string]$argsObj.coordSpace } else { 'screen' }
      if ($null -ne $argsObj.x -and $null -ne $argsObj.y) {
        $px = [double]$argsObj.x
        $py = [double]$argsObj.y
      } else {
        $tRect = $target.Current.BoundingRectangle
        $px = $tRect.X + $tRect.Width / 2
        $py = $tRect.Y + $tRect.Height / 2
        $coordSpace = 'screen'
      }
      $pt = Resolve-PushmeClientPoint $rootHwnd $wRect $px $py $coordSpace
      [PushmeWin32]::PostMessage($pt.hwnd, 0x0200, [IntPtr]::Zero, $pt.lParam) | Out-Null
      [PushmeWin32]::PostMessage($pt.hwnd, 0x0204, [IntPtr]2, $pt.lParam) | Out-Null
      [PushmeWin32]::PostMessage($pt.hwnd, 0x0205, [IntPtr]::Zero, $pt.lParam) | Out-Null
      $detail = "Right-clicked at client ($($pt.clientX), $($pt.clientY)) via WM_RBUTTONDOWN/UP (focus-free)"
    }
    'click_point' {
      if ($null -eq $argsObj.x -or $null -eq $argsObj.y) { throw "click_point requires x and y." }
      $rootHwnd = [IntPtr]$win.Current.NativeWindowHandle
      $wRect = $win.Current.BoundingRectangle
      $coordSpace = if ($argsObj.coordSpace) { [string]$argsObj.coordSpace } else { 'window' }
      $btn = if ($argsObj.button) { [string]$argsObj.button } else { 'left' }
      $clicks = if ($argsObj.clickCount) { [Math]::Max(1, [int]$argsObj.clickCount) } else { 1 }
      $pt = Resolve-PushmeClientPoint $rootHwnd $wRect ([double]$argsObj.x) ([double]$argsObj.y) $coordSpace
      $downMsg = if ($btn -eq 'right') { 0x0204 } elseif ($btn -eq 'middle') { 0x0207 } else { 0x0201 }
      $upMsg   = if ($btn -eq 'right') { 0x0205 } elseif ($btn -eq 'middle') { 0x0208 } else { 0x0202 }
      $wBtn    = if ($btn -eq 'right') { 2 } elseif ($btn -eq 'middle') { 16 } else { 1 }
      [PushmeWin32]::PostMessage($pt.hwnd, 0x0200, [IntPtr]::Zero, $pt.lParam) | Out-Null
      for ($ci = 0; $ci -lt $clicks; $ci++) {
        [PushmeWin32]::PostMessage($pt.hwnd, $downMsg, [IntPtr]$wBtn, $pt.lParam) | Out-Null
        [PushmeWin32]::PostMessage($pt.hwnd, $upMsg, [IntPtr]::Zero, $pt.lParam) | Out-Null
      }
      $matchedName = "point($($argsObj.x),$($argsObj.y))"
      $detail = "Clicked $btn x$clicks at client ($($pt.clientX), $($pt.clientY)) via focus-free PostMessage"
    }
    'drag_point' {
      if ($null -eq $argsObj.x -or $null -eq $argsObj.y -or $null -eq $argsObj.toX -or $null -eq $argsObj.toY) {
        throw "drag_point requires x, y, toX, and toY."
      }
      $rootHwnd = [IntPtr]$win.Current.NativeWindowHandle
      $wRect = $win.Current.BoundingRectangle
      $coordSpace = if ($argsObj.coordSpace) { [string]$argsObj.coordSpace } else { 'window' }
      $fromPt = Resolve-PushmeClientPoint $rootHwnd $wRect ([double]$argsObj.x) ([double]$argsObj.y) $coordSpace
      $toPt = Resolve-PushmeClientPoint $rootHwnd $wRect ([double]$argsObj.toX) ([double]$argsObj.toY) $coordSpace
      [PushmeWin32]::PostMessage($fromPt.hwnd, 0x0200, [IntPtr]::Zero, $fromPt.lParam) | Out-Null
      [PushmeWin32]::PostMessage($fromPt.hwnd, 0x0201, [IntPtr]1, $fromPt.lParam) | Out-Null
      for ($si = 1; $si -le 6; $si++) {
        $t = $si / 6.0
        $ix = [int][Math]::Round($fromPt.clientX + ($toPt.clientX - $fromPt.clientX) * $t)
        $iy = [int][Math]::Round($fromPt.clientY + ($toPt.clientY - $fromPt.clientY) * $t)
        $stepLp = Make-PushmeLParam $ix $iy
        [PushmeWin32]::PostMessage($fromPt.hwnd, 0x0200, [IntPtr]1, $stepLp) | Out-Null
        Start-Sleep -Milliseconds 6
      }
      $endLp = Make-PushmeLParam $toPt.clientX $toPt.clientY
      [PushmeWin32]::PostMessage($fromPt.hwnd, 0x0202, [IntPtr]::Zero, $endLp) | Out-Null
      $matchedName = "drag($($argsObj.x),$($argsObj.y)->$($argsObj.toX),$($argsObj.toY))"
      $detail = "Dragged from client ($($fromPt.clientX),$($fromPt.clientY)) to ($($toPt.clientX),$($toPt.clientY)) via focus-free PostMessage"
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
      'foreground' { Get-PushmeForeground }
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

  async call<T>(op: 'list' | 'inspect' | 'act' | 'foreground', args: Record<string, unknown>, timeoutMs?: number): Promise<T> {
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
  scopeAutomationId?: string;
  scopeName?: string;
  adaptiveDepth?: boolean;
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

export type OsActAction =
  | 'invoke'
  | 'click'
  | 'right_click'
  | 'hover'
  | 'click_point'
  | 'drag_point'
  | 'set_value'
  | 'clear'
  | 'toggle'
  | 'check'
  | 'uncheck'
  | 'select'
  | 'select_option'
  | 'scroll'
  | 'post_key'
  | 'focus'
  | 'send_keys';

export async function getForegroundWindowHandle(): Promise<string> {
  const res = await uiaWorker.call<{ handle: string }>('foreground', {});
  return res.handle;
}

export async function actOsControl(options: {
  handle?: string;
  pid?: number;
  titleIncludes?: string;
  className?: string;
  name?: string;
  automationId?: string;
  controlType?: string;
  index?: number;
  action: OsActAction;
  direction?: 'up' | 'down' | 'left' | 'right';
  value?: string;
  x?: number;
  y?: number;
  toX?: number;
  toY?: number;
  button?: 'left' | 'right' | 'middle';
  clickCount?: number;
  coordSpace?: 'window' | 'screen';
  modifiers?: Array<'Alt' | 'Control' | 'Meta' | 'Shift'>;
}): Promise<{ ok: boolean; matched?: string; detail: string }> {
  return await uiaWorker.call<{ ok: boolean; matched?: string; detail: string }>('act', options);
}
