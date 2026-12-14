import type {
  AppAuditReport,
  AuditBaselineDiff,
  AuditGateBudget,
  AuditViewDelta,
} from '../types.js';

const DEFAULT_BUDGET = {
  maxNewIpcErrors: 0,
  maxNewConsoleErrors: 0,
  maxNewLayoutIssues: 0,
  maxNewUnlabeled: 0,
  maxStartupIpcIncreasePct: 15,
  failOnNewDuplicateBursts: true,
};

function diffBursts(
  before: Array<{ cmd: string; count: number }>,
  after: Array<{ cmd: string; count: number }>
): {
  newBursts: Array<{ cmd: string; count: number }>;
  resolvedBursts: Array<{ cmd: string; count: number }>;
} {
  const beforeMap = new Map(before.map((b) => [b.cmd, b.count]));
  const afterMap = new Map(after.map((b) => [b.cmd, b.count]));

  const newBursts: Array<{ cmd: string; count: number }> = [];
  const resolvedBursts: Array<{ cmd: string; count: number }> = [];

  for (const [cmd, count] of afterMap.entries()) {
    const prevCount = beforeMap.get(cmd);
    if (prevCount === undefined || count > prevCount + 1) {
      newBursts.push({ cmd, count });
    }
  }

  for (const [cmd, count] of beforeMap.entries()) {
    if (!afterMap.has(cmd)) {
      resolvedBursts.push({ cmd, count });
    }
  }

  return { newBursts, resolvedBursts };
}

