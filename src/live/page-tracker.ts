import type { RawUiSnapshot, SemanticElement, SemanticTreeNode } from '../types.js';

const SKIP_LINK_RE = /^(跳到主要内容|跳过导航|skip to (main|content))/i;
const SIDEBAR_TOGGLE_RE =
  /^(收起|展开)(侧边?栏|导航|菜单)|(collapse|expand|toggle)\s*(sidebar|nav|menu)/i;
const WINDOW_CHROME_RE =
  /^(最小化|最大化|还原|关闭)(窗口)?$|^(minimize|maximize|restore|close)(\s+window)?$/i;
const BACK_BUTTON_RE = /^(返回|back(\s+to)?)/i;
const EXTERNAL_URL_RE = /^https?:\/\//i;
const DRAG_HANDLE_RE = /拖拽排序|drag/i;
const HELP_MICRO_RE = /(怎么(同步|生效|用)|的区别)$|^(复制|copy|help|info)$/i;
const LOADING_TEXT_RE = /^(加载中|正在加载|loading|please wait)/i;

export const NON_NAV_NOISE_RE = new RegExp(
  [
    SKIP_LINK_RE.source,
    SIDEBAR_TOGGLE_RE.source,
    WINDOW_CHROME_RE.source,
    BACK_BUTTON_RE.source,
    EXTERNAL_URL_RE.source,
    DRAG_HANDLE_RE.source,
    HELP_MICRO_RE.source,
  ].join('|'),
  'i'
);

export function isNavNoiseLabel(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed) return true;
  return (
    SKIP_LINK_RE.test(trimmed) ||
    SIDEBAR_TOGGLE_RE.test(trimmed) ||
    WINDOW_CHROME_RE.test(trimmed) ||
    BACK_BUTTON_RE.test(trimmed) ||
    EXTERNAL_URL_RE.test(trimmed) ||
    DRAG_HANDLE_RE.test(trimmed) ||
    HELP_MICRO_RE.test(trimmed)
  );
}

export function normalizePageSegment(s: string): string {
  const collapsed = s.trim().replace(/\s+/g, ' ');
  const withoutBadge = collapsed.replace(/\s+\d+$/, '').trim();
  const effective = withoutBadge.length > 0 ? withoutBadge : collapsed;
  return effective.toLowerCase();
}

export interface DiscoveredNavCandidate {
  name: string;
  normalizedName: string;
  kind: 'nav' | 'tab';
  parentTitle?: string;
}

export interface LogicalPageInfo {
  pageKey: string;
  title: string;
  segments: string[];
  depth: number;
  route: string;
  navActive?: string;
  navSectionTitle?: string;
  mainHeading?: string;
  selectedTab?: string;
  topLayerName?: string;
  isLoading: boolean;
  discoveredNavItems: DiscoveredNavCandidate[];
}

function collectTreeText(node: SemanticTreeNode): string {
  const parts: string[] = [];
  if (node.text) parts.push(node.text);
  if (node.name && !node.text) parts.push(node.name);
  if (node.children) {
    for (const c of node.children) {
      const childText = collectTreeText(c);
      if (childText) parts.push(childText);
    }
  }
  return parts.join(' ').trim();
}

function findNodeLoadingText(nodes: SemanticTreeNode[]): boolean {
  for (const node of nodes) {
    if (node.kind === 'alert' || node.role === 'status' || node.kind === 'text') {
      const txt = collectTreeText(node);
      if (txt && LOADING_TEXT_RE.test(txt)) {
        return true;
      }
    }
    if (node.children && findNodeLoadingText(node.children)) {
      return true;
    }
  }
  return false;
}

function countInteractiveInNodes(nodes: SemanticTreeNode[]): number {
  let count = 0;
  for (const node of nodes) {
    if (node.kind === 'interactive') count++;
    if (node.children) count += countInteractiveInNodes(node.children);
  }
  return count;
}

function findMainNodes(nodes: SemanticTreeNode[]): SemanticTreeNode[] {
  const mains: SemanticTreeNode[] = [];
  for (const node of nodes) {
    if (node.role === 'main') {
      mains.push(node);
    } else if (node.children) {
      mains.push(...findMainNodes(node.children));
    }
  }
  return mains;
}

