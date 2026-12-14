import { isNavNoiseLabel, normalizePageSegment, type LogicalPageInfo } from '../live/page-tracker.js';
import { formatSemanticSnapshot } from '../probe/snapshot-formatter.js';
import type {
  DrillCandidate,
  DrillCandidateKind,
  DrillDownDecision,
  IntentProfile,
  RawUiSnapshot,
  SemanticElement,
  SemanticTreeNode,
} from '../types.js';
import { scoreElementAgainstIntent } from './intent-analyzer.js';
import type { LlmClient } from './llm-client.js';

const DESTRUCTIVE_RE =
  /删除|清除|重置|卸载|退出|关闭窗口|注销|销毁|清空|格式化|delete|remove|reset|uninstall|quit|exit|logout|sign out|close window|destroy|wipe/i;

const DIALOG_TRIGGER_RE =
  /^(添加|新建|创建|导入|配置|设置|编辑|Add|New|Create|Import|Configure|Edit)/i;

const DETAIL_TRIGGER_RE =
  /^(查看|详情|管理|配置|高级|规则|编辑|打开|设置|view|detail|open|manage|configure|advanced|rules|edit|inspect|show)|详情|高级|规则|details?|advanced|rules/i;

const BACK_NAV_RE = /^(返回|back(\s+to)?)/i;

const CLICKABLE_ROLES = new Set(['button', 'link', 'tab', 'menuitem', 'treeitem']);

interface TreeContextSets {
  navLandmarkRefs: Set<string>;
  navLandmarkNames: Set<string>;
  tableOrRowRefs: Set<string>;
  mainRefs: Set<string>;
}

function collectTreeContextSets(tree: SemanticTreeNode[]): TreeContextSets {
  const navLandmarkRefs = new Set<string>();
  const navLandmarkNames = new Set<string>();
  const tableOrRowRefs = new Set<string>();
  const mainRefs = new Set<string>();

  const walk = (
    nodes: SemanticTreeNode[],
    ctx: { inNav: boolean; inTable: boolean; inMain: boolean }
  ) => {
    for (const n of nodes) {
      const nextNav = ctx.inNav || n.role === 'navigation' || n.role === 'menubar';
      const nextTable =
        ctx.inTable || n.kind === 'table' || n.kind === 'row' || n.role === 'table' || n.role === 'grid' || n.role === 'row';
      const nextMain = ctx.inMain || n.role === 'main';

      if (n.kind === 'interactive') {
        if (nextNav) {
          if (n.ref) navLandmarkRefs.add(n.ref);
          if (n.name) navLandmarkNames.add(n.name);
        }
        if (nextTable && n.ref) tableOrRowRefs.add(n.ref);
        if (nextMain && n.ref) mainRefs.add(n.ref);
      }

      if (n.children) {
        walk(n.children, { inNav: nextNav, inTable: nextTable, inMain: nextMain });
      }
    }
  };

  walk(tree, { inNav: false, inTable: false, inMain: false });
  return { navLandmarkRefs, navLandmarkNames, tableOrRowRefs, mainRefs };
}

function isSafeCandidateBase(el: SemanticElement, allowDestructive: boolean): boolean {
  if (el.states.disabled) return false;
  if (!el.name || el.name.trim().length === 0) return false;
  const trimmed = el.name.trim();
  if (isNavNoiseLabel(trimmed)) return false;
  if (BACK_NAV_RE.test(trimmed)) return false;
  if (!allowDestructive && DESTRUCTIVE_RE.test(trimmed)) return false;
  return true;
}

function normalizeClusterPattern(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '#')
    .replace(/\b\d{4}[-/]\d{1,2}[-/]\d{1,2}\b/g, '#')
    .replace(/\d+/g, '#')
    .replace(/\s+/g, ' ');
}

function basePriorityForKind(kind: DrillCandidateKind): number {
  switch (kind) {
    case 'nav':
      return 90;
    case 'sub_nav':
      return 88;
    case 'tab':
      return 84;
    case 'disclosure':
      return 78;
    case 'popup':
      return 74;
    case 'dialog':
      return 70;
    case 'detail_item':
      return 64;
    case 'control':
      return 50;
  }
}