export function compareAuditReports(
  baseline: AppAuditReport,
  current: AppAuditReport,
  budget: AuditGateBudget = {}
): AuditBaselineDiff {
  const gate: AuditGateBudget & typeof DEFAULT_BUDGET = { ...DEFAULT_BUDGET, ...budget };
  const violations: string[] = [];

  const startupBefore = baseline.startupIpcCalls.length;
  const startupAfter = current.startupIpcCalls.length;
  const startupDeltaPct =
    startupBefore > 0
      ? Math.round(((startupAfter - startupBefore) / startupBefore) * 1000) / 10
      : startupAfter > 0
      ? 100
      : 0;

  if (startupBefore > 0 && startupDeltaPct > gate.maxStartupIpcIncreasePct) {
    violations.push(
      `Startup IPC count increased by +${startupDeltaPct}% (${startupBefore} -> ${startupAfter}, budget <= +${gate.maxStartupIpcIncreasePct}%)`
    );
  }

  const startupBurstDiff = diffBursts(
    baseline.startupDuplicateIpcBursts,
    current.startupDuplicateIpcBursts
  );
  if (gate.failOnNewDuplicateBursts && startupBurstDiff.newBursts.length > 0) {
    violations.push(
      `New startup duplicate IPC bursts: ${startupBurstDiff.newBursts
        .map((b) => `${b.cmd}×${b.count}`)
        .join(', ')}`
    );
  }

  const baseViewMap = new Map(baseline.views.map((v) => [v.viewName, v]));
  const viewDeltas: AuditViewDelta[] = [];

  let newIpcErrorsTotal = 0;
  let newConsoleErrorsTotal = 0;
  let newLayoutIssuesTotal = 0;
  let newUnlabeledTotal = 0;

  for (const curView of current.views) {
    const prevView = baseViewMap.get(curView.viewName);
    const ipcBefore = prevView?.ipcCalls.length ?? 0;
    const ipcAfter = curView.ipcCalls.length;
    const ipcErrorsBefore = prevView?.ipcErrors.length ?? 0;
    const ipcErrorsAfter = curView.ipcErrors.length;
    const slowIpcBefore = prevView?.slowIpcCalls.length ?? 0;
    const slowIpcAfter = curView.slowIpcCalls.length;
    const layoutIssuesBefore = prevView?.layoutIssues.length ?? 0;
    const layoutIssuesAfter = curView.layoutIssues.length;
    const unlabeledBefore = prevView?.unlabeledInteractive.length ?? 0;
    const unlabeledAfter = curView.unlabeledInteractive.length;

    if (ipcErrorsAfter > ipcErrorsBefore) newIpcErrorsTotal += ipcErrorsAfter - ipcErrorsBefore;
    if (curView.consoleErrors.length > (prevView?.consoleErrors.length ?? 0)) {
      newConsoleErrorsTotal += curView.consoleErrors.length - (prevView?.consoleErrors.length ?? 0);
    }
    if (layoutIssuesAfter > layoutIssuesBefore) {
      newLayoutIssuesTotal += layoutIssuesAfter - layoutIssuesBefore;
    }
    if (unlabeledAfter > unlabeledBefore) {
      newUnlabeledTotal += unlabeledAfter - unlabeledBefore;
    }

    const burstDiff = diffBursts(
      prevView?.duplicateIpcBursts ?? [],
      curView.duplicateIpcBursts
    );
    if (gate.failOnNewDuplicateBursts && burstDiff.newBursts.length > 0) {
      violations.push(
        `View "${curView.viewName}" introduced new duplicate IPC bursts: ${burstDiff.newBursts
          .map((b) => `${b.cmd}×${b.count}`)
          .join(', ')}`
      );
    }

    viewDeltas.push({
      viewName: curView.viewName,
      ipcBefore,
      ipcAfter,
      ipcErrorsBefore,
      ipcErrorsAfter,
      slowIpcBefore,
      slowIpcAfter,
      layoutIssuesBefore,
      layoutIssuesAfter,
      unlabeledBefore,
      unlabeledAfter,
      newDuplicateBursts: burstDiff.newBursts,
      resolvedDuplicateBursts: burstDiff.resolvedBursts,
    });
  }

  if (newIpcErrorsTotal > gate.maxNewIpcErrors) {
    violations.push(
      `New IPC errors detected: +${newIpcErrorsTotal} (budget <= ${gate.maxNewIpcErrors})`
    );
  }
  if (newConsoleErrorsTotal > gate.maxNewConsoleErrors) {
    violations.push(
      `New Console errors detected: +${newConsoleErrorsTotal} (budget <= ${gate.maxNewConsoleErrors})`
    );
  }
  if (newLayoutIssuesTotal > gate.maxNewLayoutIssues) {
    violations.push(
      `New layout issues detected: +${newLayoutIssuesTotal} (budget <= ${gate.maxNewLayoutIssues})`
    );
  }
  if (newUnlabeledTotal > gate.maxNewUnlabeled) {
    violations.push(
      `New unlabeled interactive controls detected: +${newUnlabeledTotal} (budget <= ${gate.maxNewUnlabeled})`
    );
  }

  const prevWarnSet = new Set(baseline.processStdoutWarnings);
  const curWarnSet = new Set(current.processStdoutWarnings);
  const newProcessWarnings = current.processStdoutWarnings.filter((w) => !prevWarnSet.has(w));
  const resolvedProcessWarnings = baseline.processStdoutWarnings.filter((w) => !curWarnSet.has(w));

  const countA11yIssues = (r: AppAuditReport): number => {
    const a11yTypes = new Set([
      'focus_trap',
      'missing_focus_indicator',
      'keyboard_unreachable',
      'reduced_motion_violation',
      'high_contrast_failure',
      'low_contrast',
    ]);
    return r.views.reduce(
      (sum, v) => sum + v.layoutIssues.filter((iss) => a11yTypes.has(iss.type)).length,
      0
    );
  };

  const basePerf = baseline.performance;
  const curPerf = current.performance;
  const a11yBefore = countA11yIssues(baseline);
  const a11yAfter = countA11yIssues(current);
  const heapGrowthMb = current.memoryGrowth?.heapGrowthMb;
  const domNodeGrowth = current.memoryGrowth?.domNodeGrowth;

  const hasPerfData =
    Boolean(basePerf) ||
    Boolean(curPerf) ||
    heapGrowthMb !== undefined ||
    domNodeGrowth !== undefined ||
    a11yBefore > 0 ||
    a11yAfter > 0;

  const perfDelta: AuditBaselineDiff['perfDelta'] = hasPerfData
    ? {
        ...(basePerf?.lcpMs !== undefined ? { lcpBefore: basePerf.lcpMs } : {}),
        ...(curPerf?.lcpMs !== undefined ? { lcpAfter: curPerf.lcpMs } : {}),
        ...(basePerf?.cls !== undefined ? { clsBefore: basePerf.cls } : {}),
        ...(curPerf?.cls !== undefined ? { clsAfter: curPerf.cls } : {}),
        ...(basePerf?.inpMs !== undefined ? { inpBefore: basePerf.inpMs } : {}),
        ...(curPerf?.inpMs !== undefined ? { inpAfter: curPerf.inpMs } : {}),
        ...(basePerf ? { longTasksBefore: basePerf.longTaskCount } : {}),
        ...(curPerf ? { longTasksAfter: curPerf.longTaskCount } : {}),
        ...(heapGrowthMb !== undefined ? { heapGrowthMb } : {}),
        ...(domNodeGrowth !== undefined ? { domNodeGrowth } : {}),
        ...(basePerf?.ipcLatencyP95Ms !== undefined ? { ipcP95Before: basePerf.ipcLatencyP95Ms } : {}),
        ...(curPerf?.ipcLatencyP95Ms !== undefined ? { ipcP95After: curPerf.ipcLatencyP95Ms } : {}),
        a11yBefore,
        a11yAfter,
      }
    : undefined;

  if (budget.maxLcpMs !== undefined && curPerf?.lcpMs !== undefined && curPerf.lcpMs > budget.maxLcpMs) {
    violations.push(`LCP ${curPerf.lcpMs}ms exceeded budget <= ${budget.maxLcpMs}ms`);
  }
  if (budget.maxCls !== undefined && curPerf?.cls !== undefined && curPerf.cls > budget.maxCls) {
    violations.push(`CLS ${curPerf.cls} exceeded budget <= ${budget.maxCls}`);
  }
  if (budget.maxInpMs !== undefined && curPerf?.inpMs !== undefined && curPerf.inpMs > budget.maxInpMs) {
    violations.push(`INP ${curPerf.inpMs}ms exceeded budget <= ${budget.maxInpMs}ms`);
  }
  if (budget.maxLongTasks !== undefined && curPerf && curPerf.longTaskCount > budget.maxLongTasks) {
    violations.push(`LongTasks ${curPerf.longTaskCount} exceeded budget <= ${budget.maxLongTasks}`);
  }
  if (
    budget.maxHeapGrowthMb !== undefined &&
    heapGrowthMb !== undefined &&
    heapGrowthMb > budget.maxHeapGrowthMb
  ) {
    violations.push(
      `JS Heap growth +${heapGrowthMb}MB exceeded budget <= +${budget.maxHeapGrowthMb}MB`
    );
  }
  if (
    budget.maxDomNodeGrowth !== undefined &&
    domNodeGrowth !== undefined &&
    domNodeGrowth > budget.maxDomNodeGrowth
  ) {
    violations.push(
      `DOM node growth +${domNodeGrowth} exceeded budget <= +${budget.maxDomNodeGrowth}`
    );
  }
  if (
    budget.maxIpcP95Ms !== undefined &&
    curPerf?.ipcLatencyP95Ms !== undefined &&
    curPerf.ipcLatencyP95Ms > budget.maxIpcP95Ms
  ) {
    violations.push(
      `IPC P95 latency ${curPerf.ipcLatencyP95Ms}ms exceeded budget <= ${budget.maxIpcP95Ms}ms`
    );
  }
  if (budget.maxNewA11yIssues !== undefined && a11yAfter - a11yBefore > budget.maxNewA11yIssues) {
    violations.push(
      `New A11y issues +${a11yAfter - a11yBefore} exceeded budget <= ${budget.maxNewA11yIssues}`
    );
  }

  return {
    baselineAuditedAt: baseline.auditedAt,
    currentAuditedAt: current.auditedAt,
    startupIpcBefore: startupBefore,
    startupIpcAfter: startupAfter,
    startupIpcDeltaPct: startupDeltaPct,
    startupNewBursts: startupBurstDiff.newBursts,
    startupResolvedBursts: startupBurstDiff.resolvedBursts,
    viewDeltas,
    newProcessWarnings,
    resolvedProcessWarnings,
    ...(perfDelta ? { perfDelta } : {}),
    gatePassed: violations.length === 0,
    violations,
  };
}

