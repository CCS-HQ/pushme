import YAML from 'yaml';
import { formatAppMapMarkdown } from '../analyzer/index.js';
import {
  extractLogicalPageInfo,
  isNavNoiseLabel,
  isTransientLoadingSnapshot,
  normalizePageSegment,
} from '../live/page-tracker.js';
import { formatSemanticSnapshot } from '../probe/snapshot-formatter.js';
import type { SessionManager } from '../session/session-manager.js';
import type {
  ActionRequest,
  ExplorationDiscoveredView,
  ExplorationReport,
  ExplorationTransition,
  ExplorationUnvisitedCandidate,
  FlowDefinition,
  FlowStep,
  RawUiSnapshot,
  RecordedStep,
  SemanticElement,
  SemanticTreeNode,
} from '../types.js';
import { createAutoLlmClient, type LlmClient } from './llm-client.js';

const DESTRUCTIVE_RE =
  /删除|清除|重置|卸载|退出|关闭窗口|注销|销毁|清空|格式化|delete|remove|reset|uninstall|quit|exit|logout|sign out|close window|destroy|wipe/i;

const DIALOG_TRIGGER_RE =
  /^(添加|新建|创建|导入|配置|设置|编辑|Add|New|Create|Import|Configure|Edit)/i;

const RETURN_OVERLAY_RE = /^(返回.+|Back to .+)$/i;

