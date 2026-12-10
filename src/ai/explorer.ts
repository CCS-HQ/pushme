import YAML from 'yaml';
import { formatAppMapMarkdown } from '../analyzer/index.js';
import { formatSemanticSnapshot } from '../probe/snapshot-formatter.js';
import type { SessionManager } from '../session/session-manager.js';
import type {
  ActionRequest,
  ExplorationReport,
  ExplorationTransition,
  FlowDefinition,
  FlowStep,
  RecordedStep,
  SemanticElement,
} from '../types.js';
import { createAutoLlmClient, type LlmClient } from './llm-client.js';

const DESTRUCTIVE_RE =
  /删除|清除|重置|卸载|退出|关闭窗口|注销|销毁|清空|格式化|delete|remove|reset|uninstall|quit|exit|logout|sign out|close window|destroy|wipe/i;

function isSafeNavCandidate(el: SemanticElement, allowDestructive: boolean): boolean {
  if (el.states.disabled) return false;
  if (!el.name || el.name.trim().length === 0) return false;
  if (!allowDestructive && DESTRUCTIVE_RE.test(el.name)) return false;
  if (el.role === 'button' || el.role === 'link' || el.role === 'tab' || el.role === 'menuitem') {
    // Skip tiny external URL buttons or drag handles
    if (/^https?:\/\//i.test(el.name)) return false;
    if (/拖拽排序|drag/i.test(el.name)) return false;
    return true;
  }
  return false;
}

function extractHeadings(snapshotText: string): string[] {
  const headings: string[] = [];
  for (const line of snapshotText.split('\n')) {
    const m = line.match(/^\s*h[1-6]\s+"([^"]+)"/);
    if (m) headings.push(m[1]);
  }
  return headings;
}

