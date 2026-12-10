import type {
  BoundingBox,
  ElementRelationMetrics,
  ElementStyleInspection,
  LayoutIssue,
  OsUiaElement,
  OsWindowInfo,
  RawUiSnapshot,
  SemanticElement,
  SemanticLocator,
  SemanticTreeNode,
  UxAuditReport,
} from '../types.js';

const ROLE_MAP: Record<string, string> = {
  // Windows UIA ControlTypes
  button: 'button',
  splitbutton: 'button',
  edit: 'textbox',
  document: 'textbox',
  checkbox: 'checkbox',
  radiobutton: 'radio',
  combobox: 'combobox',
  list: 'listbox',
  listitem: 'listitem',
  menu: 'menu',
  menubar: 'menubar',
  menuitem: 'menuitem',
  tab: 'tablist',
  tabitem: 'tab',
  tree: 'tree',
  treeitem: 'treeitem',
  hyperlink: 'link',
  slider: 'slider',
  spinner: 'spinbutton',
  text: 'text',
  window: 'dialog',
  toolbar: 'toolbar',
  table: 'table',
  datagrid: 'table',
  dataitem: 'row',
  group: 'group',
  pane: 'group',
  titlebar: 'banner',
  statusbar: 'status',
  // macOS AX Roles
  axbutton: 'button',
  axtextfield: 'textbox',
  axsecuretextfield: 'textbox',
  axtextarea: 'textbox',
  axsearchfield: 'searchbox',
  axcheckbox: 'checkbox',
  axradiobutton: 'radio',
  axpopupbutton: 'combobox',
  axcombobox: 'combobox',
  axmenuitem: 'menuitem',
  axmenubar: 'menubar',
  axmenu: 'menu',
  axtabgroup: 'tablist',
  axradiogroup: 'group',
  axstatictext: 'text',
  axlink: 'link',
  axslider: 'slider',
  axincrementor: 'spinbutton',
  axwindow: 'dialog',
  axsheet: 'dialog',
  axtoolbar: 'toolbar',
  axtable: 'table',
  axrow: 'row',
  axoutline: 'tree',
  axlist: 'listbox',
  axgroup: 'group',
  axscrollarea: 'region',
};

const INTERACTIVE_NATIVE_ROLES = new Set([
  'button',
  'textbox',
  'searchbox',
  'combobox',
  'checkbox',
  'radio',
  'switch',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'slider',
  'spinbutton',
  'treeitem',
  'listitem',
  'link',
]);

const INTERACTIVE_PATTERNS = new Set([
  'Invoke',
  'Value',
  'Toggle',
  'SelectionItem',
  'ExpandCollapse',
  'RangeValue',
  'AXPress',
  'AXConfirm',
  'AXIncrement',
  'AXDecrement',
]);

const HIT_TARGET_ROLES = new Set([
  'button',
  'link',
  'tab',
  'checkbox',
  'radio',
  'switch',
  'menuitem',
]);

export function normalizeNativeRole(controlTypeOrAxRole: string): string {
  const clean = controlTypeOrAxRole.trim().toLowerCase().replace(/^controltype\./, '');
  return ROLE_MAP[clean] ?? 'generic';
}

function isInteractiveControl(ctrl: OsUiaElement, role: string): boolean {
  if (INTERACTIVE_NATIVE_ROLES.has(role)) return true;
  return ctrl.patterns.some((p) => INTERACTIVE_PATTERNS.has(p));
}

function isBoxContained(outer: BoundingBox, inner: BoundingBox): boolean {
  return (
    inner.x >= outer.x - 2 &&
    inner.y >= outer.y - 2 &&
    inner.x + inner.width <= outer.x + outer.width + 2 &&
    inner.y + inner.height <= outer.y + outer.height + 2
  );
}

