import type {
  ConsoleLogEntry,
  ElementStyleInspection,
  IpcTraceEntry,
  RawUiSnapshot,
  SemanticElement,
  SemanticTreeNode,
  SnapshotDiff,
  UxAuditReport,
} from '../types.js';

function quote(s: string): string {
  return JSON.stringify(s);
}

function renderNode(
  node: SemanticTreeNode,
  indent: number,
  lines: string[],
  elementMap?: Map<string, SemanticElement>
): void {
  const pad = '  '.repeat(indent);

  if (node.kind === 'interactive') {
    const parts: string[] = [node.role];
    if (node.name) parts.push(quote(node.name));
    const meta: string[] = [];
    if (node.ref) meta.push(node.ref);
    if (node.value !== undefined && node.value !== '') meta.push(`value=${quote(node.value)}`);
    else if (node.value === '' && (node.role === 'textbox' || node.role === 'searchbox')) meta.push('value=""');
    if (node.placeholder) meta.push(`placeholder=${quote(node.placeholder)}`);
    if (node.testId) meta.push(`testid=${node.testId}`);
    if (node.flags && node.flags.length > 0) meta.push(...node.flags);
    const geom = node.ref && elementMap?.get(node.ref)?.bbox;
    const geomSuffix = geom ? ` @(${geom.x},${geom.y} ${geom.width}x${geom.height})` : '';
    const hasChildren = Boolean(node.children && node.children.length > 0);
    lines.push(`${pad}${parts.join(' ')} [${meta.join(', ')}]${geomSuffix}${hasChildren ? ':' : ''}`);
    node.children?.forEach((c) => renderNode(c, indent + 1, lines, elementMap));
    return;
  }

  if (node.kind === 'heading') {
    const lvl = node.level ?? 2;
    const text = node.text ? ` ${quote(node.text)}` : '';
    lines.push(`${pad}h${lvl}${text}${node.children?.length ? ':' : ''}`);
    node.children?.forEach((c) => renderNode(c, indent + 1, lines, elementMap));
    return;
  }

  if (node.kind === 'dialog') {
    const label = node.name ? ` ${quote(node.name)}` : '';
    const suffix = node.children?.length ? ':' : node.text ? `: ${quote(node.text)}` : '';
    lines.push(`${pad}${node.role}${label} [modal]${suffix}`);
    node.children?.forEach((c) => renderNode(c, indent + 1, lines, elementMap));
    return;
  }

  if (node.kind === 'alert') {
    const suffix = node.children?.length ? ':' : node.text ? `: ${quote(node.text)}` : '';
    lines.push(`${pad}${node.role}${suffix}`);
    node.children?.forEach((c) => renderNode(c, indent + 1, lines, elementMap));
    return;
  }

  if (node.kind === 'table') {
    const label = node.name ? ` ${quote(node.name)}` : '';
    lines.push(`${pad}table${label} (${node.children?.length ?? 0} rows):`);
    node.children?.forEach((c) => renderNode(c, indent + 1, lines, elementMap));
    return;
  }

  if (node.kind === 'row') {
    const textPart = node.text ? ` ${quote(node.text)}` : '';
    if (!node.children || node.children.length === 0) {
      lines.push(`${pad}row:${textPart}`);
    } else {
      lines.push(`${pad}row${textPart}:`);
      node.children.forEach((c) => renderNode(c, indent + 1, lines, elementMap));
    }
    return;
  }

  if (node.kind === 'landmark') {
    const label = node.name ? ` ${quote(node.name)}` : '';
    if (node.children && node.children.length > 0) {
      lines.push(`${pad}${node.role}${label}:`);
      node.children.forEach((c) => renderNode(c, indent + 1, lines, elementMap));
    } else if (node.text) {
      lines.push(`${pad}${node.role}${label}: ${quote(node.text)}`);
    }
    return;
  }

  if (node.kind === 'group') {
    const label = node.name ? ` ${quote(node.name)}` : '';
    lines.push(`${pad}${node.role}${label}:`);
    node.children?.forEach((c) => renderNode(c, indent + 1, lines, elementMap));
    return;
  }

  if (node.kind === 'text' && node.text) {
    lines.push(`${pad}text: ${quote(node.text)}`);
  }
}