export function isTransientLoadingSnapshot(snapshot: RawUiSnapshot): boolean {
  if (snapshot.tree.length === 0 && snapshot.stats.totalInteractive === 0) {
    return true;
  }
  const mainNodes = findMainNodes(snapshot.tree);
  if (mainNodes.length > 0) {
    const mainInteractive = countInteractiveInNodes(mainNodes);
    if (mainInteractive === 0 && findNodeLoadingText(mainNodes)) {
      return true;
    }
  } else if (snapshot.stats.totalInteractive === 0 && findNodeLoadingText(snapshot.tree)) {
    return true;
  }
  return false;
}

function isCurrentNavNode(node: SemanticTreeNode, el?: SemanticElement): boolean {
  const cur = el?.states.current;
  if (cur === 'page' || cur === 'true' || cur === 'location') return true;
  return Boolean(node.flags?.some((f) => f.startsWith('current=')));
}

function isSelectedTabNode(node: SemanticTreeNode, el?: SemanticElement): boolean {
  if (el?.states.selected) return true;
  return Boolean(node.flags?.includes('selected'));
}

export function extractLogicalPageInfo(snapshot: RawUiSnapshot): LogicalPageInfo {
  const isLoading = isTransientLoadingSnapshot(snapshot);
  const elByRef = new Map(snapshot.elements.map((e) => [e.ref, e]));

  let navActive: string | undefined;
  let navSectionTitle: string | undefined;
  let mainHeading: string | undefined;
  let mainH2Fallback: string | undefined;
  let globalHeadingFallback: string | undefined;
  let selectedTab: string | undefined;
  let topLayerName: string | undefined = snapshot.activeTopLayer?.name?.trim() || undefined;

  const rawNavItems: Array<{ name: string; kind: 'nav' | 'tab'; parentTitle?: string }> = [];
  const navRoles = new Set(['button', 'link', 'tab', 'menuitem']);

  const scanNavSubtree = (nodes: SemanticTreeNode[]) => {
    let sawBackInNav = false;
    const walkNav = (list: SemanticTreeNode[]) => {
      for (const node of list) {
        if (node.kind === 'interactive' && node.name && navRoles.has(node.role)) {
          const trimmedName = node.name.trim();
          if (BACK_BUTTON_RE.test(trimmedName)) {
            sawBackInNav = true;
          } else if (!isNavNoiseLabel(trimmedName)) {
            const el = node.ref ? elByRef.get(node.ref) : undefined;
            if (!navActive && isCurrentNavNode(node, el)) {
              navActive = trimmedName;
            }
            rawNavItems.push({ name: trimmedName, kind: 'nav' });
          }
        } else if (sawBackInNav && !navSectionTitle && (node.kind === 'text' || node.kind === 'heading')) {
          const txt = (node.text ?? node.name ?? '').trim();
          const appTitle = snapshot.title?.trim();
          if (
            txt &&
            txt !== appTitle &&
            !/^v?\d+\.\d+/i.test(txt) &&
            !(appTitle && txt.toLowerCase().startsWith(appTitle.toLowerCase()))
          ) {
            navSectionTitle = txt;
          }
        }
        if (node.children) walkNav(node.children);
      }
    };
    walkNav(nodes);
  };

  const walkTree = (nodes: SemanticTreeNode[], ctx: { inMain: boolean; inDialog: boolean }) => {
    for (const node of nodes) {
      if (node.kind === 'dialog') {
        if (!topLayerName) {
          topLayerName = node.name?.trim() || undefined;
          if (!topLayerName && node.children) {
            const firstH = node.children.find((c) => c.kind === 'heading' && c.text);
            if (firstH?.text) topLayerName = firstH.text.trim();
          }
        }
        if (node.children) walkTree(node.children, { inMain: ctx.inMain, inDialog: true });
        continue;
      }

      if (!ctx.inDialog && (node.role === 'navigation' || node.role === 'menubar')) {
        if (node.children) scanNavSubtree(node.children);
        continue;
      }

      const nextInMain = ctx.inMain || node.role === 'main';
      if (!ctx.inDialog) {
        if (node.kind === 'heading' && node.text) {
          const hText = node.text.trim();
          if (hText) {
            if (nextInMain) {
              if ((node.level ?? 2) === 1 && !mainHeading) mainHeading = hText;
              else if ((node.level ?? 2) === 2 && !mainH2Fallback) mainH2Fallback = hText;
            } else if (!globalHeadingFallback) {
              globalHeadingFallback = hText;
            }
          }
        }

        if (node.kind === 'interactive' && node.role === 'tab' && node.name) {
          const tabName = node.name.trim();
          if (!isNavNoiseLabel(tabName)) {
            const el = node.ref ? elByRef.get(node.ref) : undefined;
            if (!selectedTab && isSelectedTabNode(node, el)) {
              selectedTab = tabName;
            }
            rawNavItems.push({ name: tabName, kind: 'tab' });
          }
        }
      }

      if (node.children) {
        walkTree(node.children, { inMain: nextInMain, inDialog: ctx.inDialog });
      }
    }
  };

  walkTree(snapshot.tree, { inMain: false, inDialog: false });

  if (!mainHeading) {
    mainHeading = mainH2Fallback ?? globalHeadingFallback;
  }

  // Detect overlay/drawer subviews without semantic role="dialog"
  if (!topLayerName) {
    const occludedCount = snapshot.layoutIssues.filter((i) => i.type === 'occluded').length;
    if (occludedCount >= 3) {
      const hasReturnBtn = snapshot.elements.some(
        (el) =>
          el.role === 'button' &&
          el.states.inViewport !== false &&
          !el.states.occludedBy &&
          /^(返回.+|Back to .+)$/i.test(el.name.trim())
      );
      if (hasReturnBtn) {
        const unoccludedBox = snapshot.elements.find(
          (el) =>
            (el.role === 'textbox' || el.role === 'searchbox') &&
            el.states.inViewport !== false &&
            !el.states.occludedBy &&
            (el.name?.trim() || el.placeholder?.trim())
        );
        const label = unoccludedBox?.name?.trim() || unoccludedBox?.placeholder?.trim() || 'Overlay';
        topLayerName = label.length > 32 ? `${label.slice(0, 31)}…` : label;
      }
    }
  }

  const route = snapshot.route || '/';
  const segments: string[] = [];
  const seenSegNorm = new Set<string>();
  const pushSegment = (seg?: string) => {
    const trimmed = seg?.trim();
    if (!trimmed) return;
    const norm = normalizePageSegment(trimmed);
    if (!norm || seenSegNorm.has(norm)) return;
    seenSegNorm.add(norm);
    segments.push(trimmed);
  };

  if (navSectionTitle) {
    pushSegment(navSectionTitle);
  }
  if (
    navActive &&
    mainHeading &&
    normalizePageSegment(navActive) !== normalizePageSegment(mainHeading)
  ) {
    pushSegment(navActive);
    pushSegment(mainHeading);
  } else {
    const fallbackRoute =
      route && route !== '/' && route !== 'about:blank' ? route : undefined;
    pushSegment(mainHeading || navActive || fallbackRoute || snapshot.title || 'Home');
  }
  if (selectedTab) {
    pushSegment(selectedTab);
  }
  if (topLayerName) {
    pushSegment(topLayerName);
  }

  const title = segments.join(' > ');
  const keySegments = segments.map(normalizePageSegment).join(' > ');
  const hasExplicitRoute = Boolean(route && route !== '/' && route !== 'about:blank');
  const pageKey =
    hasExplicitRoute && !segments.some((s) => s === route)
      ? `${route}::${keySegments}`
      : keySegments;

  const tabParent = mainHeading || navActive;
  const discoveredMap = new Map<string, DiscoveredNavCandidate>();
  for (const item of rawNavItems) {
    const normalizedName = normalizePageSegment(item.name);
    const parentTitle = item.kind === 'nav' ? navSectionTitle : tabParent;
    const key = `${item.kind}::${parentTitle ? normalizePageSegment(parentTitle) : ''}::${normalizedName}`;
    if (!discoveredMap.has(key)) {
      discoveredMap.set(key, {
        name: item.name,
        normalizedName,
        kind: item.kind,
        ...(parentTitle ? { parentTitle } : {}),
      });
    }
  }

  return {
    pageKey,
    title,
    segments,
    depth: Math.max(0, segments.length - 1),
    route,
    navActive,
    navSectionTitle,
    mainHeading,
    selectedTab,
    topLayerName,
    isLoading,
    discoveredNavItems: [...discoveredMap.values()],
  };
}