export function buildNativeSnapshot(
  windowInfo: OsWindowInfo,
  controls: OsUiaElement[],
  includeLayoutAudit = true,
  includeTreeBbox = false
): { snapshot: RawUiSnapshot; refToControl: Map<string, OsUiaElement> } {
  const elements: SemanticElement[] = [];
  const refToControl = new Map<string, OsUiaElement>();
  const roleNameCounter = new Map<string, number>();
  const layoutIssues: LayoutIssue[] = [];
  let activeElementRef: string | undefined;

  const rootNode: SemanticTreeNode = {
    kind: windowInfo.className === '#32770' ? 'dialog' : 'landmark',
    role: windowInfo.className === '#32770' ? 'dialog' : 'region',
    name: windowInfo.title || windowInfo.className || 'Native Window',
    ...(includeTreeBbox ? { bbox: windowInfo.bbox } : {}),
    children: [],
  };

  const stack: Array<{ depth: number; node: SemanticTreeNode }> = [{ depth: -1, node: rootNode }];
  const elementMeta: Array<{ el: SemanticElement; depth: number }> = [];

  for (const ctrl of controls) {
    const mappedRole = normalizeNativeRole(ctrl.controlType);
    const interactive = isInteractiveControl(ctrl, mappedRole);

    while (stack.length > 1 && stack[stack.length - 1].depth >= ctrl.depth) {
      stack.pop();
    }
    const parentNode = stack[stack.length - 1].node;
    parentNode.children ??= [];

    if (interactive) {
      const effectiveRole = mappedRole === 'generic' || mappedRole === 'text' ? 'button' : mappedRole;
      const ref = `@e${elements.length + 1}`;
      const name = ctrl.name ?? '';
      const key = `${effectiveRole}::${name}`;
      const idx = roleNameCounter.get(key) ?? 0;
      roleNameCounter.set(key, idx + 1);

      if (ctrl.focused) activeElementRef = ref;

      const states: SemanticElement['states'] = {
        inViewport: !ctrl.offscreen,
        ...(!ctrl.enabled ? { disabled: true } : {}),
        ...(ctrl.checked !== undefined ? { checked: ctrl.checked } : {}),
        ...(ctrl.selected !== undefined ? { selected: ctrl.selected } : {}),
        ...(ctrl.expanded !== undefined ? { expanded: ctrl.expanded } : {}),
        ...(ctrl.readonly ? { readonly: true } : {}),
        ...(ctrl.focused ? { focused: true } : {}),
      };

      const item: SemanticElement = {
        ref,
        role: effectiveRole,
        tag: ctrl.controlType.toLowerCase(),
        name,
        ...(ctrl.value !== undefined ? { value: ctrl.value } : {}),
        ...(ctrl.automationId ? { testId: ctrl.automationId } : {}),
        states,
        bbox: ctrl.bbox,
        locator: {
          ...(ctrl.automationId ? { testId: ctrl.automationId } : {}),
          role: effectiveRole,
          ...(name ? { name } : {}),
          tag: ctrl.controlType.toLowerCase(),
          ...(idx > 0 ? { index: idx } : {}),
        },
      };

      elements.push(item);
      refToControl.set(ref, ctrl);
      elementMeta.push({ el: item, depth: ctrl.depth });

      const flags: string[] = [];
      if (states.disabled) flags.push('disabled');
      if (states.checked === true) flags.push('checked');
      if (states.checked === false) flags.push('unchecked');
      if (states.selected) flags.push('selected');
      if (states.expanded === true) flags.push('expanded');
      if (states.expanded === false) flags.push('collapsed');
      if (states.readonly) flags.push('readonly');
      if (states.focused) flags.push('focused');
      if (!states.inViewport) flags.push('offscreen');

      const node: SemanticTreeNode = {
        kind: 'interactive',
        role: effectiveRole,
        ref,
        ...(name ? { name } : {}),
        ...(ctrl.value !== undefined ? { value: ctrl.value } : {}),
        ...(ctrl.automationId ? { testId: ctrl.automationId } : {}),
        ...(flags.length > 0 ? { flags } : {}),
        ...(includeTreeBbox ? { bbox: ctrl.bbox } : {}),
      };
      parentNode.children.push(node);
      stack.push({ depth: ctrl.depth, node });
    } else if (mappedRole === 'text' && ctrl.name) {
      parentNode.children.push({
        kind: 'text',
        role: 'text',
        text: ctrl.name,
        ...(includeTreeBbox ? { bbox: ctrl.bbox } : {}),
      });
    } else if (mappedRole === 'table') {
      const node: SemanticTreeNode = {
        kind: 'table',
        role: 'table',
        ...(ctrl.name ? { name: ctrl.name } : {}),
        ...(includeTreeBbox ? { bbox: ctrl.bbox } : {}),
        children: [],
      };
      parentNode.children.push(node);
      stack.push({ depth: ctrl.depth, node });
    } else if (mappedRole === 'row') {
      const node: SemanticTreeNode = {
        kind: 'row',
        role: 'row',
        ...(ctrl.name ? { text: ctrl.name } : {}),
        ...(includeTreeBbox ? { bbox: ctrl.bbox } : {}),
        children: [],
      };
      parentNode.children.push(node);
      stack.push({ depth: ctrl.depth, node });
    } else if (mappedRole === 'dialog' || mappedRole === 'toolbar' || mappedRole === 'menu' || mappedRole === 'tablist') {
      const node: SemanticTreeNode = {
        kind: mappedRole === 'dialog' ? 'dialog' : 'landmark',
        role: mappedRole,
        ...(ctrl.name ? { name: ctrl.name } : {}),
        ...(includeTreeBbox ? { bbox: ctrl.bbox } : {}),
        children: [],
      };
      parentNode.children.push(node);
      stack.push({ depth: ctrl.depth, node });
    }
  }

  if (includeLayoutAudit) {
    const winBox = windowInfo.bbox;
    const visibleMeta = elementMeta.filter(
      ({ el }) => el.states.inViewport && el.bbox.width > 0 && el.bbox.height > 0
    );

    for (const { el } of visibleMeta) {
      const b = el.bbox;
      if (!el.states.disabled && HIT_TARGET_ROLES.has(el.role) && (b.width < 24 || b.height < 24)) {
        layoutIssues.push({
          type: 'small_target',
          severity: 'warning',
          ref: el.ref,
          target: `${el.role}${el.name ? ` "${el.name}"` : ''}`,
          detail: `Native control is ${b.width}x${b.height}px (recommended >= 24x24px)`,
          bbox: b,
          suggestion: 'Increase native control minimum width/height to at least 24x24px.',
        });
      }

      if (
        winBox.width > 0 &&
        winBox.height > 0 &&
        (b.x < winBox.x - 4 ||
          b.y < winBox.y - 4 ||
          b.x + b.width > winBox.x + winBox.width + 4 ||
          b.y + b.height > winBox.y + winBox.height + 4)
      ) {
        layoutIssues.push({
          type: 'clipped_overlay',
          severity: 'warning',
          ref: el.ref,
          target: `${el.role}${el.name ? ` "${el.name}"` : ''}`,
          detail: `Control (${b.x},${b.y} ${b.width}x${b.height}) overflows window bounds (${winBox.x},${winBox.y} ${winBox.width}x${winBox.height})`,
          bbox: b,
          suggestion: 'Adjust native container layout or docking so control fits inside window bounds.',
        });
      }
    }

    // Pairwise overlap among visible controls (skip container/child containment)
    for (let i = 0; i < visibleMeta.length; i++) {
      const a = visibleMeta[i];
      for (let j = i + 1; j < visibleMeta.length; j++) {
        const c = visibleMeta[j];
        if (isBoxContained(a.el.bbox, c.el.bbox) || isBoxContained(c.el.bbox, a.el.bbox)) {
          continue;
        }
        const ox = Math.min(a.el.bbox.x + a.el.bbox.width, c.el.bbox.x + c.el.bbox.width) - Math.max(a.el.bbox.x, c.el.bbox.x);
        const oy = Math.min(a.el.bbox.y + a.el.bbox.height, c.el.bbox.y + c.el.bbox.height) - Math.max(a.el.bbox.y, c.el.bbox.y);
        if (ox >= 4 && oy >= 4) {
          const area = ox * oy;
          const minArea = Math.min(a.el.bbox.width * a.el.bbox.height, c.el.bbox.width * c.el.bbox.height);
          if (minArea > 0 && area / minArea >= 0.15) {
            layoutIssues.push({
              type: 'overlap',
              severity: 'error',
              ref: a.el.ref,
              target: `${a.el.ref} & ${c.el.ref}`,
              detail: `${a.el.role} "${a.el.name}" overlaps ${c.el.role} "${c.el.name}" by ${Math.round(ox)}x${Math.round(oy)}px`,
              bbox: a.el.bbox,
              suggestion: 'Adjust native control bounds/anchoring to eliminate overlap.',
            });
          }
        }
      }
    }

    // Horizontal sibling alignment check by depth
    const byDepth = new Map<number, SemanticElement[]>();
    for (const { el, depth } of visibleMeta) {
      const arr = byDepth.get(depth) ?? [];
      arr.push(el);
      byDepth.set(depth, arr);
    }
    for (const items of byDepth.values()) {
      if (items.length < 2) continue;
      const sorted = [...items].sort((x, y) => x.bbox.y + x.bbox.height / 2 - (y.bbox.y + y.bbox.height / 2));
      const band: SemanticElement[] = [sorted[0]];
      const baseCy = sorted[0].bbox.y + sorted[0].bbox.height / 2;
      for (let k = 1; k < sorted.length; k++) {
        const cy = sorted[k].bbox.y + sorted[k].bbox.height / 2;
        if (Math.abs(cy - baseCy) <= 14) band.push(sorted[k]);
      }
      if (band.length < 2) continue;
      const cys = band.map((r) => r.bbox.y + r.bbox.height / 2).sort((x, y) => x - y);
      const medianCy = cys[Math.floor(cys.length / 2)];
      for (const r of band) {
        const cy = r.bbox.y + r.bbox.height / 2;
        const delta = Math.round((cy - medianCy) * 10) / 10;
        if (Math.abs(delta) >= 2 && Math.abs(delta) <= 14) {
          layoutIssues.push({
            type: 'misaligned',
            severity: 'warning',
            ref: r.ref,
            target: `${r.role}${r.name ? ` "${r.name}"` : ''}`,
            detail: `Vertical center offset by ${delta > 0 ? '+' : ''}${delta}px from sibling row median`,
            bbox: r.bbox,
            suggestion: 'Align native sibling controls along a common baseline/vertical center.',
          });
        }
      }
    }
  }

  const snapshot: RawUiSnapshot = {
    capturedAt: Date.now(),
    title: windowInfo.title || windowInfo.className || 'Native Window',
    url: `native://${windowInfo.className || 'window'}/${windowInfo.handle}`,
    route: windowInfo.className ? `/${windowInfo.className}` : '/native',
    viewport: { width: windowInfo.bbox.width, height: windowInfo.bbox.height },
    ...(activeElementRef ? { activeElementRef } : {}),
    ...(windowInfo.className === '#32770'
      ? { activeTopLayer: { role: 'dialog', name: windowInfo.title || undefined } }
      : {}),
    tree: rootNode.children && rootNode.children.length > 0 ? [rootNode] : [],
    elements,
    scrollables: [],
    layoutIssues: layoutIssues.slice(0, 30),
    stats: {
      totalInteractive: elements.length,
      visibleInteractive: elements.filter((e) => e.states.inViewport).length,
      totalNodes: controls.length + 1,
    },
  };

  return { snapshot, refToControl };
}