export function formatSemanticSnapshot(
  snap: RawUiSnapshot,
  options: { windowTitle?: string; includeLayoutAudit?: boolean; mode?: 'compact' | 'ux' } = {}
): string {
  const lines: string[] = [];
  const winTitle = options.windowTitle || snap.title || '(untitled)';
  const isUx = options.mode === 'ux';
  const elementMap = isUx ? new Map(snap.elements.map((e) => [e.ref, e])) : undefined;

  lines.push(
    `window: ${quote(winTitle)} (${snap.viewport.width}x${snap.viewport.height}) | route: ${snap.route}`
  );
  lines.push(
    `stats: ${snap.stats.totalInteractive} interactive (${snap.stats.visibleInteractive} in-viewport)${
      snap.activeElementRef ? ` | focused: ${snap.activeElementRef}` : ''
    }${snap.activeTopLayer ? ` | topLayer: ${snap.activeTopLayer.role}${snap.activeTopLayer.name ? ` ${quote(snap.activeTopLayer.name)}` : ''}` : ''}`
  );
  if (snap.stats.coordinateFallbackHint) {
    lines.push(`coordinate_hint: ${snap.stats.coordinateFallbackHint}`);
  }

  lines.push('tree:');
  if (snap.tree.length === 0) {
    lines.push('  (empty document)');
  } else {
    for (const node of snap.tree) {
      renderNode(node, 1, lines, elementMap);
    }
    if ((snap.stats.omittedTextNodes ?? 0) > 0) {
      lines.push(
        `  ... (${snap.stats.omittedTextNodes} offscreen/excess text nodes omitted; scroll or use ui_query to inspect)`
      );
    }
  }

  if (snap.canvasNodes && snap.canvasNodes.length > 0) {
    lines.push(`canvas_nodes (${snap.canvasNodes.length}):`);
    for (const cn of snap.canvasNodes.slice(0, 60)) {
      const meta = [cn.ref, cn.source];
      if (cn.value !== undefined) meta.push(`value=${quote(cn.value)}`);
      lines.push(
        `  ${cn.role} ${quote(cn.name)} [${meta.join(', ')}] @(${cn.bbox.x},${cn.bbox.y} ${cn.bbox.width}x${cn.bbox.height})`
      );
    }
    if (snap.canvasNodes.length > 60) {
      lines.push(`  ... (${snap.canvasNodes.length - 60} more canvas nodes omitted)`);
    }
  }

  if (snap.scrollables.length > 0) {
    const scrollInfo = snap.scrollables
      .slice(0, 5)
      .map((s) => `${s.label}(y:${s.scrollTop}/${s.maxScrollTop})`)
      .join(', ');
    lines.push(`scrollables: ${scrollInfo}`);
  }

  if (options.includeLayoutAudit !== false && snap.layoutIssues.length > 0) {
    lines.push(`layout_issues (${snap.layoutIssues.length}):`);
    for (const issue of snap.layoutIssues.slice(0, 10)) {
      const sev = isUx && issue.severity ? `[${issue.severity}] ` : '';
      const sug = isUx && issue.suggestion ? ` | fix: ${issue.suggestion}` : '';
      lines.push(
        `  - ${sev}[${issue.type}] ${issue.ref ? `${issue.ref} ` : ''}${issue.target}: ${issue.detail}${sug}`
      );
    }
  }

  return lines.join('\n');
}

function elementSignature(el: SemanticElement): string {
  const nameOrTag = el.name || el.testId || el.tag;
  return `${el.role}::${nameOrTag}`;
}

function elementStatesEqual(a: SemanticElement, b: SemanticElement): boolean {
  const sa = a.states;
  const sb = b.states;
  return (
    (a.value ?? '') === (b.value ?? '') &&
    Boolean(sa.disabled) === Boolean(sb.disabled) &&
    sa.checked === sb.checked &&
    sa.selected === sb.selected &&
    sa.expanded === sb.expanded &&
    sa.current === sb.current &&
    Boolean(sa.invalid) === Boolean(sb.invalid) &&
    (sa.occludedBy ?? '') === (sb.occludedBy ?? '')
  );
}

function collectNodesByKind(nodes: SemanticTreeNode[], kind: 'dialog' | 'alert'): string[] {
  const out: string[] = [];
  const visit = (list: SemanticTreeNode[]) => {
    for (const n of list) {
      if (n.kind === kind) {
        const label = n.name || n.text || n.role;
        out.push(label);
      }
      if (n.children) visit(n.children);
    }
  };
  visit(nodes);
  return out;
}