export function extractDrillCandidates(
  snapshot: RawUiSnapshot,
  opts: {
    depth: number;
    landingNavNorms: Set<string>;
    visitedNavNorms: Set<string>;
    allowDestructive: boolean;
    includeDialogs: boolean;
    intentProfile?: IntentProfile | null;
  }
): {
  candidates: DrillCandidate[];
  elementByRef: Map<string, SemanticElement>;
  noiseLabels: string[];
} {
  const ctx = collectTreeContextSets(snapshot.tree);
  const elementByRef = new Map<string, SemanticElement>(snapshot.elements.map((e) => [e.ref, e]));
  const noiseLabels: string[] = [];
  const candidates: DrillCandidate[] = [];
  const seenRefs = new Set<string>();
  const topLayerActive = Boolean(snapshot.activeTopLayer);

  const pushCandidate = (
    el: SemanticElement,
    kind: DrillCandidateKind,
    rationale: string
  ) => {
    if (seenRefs.has(el.ref)) return;
    seenRefs.add(el.ref);
    const relevance = opts.intentProfile
      ? scoreElementAgainstIntent(el, opts.intentProfile)
      : null;
    if (relevance && relevance.decision === 'skip' && relevance.reason === 'excluded by intent') {
      return;
    }
    candidates.push({
      ref: el.ref,
      name: el.name.trim(),
      role: el.role,
      kind,
      locator: el.locator,
      priority: basePriorityForKind(kind),
      intentScore: relevance ? relevance.score : 0.5,
      rationale: relevance && relevance.matchedKeywords.length > 0
        ? `${rationale}; intent=${relevance.matchedKeywords.join(',')}`
        : rationale,
    });
  };

  for (const el of snapshot.elements) {
    if (el.name && isNavNoiseLabel(el.name)) {
      noiseLabels.push(el.name.trim());
    }
    if (!isSafeCandidateBase(el, opts.allowDestructive)) continue;

    // When a modal/top-layer is open, ignore occluded background elements
    if (topLayerActive && el.states.occludedBy) continue;

    const norm = normalizePageSegment(el.name);
    const inNav = ctx.navLandmarkRefs.has(el.ref) || ctx.navLandmarkNames.has(el.name);
    const isClickable = CLICKABLE_ROLES.has(el.role);
    const isExternalLink = Boolean(el.href && /^https?:\/\//i.test(el.href));

    // 1. Navigation / sub-navigation
    if (!topLayerActive && inNav && isClickable) {
      if (opts.depth === 0) {
        pushCandidate(el, 'nav', 'top-level landmark navigation');
      } else if (!opts.landingNavNorms.has(norm) && !opts.visitedNavNorms.has(norm)) {
        pushCandidate(el, 'sub_nav', 'dynamic sub-navigation item');
      }
      continue;
    }

    // 2. Unselected tabs
    if (el.role === 'tab' && !el.states.selected) {
      if (!opts.visitedNavNorms.has(norm)) {
        pushCandidate(el, 'tab', 'unselected in-page tab');
      }
      continue;
    }

    // 3. Collapsed disclosures / treeitems
    if ((el.states.expanded === false || el.role === 'treeitem') && !opts.visitedNavNorms.has(norm)) {
      pushCandidate(el, 'disclosure', 'collapsed disclosure / treeitem');
      continue;
    }

    // 4. Popup menu/dialog triggers
    if (el.states.hasPopup && el.states.hasPopup !== 'dialog' && !opts.visitedNavNorms.has(norm)) {
      pushCandidate(el, 'popup', `popup trigger (${el.states.hasPopup})`);
      continue;
    }

    // 5. Safe dialog / drawer triggers
    if (
      !topLayerActive &&
      opts.includeDialogs &&
      el.role === 'button' &&
      !inNav &&
      (el.states.hasPopup === 'dialog' || DIALOG_TRIGGER_RE.test(el.name.trim())) &&
      !opts.visitedNavNorms.has(norm)
    ) {
      pushCandidate(el, 'dialog', 'safe dialog/drawer trigger');
      continue;
    }

    // 6. Detail links / table row actions / nested drill buttons
    if (
      !topLayerActive &&
      opts.depth > 0 &&
      isClickable &&
      !inNav &&
      !isExternalLink &&
      !opts.visitedNavNorms.has(norm)
    ) {
      const inTable = ctx.tableOrRowRefs.has(el.ref);
      const isDetailLabel = DETAIL_TRIGGER_RE.test(el.name.trim());
      if (el.role === 'link' || inTable || isDetailLabel) {
        pushCandidate(
          el,
          'detail_item',
          inTable ? 'table/row detail trigger' : el.role === 'link' ? 'in-page link' : 'detail action trigger'
        );
      }
    }
  }

  // Fallback when landing view has zero navigation landmarks (e.g. minimal single-page utility)
  if (!topLayerActive && opts.depth === 0 && !candidates.some((c) => c.kind === 'nav')) {
    const existingRefs = new Set(candidates.map((c) => c.ref));
    for (const el of snapshot.elements) {
      if (existingRefs.has(el.ref)) continue;
      if (!isSafeCandidateBase(el, opts.allowDestructive)) continue;
      if (!CLICKABLE_ROLES.has(el.role)) continue;
      if (el.href && /^https?:\/\//i.test(el.href)) continue;
      pushCandidate(el, 'nav', 'non-landmark primary clickable fallback');
    }
  }

  return { candidates, elementByRef, noiseLabels };
}

export function orderNavCandidatesBalanced(
  navCandidates: DrillCandidate[],
  elementByRef: Map<string, SemanticElement>,
  maxPerGroup: number
): { ordered: DrillCandidate[]; groupCapped: Set<string>; overflow: DrillCandidate[] } {
  if (navCandidates.length === 0) {
    return { ordered: [], groupCapped: new Set(), overflow: [] };
  }

  const sorted = [...navCandidates].sort((a, b) => {
    const ya = elementByRef.get(a.ref)?.bbox.y ?? 0;
    const yb = elementByRef.get(b.ref)?.bbox.y ?? 0;
    return ya - yb;
  });

  const groups: DrillCandidate[][] = [];
  let current: DrillCandidate[] = [];

  for (const cand of sorted) {
    if (current.length === 0) {
      current.push(cand);
      continue;
    }
    const prevEl = elementByRef.get(current[current.length - 1].ref);
    const currEl = elementByRef.get(cand.ref);
    if (!prevEl || !currEl) {
      current.push(cand);
      continue;
    }
    const prevVisible = prevEl.states.inViewport !== false;
    const currVisible = currEl.states.inViewport !== false;
    const yGap = currEl.bbox.y - (prevEl.bbox.y + prevEl.bbox.height);
    const gapThreshold = Math.max(24, prevEl.bbox.height * 1.4);
    if (prevVisible !== currVisible || yGap > gapThreshold) {
      groups.push(current);
      current = [cand];
    } else {
      current.push(cand);
    }
  }
  if (current.length > 0) groups.push(current);

  const rankedGroups = [...groups].sort((a, b) => a.length - b.length);
  const primary: DrillCandidate[] = [];
  const overflow: DrillCandidate[] = [];
  const groupCapped = new Set<string>();

  for (let idx = 0; idx < maxPerGroup; idx++) {
    for (const grp of rankedGroups) {
      if (idx < grp.length) primary.push(grp[idx]);
    }
  }

  for (const grp of rankedGroups) {
    for (let idx = maxPerGroup; idx < grp.length; idx++) {
      groupCapped.add(grp[idx].name);
      overflow.push(grp[idx]);
    }
  }

  return { ordered: [...primary, ...overflow], groupCapped, overflow };
}

export function clusterIsomorphicCandidates(
  candidates: DrillCandidate[],
  elementByRef: Map<string, SemanticElement>,
  opts: { depth: number; maxPerGroup: number }
): {
  clustered: DrillCandidate[];
  skipped: DrillDownDecision['skippedTargets'];
  groupCapped: Set<string>;
} {
  const navAtRoot = opts.depth === 0 ? candidates.filter((c) => c.kind === 'nav') : [];
  const others = opts.depth === 0 ? candidates.filter((c) => c.kind !== 'nav') : candidates;

  const { ordered: orderedNav, groupCapped } = orderNavCandidatesBalanced(
    navAtRoot,
    elementByRef,
    opts.maxPerGroup
  );

  // Cluster isomorphic non-nav siblings (e.g. 20 identical "Edit" row buttons or "Item 1..20")
  const clusters = new Map<string, DrillCandidate[]>();
  for (const cand of others) {
    const key = `${cand.kind}::${cand.role}::${normalizeClusterPattern(cand.name)}`;
    const arr = clusters.get(key) ?? [];
    arr.push(cand);
    clusters.set(key, arr);
  }

  const clusteredOthers: DrillCandidate[] = [];
  const skipped: DrillDownDecision['skippedTargets'] = [];

  for (const [clusterKey, group] of clusters.entries()) {
    if (group.length === 1) {
      clusteredOthers.push(group[0]);
      continue;
    }
    const ranked = [...group].sort((a, b) => b.intentScore - a.intentScore);
    const rep: DrillCandidate = {
      ...ranked[0],
      clusterKey,
      clusterSize: group.length,
      rationale: `${ranked[0].rationale} (representative 1/${group.length})`,
    };
    clusteredOthers.push(rep);
    for (const dup of ranked.slice(1)) {
      skipped.push({
        ref: dup.ref,
        name: dup.name,
        kind: dup.kind,
        score: dup.intentScore,
        reason: `isomorphic_cluster (representative: "${rep.name}", size=${group.length})`,
      });
    }
  }

  return {
    clustered: [...orderedNav, ...clusteredOthers],
    skipped,
    groupCapped,
  };
}

export async function analyzePageDrillDown(input: {
  snapshot: RawUiSnapshot;
  pageInfo: LogicalPageInfo;
  depth: number;
  maxDepthBudget: number;
  breadcrumb: string[];
  landingNavNorms: Set<string>;
  visitedPageKeys: Set<string>;
  visitedNavNorms: Set<string>;
  allowDestructive: boolean;
  includeDialogs: boolean;
  maxPerGroup: number;
  intentProfile?: IntentProfile | null;
  llm?: LlmClient | null;
}): Promise<{
  decision: DrillDownDecision;
  groupCapped: Set<string>;
  noiseLabels: string[];
  elementByRef: Map<string, SemanticElement>;
}> {
  const pageTitle = input.pageInfo.title || input.snapshot.title || 'View';
  const pageKey = input.pageInfo.pageKey;

  if (input.depth >= input.maxDepthBudget) {
    return {
      decision: {
        pageTitle,
        pageKey,
        depth: input.depth,
        shouldDrillDown: false,
        source: 'heuristic',
        rationale: `Reached maxDepthBudget=${input.maxDepthBudget}.`,
        selectedTargets: [],
        skippedTargets: [],
      },
      groupCapped: new Set(),
      noiseLabels: [],
      elementByRef: new Map(),
    };
  }

  const { candidates, elementByRef, noiseLabels } = extractDrillCandidates(input.snapshot, {
    depth: input.depth,
    landingNavNorms: input.landingNavNorms,
    visitedNavNorms: input.visitedNavNorms,
    allowDestructive: input.allowDestructive,
    includeDialogs: input.includeDialogs,
    intentProfile: input.intentProfile,
  });

  if (input.snapshot.activeTopLayer) {
    const innerOnly = candidates.filter(
      (c) => c.kind === 'tab' || c.kind === 'disclosure' || c.kind === 'popup'
    );
    if (innerOnly.length === 0) {
      return {
        decision: {
          pageTitle,
          pageKey,
          depth: input.depth,
          shouldDrillDown: false,
          source: 'heuristic',
          rationale: 'Top-layer overlay has no further drillable tabs or disclosures.',
          selectedTargets: [],
          skippedTargets: [],
        },
        groupCapped: new Set(),
        noiseLabels,
        elementByRef,
      };
    }
  }

  const { clustered, skipped: clusterSkipped, groupCapped } = clusterIsomorphicCandidates(
    candidates,
    elementByRef,
    { depth: input.depth, maxPerGroup: input.maxPerGroup }
  );

  const skippedTargets: DrillDownDecision['skippedTargets'] = [...clusterSkipped];
  let selectedTargets = clustered;

  const profile = input.intentProfile;
  if (profile && profile.mode !== 'full_smoke') {
    const threshold = profile.drillPolicy.relevanceThreshold;
    const directTargets = clustered.filter((c) => c.intentScore >= 0.75);

    if (profile.mode === 'targeted_action' && directTargets.length > 0) {
      for (const c of clustered) {
        if (c.intentScore < 0.75) {
          skippedTargets.push({
            ref: c.ref,
            name: c.name,
            kind: c.kind,
            score: c.intentScore,
            reason: 'pruned_by_intent (direct target already present)',
          });
        }
      }
      selectedTargets = directTargets;
    } else {
      const relevant = clustered.filter((c) => c.intentScore >= threshold);
      const pruned = clustered.filter((c) => c.intentScore < threshold);

      if (relevant.length > 0) {
        for (const p of pruned) {
          skippedTargets.push({
            ref: p.ref,
            name: p.name,
            kind: p.kind,
            score: p.intentScore,
            reason: 'pruned_by_intent',
          });
        }
        selectedTargets = relevant;
      } else if (input.depth === 0 && profile.drillPolicy.exploreNeeded) {
        // Smart container fallback on landing page: retain safe top-level nav/tab hubs so nested targets can be reached
        const containerHubs = clustered.filter((c) => c.kind === 'nav' || c.kind === 'tab');
        for (const c of clustered) {
          if (c.kind !== 'nav' && c.kind !== 'tab') {
            skippedTargets.push({
              ref: c.ref,
              name: c.name,
              kind: c.kind,
              score: c.intentScore,
              reason: 'pruned_by_intent',
            });
          }
        }
        selectedTargets = containerHubs;
      } else {
        for (const p of pruned) {
          skippedTargets.push({
            ref: p.ref,
            name: p.name,
            kind: p.kind,
            score: p.intentScore,
            reason: 'pruned_by_intent',
          });
        }
        selectedTargets = [];
      }
    }
  }

  // Sort non-root candidates by intentScore + kind priority; preserve balanced group ordering at depth 0 when not intent-filtered
  if (input.depth > 0 || (profile && profile.mode !== 'full_smoke')) {
    selectedTargets = [...selectedTargets].sort((a, b) => {
      if (Math.abs(b.intentScore - a.intentScore) > 0.05) {
        return b.intentScore - a.intentScore;
      }
      return b.priority - a.priority;
    });
  }

  if (selectedTargets.length === 0) {
    return {
      decision: {
        pageTitle,
        pageKey,
        depth: input.depth,
        shouldDrillDown: false,
        source: 'heuristic',
        rationale:
          skippedTargets.length > 0
            ? 'All remaining candidates were pruned by intent or isomorphic deduplication.'
            : 'Semantic saturation: no further drillable UI controls on this view.',
        selectedTargets: [],
        skippedTargets,
      },
      groupCapped,
      noiseLabels,
      elementByRef,
    };
  }

  // Optional LLM refinement for dynamic drill-down decision
  if (input.llm) {
    try {
      const compactTree = formatSemanticSnapshot(input.snapshot, { includeLayoutAudit: false }).slice(0, 3200);
      const sys = [
        'You are the dynamic UI drill-down planner for PushMe.',
        'Decide whether to drill deeper into the current page and which candidate controls to explore next.',
        'Avoid redundant clicks on static views or already-covered flows.',
        'Return compact JSON: {"shouldDrillDown": boolean, "rationale": string, "selectedRefs": string[], "skipped"?: [{"ref": string, "reason": string}]}.',
      ].join(' ');
      const user = [
        `Breadcrumb: ${input.breadcrumb.join(' > ') || pageTitle} (depth=${input.depth}/${input.maxDepthBudget})`,
        `Intent: ${profile ? profile.summary : 'full_smoke exploration'}`,
        `Visited views (${input.visitedPageKeys.size}): ${[...input.visitedPageKeys].slice(-10).join(', ')}`,
        'Candidates:',
        ...selectedTargets.slice(0, 20).map(
          (c) =>
            `- ${c.ref} [${c.kind}] ${c.role} "${c.name}" (intentScore=${c.intentScore}${
              c.clusterSize ? `, cluster=${c.clusterSize}` : ''
            })`
        ),
        '',
        'Current Semantic UI Snapshot:',
        compactTree,
      ].join('\n');

      const resp = await input.llm.completeJson<{
        shouldDrillDown?: boolean;
        rationale?: string;
        selectedRefs?: string[];
        skipped?: Array<{ ref?: string; reason?: string }>;
      }>(sys, user);

      const candidateByRef = new Map(selectedTargets.map((c) => [c.ref, c]));
      if (resp.shouldDrillDown === false) {
        return {
          decision: {
            pageTitle,
            pageKey,
            depth: input.depth,
            shouldDrillDown: false,
            source: 'llm',
            rationale: resp.rationale?.trim() || 'LLM determined no further drill-down is needed.',
            selectedTargets: [],
            skippedTargets: [
              ...skippedTargets,
              ...selectedTargets.map((c) => ({
                ref: c.ref,
                name: c.name,
                kind: c.kind,
                score: c.intentScore,
                reason: resp.rationale?.trim() || 'skipped by LLM drill planner',
              })),
            ],
          },
          groupCapped,
          noiseLabels,
          elementByRef,
        };
      }

      if (Array.isArray(resp.selectedRefs) && resp.selectedRefs.length > 0) {
        const chosen: DrillCandidate[] = [];
        const chosenSet = new Set<string>();
        for (const r of resp.selectedRefs) {
          const hit = candidateByRef.get(r);
          if (hit && !chosenSet.has(r)) {
            chosenSet.add(r);
            chosen.push(hit);
          }
        }
        if (chosen.length > 0) {
          const skipReasonByRef = new Map(
            (resp.skipped ?? [])
              .filter((s): s is { ref: string; reason?: string } => Boolean(s.ref))
              .map((s) => [s.ref, s.reason || 'skipped by LLM drill planner'])
          );
          for (const c of selectedTargets) {
            if (!chosenSet.has(c.ref)) {
              skippedTargets.push({
                ref: c.ref,
                name: c.name,
                kind: c.kind,
                score: c.intentScore,
                reason: skipReasonByRef.get(c.ref) || 'not selected by LLM drill planner',
              });
            }
          }
          return {
            decision: {
              pageTitle,
              pageKey,
              depth: input.depth,
              shouldDrillDown: true,
              source: 'llm',
              rationale: resp.rationale?.trim() || `LLM selected ${chosen.length} drill target(s).`,
              selectedTargets: chosen,
              skippedTargets,
            },
            groupCapped,
            noiseLabels,
            elementByRef,
          };
        }
      }
    } catch {
      // Fallback cleanly to heuristic drill decision
    }
  }

  return {
    decision: {
      pageTitle,
      pageKey,
      depth: input.depth,
      shouldDrillDown: true,
      source: 'heuristic',
      rationale: `Selected ${selectedTargets.length} dynamic drill target(s) (${[
        ...new Set(selectedTargets.map((t) => t.kind)),
      ].join(', ')}).`,
      selectedTargets,
      skippedTargets,
    },
    groupCapped,
    noiseLabels,
    elementByRef,
  };
}
