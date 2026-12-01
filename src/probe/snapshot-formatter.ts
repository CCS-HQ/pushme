import type {
  ConsoleLogEntry,
  IpcTraceEntry,
  RawUiSnapshot,
  SemanticElement,
  SemanticTreeNode,
  SnapshotDiff,
} from '../types.js';

function quote(s: string): string {
  return JSON.stringify(s);
}

function renderNode(node: SemanticTreeNode, indent: number, lines: string[]): void {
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
    const hasChildren = Boolean(node.children && node.children.length > 0);
    lines.push(`${pad}${parts.join(' ')} [${meta.join(', ')}]${hasChildren ? ':' : ''}`);
    node.children?.forEach((c) => renderNode(c, indent + 1, lines));
    return;
  }

  if (node.kind === 'heading') {
    const lvl = node.level ?? 2;
    const text = node.text ? ` ${quote(node.text)}` : '';
    lines.push(`${pad}h${lvl}${text}${node.children?.length ? ':' : ''}`);
    node.children?.forEach((c) => renderNode(c, indent + 1, lines));
    return;
  }

  if (node.kind === 'dialog') {
    const label = node.name ? ` ${quote(node.name)}` : '';
    const suffix = node.children?.length ? ':' : node.text ? `: ${quote(node.text)}` : '';
    lines.push(`${pad}${node.role}${label} [modal]${suffix}`);
    node.children?.forEach((c) => renderNode(c, indent + 1, lines));
    return;
  }

  if (node.kind === 'alert') {
    const suffix = node.children?.length ? ':' : node.text ? `: ${quote(node.text)}` : '';
    lines.push(`${pad}${node.role}${suffix}`);
    node.children?.forEach((c) => renderNode(c, indent + 1, lines));
    return;
  }

  if (node.kind === 'table') {
    const label = node.name ? ` ${quote(node.name)}` : '';
    lines.push(`${pad}table${label} (${node.children?.length ?? 0} rows):`);
    node.children?.forEach((c) => renderNode(c, indent + 1, lines));
    return;
  }

  if (node.kind === 'row') {
    const textPart = node.text ? ` ${quote(node.text)}` : '';
    if (!node.children || node.children.length === 0) {
      lines.push(`${pad}row:${textPart}`);
    } else {
      lines.push(`${pad}row${textPart}:`);
      node.children.forEach((c) => renderNode(c, indent + 1, lines));
    }
    return;
  }

  if (node.kind === 'landmark') {
    const label = node.name ? ` ${quote(node.name)}` : '';
    if (node.children && node.children.length > 0) {
      lines.push(`${pad}${node.role}${label}:`);
      node.children.forEach((c) => renderNode(c, indent + 1, lines));
    } else if (node.text) {
      lines.push(`${pad}${node.role}${label}: ${quote(node.text)}`);
    }
    return;
  }

  if (node.kind === 'text' && node.text) {
    lines.push(`${pad}text: ${quote(node.text)}`);
  }
}

export function formatSemanticSnapshot(
  snap: RawUiSnapshot,
  options: { windowTitle?: string; includeLayoutAudit?: boolean } = {}
): string {
  const lines: string[] = [];
  const winTitle = options.windowTitle || snap.title || '(untitled)';
  lines.push(
    `window: ${quote(winTitle)} (${snap.viewport.width}x${snap.viewport.height}) | route: ${snap.route}`
  );
  lines.push(
    `stats: ${snap.stats.totalInteractive} interactive (${snap.stats.visibleInteractive} in-viewport)${
      snap.activeElementRef ? ` | focused: ${snap.activeElementRef}` : ''
    }${snap.activeTopLayer ? ` | topLayer: ${snap.activeTopLayer.role}${snap.activeTopLayer.name ? ` ${quote(snap.activeTopLayer.name)}` : ''}` : ''}`
  );

  lines.push('tree:');
  if (snap.tree.length === 0) {
    lines.push('  (empty document)');
  } else {
    for (const node of snap.tree) {
      renderNode(node, 1, lines);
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
      lines.push(
        `  - [${issue.type}] ${issue.ref ? `${issue.ref} ` : ''}${issue.target}: ${issue.detail}`
      );
    }
  }

  return lines.join('\n');
}

function elementSignature(el: SemanticElement): string {
  const parts = [el.role, el.name || el.testId || el.tag];
  return parts.join('::');
}

function elementStateSummary(el: SemanticElement): string {
  const s = el.states;
  return JSON.stringify({
    v: el.value ?? '',
    d: Boolean(s.disabled),
    c: s.checked,
    sel: s.selected,
    exp: s.expanded,
    cur: s.current,
    inv: Boolean(s.invalid),
    occ: s.occludedBy ?? '',
  });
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
      addedElements: next.elements.map((e) => `${e.ref} ${e.role} ${quote(e.name)}`),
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
      if (elementStateSummary(prevList[i]) !== elementStateSummary(nextList[i])) {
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

  if (!diff.hasChanges && newIpc.length === 0 && newErrors.length === 0) {
    return 'diff: (no observable UI, IPC, or error changes)';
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
          `${t.cmd} [${t.status}${t.mocked ? ' mocked' : ''}${t.durationMs !== undefined ? ` ${t.durationMs}ms` : ''}${
            t.error ? `: ${t.error}` : ''
          }]`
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