export function computeSnapshotDiff(prev: RawUiSnapshot | null, next: RawUiSnapshot): SnapshotDiff {
  if (!prev) {
    return {
      addedElements: [
        ...next.elements.map((e) => `${e.ref} ${e.role} ${quote(e.name)}`),
        ...(next.canvasNodes ?? []).map((c) => `${c.ref} ${c.role} ${quote(c.name)}`),
      ],
      removedElements: [],
      changedElements: [],
      newAlerts: collectNodesByKind(next.tree, 'alert'),
      newDialogs: collectNodesByKind(next.tree, 'dialog'),
      closedDialogs: [],
      hasChanges: true,
    };
  }

  const routeChanged = prev.route !== next.route ? { from: prev.route, to: next.route } : undefined;
  const titleChanged = prev.title !== next.title ? { from: prev.title, to: next.title } : undefined;

  const prevMap = new Map<string, SemanticElement[]>();
  for (const el of prev.elements) {
    const key = elementSignature(el);
    const arr = prevMap.get(key) ?? [];
    arr.push(el);
    prevMap.set(key, arr);
  }

  const nextMap = new Map<string, SemanticElement[]>();
  for (const el of next.elements) {
    const key = elementSignature(el);
    const arr = nextMap.get(key) ?? [];
    arr.push(el);
    nextMap.set(key, arr);
  }

  const addedElements: string[] = [];
  const removedElements: string[] = [];
  const changedElements: string[] = [];

  for (const [sig, nextList] of nextMap.entries()) {
    const prevList = prevMap.get(sig);
    if (!prevList) {
      for (const el of nextList) {
        addedElements.push(`${el.ref} ${el.role} ${quote(el.name)}`);
      }
      continue;
    }
    if (nextList.length > prevList.length) {
      for (const el of nextList.slice(prevList.length)) {
        addedElements.push(`${el.ref} ${el.role} ${quote(el.name)}`);
      }
    }
    const common = Math.min(prevList.length, nextList.length);
    for (let i = 0; i < common; i++) {
      if (!elementStatesEqual(prevList[i], nextList[i])) {
        const el = nextList[i];
        const details: string[] = [];
        if (el.value !== prevList[i].value) details.push(`value=${quote(el.value ?? '')}`);
        if (el.states.checked !== prevList[i].states.checked) details.push(`checked=${el.states.checked}`);
        if (el.states.disabled !== prevList[i].states.disabled) details.push(`disabled=${Boolean(el.states.disabled)}`);
        if (el.states.selected !== prevList[i].states.selected) details.push(`selected=${el.states.selected}`);
        if (el.states.expanded !== prevList[i].states.expanded) details.push(`expanded=${el.states.expanded}`);
        if (el.states.current !== prevList[i].states.current) {
          details.push(el.states.current ? `current=${el.states.current}` : 'current=none');
        }
        if (el.states.occludedBy !== prevList[i].states.occludedBy) {
          details.push(el.states.occludedBy ? `occluded:${el.states.occludedBy}` : 'unoccluded');
        }
        changedElements.push(
          `${el.ref} ${el.role} ${quote(el.name)} (${details.join(', ') || 'state changed'})`
        );
      }
    }
  }

  for (const [sig, prevList] of prevMap.entries()) {
    const nextList = nextMap.get(sig);
    if (!nextList) {
      for (const el of prevList) {
        removedElements.push(`${el.role} ${quote(el.name)}`);
      }
    } else if (prevList.length > nextList.length) {
      for (const el of prevList.slice(nextList.length)) {
        removedElements.push(`${el.role} ${quote(el.name)}`);
      }
    }
  }

  // Diff canvas semantic nodes (@cN)
  const prevCanvasMap = new Map<string, NonNullable<RawUiSnapshot['canvasNodes']>[number]>();
  for (const cn of prev.canvasNodes ?? []) {
    prevCanvasMap.set(`${cn.role}::${cn.name}`, cn);
  }
  const nextCanvasMap = new Map<string, NonNullable<RawUiSnapshot['canvasNodes']>[number]>();
  for (const cn of next.canvasNodes ?? []) {
    nextCanvasMap.set(`${cn.role}::${cn.name}`, cn);
  }
  for (const [key, cn] of nextCanvasMap.entries()) {
    const oldCn = prevCanvasMap.get(key);
    if (!oldCn) {
      addedElements.push(`${cn.ref} ${cn.role} ${quote(cn.name)}`);
    } else if ((cn.value ?? '') !== (oldCn.value ?? '')) {
      changedElements.push(`${cn.ref} ${cn.role} ${quote(cn.name)} (value=${quote(cn.value ?? '')})`);
    }
  }
  for (const [key, oldCn] of prevCanvasMap.entries()) {
    if (!nextCanvasMap.has(key)) {
      removedElements.push(`${oldCn.role} ${quote(oldCn.name)}`);
    }
  }

  const prevDialogs = new Set(collectNodesByKind(prev.tree, 'dialog'));
  const nextDialogs = new Set(collectNodesByKind(next.tree, 'dialog'));
  const newDialogs = [...nextDialogs].filter((d) => !prevDialogs.has(d));
  const closedDialogs = [...prevDialogs].filter((d) => !nextDialogs.has(d));

  const prevAlerts = new Set(collectNodesByKind(prev.tree, 'alert'));
  const nextAlerts = collectNodesByKind(next.tree, 'alert');
  const newAlerts = nextAlerts.filter((a) => !prevAlerts.has(a));

  const hasChanges = Boolean(
    routeChanged ||
      titleChanged ||
      addedElements.length > 0 ||
      removedElements.length > 0 ||
      changedElements.length > 0 ||
      newDialogs.length > 0 ||
      closedDialogs.length > 0 ||
      newAlerts.length > 0
  );

  return {
    routeChanged,
    titleChanged,
    addedElements,
    removedElements,
    changedElements,
    newAlerts,
    newDialogs,
    closedDialogs,
    hasChanges,
  };
}

