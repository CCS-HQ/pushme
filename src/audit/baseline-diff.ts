import type {
  AppAuditReport,
  AuditBaselineDiff,
  AuditGateBudget,
  AuditViewDelta,
} from '../types.js';

const DEFAULT_BUDGET: Required<AuditGateBudget> = {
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
  const gate = { ...DEFAULT_BUDGET, ...budget };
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
