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
  DrillCandidate,
  DrillCandidateKind,
  DrillDownDecision,
  ExplorationDiscoveredView,
  ExplorationReport,
  ExplorationTransition,
  ExplorationUnvisitedCandidate,
  FlowDefinition,
  FlowStep,
  IntentProfile,
  RawUiSnapshot,
  RecordedStep,
  SemanticElement,
  SemanticTreeNode,
} from '../types.js';
import { analyzePageDrillDown } from './drill-analyzer.js';
import { analyzeTestIntent, evaluateEarlyStop } from './intent-analyzer.js';
import { createAutoLlmClient, type LlmClient } from './llm-client.js';

const RETURN_OVERLAY_RE = /^(返回.+|Back to .+)$/i;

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

function findMatchingElement(
  snap: RawUiSnapshot,
  target: Pick<SemanticElement, 'role' | 'name' | 'testId'> | DrillCandidate
): SemanticElement | undefined {
  const targetTestId =
    'testId' in target
      ? target.testId
      : 'locator' in target
      ? target.locator?.testId
      : undefined;
  return snap.elements.find(
    (el) =>
      !el.states.disabled &&
      ((targetTestId && el.testId === targetTestId) ||
        (el.role === target.role && el.name.trim() === target.name.trim()))
  );
}

export async function exploreApp(
  session: SessionManager,
  options: {
    projectRoot?: string;
    maxViews?: number;
    maxDepth?: number;
    depthMode?: 'auto' | 'fixed';
    maxDepthBudget?: number;
    settleMs?: number;
    allowDestructive?: boolean;
    includeDialogs?: boolean;
    maxPerGroup?: number;
    auditUx?: boolean;
    intent?: string;
    changedFiles?: string[];
    intentProfile?: IntentProfile | null;
    mode?: 'autonomous' | 'frontier_only';
    llm?: LlmClient | null;
  } = {}
): Promise<ExplorationReport> {
  const startAll = Date.now();
  if (options.projectRoot && !session.loadedAppMap) {
    await session.analyzeAndLoadContext(options.projectRoot);
  }

  let activeIntent: IntentProfile | null = options.intentProfile ?? null;
  if (!activeIntent && options.intent) {
    const plan = await analyzeTestIntent({
      intent: options.intent,
      changedFiles: options.changedFiles,
      appMap: session.loadedAppMap,
      llm: options.llm,
    });
    activeIntent = plan.profile;
    session.setActiveIntent?.(activeIntent);
  } else if (!activeIntent) {
    activeIntent = session.getActiveIntent?.() ?? null;
  }

  const depthMode = options.depthMode ?? (options.maxDepth !== undefined ? 'fixed' : 'auto');
  const effectiveDepthBudget =
    options.maxDepth !== undefined
      ? Math.max(1, Math.min(12, options.maxDepth))
      : Math.max(1, Math.min(12, options.maxDepthBudget ?? activeIntent?.drillPolicy.maxDepthBudget ?? 8));
  const maxViews = Math.max(1, Math.min(80, options.maxViews ?? activeIntent?.drillPolicy.maxViewsBudget ?? 20));
  const settleMs = options.settleMs ?? 700;
  const allowDestructive =
    options.allowDestructive ?? activeIntent?.drillPolicy.allowDestructive ?? false;
  const includeDialogs =
    options.includeDialogs ?? activeIntent?.drillPolicy.includeDialogs ?? true;
  const maxPerGroup = Math.max(1, Math.min(30, options.maxPerGroup ?? 6));
  const auditUx = options.auditUx ?? activeIntent?.drillPolicy.auditUx ?? false;
  const exploreMode = options.mode ?? 'autonomous';
  const llm = options.llm !== undefined ? options.llm : createAutoLlmClient();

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
  const drillDecisions: DrillDownDecision[] = [];
  const prunedByIntent: NonNullable<ExplorationReport['prunedByIntent']> = [];
  const matchedTargetsHit: string[] = [];
  const visitedCandidateKeys = new Set<string>();
  const discoveredCandidateMap = new Map<
    string,
    { name: string; kind: DrillCandidateKind; parentView?: string }
  >();

  const registerDiscoveredNav = (
    items: Array<{ name: string; kind: DrillCandidateKind; parentView?: string }>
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
  for (const item of landingInfo.discoveredNavItems) {
    registerDiscoveredNav([
      {
        name: item.name,
        kind: item.kind,
        ...(item.parentTitle ? { parentView: item.parentTitle } : {}),
      },
    ]);
  }

  let currentViewName = landingInfo.title || 'Landing View';
  let maxDepthReached = 0;
  let stopReason = 'completed';

  const recordDecisionArtifacts = (
    decision: DrillDownDecision,
    noiseLabels: string[],
    parentView?: string
  ) => {
    drillDecisions.push(decision);
    for (const n of noiseLabels) skippedNoiseSet.add(n);
    for (const skipped of decision.skippedTargets) {
      if (skipped.reason.startsWith('pruned_by_intent')) {
        prunedByIntent.push({
          name: skipped.name,
          kind: skipped.kind,
          ...(parentView ? { parentView } : {}),
          score: skipped.score ?? 0,
          reason: skipped.reason,
        });
      }
    }
  };

  const rootDrill = await analyzePageDrillDown({
    snapshot: landingRaw,
    pageInfo: landingInfo,
    depth: 0,
    maxDepthBudget: effectiveDepthBudget,
    breadcrumb: [landingInfo.title],
    landingNavNorms,
    visitedPageKeys,
    visitedNavNorms,
    allowDestructive,
    includeDialogs,
    maxPerGroup,
    intentProfile: activeIntent,
    llm,
  });
  recordDecisionArtifacts(rootDrill.decision, rootDrill.noiseLabels);

  const rootNavs = rootDrill.decision.selectedTargets.filter((c) => c.kind === 'nav');
  const rootChildren = rootDrill.decision.selectedTargets.filter((c) => c.kind !== 'nav');
  registerDiscoveredNav(rootNavs.map((c) => ({ name: c.name, kind: 'nav' as const })));
  registerDiscoveredNav(
    rootChildren.map((c) => ({ name: c.name, kind: c.kind, parentView: landingInfo.title }))
  );

  // Frontier-only mode: return ranked targets without executing any clicks
  if (exploreMode === 'frontier_only') {
    stopReason = 'frontier_only';
    const smokeFlow: FlowDefinition = {
      name: 'auto-explored-smoke',
      description: 'Frontier-only exploration plan by PushMe Explorer',
      generatedAt: new Date().toISOString(),
      steps: [],
    };
    return {
      projectRoot: options.projectRoot,
      exploredAt: new Date().toISOString(),
      durationMs: Date.now() - startAll,
      discoveredViews,
      transitions,
      generatedSmokeYaml: YAML.stringify(smokeFlow, { indent: 2 }),
      unvisitedCandidates: rootDrill.decision.selectedTargets.map((c) => ({
        name: c.name,
        kind: c.kind,
        reason: 'frontier_only',
      })),
      skippedNoise: [...skippedNoiseSet],
      coverage: {
        visitedViews: discoveredViews.length,
        maxDepthReached: 0,
        discoveredNavCount: discoveredCandidateMap.size,
        visitedNavCount: 0,
        unvisitedNavCount: discoveredCandidateMap.size,
        totalErrors: 0,
      },
      ...(activeIntent ? { intentSummary: activeIntent.summary } : {}),
      stopReason,
      ...(prunedByIntent.length > 0 ? { prunedByIntent } : {}),
      drillDecisions,
      frontier: rootDrill.decision.selectedTargets,
    };
  }

  // Targeted action short-circuit when direct target is already visible on landing view
  if (
    activeIntent?.mode === 'targeted_action' &&
    !activeIntent.drillPolicy.exploreNeeded &&
    rootDrill.decision.selectedTargets.some((c) => c.intentScore >= 0.75)
  ) {
    stopReason = 'targeted_action_direct_match';
    const smokeFlow: FlowDefinition = {
      name: 'targeted-intent-smoke',
      description: 'Short-circuited targeted intent workflow',
      generatedAt: new Date().toISOString(),
      steps: [],
    };
    return {
      projectRoot: options.projectRoot,
      exploredAt: new Date().toISOString(),
      durationMs: Date.now() - startAll,
      discoveredViews,
      transitions,
      generatedSmokeYaml: YAML.stringify(smokeFlow, { indent: 2 }),
      unvisitedCandidates: [],
      skippedNoise: [...skippedNoiseSet],
      coverage: {
        visitedViews: discoveredViews.length,
        maxDepthReached: 0,
        discoveredNavCount: discoveredCandidateMap.size,
        visitedNavCount: 0,
        unvisitedNavCount: 0,
        totalErrors: 0,
      },
      intentSummary: activeIntent.summary,
      stopReason,
      ...(prunedByIntent.length > 0 ? { prunedByIntent } : {}),
      drillDecisions,
      frontier: rootDrill.decision.selectedTargets,
    };
  }

  const closeActiveOverlay = async (priorNavNorms: Set<string>, expectedMinElements?: number) => {
    const isOverlayActive = () =>
      Boolean(currentSnap.activeTopLayer) ||
      (expectedMinElements !== undefined &&
        expectedMinElements >= 15 &&
        currentSnap.elements.length <= 8);

    if (isOverlayActive()) {
      const escRes = await session
        .act({ action: 'press_key', key: 'Escape', settleMs: 250, quietMs: 40 })
        .catch(() => null);
      if (escRes) currentSnap = escRes.snapshot;
    }

    if (isOverlayActive()) {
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
          if (!isOverlayActive()) break;
        }
      }
    }

    // Radix menus / popovers that ignore Escape when unfocused dismiss cleanly on outside click_point
    if (isOverlayActive()) {
      const outRes = await session
        .act({ action: 'click_point', x: 4, y: 4, settleMs: 250, quietMs: 40 })
        .catch(() => null);
      if (outRes?.ok) currentSnap = outRes.snapshot;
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

  const checkEarlyStopNow = (): boolean => {
    if (!activeIntent) return false;
    const totalErrs = transitions.reduce((sum, t) => sum + t.errors.length, 0);
    const early = evaluateEarlyStop(activeIntent, {
      visitedTitles: discoveredViews.map((v) => v.path || v.name),
      matchedTargetsHit,
      totalSteps: transitions.length,
      errorsFound: totalErrs,
    });
    if (early.shouldStop) {
      stopReason = early.reason || 'intent_early_stop';
      return true;
    }
    return false;
  };

  const clickAndRecord = async (
    cand: DrillCandidate,
    depth: number,
    parentView?: string
  ): Promise<{
    entered: boolean;
    settledSnap?: RawUiSnapshot;
    info?: ReturnType<typeof extractLogicalPageInfo>;
  }> => {
    if (discoveredViews.length >= maxViews) {
      stopReason = 'max_views_reached';
      return { entered: false };
    }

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

    const isDisclosureOrPopup = cand.kind === 'disclosure' || cand.kind === 'popup';
    const expandedMutated =
      isDisclosureOrPopup &&
      (actRes.diff.addedElements.length >= 1 ||
        actRes.diff.changedElements.length >= 1 ||
        actRes.diff.newDialogs.length > 0);

    const changed =
      afterInfo.pageKey !== beforeInfo.pageKey ||
      settledSnap.route !== beforeSnap.route ||
      actRes.diff.newDialogs.length > 0 ||
      actRes.diff.addedElements.length >= 3 ||
      expandedMutated;

    const effectivePageKey =
      expandedMutated && afterInfo.pageKey === beforeInfo.pageKey
        ? `${afterInfo.pageKey}::${cand.kind}:${normalizePageSegment(freshCand.name)}`
        : afterInfo.pageKey;

    if (!changed || visitedPageKeys.has(effectivePageKey)) {
      session.emitLiveCursor({
        role: 'explorer',
        ref: freshCand.ref,
        bbox: freshCand.bbox,
        label: `visited "${freshCand.name}"`,
        status: 'ok',
      });
      return { entered: false, settledSnap, info: afterInfo };
    }

    visitedPageKeys.add(effectivePageKey);
    visitedNavNorms.add(normalizePageSegment(freshCand.name));
    visitedCandidateKeys.add(`${cand.kind}::${normalizePageSegment(freshCand.name)}`);
    for (const seg of afterInfo.segments) {
      visitedNavNorms.add(normalizePageSegment(seg));
    }
    if (cand.intentScore >= 0.75 && !matchedTargetsHit.includes(freshCand.name)) {
      matchedTargetsHit.push(freshCand.name);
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
    const viewLabel =
      expandedMutated && afterInfo.title === beforeInfo.title
        ? `${afterInfo.title} > ${freshCand.name}`
        : afterInfo.title || freshCand.name;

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
      pageKey: effectivePageKey,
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
    return {
      entered: true,
      settledSnap,
      info: { ...afterInfo, pageKey: effectivePageKey, title: viewLabel },
    };
  };

  const restoreParentContext = async (
    parentSnap: RawUiSnapshot,
    parentInfo: ReturnType<typeof extractLogicalPageInfo>
  ) => {
    if (currentSnap.activeTopLayer) {
      await closeActiveOverlay(landingNavNorms);
    }

    // Prefer dynamic Back button introduced below landing nav
    const backBtn = currentSnap.elements.find(
      (el) =>
        el.role === 'button' &&
        !el.states.disabled &&
        /^(返回|back)$/i.test(el.name.trim()) &&
        !landingNavNorms.has(normalizePageSegment(el.name))
    );
    if (backBtn && (currentSnap.route !== parentSnap.route || extractLogicalPageInfo(currentSnap).pageKey !== parentInfo.pageKey)) {
      const backRes = await session
        .act({ action: 'click', locator: backBtn.locator, settleMs: 300, quietMs: 50 })
        .catch(() => null);
      if (backRes?.ok) {
        currentSnap = await waitForSettledView(session, backRes.snapshot);
        return;
      }
    }

    // If still on a different view/tab than parent, only restore via tab or navigation landmark (never arbitrary row/action buttons)
    const nowInfo = extractLogicalPageInfo(currentSnap);
    if (nowInfo.pageKey !== parentInfo.pageKey) {
      const parentSeg = parentInfo.selectedTab || parentInfo.navActive;
      if (parentSeg) {
        const currentNavNames = collectNavNamesFromTree(currentSnap.tree);
        const restoreEl = currentSnap.elements.find(
          (el) =>
            !el.states.disabled &&
            (el.role === 'tab' || currentNavNames.has(el.name)) &&
            normalizePageSegment(el.name) === normalizePageSegment(parentSeg)
        );
        if (restoreEl) {
          const rRes = await session
            .act({ action: 'click', locator: restoreEl.locator, settleMs: 300, quietMs: 50 })
            .catch(() => null);
          if (rRes?.ok) {
            currentSnap = await waitForSettledView(session, rRes.snapshot);
          }
        }
      }
    }
  };

  const exploreBranch = async (
    viewSnap: RawUiSnapshot,
    viewInfo: ReturnType<typeof extractLogicalPageInfo>,
    branchDepth: number,
    breadcrumb: string[]
  ): Promise<void> => {
    if (branchDepth >= effectiveDepthBudget || discoveredViews.length >= maxViews) {
      if (discoveredViews.length >= maxViews) stopReason = 'max_views_reached';
      return;
    }
    if (checkEarlyStopNow()) return;

    const { decision, noiseLabels } = await analyzePageDrillDown({
      snapshot: viewSnap,
      pageInfo: viewInfo,
      depth: branchDepth,
      maxDepthBudget: effectiveDepthBudget,
      breadcrumb,
      landingNavNorms,
      visitedPageKeys,
      visitedNavNorms,
      allowDestructive,
      includeDialogs,
      maxPerGroup,
      intentProfile: activeIntent,
      llm,
    });
    recordDecisionArtifacts(decision, noiseLabels, viewInfo.title);

    if (!decision.shouldDrillDown || decision.selectedTargets.length === 0) {
      return;
    }

    registerDiscoveredNav(
      decision.selectedTargets.map((c) => ({
        name: c.name,
        kind: c.kind,
        parentView: viewInfo.title,
      }))
    );

    const hasSubNavBatch = decision.selectedTargets.some((c) => c.kind === 'sub_nav');

    for (const cand of decision.selectedTargets) {
      if (discoveredViews.length >= maxViews) {
        stopReason = 'max_views_reached';
        break;
      }
      if (checkEarlyStopNow()) break;

      const candKey = `${cand.kind}::${normalizePageSegment(cand.name)}`;
      if (visitedCandidateKeys.has(candKey) && cand.kind !== 'nav') continue;

      if (!findMatchingElement(currentSnap, cand)) {
        await restoreParentContext(viewSnap, viewInfo);
        if (!findMatchingElement(currentSnap, cand)) continue;
      }

      const beforeCount = currentSnap.elements.length;
      const res = await clickAndRecord(cand, branchDepth, viewInfo.title);
      if (checkEarlyStopNow()) {
        if (currentSnap.activeTopLayer || cand.kind === 'popup' || cand.kind === 'dialog') {
          await closeActiveOverlay(landingNavNorms, beforeCount);
        }
        break;
      }

      if (res.entered && res.settledSnap && res.info) {
        if (res.settledSnap.activeTopLayer || cand.kind === 'popup' || cand.kind === 'dialog') {
          if (branchDepth + 1 < effectiveDepthBudget && discoveredViews.length < maxViews) {
            await exploreBranch(
              res.settledSnap,
              res.info,
              branchDepth + 1,
              [...breadcrumb, res.info.title]
            );
          }
          await closeActiveOverlay(landingNavNorms, beforeCount);
        } else if (branchDepth + 1 < effectiveDepthBudget && discoveredViews.length < maxViews) {
          await exploreBranch(
            res.settledSnap,
            res.info,
            branchDepth + 1,
            [...breadcrumb, res.info.title]
          );
          if (!hasSubNavBatch || cand.kind !== 'sub_nav') {
            await restoreParentContext(viewSnap, viewInfo);
          }
        } else if (!hasSubNavBatch && cand.kind !== 'tab' && cand.kind !== 'disclosure') {
          await restoreParentContext(viewSnap, viewInfo);
        }
      } else if (currentSnap.activeTopLayer || cand.kind === 'popup' || cand.kind === 'dialog') {
        await closeActiveOverlay(landingNavNorms, beforeCount);
      }
    }

    if (hasSubNavBatch) {
      const backBtn = currentSnap.elements.find(
        (el) =>
          el.role === 'button' &&
          !el.states.disabled &&
          /^(返回|back)$/i.test(el.name.trim()) &&
          !landingNavNorms.has(normalizePageSegment(el.name))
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
  };

  const visitedTopNames = new Set<string>();

  session.setRecording(false);
  try {
    // Explore depth-1 children of landing view if landing already exposes tabs/disclosures/dialogs
    if (effectiveDepthBudget >= 2 && !landingRaw.activeTopLayer && rootChildren.length > 0) {
      for (const childCand of rootChildren) {
        if (discoveredViews.length >= maxViews || checkEarlyStopNow()) break;
        if (!findMatchingElement(currentSnap, childCand)) continue;
        const beforeCount = currentSnap.elements.length;
        const cRes = await clickAndRecord(childCand, 1, landingInfo.title);
        if (cRes.entered && cRes.settledSnap && cRes.info) {
          if (cRes.settledSnap.activeTopLayer || childCand.kind === 'popup' || childCand.kind === 'dialog') {
            if (effectiveDepthBudget >= 3) {
              await exploreBranch(cRes.settledSnap, cRes.info, 2, [landingInfo.title, cRes.info.title]);
            }
            await closeActiveOverlay(landingNavNorms, beforeCount);
          } else if (effectiveDepthBudget >= 3 && discoveredViews.length < maxViews) {
            await exploreBranch(cRes.settledSnap, cRes.info, 2, [landingInfo.title, cRes.info.title]);
          }
        } else if (currentSnap.activeTopLayer || childCand.kind === 'popup' || childCand.kind === 'dialog') {
          await closeActiveOverlay(landingNavNorms, beforeCount);
        }
      }
    }

    for (const cand of rootNavs) {
      if (discoveredViews.length >= maxViews) {
        stopReason = 'max_views_reached';
        break;
      }
      if (checkEarlyStopNow()) break;
      if (visitedTopNames.has(cand.name)) continue;
      visitedTopNames.add(cand.name);

      if (!findMatchingElement(currentSnap, cand)) continue;

      const res = await clickAndRecord(cand, 0);
      if (checkEarlyStopNow()) {
        if (currentSnap.activeTopLayer) await closeActiveOverlay(landingNavNorms);
        break;
      }

      if (!res.entered || !res.settledSnap || !res.info) {
        if (currentSnap.activeTopLayer) {
          await closeActiveOverlay(landingNavNorms);
        }
        continue;
      }

      if (res.settledSnap.activeTopLayer) {
        await closeActiveOverlay(landingNavNorms);
      } else if (effectiveDepthBudget >= 2 && discoveredViews.length < maxViews) {
        await exploreBranch(res.settledSnap, res.info, 1, [landingInfo.title, res.info.title]);
      }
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
      reason: rootDrill.groupCapped.has(cand.name)
        ? 'group_cap'
        : stopReason !== 'completed'
        ? stopReason
        : 'max_views_reached',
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
    description: `Autonomously generated dynamic-depth (${depthMode}) smoke workflow by PushMe Explorer`,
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
    ...(activeIntent ? { intentSummary: activeIntent.summary } : {}),
    stopReason,
    ...(prunedByIntent.length > 0 ? { prunedByIntent } : {}),
    drillDecisions,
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
  let lastNoOpSig = '';
  let consecutiveNoOps = 0;

  for (let step = 1; step <= maxSteps; step++) {
    const snap = await session.captureSnapshot({ includeLayoutAudit: false });

    if (llm) {
      const appMap = session.loadedAppMap;
      const appCtx = appMap ? formatAppMapMarkdown(appMap).slice(0, 2000) : '';
      const activeIntent = session.getActiveIntent?.();
      const sys = [
        'You are an autonomous zero-screenshot Computer Use UI agent controlling Web, Electron, Tauri, or Native desktop apps via semantic UI trees.',
        'Prefer semantic refs (@eN / @osN) and structured actions (click, fill, type, select_option, press_key, scroll, navigate, go_back, upload_file).',
        'Only use coordinate fallback (click_point / drag_point with x,y) when targeting <canvas> or custom widgets without semantic controls.',
        'Given the goal, history of actions already taken, and the current semantic UI tree, decide either:',
        '1) {"done": true, "success": boolean, "summary": string}',
        '2) {"done": false, "action": {"action":"click"|"dblclick"|"right_click"|"hover"|"fill"|"type"|"select_option"|"press_key"|"scroll"|"navigate"|"go_back"|"upload_file"|"click_point"|"drag_point", "ref"?: "@eN", "url"?: "...", "files"?: ["..."], "x"?: number, "y"?: number, "toX"?: number, "toY"?: number, "value"?: "...", "key"?: "..."}, "thought": string}',
      ].join(' ');
      const user = [
        `Goal: ${goalText}`,
        activeIntent ? `Active Intent: ${activeIntent.summary}` : '',
        `History (${history.length}): ${history.join(' -> ') || '(none)'}`,
        '',
        'Current Semantic UI Tree:',
        snap.formatted.slice(0, 6000),
        appCtx ? `\nApp Context:\n${appCtx}` : '',
      ]
        .filter(Boolean)
        .join('\n');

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
        ...(plan.action.url !== undefined ? { url: plan.action.url } : {}),
        ...(plan.action.files !== undefined ? { files: plan.action.files } : {}),
        ...(plan.action.x !== undefined ? { x: plan.action.x } : {}),
        ...(plan.action.y !== undefined ? { y: plan.action.y } : {}),
        ...(plan.action.toX !== undefined ? { toX: plan.action.toX } : {}),
        ...(plan.action.toY !== undefined ? { toY: plan.action.toY } : {}),
        ...(plan.action.button !== undefined ? { button: plan.action.button } : {}),
        ...(plan.action.clickCount !== undefined ? { clickCount: plan.action.clickCount } : {}),
        value: plan.action.value,
        key: plan.action.key,
        modifiers: plan.action.modifiers,
      });
      history.push(`${plan.action.action}(${res.target ?? plan.action.url ?? plan.action.key ?? ''})`);
      if (!res.ok) {
        return {
          ok: false,
          summary: `Goal step failed: ${res.error}`,
          executedSteps,
        };
      }

      const sig = `${snap.raw.route}|${plan.action.action}|${plan.action.ref ?? ''}|${
        plan.action.x ?? ''
      },${plan.action.y ?? ''}|${plan.action.value ?? ''}|${plan.action.key ?? ''}`;
      if (!res.diff.hasChanges && res.newIpc.length === 0) {
        consecutiveNoOps = sig === lastNoOpSig ? consecutiveNoOps + 1 : 1;
        lastNoOpSig = sig;
        if (consecutiveNoOps >= 2) {
          return {
            ok: false,
            summary: `Aborted goal loop: action "${plan.action.action}" repeated twice consecutively with no observable UI or IPC changes.`,
            executedSteps,
          };
        }
      } else {
        consecutiveNoOps = 0;
        lastNoOpSig = '';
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