export function formatSnapshotDiff(
  diff: SnapshotDiff,
  newIpc: IpcTraceEntry[] = [],
  newErrors: ConsoleLogEntry[] = []
): string {
  const lines: string[] = [];

  const hasNewSurfaces = Boolean(diff.newSurfaces && diff.newSurfaces.length > 0);
  if (!diff.hasChanges && !hasNewSurfaces && newIpc.length === 0 && newErrors.length === 0) {
    return 'diff: (no observable UI, IPC, or error changes)';
  }

  if (diff.newSurfaces && diff.newSurfaces.length > 0) {
    lines.push(
      `+ surfaces: ${diff.newSurfaces.map((s) => `[${s.kind}] ${s.id} ${quote(s.title)}`).join(', ')}`
    );
  }

  if (diff.routeChanged) {
    lines.push(`route: ${diff.routeChanged.from} -> ${diff.routeChanged.to}`);
  }
  if (diff.titleChanged) {
    lines.push(`title: ${quote(diff.titleChanged.from)} -> ${quote(diff.titleChanged.to)}`);
  }
  if (diff.newDialogs.length > 0) {
    lines.push(`+ dialogs: ${diff.newDialogs.map(quote).join(', ')}`);
  }
  if (diff.closedDialogs.length > 0) {
    lines.push(`- dialogs: ${diff.closedDialogs.map(quote).join(', ')}`);
  }
  if (diff.newAlerts.length > 0) {
    lines.push(`! alerts: ${diff.newAlerts.map(quote).join(', ')}`);
  }
  if (diff.addedElements.length > 0) {
    const shown = diff.addedElements.slice(0, 15);
    lines.push(
      `+ elements (${diff.addedElements.length}): ${shown.join('; ')}${
        diff.addedElements.length > shown.length ? ' …' : ''
      }`
    );
  }
  if (diff.removedElements.length > 0) {
    const shown = diff.removedElements.slice(0, 10);
    lines.push(
      `- elements (${diff.removedElements.length}): ${shown.join('; ')}${
        diff.removedElements.length > shown.length ? ' …' : ''
      }`
    );
  }
  if (diff.changedElements.length > 0) {
    const shown = diff.changedElements.slice(0, 15);
    lines.push(`~ changed (${diff.changedElements.length}): ${shown.join('; ')}`);
  }
  if (newIpc.length > 0) {
    const ipcSummary = newIpc
      .slice(-8)
      .map(
        (t) =>
          `${t.cmd} [${t.status}${t.mocked ? ' mocked' : ''}${
            t.transport && t.transport !== 'tauri' ? ` ${t.transport}` : ''
          }${t.statusCode !== undefined ? ` ${t.statusCode}` : ''}${
            t.durationMs !== undefined ? ` ${t.durationMs}ms` : ''
          }${t.error ? `: ${t.error}` : ''}]`
      )
      .join(', ');
    lines.push(`ipc (${newIpc.length}): ${ipcSummary}`);
  }
  if (newErrors.length > 0) {
    lines.push(`errors (${newErrors.length}):`);
    for (const e of newErrors.slice(-5)) {
      lines.push(`  - [${e.level}] ${e.text}`);
    }
  }

  return lines.join('\n');
}

