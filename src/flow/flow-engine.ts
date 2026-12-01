import fs from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';
import { AutoHealer } from '../ai/auto-healer.js';
import { executeGoalStep } from '../ai/explorer.js';
import type { SessionManager } from '../session/session-manager.js';
import type {
  ConsoleLogEntry,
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
        locator: interpolateLocator(rawStep.locator, vars),
        targetLocator: interpolateLocator(rawStep.targetLocator, vars),
      };

      const stepStart = Date.now();
      const label = step.name || `${step.action} #${i + 1}`;

      try {
        if (step.action === 'mock_ipc') {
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
          const snap = await session.captureSnapshot({ includeLayoutAudit: false });
          const expected = step.expected ?? step.value ?? '';
          const matched = snap.formatted.toLowerCase().includes(expected.toLowerCase());
          if (step.action === 'assert_text' && !matched) {
            throw new Error(`Expected text "${expected}" was not found in semantic UI snapshot.`);
          }
          if (step.action === 'assert_no_text' && matched) {
            throw new Error(`Forbidden text "${expected}" was still present in semantic UI snapshot.`);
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
            snapshotText: captureStepSnapshots ? snap.formatted : undefined,
          });
        } else if (step.action === 'assert_route') {
          const snap = await session.captureSnapshot({ includeLayoutAudit: false });
          const expected = step.expected ?? step.value ?? '';
          if (!snap.raw.route.includes(expected)) {
            throw new Error(`Expected route to include "${expected}", got "${snap.raw.route}".`);
          }
          outcomes.push({
            stepIndex: i + 1,
            name: label,
            action: step.action,
            ok: true,
            durationMs: Date.now() - stepStart,
            detail: `route=${snap.raw.route}`,
            snapshotText: captureStepSnapshots ? snap.formatted : undefined,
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

          let stepSnapText: string | undefined;
          if (captureStepSnapshots) {
            const snap = await session.captureSnapshot({ includeLayoutAudit: true });
            stepSnapText = snap.formatted;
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
