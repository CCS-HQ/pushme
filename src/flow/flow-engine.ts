import fs from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';
import { AutoHealer } from '../ai/auto-healer.js';
import { executeGoalStep } from '../ai/explorer.js';
import { formatSemanticSnapshot } from '../probe/snapshot-formatter.js';
import type { SessionManager } from '../session/session-manager.js';
import type {
  ConsoleLogEntry,
  ElementStyleInspection,
  FlowDefinition,
  FlowStep,
  IpcTraceEntry,
  LayoutIssue,
  RecordedStep,
  SemanticLocator,
} from '../types.js';

export function recordedStepsToFlow(
  steps: RecordedStep[],
  options: { name: string; description?: string }
): FlowDefinition {
  const flowSteps: FlowStep[] = steps.map((s) => {
    const step: FlowStep = {
      name: s.targetDescription ? `${s.action} ${s.targetDescription}` : s.action,
      action: s.action,
    };
    if (s.locator) step.locator = s.locator;
    if (s.targetLocator) step.targetLocator = s.targetLocator;
    if (s.offsetX !== undefined) step.offsetX = s.offsetX;
    if (s.offsetY !== undefined) step.offsetY = s.offsetY;
    if (s.value !== undefined) step.value = s.value;
    if (s.text !== undefined) step.text = s.text;
    if (s.key !== undefined) step.key = s.key;
    if (s.modifiers && s.modifiers.length > 0) step.modifiers = s.modifiers;
    if (s.direction !== undefined) step.direction = s.direction;
    if (s.amount !== undefined) step.amount = s.amount;
    if (s.maxScrolls !== undefined) step.maxScrolls = s.maxScrolls;
    return step;
  });

  return {
    name: options.name,
    description: options.description,
    generatedAt: new Date().toISOString(),
    startRoute: steps[0]?.routeBefore,
    steps: flowSteps,
  };
}

export function serializeFlowYaml(flow: FlowDefinition): string {
  return YAML.stringify(flow, { indent: 2 });
}

export function parseFlowYaml(yamlContent: string): FlowDefinition {
  const parsed = YAML.parse(yamlContent) as FlowDefinition;
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.steps)) {
    throw new Error('Invalid flow YAML: expected an object with a "steps" array.');
  }
  return parsed;
}

export async function exportFlowToFile(
  steps: RecordedStep[],
  options: { name: string; description?: string; outputPath?: string }
): Promise<{ flow: FlowDefinition; yaml: string; savedPath?: string }> {
  const flow = recordedStepsToFlow(steps, options);
  const yaml = serializeFlowYaml(flow);
  let savedPath: string | undefined;

  if (options.outputPath) {
    savedPath = path.resolve(options.outputPath);
    await fs.mkdir(path.dirname(savedPath), { recursive: true });
    await fs.writeFile(savedPath, yaml, 'utf8');
  }

  return { flow, yaml, savedPath };
}

function interpolateString(str: string | undefined, vars: Record<string, string>): string | undefined {
  if (str === undefined) return undefined;
  return str.replace(/\$\{([A-Za-z0-9_]+)\}/g, (full, key: string) => {
    if (key in vars) return vars[key];
    if (typeof process.env[key] === 'string') return process.env[key]!;
    return full;
  });
}

function interpolateLocator(
  loc: SemanticLocator | undefined,
  vars: Record<string, string>
): SemanticLocator | undefined {
  if (!loc) return undefined;
  return {
    ...loc,
    name: interpolateString(loc.name, vars),
    testId: interpolateString(loc.testId, vars),
    css: interpolateString(loc.css, vars),
  };
}

function resolveInspectionStyleField(info: ElementStyleInspection, key: string): string | undefined {
  const sections: Record<string, unknown> = {
    boxModel: info.boxModel,
    layout: info.layout,
    typography: info.typography,
    visual: info.visual,
    contrast: info.contrast,
    hitTarget: info.hitTarget,
    bbox: info.bbox,
  };
  if (key.includes('.')) {
    const [sec, prop] = key.split('.', 2);
    const obj = sections[sec] as Record<string, unknown> | undefined;
    if (obj && obj[prop] !== undefined) return String(obj[prop]);
  }
  for (const obj of Object.values(sections)) {
    if (obj && typeof obj === 'object' && key in (obj as Record<string, unknown>)) {
      const v = (obj as Record<string, unknown>)[key];
      if (v !== undefined) return String(v);
    }
  }
  return undefined;
}