export function matchNativeElements(
  elements: SemanticElement[],
  query: { text?: string; role?: string; testId?: string; limit?: number }
): SemanticElement[] {
  const roleFilter = query.role?.trim().toLowerCase();
  const testIdFilter = query.testId?.trim();
  const textFilter = query.text?.trim().toLowerCase();

  const matches = elements.filter((el) => {
    if (roleFilter && el.role.toLowerCase() !== roleFilter) return false;
    if (testIdFilter && el.testId !== testIdFilter) return false;
    if (textFilter) {
      const hay = `${el.name} ${el.value ?? ''} ${el.testId ?? ''}`.toLowerCase();
      if (!hay.includes(textFilter)) return false;
    }
    return true;
  });

  // Sort exact name matches before partial matches
  if (textFilter) {
    matches.sort((a, b) => {
      const aExact = a.name.trim().toLowerCase() === textFilter ? 0 : 1;
      const bExact = b.name.trim().toLowerCase() === textFilter ? 0 : 1;
      return aExact - bExact;
    });
  }

  return query.limit ? matches.slice(0, query.limit) : matches;
}

export function resolveNativeElement(
  snapshot: RawUiSnapshot,
  target: { ref?: string; locator?: SemanticLocator }
): SemanticElement | null {
  if (target.ref) {
    const found = snapshot.elements.find((e) => e.ref === target.ref);
    if (found) return found;
  }
  const loc = target.locator;
  if (!loc) return null;

  const roleFilter = loc.role?.trim().toLowerCase();

  if (loc.testId) {
    const byTestId = snapshot.elements.filter((e) => e.testId === loc.testId);
    if (byTestId.length > 0) {
      const roleMatched = roleFilter
        ? byTestId.filter((e) => e.role.toLowerCase() === roleFilter)
        : byTestId;
      const pool = roleMatched.length > 0 ? roleMatched : byTestId;
      return pool[loc.index ?? 0] ?? pool[0];
    }
  }

  const nameCandidates: string[] = [];
  if (loc.name) nameCandidates.push(loc.name.trim().toLowerCase());
  if (loc.nameAliases) {
    for (const a of loc.nameAliases) {
      const clean = a.trim().toLowerCase();
      if (clean && !nameCandidates.includes(clean)) nameCandidates.push(clean);
    }
  }

  const roleFiltered = roleFilter
    ? snapshot.elements.filter((e) => e.role.toLowerCase() === roleFilter)
    : snapshot.elements;

  if (nameCandidates.length > 0) {
    for (const cand of nameCandidates) {
      const exact = roleFiltered.filter((e) => e.name.trim().toLowerCase() === cand);
      if (exact.length > 0) return exact[loc.index ?? 0] ?? exact[0];
    }
    for (const cand of nameCandidates) {
      const fuzzy = roleFiltered.filter((e) => e.name.trim().toLowerCase().includes(cand));
      if (fuzzy.length > 0) return fuzzy[loc.index ?? 0] ?? fuzzy[0];
    }
  }

  if (roleFilter && roleFiltered.length > 0 && nameCandidates.length === 0) {
    return roleFiltered[loc.index ?? 0] ?? roleFiltered[0];
  }

  return null;
}