export function formatStyleInspection(info: ElementStyleInspection): string {
  if (!info.found) {
    return `Element not found: ${info.error ?? 'unknown target'}`;
  }
  const lines: string[] = [];
  const header = `${info.role ?? info.tag ?? 'element'}${info.name ? ` ${quote(info.name)}` : ''}${
    info.ref ? ` (${info.ref})` : ''
  }`;
  lines.push(`## UI Inspection: ${header}`);
  if (info.bbox) {
    lines.push(
      `- **Geometry**: x=${info.bbox.x}px, y=${info.bbox.y}px, size=${info.bbox.width}x${info.bbox.height}px`
    );
  }
  if (info.boxModel) {
    lines.push(
      `- **Box Model**: padding=${info.boxModel.padding} | margin=${info.boxModel.margin} | border=${info.boxModel.borderWidth} | sizing=${info.boxModel.boxSizing}`
    );
  }
  if (info.layout) {
    const l = info.layout;
    const flexInfo = l.flexDirection
      ? ` flex=${l.flexDirection} align=${l.alignItems} justify=${l.justifyContent} gap=${l.gap}`
      : '';
    const gridInfo = l.gridTemplateColumns ? ` gridCols=${l.gridTemplateColumns} gap=${l.gap}` : '';
    lines.push(
      `- **Layout**: display=${l.display} position=${l.position}${flexInfo}${gridInfo} overflow=${l.overflowX}/${l.overflowY} z=${l.zIndex} opacity=${l.opacity}`
    );
  }
  if (info.typography) {
    const t = info.typography;
    lines.push(
      `- **Typography**: ${t.fontSize} / ${t.lineHeight} weight=${t.fontWeight} family=${t.fontFamily} align=${t.textAlign}${
        t.isTruncated ? ' [TRUNCATED]' : ''
      }`
    );
  }
  if (info.visual) {
    const v = info.visual;
    lines.push(
      `- **Visual**: color=${v.color} | bg=${v.backgroundColor} (effective=${v.effectiveBackgroundColor}) | radius=${v.borderRadius} | cursor=${v.cursor}`
    );
    if (v.boxShadow !== 'none' || v.backdropFilter !== 'none') {
      lines.push(`  - shadow=${v.boxShadow} | backdrop=${v.backdropFilter}`);
    }
  }
  if (info.contrast) {
    const c = info.contrast;
    lines.push(
      `- **WCAG Contrast**: **${c.ratio}:1** (${c.isLargeText ? 'large text' : 'normal text'} — AA: ${
        c.aa ? 'PASS' : 'FAIL'
      }, AAA: ${c.aaa ? 'PASS' : 'FAIL'})`
    );
  }
  if (info.hitTarget) {
    const h = info.hitTarget;
    lines.push(
      `- **Hit Target**: ${h.width}x${h.height}px (>=24px: ${h.meetsMin24 ? 'PASS' : 'FAIL'}, >=32px: ${
        h.meetsMin32 ? 'PASS' : 'FAIL'
      })`
    );
  }
  if (info.relation) {
    const r = info.relation;
    const alignments = [
      r.alignedTop ? 'top' : '',
      r.alignedCenterY ? 'centerY' : '',
      r.alignedBottom ? 'bottom' : '',
      r.alignedLeft ? 'left' : '',
      r.alignedCenterX ? 'centerX' : '',
      r.alignedRight ? 'right' : '',
    ]
      .filter(Boolean)
      .join(', ');
    lines.push(
      `- **Relation vs ${r.targetName}**: dx=${r.dx}px dy=${r.dy}px gapX=${r.gapX}px gapY=${r.gapY}px | aligned=[${
        alignments || 'none'
      }]${r.overlaps ? ` | OVERLAPS (${r.overlapAreaPx}px²)` : ''}`
    );
  }
  if (info.hoverDiff) {
    const entries = Object.entries(info.hoverDiff);
    lines.push(
      `- **Hover State Diff**: ${
        entries.length === 0
          ? '(no visual style change on hover)'
          : entries.map(([k, v]) => `${k}: ${v.before} -> ${v.after}`).join('; ')
      }`
    );
  }
  if (info.focusDiff) {
    const entries = Object.entries(info.focusDiff);
    lines.push(
      `- **Focus State Diff**: ${
        entries.length === 0
          ? '(no visual style change on focus)'
          : entries.map(([k, v]) => `${k}: ${v.before} -> ${v.after}`).join('; ')
      }`
    );
  }
  return lines.join('\n');
}