function isSafeNavCandidate(el: SemanticElement, allowDestructive: boolean): boolean {
  if (el.states.disabled) return false;
  if (!el.name || el.name.trim().length === 0) return false;
  if (isNavNoiseLabel(el.name)) return false;
  if (!allowDestructive && DESTRUCTIVE_RE.test(el.name)) return false;
  if (el.role === 'button' || el.role === 'link' || el.role === 'tab' || el.role === 'menuitem') {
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

function collectNavNamesFromTree(tree: SemanticTreeNode[]): Set<string> {
  const navNames = new Set<string>();
  const walk = (nodes: SemanticTreeNode[], inNav: boolean) => {
    for (const n of nodes) {
      const nextInNav =
        inNav || n.role === 'navigation' || n.role === 'tablist' || n.role === 'menubar';
      if (nextInNav && n.kind === 'interactive' && n.name) {
        navNames.add(n.name);
      }
      if (n.children) walk(n.children, nextInNav);
    }
  };
  walk(tree, false);
  return navNames;
}

function collectLandmarkNavElements(
  snap: RawUiSnapshot,
  allowDestructive: boolean
): { items: SemanticElement[]; noise: string[] } {
  const navOnlyNames = new Set<string>();
  const walk = (nodes: SemanticTreeNode[], inNav: boolean) => {
    for (const n of nodes) {
      const nextInNav = inNav || n.role === 'navigation' || n.role === 'menubar';
      if (nextInNav && n.kind === 'interactive' && n.name) {
        navOnlyNames.add(n.name);
      }
      if (n.children) walk(n.children, nextInNav);
    }
  };
  walk(snap.tree, false);

  const items: SemanticElement[] = [];
  const noise: string[] = [];
  for (const el of snap.elements) {
    if (!navOnlyNames.has(el.name)) continue;
    if (el.states.disabled) continue;
    if (isNavNoiseLabel(el.name)) {
      noise.push(el.name.trim());
      continue;
    }
    if (isSafeNavCandidate(el, allowDestructive)) {
      items.push(el);
    }
  }
  return { items, noise };
}

function orderNavCandidatesBalanced(
  navElements: SemanticElement[],
  maxPerGroup: number
): { ordered: SemanticElement[]; groupCapped: Set<string> } {
  if (navElements.length === 0) return { ordered: [], groupCapped: new Set() };

  const sorted = [...navElements].sort((a, b) => a.bbox.y - b.bbox.y);
  const groups: SemanticElement[][] = [];
  let current: SemanticElement[] = [];

  for (const el of sorted) {
    if (current.length === 0) {
      current.push(el);
      continue;
    }
    const prev = current[current.length - 1];
    const prevVisible = prev.states.inViewport !== false;
    const currVisible = el.states.inViewport !== false;
    const yGap = el.bbox.y - (prev.bbox.y + prev.bbox.height);
    const gapThreshold = Math.max(24, prev.bbox.height * 1.4);
    if (prevVisible !== currVisible || yGap > gapThreshold) {
      groups.push(current);
      current = [el];
    } else {
      current.push(el);
    }
  }
  if (current.length > 0) groups.push(current);

  // Interleave smaller distinct functional groups before large homogeneous lists
  const rankedGroups = [...groups].sort((a, b) => a.length - b.length);
  const ordered: SemanticElement[] = [];
  const overflow: SemanticElement[] = [];
  const groupCapped = new Set<string>();

  for (let idx = 0; idx < maxPerGroup; idx++) {
    for (const grp of rankedGroups) {
      if (idx < grp.length) {
        ordered.push(grp[idx]);
      }
    }
  }

  for (const grp of rankedGroups) {
    for (let idx = maxPerGroup; idx < grp.length; idx++) {
      groupCapped.add(grp[idx].name);
      overflow.push(grp[idx]);
    }
  }

  return { ordered: [...ordered, ...overflow], groupCapped };
}

async function waitForSettledView(session: SessionManager, initialSnap: RawUiSnapshot): Promise<RawUiSnapshot> {
  let snap = initialSnap;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (!isTransientLoadingSnapshot(snap)) break;
    await new Promise((r) => setTimeout(r, 250));
    const next = await session.captureSnapshot({ includeLayoutAudit: true }).catch(() => null);
    if (!next) break;
    snap = next.raw;
  }
  return snap;
}

function findMatchingElement(snap: RawUiSnapshot, target: SemanticElement): SemanticElement | undefined {
  return snap.elements.find(
    (el) =>
      !el.states.disabled &&
      ((target.testId && el.testId === target.testId) ||
        (el.role === target.role && el.name === target.name))
  );
}

export async function exploreApp(
  session: SessionManager,
  options: {
    projectRoot?: string;
    maxViews?: number;
    maxDepth?: number;
    settleMs?: number;
    allowDestructive?: boolean;
    includeDialogs?: boolean;
    maxPerGroup?: number;
    auditUx?: boolean;
  } = {}
): Promise<ExplorationReport> {
  const startAll = Date.now();
  const maxViews = Math.max(1, Math.min(60, options.maxViews ?? 20));
  const maxDepth = Math.max(1, Math.min(3, options.maxDepth ?? 2));
  const settleMs = options.settleMs ?? 700;
  const allowDestructive = options.allowDestructive ?? false;
  const includeDialogs = options.includeDialogs ?? true;
  const maxPerGroup = Math.max(1, Math.min(30, options.maxPerGroup ?? 6));
  const auditUx = options.auditUx ?? false;

  if (options.projectRoot && !session.loadedAppMap) {
    await session.analyzeAndLoadContext(options.projectRoot);
  }

  const landingInitial = await session.captureSnapshot({ includeLayoutAudit: true });
  const landingRaw = await waitForSettledView(session, landingInitial.raw);
  const landingFormatted = formatSemanticSnapshot(landingRaw, { includeLayoutAudit: true });
  const initialDiag = await session.getDiagnostics({ includeLogs: false, limit: 150 });
  const landingInfo = extractLogicalPageInfo(landingRaw);
  let currentSnap = landingRaw;

  const visitedPageKeys = new Set<string>([landingInfo.pageKey]);
  const visitedNavNorms = new Set<string>();
  for (const seg of landingInfo.segments) {
    visitedNavNorms.add(normalizePageSegment(seg));
  }

  const discoveredViews: ExplorationDiscoveredView[] = [
    {
      name: 'Landing View',
      pageKey: landingInfo.pageKey,
      path: landingInfo.title,
      depth: 0,
      route: landingRaw.route,
      interactiveCount: landingRaw.stats.totalInteractive,
      keyHeadings: extractHeadings(landingFormatted),
      ipcCommands: [...new Set(initialDiag.ipcTraces.map((t) => t.cmd))],
      layoutIssueCount: landingRaw.layoutIssues.length,
      errorCount: 0,
    },
  ];

  const transitions: ExplorationTransition[] = [];
  const smokeSteps: FlowStep[] = [];
  const skippedNoiseSet = new Set<string>();
  const discoveredCandidateMap = new Map<
    string,
    { name: string; kind: 'nav' | 'tab' | 'dialog'; parentView?: string }
  >();

  const registerDiscoveredNav = (
    items: Array<{ name: string; kind: 'nav' | 'tab' | 'dialog'; parentView?: string }>
  ) => {
    for (const item of items) {
      if (isNavNoiseLabel(item.name)) {
        skippedNoiseSet.add(item.name.trim());
        continue;
      }
      const key = `${item.kind}::${item.parentView ? normalizePageSegment(item.parentView) : ''}::${normalizePageSegment(item.name)}`;
      if (!discoveredCandidateMap.has(key)) {
        discoveredCandidateMap.set(key, item);
      }
    }
  };

  for (const el of landingRaw.elements) {
    if (el.name && isNavNoiseLabel(el.name)) {
      skippedNoiseSet.add(el.name.trim());
    }
  }

  const navNames = collectNavNamesFromTree(landingRaw.tree);
  const landingNavNorms = new Set([...navNames].map(normalizePageSegment));
  const { items: navElements, noise: landingNoise } = collectLandmarkNavElements(
    landingRaw,
    allowDestructive
  );
  for (const n of landingNoise) skippedNoiseSet.add(n);

  const { ordered: balancedNav, groupCapped } = orderNavCandidatesBalanced(navElements, maxPerGroup);
  registerDiscoveredNav(balancedNav.map((el) => ({ name: el.name, kind: 'nav' as const })));
  for (const item of landingInfo.discoveredNavItems) {
    registerDiscoveredNav([
      {
        name: item.name,
        kind: item.kind,
        ...(item.parentTitle ? { parentView: item.parentTitle } : {}),
      },
    ]);
  }

  const nonNavFallback =
    navElements.length > 0
      ? []
      : landingRaw.elements
          .filter((el) => isSafeNavCandidate(el, allowDestructive))
          .sort((a, b) => a.bbox.y - b.bbox.y);

  const topCandidates = [...balancedNav, ...nonNavFallback];
  let currentViewName = landingInfo.title || 'Landing View';
  let maxDepthReached = 0;

  const closeActiveOverlay = async (priorNavNorms: Set<string>) => {
    if (currentSnap.activeTopLayer) {
      const escRes = await session
        .act({ action: 'press_key', key: 'Escape', settleMs: 250, quietMs: 40 })
        .catch(() => null);
      if (escRes) currentSnap = escRes.snapshot;
    }

    if (currentSnap.activeTopLayer) {
      for (const cancelLabel of ['取消', 'Cancel', 'Close']) {
        const cancelRes = await session
          .act({
            action: 'click',
            locator: { role: 'button', name: cancelLabel },
            settleMs: 250,
            quietMs: 40,
          })
          .catch(() => null);
        if (cancelRes?.ok) {
          currentSnap = cancelRes.snapshot;
          if (!currentSnap.activeTopLayer) break;
        }
      }
    }

    const returnOverlayBtn = currentSnap.elements.find(
      (el) =>
        el.role === 'button' &&
        !el.states.disabled &&
        RETURN_OVERLAY_RE.test(el.name.trim()) &&
        !priorNavNorms.has(normalizePageSegment(el.name))
    );
    if (returnOverlayBtn) {
      const retRes = await session
        .act({ action: 'click', locator: returnOverlayBtn.locator, settleMs: 250, quietMs: 40 })
        .catch(() => null);
      if (retRes?.ok) currentSnap = retRes.snapshot;
    }
  };

  const clickAndRecord = async (
    cand: SemanticElement,
    depth: number,
    parentView?: string
  ): Promise<{ entered: boolean; settledSnap?: RawUiSnapshot; info?: ReturnType<typeof extractLogicalPageInfo> }> => {
    if (discoveredViews.length >= maxViews) return { entered: false };

    const freshCand = findMatchingElement(currentSnap, cand);
    if (!freshCand) return { entered: false };

    const beforeSnap = currentSnap;
    const beforeInfo = extractLogicalPageInfo(beforeSnap);

    session.emitLiveCursor({
      role: 'explorer',
      ref: freshCand.ref,
      bbox: freshCand.bbox,
      label: `explore "${freshCand.name}"`,
      status: 'moving',
    });

    const actRes = await session.act({
      action: 'click',
      locator: freshCand.locator,
      settleMs,
      quietMs: 50,
      includeLayoutAudit: true,
    });

    if (!actRes.ok) {
      session.emitLiveCursor({
        role: 'explorer',
        ref: freshCand.ref,
        bbox: freshCand.bbox,
        label: `skip "${freshCand.name}"`,
        detail: actRes.error,
        status: 'error',
      });
      return { entered: false };
    }

    const settledSnap = await waitForSettledView(session, actRes.snapshot);
    currentSnap = settledSnap;
    const afterInfo = extractLogicalPageInfo(settledSnap);

    for (const item of afterInfo.discoveredNavItems) {
      registerDiscoveredNav([
        {
          name: item.name,
          kind: item.kind,
          ...(item.parentTitle ? { parentView: item.parentTitle } : {}),
        },
      ]);
    }

    const changed =
      afterInfo.pageKey !== beforeInfo.pageKey ||
      settledSnap.route !== beforeSnap.route ||
      actRes.diff.newDialogs.length > 0 ||
      actRes.diff.addedElements.length >= 3;

    if (!changed || visitedPageKeys.has(afterInfo.pageKey)) {
      session.emitLiveCursor({
        role: 'explorer',
        ref: freshCand.ref,
        bbox: freshCand.bbox,
        label: `visited "${freshCand.name}"`,
        status: 'ok',
      });
      return { entered: false, settledSnap, info: afterInfo };
    }

    visitedPageKeys.add(afterInfo.pageKey);
    visitedNavNorms.add(normalizePageSegment(freshCand.name));
    for (const seg of afterInfo.segments) {
      visitedNavNorms.add(normalizePageSegment(seg));
    }
    maxDepthReached = Math.max(maxDepthReached, depth);

    let uxScore: number | undefined;
    if (auditUx) {
      const ux = await session
        .auditUx({ preferTopLayer: Boolean(settledSnap.activeTopLayer) })
        .catch(() => null);
      if (ux) uxScore = ux.score;
    }

    session.emitLiveCursor({
      role: 'explorer',
      ref: freshCand.ref,
      bbox: freshCand.bbox,
      label: `visited "${afterInfo.title}"`,
      status: 'ok',
    });

    const newIpc = actRes.newIpc;
    const errors = [
      ...newIpc.filter((t) => t.status === 'error').map((t) => `IPC ${t.cmd}: ${t.error}`),
      ...actRes.newErrors.map((e) => e.text),
    ];
    const formattedSnap = formatSemanticSnapshot(settledSnap, { includeLayoutAudit: true });
    const headings = extractHeadings(formattedSnap);
    const viewLabel = afterInfo.title || freshCand.name;

    transitions.push({
      fromView: currentViewName,
      action: `click ${freshCand.role} "${freshCand.name}"`,
      toView: viewLabel,
      newIpcCommands: [...new Set(newIpc.map((t) => t.cmd))],
      openedDialogs: actRes.diff.newDialogs,
      errors,
    });

    discoveredViews.push({
      name: freshCand.name,
      pageKey: afterInfo.pageKey,
      path: viewLabel,
      depth,
      ...(parentView ? { parentView } : {}),
      route: settledSnap.route,
      interactiveCount: settledSnap.stats.totalInteractive,
      keyHeadings: headings,
      ipcCommands: [...new Set(newIpc.map((t) => t.cmd))],
      layoutIssueCount: settledSnap.layoutIssues.length,
      errorCount: errors.length,
      ...(uxScore !== undefined ? { uxScore } : {}),
    });

    smokeSteps.push({
      name: `Navigate to ${viewLabel}`,
      action: 'click',
      locator: freshCand.locator,
      settleMs: 500,
    });
    if (headings[0]) {
      smokeSteps.push({
        name: `Verify heading "${headings[0]}" visible`,
        action: 'assert_text',
        expected: headings[0],
      });
    }

    currentViewName = viewLabel;
    return { entered: true, settledSnap, info: afterInfo };
  };

  const exploreViewChildren = async (
    viewSnap: RawUiSnapshot,
    viewInfo: ReturnType<typeof extractLogicalPageInfo>,
    depth: number
  ) => {
    if (depth >= maxDepth || discoveredViews.length >= maxViews) return;
    if (viewSnap.activeTopLayer) return;

    const childDepth = depth + 1;
    const parentLabel = viewInfo.title;

    // 1. Dynamic sub-navigation (e.g. Settings sub-sidebar replacing main sidebar)
    const { items: currentNavEls } = collectLandmarkNavElements(viewSnap, allowDestructive);
    const dynamicSubNavs = currentNavEls.filter(
      (el) => !landingNavNorms.has(normalizePageSegment(el.name))
    );
    const hasDynamicBack = viewSnap.elements.some(
      (el) =>
        el.role === 'button' &&
        /^(返回|back)$/i.test(el.name.trim()) &&
        !landingNavNorms.has(normalizePageSegment(el.name))
    );

    if (dynamicSubNavs.length > 0) {
      registerDiscoveredNav(
        dynamicSubNavs.map((el) => ({
          name: el.name,
          kind: 'nav' as const,
          parentView: parentLabel,
        }))
      );
      for (const subCand of dynamicSubNavs) {
        if (discoveredViews.length >= maxViews) break;
        const subRes = await clickAndRecord(subCand, childDepth, parentLabel);
        if (subRes.entered && subRes.settledSnap && subRes.info) {
          if (subRes.settledSnap.activeTopLayer) {
            await closeActiveOverlay(landingNavNorms);
          } else if (childDepth < maxDepth) {
            await exploreInPageTabsAndDialogs(subRes.settledSnap, subRes.info, childDepth);
          }
        }
      }
      if (hasDynamicBack) {
        const backBtn = currentSnap.elements.find(
          (el) => el.role === 'button' && !el.states.disabled && /^(返回|back)$/i.test(el.name.trim())
        );
        if (backBtn) {
          const backRes = await session
            .act({ action: 'click', locator: backBtn.locator, settleMs: 350, quietMs: 50 })
            .catch(() => null);
          if (backRes?.ok) {
            currentSnap = await waitForSettledView(session, backRes.snapshot);
          }
        }
      }
      return;
    }

    await exploreInPageTabsAndDialogs(viewSnap, viewInfo, depth);
  };

  const exploreInPageTabsAndDialogs = async (
    viewSnap: RawUiSnapshot,
    viewInfo: ReturnType<typeof extractLogicalPageInfo>,
    depth: number
  ) => {
    if (depth >= maxDepth || discoveredViews.length >= maxViews) return;
    const childDepth = depth + 1;
    const parentLabel = viewInfo.title;

    // 2. In-page tablist tabs
    const tabs = viewSnap.elements
      .filter(
        (el) =>
          el.role === 'tab' &&
          !el.states.selected &&
          isSafeNavCandidate(el, allowDestructive)
      )
      .slice(0, 5);
    if (tabs.length > 0) {
      registerDiscoveredNav(
        tabs.map((el) => ({
          name: el.name,
          kind: 'tab' as const,
          parentView: parentLabel,
        }))
      );
      for (const tabCand of tabs) {
        if (discoveredViews.length >= maxViews) break;
        const tabRes = await clickAndRecord(tabCand, childDepth, parentLabel);
        if (tabRes.entered && tabRes.settledSnap?.activeTopLayer) {
          await closeActiveOverlay(landingNavNorms);
        }
      }
    }

    // 3. Safe dialog / overlay sub-view probing
    if (includeDialogs && discoveredViews.length < maxViews) {
      const currentNavNames = collectNavNamesFromTree(viewSnap.tree);
      const dialogTriggers = viewSnap.elements
        .filter(
          (el) =>
            el.role === 'button' &&
            !currentNavNames.has(el.name) &&
            isSafeNavCandidate(el, allowDestructive) &&
            DIALOG_TRIGGER_RE.test(el.name.trim())
        )
        .slice(0, 2);

      for (const trig of dialogTriggers) {
        if (discoveredViews.length >= maxViews) break;
        const beforeTriggerSnap = currentSnap;
        const trigRes = await clickAndRecord(trig, childDepth, parentLabel);
        if (trigRes.entered) {
          await closeActiveOverlay(landingNavNorms);
          // Ensure overlay/dialog closed cleanly; if still stuck in a non-modal overlay, check back button
          if (currentSnap === beforeTriggerSnap) continue;
        } else if (currentSnap.activeTopLayer) {
          await closeActiveOverlay(landingNavNorms);
        }
      }
    }
  };

  const visitedTopNames = new Set<string>();

  session.setRecording(false);
  try {
    // Explore depth-2 children of landing view if landing already has tabs/sub-views
    if (maxDepth >= 2 && !landingRaw.activeTopLayer) {
      await exploreInPageTabsAndDialogs(landingRaw, landingInfo, 0);
    }

    for (const cand of topCandidates) {
      if (discoveredViews.length >= maxViews) break;
      const candNorm = normalizePageSegment(cand.name);
      if (visitedTopNames.has(cand.name)) continue;
      visitedTopNames.add(cand.name);

      if (!findMatchingElement(currentSnap, cand)) continue;

      const res = await clickAndRecord(cand, 0);
      if (!res.entered || !res.settledSnap || !res.info) {
        if (currentSnap.activeTopLayer) {
          await closeActiveOverlay(landingNavNorms);
        }
        continue;
      }

      if (res.settledSnap.activeTopLayer) {
        await closeActiveOverlay(landingNavNorms);
      } else if (maxDepth >= 2 && discoveredViews.length < maxViews) {
        await exploreViewChildren(res.settledSnap, res.info, 0);
      }

      void candNorm;
    }
  } finally {
    session.setRecording(true);
  }

  const unvisitedCandidates: ExplorationUnvisitedCandidate[] = [];
  for (const cand of discoveredCandidateMap.values()) {
    const norm = normalizePageSegment(cand.name);
    if (visitedNavNorms.has(norm)) continue;
    unvisitedCandidates.push({
      name: cand.name,
      kind: cand.kind,
      ...(cand.parentView ? { parentView: cand.parentView } : {}),
      reason: groupCapped.has(cand.name) ? 'group_cap' : 'max_views_reached',
    });
  }

  const totalErrors = transitions.reduce((sum, t) => sum + t.errors.length, 0);
  const visitedNavCount = discoveredCandidateMap.size - unvisitedCandidates.length;

  smokeSteps.push({
    name: 'Verify zero console and IPC errors',
    action: 'assert_no_errors',
  });

  const smokeFlow: FlowDefinition = {
    name: 'auto-explored-smoke',
    description: 'Autonomously generated multi-level smoke workflow by PushMe Explorer',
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
    unvisitedCandidates,
    skippedNoise: [...skippedNoiseSet],
    coverage: {
      visitedViews: discoveredViews.length,
      maxDepthReached,
      discoveredNavCount: discoveredCandidateMap.size,
      visitedNavCount,
      unvisitedNavCount: unvisitedCandidates.length,
      totalErrors,
    },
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