function computeRelation(a: BoundingBox, b: BoundingBox): ElementRelationMetrics & { targetRef?: string; targetName: string } {
  const acx = a.x + a.width / 2;
  const acy = a.y + a.height / 2;
  const bcx = b.x + b.width / 2;
  const bcy = b.y + b.height / 2;

  const gapX = Math.max(0, Math.max(a.x, b.x) - Math.min(a.x + a.width, b.x + b.width));
  const gapY = Math.max(0, Math.max(a.y, b.y) - Math.min(a.y + a.height, b.y + b.height));
  const ox = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
  const oy = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));

  return {
    targetName: '',
    dx: Math.round(bcx - acx),
    dy: Math.round(bcy - acy),
    gapX: Math.round(gapX),
    gapY: Math.round(gapY),
    alignedTop: Math.abs(a.y - b.y) <= 2,
    alignedCenterY: Math.abs(acy - bcy) <= 2,
    alignedBottom: Math.abs(a.y + a.height - (b.y + b.height)) <= 2,
    alignedLeft: Math.abs(a.x - b.x) <= 2,
    alignedCenterX: Math.abs(acx - bcx) <= 2,
    alignedRight: Math.abs(a.x + a.width - (b.x + b.width)) <= 2,
    overlaps: ox > 0 && oy > 0,
    overlapAreaPx: Math.round(ox * oy),
  };
}