function fmtDelta(before: number, after: number): string {
  const d = after - before;
  if (d === 0) return `${after} (0)`;
  return `${before} -> ${after} (${d > 0 ? `+${d}` : d})`;
}

export function formatBaselineDiffMarkdown(diff: AuditBaselineDiff): string {
  const lines: string[] = [];
  lines.push('## 基线对比与 CI 性能门禁');
  lines.push(
    `- 基线时间: \`${diff.baselineAuditedAt}\` vs 当前时间: \`${diff.currentAuditedAt}\``
  );
  lines.push(
    `- 启动期 IPC 变化: **${diff.startupIpcBefore} -> ${diff.startupIpcAfter}** (${
      diff.startupIpcDeltaPct > 0 ? `+${diff.startupIpcDeltaPct}%` : `${diff.startupIpcDeltaPct}%`
    })`
  );
  lines.push(`- CI 门禁结论: **${diff.gatePassed ? 'PASS' : 'FAIL'}**`);

  if (diff.violations.length > 0) {
    lines.push('- 门禁违规项:');
    for (const v of diff.violations) {
      lines.push(`  - ${v}`);
    }
  }
  if (diff.startupResolvedBursts.length > 0) {
    lines.push(
      `- 已消除启动期重复 IPC 爆发: ${diff.startupResolvedBursts
        .map((b) => `\`${b.cmd}×${b.count}\``)
        .join(', ')}`
    );
  }
  if (diff.startupNewBursts.length > 0) {
    lines.push(
      `- 新增启动期重复 IPC 爆发: ${diff.startupNewBursts
        .map((b) => `\`${b.cmd}×${b.count}\``)
        .join(', ')}`
    );
  }
  if (diff.perfDelta) {
    const pd = diff.perfDelta;
    const parts: string[] = [];
    if (pd.lcpAfter !== undefined) {
      parts.push(`LCP: ${pd.lcpBefore !== undefined ? `${pd.lcpBefore}ms -> ` : ''}${pd.lcpAfter}ms`);
    }
    if (pd.clsAfter !== undefined) {
      parts.push(`CLS: ${pd.clsBefore !== undefined ? `${pd.clsBefore} -> ` : ''}${pd.clsAfter}`);
    }
    if (pd.inpAfter !== undefined) {
      parts.push(`INP: ${pd.inpBefore !== undefined ? `${pd.inpBefore}ms -> ` : ''}${pd.inpAfter}ms`);
    }
    if (pd.longTasksAfter !== undefined) {
      parts.push(
        `LongTasks: ${pd.longTasksBefore !== undefined ? `${pd.longTasksBefore} -> ` : ''}${pd.longTasksAfter}`
      );
    }
    if (pd.heapGrowthMb !== undefined) {
      parts.push(`HeapGrowth: ${pd.heapGrowthMb >= 0 ? '+' : ''}${pd.heapGrowthMb}MB`);
    }
    if (pd.domNodeGrowth !== undefined) {
      parts.push(`DOMGrowth: ${pd.domNodeGrowth >= 0 ? '+' : ''}${pd.domNodeGrowth}`);
    }
    if (pd.ipcP95After !== undefined) {
      parts.push(
        `IPC_P95: ${pd.ipcP95Before !== undefined ? `${pd.ipcP95Before}ms -> ` : ''}${pd.ipcP95After}ms`
      );
    }
    if (pd.a11yAfter !== undefined) {
      parts.push(`A11yIssues: ${pd.a11yBefore ?? 0} -> ${pd.a11yAfter}`);
    }
    if (parts.length > 0) {
      lines.push(`- 性能/内存/无障碍对比: ${parts.join(' · ')}`);
    }
  }

  lines.push('\n| 视图 | IPC 数量 | IPC 错误 | 慢 IPC | 布局异常 | 无标签控件 | 已消除爆发 | 新增爆发 |');
  lines.push('| :--- | :---: | :---: | :---: | :---: | :---: | :--- | :--- |');
  for (const v of diff.viewDeltas) {
    lines.push(
      `| ${v.viewName} | ${fmtDelta(v.ipcBefore, v.ipcAfter)} | ${fmtDelta(
        v.ipcErrorsBefore,
        v.ipcErrorsAfter
      )} | ${fmtDelta(v.slowIpcBefore, v.slowIpcAfter)} | ${fmtDelta(
        v.layoutIssuesBefore,
        v.layoutIssuesAfter
      )} | ${fmtDelta(v.unlabeledBefore, v.unlabeledAfter)} | ${
        v.resolvedDuplicateBursts.map((b) => `${b.cmd}×${b.count}`).join(', ') || '-'
      } | ${v.newDuplicateBursts.map((b) => `${b.cmd}×${b.count}`).join(', ') || '-'} |`
    );
  }

  return lines.join('\n');
}