function matchesStyleExpectation(actual: string, expected: string): boolean {
  if (expected.startsWith('/') && expected.lastIndexOf('/') > 0) {
    const last = expected.lastIndexOf('/');
    const pattern = expected.slice(1, last);
    const flags = expected.slice(last + 1);
    return new RegExp(pattern, flags).test(actual);
  }
  return actual.trim().toLowerCase() === expected.trim().toLowerCase();
}

export interface ReplayStepOutcome {
  stepIndex: number;
  name: string;
  action: FlowStep['action'];
  ok: boolean;
  durationMs: number;
  detail?: string;
  error?: string;
  healed?: boolean;
  healReason?: string;
  healedLocator?: SemanticLocator;
  diffText?: string;
  ipcTraces?: IpcTraceEntry[];
  consoleErrors?: ConsoleLogEntry[];
  layoutIssues?: LayoutIssue[];
  snapshotText?: string;
}

export interface ReplayReport {
  flowName: string;
  description?: string;
  startedAt: string;
  passed: boolean;
  completedSteps: number;
  totalSteps: number;
  healedStepsCount: number;
  healedYamlPath?: string;
  lockedYamlPath?: string;
  durationMs: number;
  outcomes: ReplayStepOutcome[];
  failedAtStep?: number;
  failureSnapshotText?: string;
}