export function inspectNativeElement(
  snapshot: RawUiSnapshot,
  options: {
    ref?: string;
    locator?: SemanticLocator;
    compareWith?: { ref?: string; locator?: SemanticLocator };
  }
): ElementStyleInspection {
  const el = resolveNativeElement(snapshot, options);
  if (!el) {
    return {
      found: false,
      error: `Native element not found (${options.ref ?? JSON.stringify(options.locator)})`,
    };
  }

  let relation: ElementRelationMetrics | undefined;
  if (options.compareWith) {
    const other = resolveNativeElement(snapshot, options.compareWith);
    if (other) {
      relation = {
        ...computeRelation(el.bbox, other.bbox),
        targetRef: other.ref,
        targetName: other.name || other.role,
      };
    }
  }

  return {
    found: true,
    ref: el.ref,
    tag: el.tag,
    role: el.role,
    name: el.name,
    bbox: el.bbox,
    hitTarget: {
      width: el.bbox.width,
      height: el.bbox.height,
      meetsMin24: el.bbox.width >= 24 && el.bbox.height >= 24,
      meetsMin32: el.bbox.width >= 32 && el.bbox.height >= 32,
    },
    ...(relation ? { relation } : {}),
  };
}

export function auditNativeSnapshot(
  windowInfo: OsWindowInfo,
  snapshot: RawUiSnapshot
): UxAuditReport {
  const issues = [...snapshot.layoutIssues];
  const issueCounts: Record<string, number> = {};
  let penalty = 0;
  const catPenalty: Record<string, number> = {};

  for (const iss of issues) {
    issueCounts[iss.type] = (issueCounts[iss.type] ?? 0) + 1;
    const w = iss.severity === 'error' ? 8 : iss.severity === 'info' ? 1 : 3;
    const curCat = catPenalty[iss.type] ?? 0;
    if (curCat < 24) {
      const add = Math.min(w, 24 - curCat);
      catPenalty[iss.type] = curCat + add;
      penalty += add;
    }
  }

  const unlabeledInteractive = snapshot.elements.filter(
    (e) => !e.name || e.name.trim().length === 0
  ).length;
  if (unlabeledInteractive > 0) {
    penalty += Math.min(unlabeledInteractive * 3, 15);
  }

  const score = Math.max(0, Math.min(100, 100 - penalty));

  return {
    auditedAt: Date.now(),
    viewport: {
      width: windowInfo.bbox.width,
      height: windowInfo.bbox.height,
      devicePixelRatio: 1,
    },
    detectedTheme: 'unknown',
    score,
    issueCounts,
    issues,
    typography: {
      fontFamilies: [],
      fontSizes: [],
      headingHierarchy: [],
      headingIssues: [],
    },
    summary: {
      totalInteractive: snapshot.stats.totalInteractive,
      unlabeledInteractive,
      lowContrastCount: 0,
      overlapCount: issueCounts.overlap ?? 0,
      truncatedCount: issueCounts.truncated ?? 0,
      smallTargetCount: issueCounts.small_target ?? 0,
      misalignedCount: issueCounts.misaligned ?? 0,
      horizontalOverflow: false,
    },
  };
}