export async function exploreApp(
  session: SessionManager,
  options: {
    projectRoot?: string;
    maxViews?: number;
    settleMs?: number;
    allowDestructive?: boolean;
  } = {}
): Promise<ExplorationReport> {
  const startAll = Date.now();
  const maxViews = options.maxViews ?? 15;
  const settleMs = options.settleMs ?? 700;
  const allowDestructive = options.allowDestructive ?? false;

  if (options.projectRoot && !session.loadedAppMap) {
    await session.analyzeAndLoadContext(options.projectRoot);
  }

  const landingSnap = await session.captureSnapshot({ includeLayoutAudit: true });
  const initialDiag = await session.getDiagnostics({ includeLogs: false, limit: 150 });
  let currentSnap = landingSnap.raw;

  const discoveredViews: ExplorationReport['discoveredViews'] = [
    {
      name: 'Landing View',
      route: landingSnap.raw.route,
      interactiveCount: landingSnap.raw.stats.totalInteractive,
      keyHeadings: extractHeadings(landingSnap.formatted),
      ipcCommands: [...new Set(initialDiag.ipcTraces.map((t) => t.cmd))],
      layoutIssueCount: landingSnap.raw.layoutIssues.length,
    },
  ];

  const transitions: ExplorationTransition[] = [];
  const smokeSteps: FlowStep[] = [];

  // Prioritize navigation/sidebar/tab controls from the landing snapshot tree
  const navNames = new Set<string>();
  const collectNav = (nodes: typeof landingSnap.raw.tree, inNav: boolean) => {
    for (const n of nodes) {
      const nextInNav =
        inNav || n.role === 'navigation' || n.role === 'tablist' || n.role === 'menubar';
      if (nextInNav && n.kind === 'interactive' && n.name) {
        navNames.add(n.name);
      }
      if (n.children) collectNav(n.children, nextInNav);
    }
  };
  collectNav(landingSnap.raw.tree, false);

  const candidates = landingSnap.raw.elements
    .filter((el) => isSafeNavCandidate(el, allowDestructive))
    .sort((a, b) => {
      const aNav = navNames.has(a.name) ? 0 : 1;
      const bNav = navNames.has(b.name) ? 0 : 1;
      if (aNav !== bNav) return aNav - bNav;
      return a.bbox.y - b.bbox.y;
    });

  const visitedNames = new Set<string>();
  let currentViewName = 'Landing View';

  session.setRecording(false);
  try {
    for (const cand of candidates) {
      if (discoveredViews.length >= maxViews) break;
      if (visitedNames.has(cand.name)) continue;
      // Only explore nav items first unless fewer than maxViews
      if (navNames.size > 0 && !navNames.has(cand.name) && discoveredViews.length >= Math.min(maxViews, navNames.size)) {
        continue;
      }

      visitedNames.add(cand.name);

      // Check in-memory snapshot first to avoid extra queryElements round-trip
      const stillPresent = currentSnap.elements.some(
        (el) =>
          (cand.testId && el.testId === cand.testId) ||
          (el.role === cand.role && el.name === cand.name)
      );
      if (!stillPresent) continue;

      session.emitLiveCursor({
        role: 'explorer',
        ref: cand.ref,
        bbox: cand.bbox,
        label: `explore "${cand.name}"`,
        status: 'moving',
      });

      const actRes = await session.act({
        action: 'click',
        locator: cand.locator,
        settleMs,
        quietMs: 50,
        includeLayoutAudit: true,
      });

      if (!actRes.ok) {
        session.emitLiveCursor({
          role: 'explorer',
          ref: cand.ref,
          bbox: cand.bbox,
          label: `skip "${cand.name}"`,
          detail: actRes.error,
          status: 'error',
        });
        continue;
      }

      session.emitLiveCursor({
        role: 'explorer',
        ref: cand.ref,
        bbox: cand.bbox,
        label: `visited "${cand.name}"`,
        status: 'ok',
      });

      const newIpc = actRes.newIpc;
      currentSnap = actRes.snapshot;
      const formattedSnap = formatSemanticSnapshot(currentSnap, { includeLayoutAudit: true });
      const headings = extractHeadings(formattedSnap);
      const viewLabel = cand.name;

      transitions.push({
        fromView: currentViewName,
        action: `click ${cand.role} "${cand.name}"`,
        toView: viewLabel,
        newIpcCommands: [...new Set(newIpc.map((t) => t.cmd))],
        openedDialogs: actRes.diff.newDialogs,
        errors: [
          ...newIpc.filter((t) => t.status === 'error').map((t) => `IPC ${t.cmd}: ${t.error}`),
          ...actRes.newErrors.map((e) => e.text),
        ],
      });

      discoveredViews.push({
        name: viewLabel,
        route: currentSnap.route,
        interactiveCount: currentSnap.stats.totalInteractive,
        keyHeadings: headings,
        ipcCommands: [...new Set(newIpc.map((t) => t.cmd))],
        layoutIssueCount: currentSnap.layoutIssues.length,
      });

      smokeSteps.push({
        name: `Navigate to ${cand.name}`,
        action: 'click',
        locator: cand.locator,
        settleMs: 500,
      });
      if (headings[0]) {
        smokeSteps.push({
          name: `Verify heading "${headings[0]}" visible`,
          action: 'assert_text',
          expected: headings[0],
        });
      }

      // If clicking opened a modal dialog, close it cleanly so exploration continues safely
      if (currentSnap.activeTopLayer) {
        const escRes = await session
          .act({ action: 'press_key', key: 'Escape', settleMs: 250, quietMs: 40 })
          .catch(() => null);
        if (escRes) {
          currentSnap = escRes.snapshot;
        }
        if (currentSnap.activeTopLayer) {
          for (const cancelLabel of ['取消', 'Cancel', 'Close']) {
            const cancelRes = await session
              .act({ action: 'click', locator: { role: 'button', name: cancelLabel }, settleMs: 250, quietMs: 40 })
              .catch(() => null);
            if (cancelRes?.ok) {
              currentSnap = cancelRes.snapshot;
              if (!currentSnap.activeTopLayer) break;
            }
          }
        }
      }

      currentViewName = viewLabel;
    }
  } finally {
    session.setRecording(true);
  }

  smokeSteps.push({
    name: 'Verify zero console and IPC errors',
    action: 'assert_no_errors',
  });

  const smokeFlow: FlowDefinition = {
    name: 'auto-explored-smoke',
    description: 'Autonomously generated smoke workflow by PushMe Explorer',
    generatedAt: new Date().toISOString(),
    steps: smokeSteps,
  };

  return {
    projectRoot: options.projectRoot,
    exploredAt: new Date().toISOString(),
    durationMs: Date.now() - startAll,
    discoveredViews,
    transitions,
    generatedSmokeYaml: YAML.stringify(smokeFlow, { indent: 2 }),
  };
}

export const exploreTauriApp = exploreApp;