export function formatUxAuditReport(report: UxAuditReport): string {
  const lines: string[] = [];
  lines.push(
    `## UI/UX Audit (Score: ${report.score}/100) — ${report.viewport.width}x${report.viewport.height} @${report.viewport.devicePixelRatio}x (${report.detectedTheme} theme)`
  );
  lines.push(
    `- **Summary**: interactive=${report.summary.totalInteractive}, unlabeled=${report.summary.unlabeledInteractive}, contrastFails=${report.summary.lowContrastCount}, overlaps=${report.summary.overlapCount}, truncated=${report.summary.truncatedCount}, smallTargets=${report.summary.smallTargetCount}, misaligned=${report.summary.misalignedCount}, horizontalOverflow=${report.summary.horizontalOverflow}`
  );

  const countEntries = Object.entries(report.issueCounts);
  if (countEntries.length > 0) {
    lines.push(`- **Issues by Type**: ${countEntries.map(([k, v]) => `${k}=${v}`).join(', ')}`);
  }

  if (report.issues.length === 0) {
    lines.push('- **Findings**: (0 UI/UX issues detected)');
  } else {
    lines.push(`\n### Findings (${report.issues.length})`);
    for (const iss of report.issues.slice(0, 30)) {
      const sev = iss.severity ? `[${iss.severity.toUpperCase()}] ` : '';
      const box = iss.bbox ? ` (${iss.bbox.x},${iss.bbox.y} ${iss.bbox.width}x${iss.bbox.height})` : '';
      lines.push(
        `- ${sev}[${iss.type}] ${iss.ref ? `${iss.ref} ` : ''}${iss.target}${box}: ${iss.detail}${
          iss.suggestion ? ` — Fix: ${iss.suggestion}` : ''
        }`
      );
    }
  }

  if (report.typography.fontFamilies.length > 0 || report.typography.headingIssues.length > 0) {
    lines.push('\n### Typography & Headings');
    if (report.typography.fontFamilies.length > 0) {
      lines.push(`- **Font Families**: ${report.typography.fontFamilies.join(', ')}`);
    }
    if (report.typography.fontSizes.length > 0) {
      lines.push(
        `- **Font Size Scale**: ${report.typography.fontSizes.map((s) => `${s.size}(${s.count})`).join(', ')}`
      );
    }
    if (report.typography.headingHierarchy.length > 0) {
      lines.push(
        `- **Headings**: ${report.typography.headingHierarchy.map((h) => `h${h.level} "${h.text}"`).join(' -> ')}`
      );
    }
    if (report.typography.headingIssues.length > 0) {
      lines.push(`- **Heading Warnings**: ${report.typography.headingIssues.join('; ')}`);
    }
  }

  if (report.a11y) {
    const a = report.a11y;
    lines.push('\n### WCAG 2.2 AA Accessibility');
    lines.push(
      `- **WCAG 2.2 AA Gate**: ${a.wcag22AaPassed ? 'PASS' : 'FAIL'} | Tab stops visited=${a.tabOrderCount} | focusTrap=${a.focusTrapDetected} | missingFocusIndicator=${a.missingFocusIndicatorCount} | keyboardUnreachable=${a.keyboardUnreachableCount} | reducedMotionViolations=${a.reducedMotionViolations} | highContrastViolations=${a.highContrastViolations}`
    );
    if (a.tabOrderSample.length > 0) {
      lines.push(`- **Tab Order Sample**: ${a.tabOrderSample.slice(0, 12).join(' -> ')}`);
    }
    if (a.focusTrapDetected && a.focusTrapElements.length > 0) {
      lines.push(`- **Focus Trap Targets**: ${a.focusTrapElements.join(', ')}`);
    }
  }

  return lines.join('\n');
}