export async function replayFlow(
  session: SessionManager,
  flow: FlowDefinition,
  options: {
    stopOnFailure?: boolean;
    variables?: Record<string, string>;
    captureStepSnapshots?: boolean;
    sourceFilePath?: string;
    healedOutputPath?: string;
    healer?: AutoHealer;
  } = {}
): Promise<ReplayReport> {
  const stopOnFailure = options.stopOnFailure ?? true;
  const captureStepSnapshots = options.captureStepSnapshots ?? false;
  const healer = options.healer ?? new AutoHealer();

  const vars: Record<string, string> = {
    ...(flow.variables ?? {}),
    ...(options.variables ?? {}),
  };

  const startedAt = new Date().toISOString();
  const startAll = Date.now();
  const outcomes: ReplayStepOutcome[] = [];
  let failedAtStep: number | undefined;
  let failureSnapshotText: string | undefined;

  const flowIpcSeen: IpcTraceEntry[] = [];
  const flowErrorsSeen: ConsoleLogEntry[] = [];

  const updatedSteps: FlowStep[] = flow.steps.map((s) => ({ ...s }));
  let anyHealed = false;
  let anyGoalExpanded = false;

  // Pause session recording during replay so replay doesn't pollute user session history
  session.setRecording(false);
  try {
    for (let i = 0; i < flow.steps.length; i++) {
      const rawStep = flow.steps[i];
      const step: FlowStep = {
        ...rawStep,
        name: interpolateString(rawStep.name, vars),
        value: interpolateString(rawStep.value, vars),
        text: interpolateString(rawStep.text, vars),
        goal: interpolateString(rawStep.goal, vars),
        expected: interpolateString(rawStep.expected, vars),
        command: interpolateString(rawStep.command, vars),
        titleIncludes: interpolateString(rawStep.titleIncludes, vars),
        urlIncludes: interpolateString(rawStep.urlIncludes, vars),
        handle: interpolateString(rawStep.handle, vars),
        className: interpolateString(rawStep.className, vars),
        locator: interpolateLocator(rawStep.locator, vars),
        targetLocator: interpolateLocator(rawStep.targetLocator, vars),
      };

      const stepStart = Date.now();
      const label = step.name || `${step.action} #${i + 1}`;
      const outcomeCountBefore = outcomes.length;

      session.emitLiveFlowStep({
        flowName: flow.name,
        stepIndex: i + 1,
        totalSteps: flow.steps.length,
        action: step.action,
        name: label,
        status: 'running',
      });

      try {
        if (step.action !== 'switch_surface' && step.surface && step.surface !== session.status.activeSurfaceKind) {
          await session.switchSurface({
            surface: step.surface,
            titleIncludes: step.titleIncludes,
            urlIncludes: step.urlIncludes,
            handle: step.handle,
            pid: step.pid,
            className: step.className,
          });
        }

        if (step.action === 'switch_surface') {
          const switched = await session.switchSurface({
            surface: step.surface ?? 'web',
            titleIncludes: step.titleIncludes,
            urlIncludes: step.urlIncludes,
            handle: step.handle,
            pid: step.pid,
            className: step.className,
          });
          outcomes.push({
            stepIndex: i + 1,
            name: label,
            action: step.action,
            ok: true,
            durationMs: Date.now() - stepStart,
            detail: `surface=${switched.surface.kind} title="${switched.surface.title}"`,
            snapshotText: captureStepSnapshots ? switched.snapshotText : undefined,
          });
        } else if (step.action === 'mock_ipc') {
          const rule = step.mock ?? {
            command: step.command ?? '',
            response: step.expected ?? step.value,
          };
          if (!rule.command) throw new Error('mock_ipc requires mock.command or command.');
          const res = await session.mockIpc(rule);
          outcomes.push({
            stepIndex: i + 1,
            name: label,
            action: step.action,
            ok: true,
            durationMs: Date.now() - stepStart,
            detail: `mocked "${rule.command}" (active=${res.activeCount})`,
          });
        } else if (step.action === 'clear_ipc_mocks') {
          const res = await session.clearIpcMocks(step.command);
          outcomes.push({
            stepIndex: i + 1,
            name: label,
            action: step.action,
            ok: true,
            durationMs: Date.now() - stepStart,
            detail: `cleared mocks (remaining=${res.activeCount})`,
          });
        } else if (step.action === 'goal') {
          const goalText = step.goal ?? step.expected ?? step.value ?? step.name ?? '';
          if (!goalText) throw new Error('goal step requires "goal" text.');
          const goalRes = await executeGoalStep(session, goalText);
          if (!goalRes.ok) {
            throw new Error(goalRes.summary);
          }
          anyGoalExpanded = true;
          // Replace abstract goal step with concrete locked steps in updatedSteps
          const concreteSteps: FlowStep[] = goalRes.executedSteps.map((gs) => ({
            name: gs.targetDescription ? `${gs.action} ${gs.targetDescription}` : gs.action,
            action: gs.action,
            ...(gs.locator ? { locator: gs.locator } : {}),
            ...(gs.value !== undefined ? { value: gs.value } : {}),
            ...(gs.key !== undefined ? { key: gs.key } : {}),
            ...(gs.modifiers ? { modifiers: gs.modifiers } : {}),
          }));
          if (concreteSteps.length > 0) {
            updatedSteps.splice(i, 1, ...concreteSteps);
          }
          outcomes.push({
            stepIndex: i + 1,
            name: label,
            action: step.action,
            ok: true,
            durationMs: Date.now() - stepStart,
            detail: goalRes.summary,
          });
        } else if (step.action === 'wait') {
          const waitRes = await session.waitFor({
            type: step.command
              ? 'ipc_call'
              : step.expected
              ? 'text_appear'
              : step.locator
              ? 'element_visible'
              : 'route_change',
            text: step.expected,
            command: step.command,
            locator: step.locator,
            timeoutMs: step.timeoutMs ?? 8000,
          });
          if (!waitRes.satisfied) {
            throw new Error(`Wait condition timed out after ${waitRes.elapsedMs}ms`);
          }
          outcomes.push({
            stepIndex: i + 1,
            name: label,
            action: step.action,
            ok: true,
            durationMs: Date.now() - stepStart,
            detail: `satisfied in ${waitRes.elapsedMs}ms`,
            snapshotText: captureStepSnapshots ? waitRes.snapshotText : undefined,
          });
        } else if (step.action === 'assert_text' || step.action === 'assert_no_text') {
          const expected = step.expected ?? step.value ?? '';
          let matched: boolean;
          let snapText: string | undefined;
          if (captureStepSnapshots) {
            const snap = await session.captureSnapshot({ includeLayoutAudit: false });
            matched = snap.formatted.toLowerCase().includes(expected.toLowerCase());
            snapText = snap.formatted;
          } else {
            matched = await session.fastCheckText(expected);
          }
          if (step.action === 'assert_text' && !matched) {
            throw new Error(`Expected text "${expected}" was not found in UI.`);
          }
          if (step.action === 'assert_no_text' && matched) {
            throw new Error(`Forbidden text "${expected}" was still present in UI.`);
          }
          outcomes.push({
            stepIndex: i + 1,
            name: label,
            action: step.action,
            ok: true,
            durationMs: Date.now() - stepStart,
            detail:
              step.action === 'assert_text'
                ? `found "${expected}"`
                : `confirmed absent "${expected}"`,
            snapshotText: snapText,
          });
        } else if (step.action === 'assert_route') {
          const expected = step.expected ?? step.value ?? '';
          let route: string;
          let snapText: string | undefined;
          if (captureStepSnapshots) {
            const snap = await session.captureSnapshot({ includeLayoutAudit: false });
            route = snap.raw.route;
            snapText = snap.formatted;
          } else {
            route = await session.getRoute();
          }
          if (!route.includes(expected)) {
            throw new Error(`Expected route to include "${expected}", got "${route}".`);
          }
          outcomes.push({
            stepIndex: i + 1,
            name: label,
            action: step.action,
            ok: true,
            durationMs: Date.now() - stepStart,
            detail: `route=${route}`,
            snapshotText: snapText,
          });
        } else if (step.action === 'assert_element') {
          let res = await session.queryElements({
            role: step.locator?.role,
            text: step.locator?.name,
            testId: step.locator?.testId,
            css: step.locator?.css,
          });

          let healed = false;
          let healReason: string | undefined;
          let healedLocator: SemanticLocator | undefined;

          // Proactive auto-heal if element not found directly
          if (res.total === 0) {
            const snap = await session.captureSnapshot({ includeLayoutAudit: false });
            const heal = await healer.attemptHeal(session, step, snap.formatted, snap.raw);
            if (heal.healed && heal.healedLocator) {
              res = await session.queryElements({
                role: heal.healedLocator.role,
                text: heal.healedLocator.name,
                testId: heal.healedLocator.testId,
                css: heal.healedLocator.css,
              });
              if (res.total > 0) {
                healed = true;
                healReason = heal.reason;
                healedLocator = heal.healedLocator;
                anyHealed = true;
                updatedSteps[i] = { ...updatedSteps[i], locator: heal.healedLocator };
              }
            }
          }

          if (res.total === 0) {
            throw new Error(`Expected element not found: ${JSON.stringify(step.locator)}`);
          }

          const target = res.matches[step.locator?.index ?? 0] ?? res.matches[0];
          if (step.expectedState) {
            const st = step.expectedState;
            if (st.disabled !== undefined && Boolean(target.states.disabled) !== st.disabled) {
              throw new Error(`Expected disabled=${st.disabled}, got ${Boolean(target.states.disabled)}`);
            }
            if (st.checked !== undefined && target.states.checked !== st.checked) {
              throw new Error(`Expected checked=${st.checked}, got ${String(target.states.checked)}`);
            }
            if (st.pressed !== undefined && target.states.pressed !== st.pressed) {
              throw new Error(`Expected pressed=${st.pressed}, got ${String(target.states.pressed)}`);
            }
            if (st.selected !== undefined && target.states.selected !== st.selected) {
              throw new Error(`Expected selected=${st.selected}, got ${String(target.states.selected)}`);
            }
            if (st.expanded !== undefined && target.states.expanded !== st.expanded) {
              throw new Error(`Expected expanded=${st.expanded}, got ${String(target.states.expanded)}`);
            }
            if (st.current !== undefined && target.states.current !== st.current) {
              throw new Error(`Expected current="${st.current}", got "${target.states.current ?? ''}"`);
            }
            if (st.value !== undefined && (target.value ?? '') !== st.value) {
              throw new Error(`Expected value="${st.value}", got "${target.value ?? ''}"`);
            }
          }
          outcomes.push({
            stepIndex: i + 1,
            name: label,
            action: step.action,
            ok: true,
            durationMs: Date.now() - stepStart,
            healed,
            healReason,
            healedLocator,
            detail: `${healed ? `[AUTO-HEALED: ${healReason}] ` : ''}matched ${target.ref} ${target.role} "${target.name}"`,
          });
        } else if (step.action === 'assert_ipc') {
          const cmd = step.command ?? step.expected ?? step.value ?? '';
          if (!cmd) throw new Error('assert_ipc requires "command" (or "expected").');
          const diag = await session.getDiagnostics({ includeLogs: false, limit: 100 });
          const allIpc = [...flowIpcSeen, ...diag.ipcTraces];
          const matched = allIpc.find((t) => t.cmd === cmd && t.status === 'ok');
          if (!matched) {
            const errored = allIpc.find((t) => t.cmd === cmd && t.status === 'error');
            if (errored) {
              throw new Error(`IPC "${cmd}" failed with error: ${errored.error ?? 'unknown'}`);
            }
            throw new Error(`Expected successful Tauri IPC command "${cmd}" was not observed.`);
          }
          outcomes.push({
            stepIndex: i + 1,
            name: label,
            action: step.action,
            ok: true,
            durationMs: Date.now() - stepStart,
            detail: `ipc ${cmd} [ok ${matched.durationMs ?? 0}ms]`,
          });
        } else if (step.action === 'assert_no_errors') {
          const ipcErrs = flowIpcSeen.filter((t) => t.status === 'error' && !t.mocked);
          if (flowErrorsSeen.length > 0 || ipcErrs.length > 0) {
            const parts: string[] = [];
            if (flowErrorsSeen.length > 0) {
              parts.push(
                `${flowErrorsSeen.length} console error(s): ${flowErrorsSeen
                  .slice(0, 3)
                  .map((e) => e.text)
                  .join('; ')}`
              );
            }
            if (ipcErrs.length > 0) {
              parts.push(
                `${ipcErrs.length} IPC error(s): ${ipcErrs
                  .slice(0, 3)
                  .map((e) => `${e.cmd}(${e.error ?? 'error'})`)
                  .join('; ')}`
              );
            }
            throw new Error(`Errors detected during flow: ${parts.join(' | ')}`);
          }
          outcomes.push({
            stepIndex: i + 1,
            name: label,
            action: step.action,
            ok: true,
            durationMs: Date.now() - stepStart,
            detail: '0 console errors, 0 unmocked IPC errors',
          });
        } else if (step.action === 'assert_no_layout_issues') {
          const snap = await session.captureSnapshot({ includeLayoutAudit: true });
          if (snap.raw.layoutIssues.length > 0) {
            const summary = snap.raw.layoutIssues
              .slice(0, 5)
              .map((iss) => `[${iss.type}] ${iss.target}: ${iss.detail}`)
              .join('; ');
            throw new Error(`Found ${snap.raw.layoutIssues.length} layout issue(s): ${summary}`);
          }
          outcomes.push({
            stepIndex: i + 1,
            name: label,
            action: step.action,
            ok: true,
            durationMs: Date.now() - stepStart,
            detail: '0 geometric layout issues',
            snapshotText: captureStepSnapshots ? snap.formatted : undefined,
          });
        } else if (step.action === 'set_viewport') {
          const vp = await session.setViewport(step.viewport ?? {});
          outcomes.push({
            stepIndex: i + 1,
            name: label,
            action: step.action,
            ok: true,
            durationMs: Date.now() - stepStart,
            detail: `viewport=${vp.width}x${vp.height} @${vp.deviceScaleFactor}x${
              vp.colorScheme ? ` scheme=${vp.colorScheme}` : ''
            }`,
          });
        } else if (step.action === 'assert_style') {
          if (!step.locator) throw new Error('assert_style requires "locator".');
          if (!step.expectedStyle || Object.keys(step.expectedStyle).length === 0) {
            throw new Error('assert_style requires "expectedStyle" map.');
          }
          const info = await session.inspectElement({ locator: step.locator });
          if (!info.found) {
            throw new Error(`Element not found for assert_style: ${JSON.stringify(step.locator)}`);
          }
          const mismatches: string[] = [];
          for (const [k, exp] of Object.entries(step.expectedStyle)) {
            const actual = resolveInspectionStyleField(info, k);
            if (actual === undefined || !matchesStyleExpectation(actual, String(exp))) {
              mismatches.push(`${k}: expected "${exp}", got "${actual ?? 'undefined'}"`);
            }
          }
          if (mismatches.length > 0) {
            throw new Error(`Style assertion failed: ${mismatches.join('; ')}`);
          }
          outcomes.push({
            stepIndex: i + 1,
            name: label,
            action: step.action,
            ok: true,
            durationMs: Date.now() - stepStart,
            detail: `verified ${Object.keys(step.expectedStyle).length} style property(s)`,
          });
        } else if (step.action === 'assert_contrast') {
          if (step.locator) {
            const info = await session.inspectElement({ locator: step.locator });
            if (!info.found) {
              throw new Error(`Element not found for assert_contrast: ${JSON.stringify(step.locator)}`);
            }
            if (!info.contrast) {
              throw new Error('Contrast could not be computed (e.g. background image present).');
            }
            const level = step.contrastLevel ?? 'AA';
            const passed =
              step.minContrast !== undefined
                ? info.contrast.ratio >= step.minContrast
                : level === 'AAA'
                ? info.contrast.aaa
                : info.contrast.aa;
            if (!passed) {
              throw new Error(
                `Contrast ${info.contrast.ratio}:1 failed requirement (${
                  step.minContrast !== undefined ? `>=${step.minContrast}:1` : `WCAG ${level}`
                }) [fg=${info.contrast.foreground}, bg=${info.contrast.background}]`
              );
            }
            outcomes.push({
              stepIndex: i + 1,
              name: label,
              action: step.action,
              ok: true,
              durationMs: Date.now() - stepStart,
              detail: `contrast=${info.contrast.ratio}:1 (PASS)`,
            });
          } else {
            const ux = await session.auditUx();
            if (ux.summary.lowContrastCount > 0) {
              const first = ux.issues.find((iss) => iss.type === 'low_contrast');
              throw new Error(
                `Found ${ux.summary.lowContrastCount} low-contrast element(s): ${
                  first ? `${first.target} (${first.detail})` : ''
                }`
              );
            }
            outcomes.push({
              stepIndex: i + 1,
              name: label,
              action: step.action,
              ok: true,
              durationMs: Date.now() - stepStart,
              detail: '0 WCAG contrast failures',
            });
          }
        } else if (step.action === 'assert_ux') {
          const ux = await session.auditUx();
          const relevant = step.failOnTypes?.length
            ? ux.issues.filter((iss) => step.failOnTypes!.includes(iss.type))
            : ux.issues;
          const maxIssues = step.maxUxIssues ?? 0;
          if (relevant.length > maxIssues) {
            const sample = relevant
              .slice(0, 4)
              .map((iss) => `[${iss.type}] ${iss.target}: ${iss.detail}`)
              .join('; ');
            throw new Error(
              `UX audit found ${relevant.length} issue(s) (budget <= ${maxIssues}, score=${ux.score}): ${sample}`
            );
          }
          outcomes.push({
            stepIndex: i + 1,
            name: label,
            action: step.action,
            ok: true,
            durationMs: Date.now() - stepStart,
            detail: `score=${ux.score}/100, issues=${relevant.length}`,
          });
        } else {
          // Standard UI action with proactive auto-healing on target lookup failure
          let actRes = await session.act({
            action: step.action,
            locator: step.locator,
            targetLocator: step.targetLocator,
            offsetX: step.offsetX,
            offsetY: step.offsetY,
            value: step.value,
            text: step.text,
            key: step.key,
            modifiers: step.modifiers,
            direction: step.direction,
            amount: step.amount,
            maxScrolls: step.maxScrolls,
            settleMs: step.settleMs,
          });

          let healed = false;
          let healReason: string | undefined;
          let healedLocator: SemanticLocator | undefined;

          if (!actRes.ok && actRes.error?.includes('Target element not found')) {
            const snap = await session.captureSnapshot({ includeLayoutAudit: false });
            const heal = await healer.attemptHeal(session, step, snap.formatted, snap.raw);
            if (heal.healed && (heal.healedRef || heal.healedLocator)) {
              if (heal.preActions) {
                for (const pre of heal.preActions) {
                  await session.act(pre).catch(() => null);
                }
              }
              actRes = await session.act({
                action: step.action,
                ref: heal.healedRef,
                locator: heal.healedLocator ?? step.locator,
                targetLocator: step.targetLocator,
                offsetX: step.offsetX,
                offsetY: step.offsetY,
                value: step.value,
                text: step.text,
                key: step.key,
                modifiers: step.modifiers,
                direction: step.direction,
                amount: step.amount,
                maxScrolls: step.maxScrolls,
                settleMs: step.settleMs,
              });
              if (actRes.ok) {
                healed = true;
                healReason = heal.reason;
                healedLocator = heal.healedLocator;
                anyHealed = true;
                if (heal.healedLocator) {
                  updatedSteps[i] = { ...updatedSteps[i], locator: heal.healedLocator };
                }
              }
            }
          }

          flowIpcSeen.push(...actRes.newIpc);
          flowErrorsSeen.push(...actRes.newErrors);
          if (!actRes.ok) {
            throw new Error(actRes.error || 'Action failed');
          }

          const stepSnapText = captureStepSnapshots
            ? formatSemanticSnapshot(actRes.snapshot, { includeLayoutAudit: false })
            : undefined;
          outcomes.push({
            stepIndex: i + 1,
            name: label,
            action: step.action,
            ok: true,
            durationMs: Date.now() - stepStart,
            healed,
            healReason,
            healedLocator,
            detail: `${healed ? `[AUTO-HEALED: ${healReason}] ` : ''}${actRes.diffText.split('\n')[0]}`,
            diffText: actRes.diffText,
            ipcTraces: actRes.newIpc,
            consoleErrors: actRes.newErrors,
            layoutIssues: actRes.snapshot.layoutIssues,
            snapshotText: stepSnapText,
          });
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const failSnap = await session.captureSnapshot({ includeLayoutAudit: true }).catch(() => null);
        failureSnapshotText = failSnap?.formatted;
        outcomes.push({
          stepIndex: i + 1,
          name: label,
          action: step.action,
          ok: false,
          durationMs: Date.now() - stepStart,
          error: message,
          layoutIssues: failSnap?.raw.layoutIssues,
          snapshotText: failSnap?.formatted,
        });
        failedAtStep = i + 1;
        if (stopOnFailure) break;
      } finally {
        const latestOutcome = outcomes.length > outcomeCountBefore ? outcomes[outcomes.length - 1] : undefined;
        if (latestOutcome) {
          session.emitLiveFlowStep({
            flowName: flow.name,
            stepIndex: i + 1,
            totalSteps: flow.steps.length,
            action: step.action,
            name: label,
            status: !latestOutcome.ok ? 'failed' : latestOutcome.healed ? 'healed' : 'ok',
            durationMs: latestOutcome.durationMs,
            error: latestOutcome.error,
          });
        }
      }
    }
  } finally {
    session.setRecording(true);
  }

  let healedYamlPath: string | undefined;
  let lockedYamlPath: string | undefined;

  if (anyHealed) {
    const targetOut =
      options.healedOutputPath ??
      (options.sourceFilePath
        ? options.sourceFilePath.replace(/\.(ya?ml)$/i, '.healed.$1')
        : undefined);
    if (targetOut) {
      const absOut = path.resolve(targetOut);
      await fs.mkdir(path.dirname(absOut), { recursive: true });
      await fs.writeFile(
        absOut,
        serializeFlowYaml({ ...flow, generatedAt: new Date().toISOString(), steps: updatedSteps }),
        'utf8'
      );
      healedYamlPath = absOut;
    }
  }

  if (anyGoalExpanded && options.sourceFilePath) {
    const lockOut = options.sourceFilePath.replace(/\.(ya?ml)$/i, '.lock.$1');
    const absLock = path.resolve(lockOut);
    await fs.mkdir(path.dirname(absLock), { recursive: true });
    await fs.writeFile(
      absLock,
      serializeFlowYaml({ ...flow, generatedAt: new Date().toISOString(), steps: updatedSteps }),
      'utf8'
    );
    lockedYamlPath = absLock;
  }

  return {
    flowName: flow.name,
    description: flow.description,
    startedAt,
    passed: failedAtStep === undefined,
    completedSteps: outcomes.filter((o) => o.ok).length,
    totalSteps: flow.steps.length,
    healedStepsCount: outcomes.filter((o) => o.healed).length,
    healedYamlPath,
    lockedYamlPath,
    durationMs: Date.now() - startAll,
    outcomes,
    failedAtStep,
    failureSnapshotText,
  };
}
