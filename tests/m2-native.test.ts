import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { formatDoctorReport, runDoctor } from '../src/doctor/doctor.js';
import { parseFlowYaml } from '../src/flow/flow-engine.js';
import {
  MacosNativeDriver,
  PersistentMacosAxWorker,
  auditNativeSnapshot,
  buildNativeSnapshot,
  inspectNativeElement,
  normalizeNativeRole,
  resolveNativeElement,
} from '../src/drivers/index.js';
import type { OsUiaElement, OsWindowInfo } from '../src/types.js';

describe('PushMe M2 — Native common & macOS AX mock worker', () => {
  let tmpDir: string;

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pushme-m2-test-'));
  });

  afterAll(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  it('normalizes Win32 UIA ControlTypes and macOS AXRoles uniformly', () => {
    expect(normalizeNativeRole('ControlType.Button')).toBe('button');
    expect(normalizeNativeRole('ControlType.Edit')).toBe('textbox');
    expect(normalizeNativeRole('CheckBox')).toBe('checkbox');
    expect(normalizeNativeRole('TabItem')).toBe('tab');
    expect(normalizeNativeRole('AXButton')).toBe('button');
    expect(normalizeNativeRole('AXTextField')).toBe('textbox');
    expect(normalizeNativeRole('AXSecureTextField')).toBe('textbox');
    expect(normalizeNativeRole('AXPopUpButton')).toBe('combobox');
    expect(normalizeNativeRole('AXWindow')).toBe('dialog');
  });

  it('parses examples/hybrid-native-smoke.yaml cleanly', async () => {
    const yamlPath = path.resolve(import.meta.dirname, '../examples/hybrid-native-smoke.yaml');
    const raw = await fs.readFile(yamlPath, 'utf8');
    const flow = parseFlowYaml(raw);
    expect(flow.name).toBe('Hybrid Web + Native Desktop Surface Smoke Flow');
    expect(flow.steps.some((s) => s.action === 'switch_surface' && s.surface === 'native')).toBe(true);
    expect(flow.steps.some((s) => s.action === 'switch_surface' && s.surface === 'web')).toBe(true);
  });

  it('builds native semantic snapshot and runs geometric/a11y native UX audit', () => {
    const win: OsWindowInfo = {
      handle: '0x1234',
      pid: 4242,
      title: 'Native Settings',
      className: 'Window',
      controlType: 'Window',
      bbox: { x: 0, y: 0, width: 500, height: 320 },
    };

    const controls: OsUiaElement[] = [
      {
        ref: '@os1',
        controlType: 'Edit',
        name: 'Endpoint URL',
        automationId: 'txtEndpoint',
        value: 'https://pushme.dev',
        enabled: true,
        offscreen: false,
        focused: true,
        depth: 1,
        bbox: { x: 20, y: 20, width: 220, height: 28 },
        patterns: ['Value'],
      },
      {
        ref: '@os2',
        controlType: 'CheckBox',
        name: 'Enable Sync',
        automationId: 'chkSync',
        enabled: true,
        checked: true,
        offscreen: false,
        depth: 1,
        bbox: { x: 20, y: 60, width: 120, height: 26 },
        patterns: ['Toggle'],
      },
      {
        ref: '@os3',
        controlType: 'Button',
        name: '',
        automationId: 'btnIconOnly',
        enabled: true,
        offscreen: false,
        depth: 1,
        bbox: { x: 130, y: 65, width: 18, height: 18 }, // overlaps chkSync partially + small target + unlabeled
        patterns: ['Invoke'],
      },
      {
        ref: '@os4',
        controlType: 'Button',
        name: 'OffRightEdge',
        automationId: 'btnClipped',
        enabled: true,
        offscreen: false,
        depth: 1,
        bbox: { x: 460, y: 260, width: 100, height: 32 }, // extends beyond window width=500
        patterns: ['Invoke'],
      },
    ];

    const { snapshot, refToControl } = buildNativeSnapshot(win, controls, true);
    expect(snapshot.elements).toHaveLength(4);
    expect(snapshot.elements[0].role).toBe('textbox');
    expect(snapshot.elements[0].states.focused).toBe(true);
    expect(snapshot.elements[1].states.checked).toBe(true);
    expect(refToControl.get('@e1')).toBeDefined();

    const issueTypes = new Set(snapshot.layoutIssues.map((i) => i.type));
    expect(issueTypes.has('small_target')).toBe(true);
    expect(issueTypes.has('overlap')).toBe(true);
    expect(issueTypes.has('clipped_overlay')).toBe(true);

    const audit = auditNativeSnapshot(win, snapshot);
    expect(audit.summary.lowContrastCount).toBe(0);
    expect(audit.summary.unlabeledInteractive).toBeGreaterThanOrEqual(1);
    expect(audit.score).toBeLessThan(100);
    expect(audit.issues.length).toBeGreaterThanOrEqual(3);

    const inspected = inspectNativeElement(snapshot, {
      locator: { testId: 'txtEndpoint' },
      compareWith: { locator: { role: 'checkbox', name: 'Enable Sync' } },
    });
    expect(inspected.found).toBe(true);
    expect(inspected.contrast).toBeUndefined();
    expect(inspected.bbox?.width).toBe(220);
    expect(inspected.relation?.targetName).toContain('Enable Sync');

    // Duplicate AutomationIds inside Windows #32770 dialogs must disambiguate via role
    const dlgWin: OsWindowInfo = {
      handle: '0x32770',
      pid: 777,
      title: 'Open',
      className: '#32770',
      controlType: 'Window',
      bbox: { x: 0, y: 0, width: 600, height: 420 },
    };
    const dlgControls: OsUiaElement[] = [
      {
        ref: '@os1',
        controlType: 'DataGrid',
        name: 'Folder View',
        automationId: '1',
        enabled: true,
        offscreen: false,
        depth: 1,
        bbox: { x: 20, y: 50, width: 540, height: 260 },
        patterns: [],
      },
      {
        ref: '@os2',
        controlType: 'ComboBox',
        name: 'File name:',
        automationId: '1148',
        enabled: true,
        offscreen: false,
        depth: 1,
        bbox: { x: 120, y: 330, width: 320, height: 24 },
        patterns: ['ExpandCollapse'],
      },
      {
        ref: '@os3',
        controlType: 'Edit',
        name: 'File name:',
        automationId: '1148',
        value: '',
        enabled: true,
        offscreen: false,
        depth: 2,
        bbox: { x: 122, y: 332, width: 290, height: 20 },
        patterns: ['Value'],
      },
      {
        ref: '@os4',
        controlType: 'Button',
        name: 'Open',
        automationId: '1',
        enabled: true,
        offscreen: false,
        depth: 1,
        bbox: { x: 380, y: 370, width: 80, height: 28 },
        patterns: ['Invoke'],
      },
    ];
    const dlgBuilt = buildNativeSnapshot(dlgWin, dlgControls, false);
    const editEl = resolveNativeElement(dlgBuilt.snapshot, {
      locator: { role: 'textbox', testId: '1148' },
    });
    const btnEl = resolveNativeElement(dlgBuilt.snapshot, {
      locator: { role: 'button', testId: '1' },
    });
    expect(editEl?.tag).toBe('edit');
    expect(btnEl?.tag).toBe('button');
  });

  it('runs pushme doctor diagnostics programmatically and via CLI --json', async () => {
    const report = await runDoctor({ includeNativeProbe: false });
    expect(report.checks.map((c) => c.id)).toEqual(
      expect.arrayContaining(['node', 'chromium', 'native', 'cargo', 'mobile'])
    );
    const formatted = formatDoctorReport(report);
    expect(formatted).toContain('PushMe Doctor');

    const cliRes = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      execFile(
        process.execPath,
        [path.resolve(import.meta.dirname, '../dist/cli.js'), 'doctor', '--json'],
        { timeout: 15000 },
        (err, stdout, stderr) => {
          resolve({
            code: err && typeof (err as NodeJS.ErrnoException).code === 'number' ? Number((err as NodeJS.ErrnoException).code) : err ? 1 : 0,
            stdout: String(stdout ?? ''),
            stderr: String(stderr ?? ''),
          });
        }
      );
    });
    expect(cliRes.code, cliRes.stderr).toBe(0);
    const parsed = JSON.parse(cliRes.stdout);
    expect(parsed.healthy).toBe(true);
    expect(Array.isArray(parsed.checks)).toBe(true);
  }, 15_000);

  it('drives MacosNativeDriver cleanly over stdio JSON-RPC helper and enforces trust guidance', async () => {
    const mockScriptPath = path.join(tmpDir, 'mock-ax-worker.mjs');
    const mockSource = `
import readline from 'node:readline';
const trusted = process.env.MOCK_TRUSTED !== '0';
let textValue = 'initial';
let checked = false;
let clicks = 0;

process.stdout.write('__PUSHME_AX_READY__\\n');

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  const reply = (ok, result, error) => {
    process.stdout.write('__PUSHME_AX_RES__' + JSON.stringify({ id: req.id, ok, result, error }) + '\\n');
  };
  if (req.op === 'check_trust') {
    reply(true, { trusted });
    return;
  }
  const win = {
    handle: 'axwin-99',
    pid: 9901,
    title: 'Mock macOS Preferences',
    className: 'AXWindow',
    controlType: 'AXWindow',
    bbox: { x: 10, y: 10, width: 480, height: 360 }
  };
  if (req.op === 'list') {
    reply(true, { items: [win] });
    return;
  }
  if (req.op === 'inspect') {
    reply(true, {
      window: win,
      elements: [
        {
          ref: '@os1',
          controlType: 'AXTextField',
          name: 'Server URL',
          automationId: 'axServerUrl',
          value: textValue,
          enabled: true,
          offscreen: false,
          depth: 1,
          bbox: { x: 30, y: 50, width: 240, height: 28 },
          patterns: ['AXValue']
        },
        {
          ref: '@os2',
          controlType: 'AXCheckBox',
          name: 'Auto Connect',
          automationId: 'axAutoConnect',
          enabled: true,
          checked,
          offscreen: false,
          depth: 1,
          bbox: { x: 30, y: 95, width: 150, height: 24 },
          patterns: ['AXPress']
        },
        {
          ref: '@os3',
          controlType: 'AXButton',
          name: 'Apply',
          automationId: 'axApply',
          enabled: true,
          offscreen: false,
          depth: 1,
          bbox: { x: 30, y: 140, width: 100, height: 30 },
          patterns: ['AXPress']
        },
        {
          ref: '@os4',
          controlType: 'AXStaticText',
          name: 'Saved ' + textValue + ' sync=' + checked + ' clicks=' + clicks,
          enabled: true,
          offscreen: false,
          depth: 1,
          bbox: { x: 30, y: 190, width: 320, height: 24 },
          patterns: []
        }
      ]
    });
    return;
  }
  if (req.op === 'act') {
    const p = req.args || {};
    if (p.action === 'set_value') {
      textValue = String(p.value ?? '');
      reply(true, { ok: true, matched: 'Server URL', detail: 'set_value' });
      return;
    }
    if (p.action === 'press') {
      if (p.automationId === 'axAutoConnect') {
        checked = !checked;
        reply(true, { ok: true, matched: 'Auto Connect', detail: 'toggled=' + checked });
        return;
      }
      if (p.automationId === 'axApply') {
        clicks += 1;
        reply(true, { ok: true, matched: 'Apply', detail: 'AXPress' });
        return;
      }
    }
  }
  reply(false, null, 'Unsupported op ' + req.op);
});
`;
    await fs.writeFile(mockScriptPath, mockSource, 'utf8');

    // 1. Untrusted Accessibility check returns explicit guidance error
    const untrustedWorker = new PersistentMacosAxWorker({
      command: process.execPath,
      args: [mockScriptPath],
    });
    process.env.MOCK_TRUSTED = '0';
    const untrustedDriver = new MacosNativeDriver(untrustedWorker);
    await expect(untrustedDriver.connect({ titleIncludes: 'Mock macOS' })).rejects.toThrow(
      /Accessibility access/i
    );
    untrustedWorker.dispose();

    // 2. Trusted Accessibility flow: snapshot -> fill -> check -> click -> inspect -> audit
    process.env.MOCK_TRUSTED = '1';
    const worker = new PersistentMacosAxWorker({
      command: process.execPath,
      args: [mockScriptPath],
    });
    const driver = new MacosNativeDriver(worker);

    try {
      const surface = await driver.connect({ titleIncludes: 'Mock macOS' });
      expect(surface.kind).toBe('native');
      expect(driver.capabilities.cssInspect).toBe(false);
      expect(driver.capabilities.focusFreeActions).toBe(true);

      await driver.act({ action: 'fill', locator: { testId: 'axServerUrl' }, value: 'https://ax.local' });
      await driver.act({ action: 'check', locator: { role: 'checkbox', name: 'Auto Connect' } });
      await driver.act({ action: 'click', ref: '@e3' });

      const snap = await driver.snapshot();
      const textBlob = JSON.stringify(snap);
      expect(textBlob).toContain('Saved https://ax.local sync=true clicks=1');

      const inspectRes = await driver.inspectElement({ locator: { role: 'button', name: 'Apply' } });
      expect(inspectRes.found).toBe(true);
      expect(inspectRes.contrast).toBeUndefined();

      const uxRes = await driver.auditUx();
      expect(uxRes.score).toBe(100);
    } finally {
      await driver.close();
      worker.dispose();
      delete process.env.MOCK_TRUSTED;
    }
  });
});