function parseOfflineGoalAction(
  goalText: string,
  elements: SemanticElement[],
  appMapAliases?: Record<string, string[]>
): ActionRequest | null {
  const quoted = [...goalText.matchAll(/["'「『]([^"'」』]+)["'」』]/g)].map((m) => m[1]);
  const isFill = /输入|填写|填入|键入|enter|fill|type/i.test(goalText);
  const isSelect = /选择|选定|select/i.test(goalText);
  const isPress = /按下|回车|press/i.test(goalText);

  if (isPress && /enter|回车/i.test(goalText)) {
    return { action: 'press_key', key: 'Enter' };
  }
  if (isPress && /esc|escape|关闭/i.test(goalText)) {
    return { action: 'press_key', key: 'Escape' };
  }

  // Try matching quoted phrase or goal substrings against visible elements (plus i18n aliases)
  const candidates: Array<{ el: SemanticElement; score: number }> = [];
  const lowerGoal = goalText.toLowerCase();

  for (const el of elements) {
    if (el.states.disabled) continue;
    const labels = [el.name, el.placeholder].filter((s): s is string => Boolean(s && s.trim().length > 0));
    if (labels.length === 0) continue;

    let score = 0;
    for (const lbl of labels) {
      const lblLower = lbl.toLowerCase();
      if (quoted.some((q) => q.toLowerCase() === lblLower)) score = Math.max(score, 1.0);
      else if (lowerGoal.includes(lblLower) && lblLower.length >= 2) score = Math.max(score, 0.85);
      else if (appMapAliases?.[lblLower]?.some((alias) => lowerGoal.includes(alias.toLowerCase()))) {
        score = Math.max(score, 0.8);
      }
    }

    if (isFill && (el.role === 'textbox' || el.role === 'searchbox')) score += 0.1;
    if (isSelect && el.role === 'combobox') score += 0.1;

    if (score >= 0.75) {
      candidates.push({ el, score });
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  if (candidates.length === 0) return null;

  const target = candidates[0].el;
  if (isFill && quoted.length >= 1) {
    const value = quoted[quoted.length - 1];
    return { action: 'fill', ref: target.ref, locator: target.locator, value };
  }
  if (isSelect && quoted.length >= 1) {
    return {
      action: 'select_option',
      ref: target.ref,
      locator: target.locator,
      value: quoted[quoted.length - 1],
    };
  }

  return { action: 'click', ref: target.ref, locator: target.locator };
}

export async function executeGoalStep(
  session: SessionManager,
  goalText: string,
  options: { maxSteps?: number; llm?: LlmClient | null } = {}
): Promise<{
  ok: boolean;
  summary: string;
  executedSteps: RecordedStep[];
}> {
  const maxSteps = options.maxSteps ?? 8;
  const llm = options.llm !== undefined ? options.llm : createAutoLlmClient();
  const executedSteps: RecordedStep[] = [];
  const history: string[] = [];

  for (let step = 1; step <= maxSteps; step++) {
    const snap = await session.captureSnapshot({ includeLayoutAudit: false });

    if (llm) {
      const appMap = session.loadedAppMap;
      const appCtx = appMap ? formatAppMapMarkdown(appMap).slice(0, 2000) : '';
      const sys = [
        'You are an autonomous desktop UI test agent controlling a Tauri app via zero-screenshot semantic UI trees.',
        'Given the user goal, history of actions already taken, and the current semantic UI tree, decide either:',
        '1) {"done": true, "success": boolean, "summary": string}',
        '2) {"done": false, "action": {"action":"click"|"fill"|"type"|"select_option"|"press_key"|"scroll", "ref":"@eN", "value"?: "...", "key"?: "..."}, "thought": string}',
      ].join(' ');
      const user = [
        `Goal: ${goalText}`,
        `History (${history.length}): ${history.join(' -> ') || '(none)'}`,
        '',
        'Current Semantic UI Tree:',
        snap.formatted.slice(0, 6000),
        appCtx ? `\nApp Context:\n${appCtx}` : '',
      ].join('\n');

      const plan = await llm.completeJson<{
        done?: boolean;
        success?: boolean;
        summary?: string;
        thought?: string;
        action?: ActionRequest;
      }>(sys, user);

      if (plan.done) {
        return {
          ok: plan.success !== false,
          summary: plan.summary || `Goal completed in ${executedSteps.length} step(s).`,
          executedSteps,
        };
      }

      if (!plan.action) {
        return {
          ok: false,
          summary: plan.summary || 'LLM returned neither done nor action.',
          executedSteps,
        };
      }

      const res = await session.act(plan.action);
      const targetEl = snap.raw.elements.find((e) => e.ref === plan.action!.ref);
      executedSteps.push({
        index: executedSteps.length + 1,
        timestamp: Date.now(),
        routeBefore: snap.raw.route,
        routeAfter: res.snapshot.route,
        action: plan.action.action,
        targetDescription: res.target,
        locator: targetEl?.locator ?? plan.action.locator,
        value: plan.action.value,
        key: plan.action.key,
        modifiers: plan.action.modifiers,
      });
      history.push(`${plan.action.action}(${res.target ?? plan.action.key ?? ''})`);
      if (!res.ok) {
        return {
          ok: false,
          summary: `Goal step failed: ${res.error}`,
          executedSteps,
        };
      }
      continue;
    }

    // Offline local goal planner (no LLM API key configured)
    const offlineAction = parseOfflineGoalAction(
      goalText,
      snap.raw.elements,
      session.loadedAppMap?.i18nAliases
    );
    if (!offlineAction) {
      return {
        ok: false,
        summary: `Could not resolve goal offline (no matching UI control and no LLM API key configured): "${goalText}"`,
        executedSteps,
      };
    }

    const res = await session.act(offlineAction);
    executedSteps.push({
      index: executedSteps.length + 1,
      timestamp: Date.now(),
      routeBefore: snap.raw.route,
      routeAfter: res.snapshot.route,
      action: offlineAction.action,
      targetDescription: res.target,
      locator: offlineAction.locator,
      value: offlineAction.value,
      key: offlineAction.key,
    });
    return {
      ok: res.ok,
      summary: res.ok
        ? `Executed offline goal action: ${offlineAction.action} -> ${res.target}`
        : `Offline goal failed: ${res.error}`,
      executedSteps,
    };
  }

  return {
    ok: false,
    summary: `Goal did not complete within ${maxSteps} steps.`,
    executedSteps,
  };
}
