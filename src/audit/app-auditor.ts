import { formatSemanticSnapshot } from '../probe/snapshot-formatter.js';
import type { SessionManager } from '../session/session-manager.js';
import type {
  AppAuditReport,
  AuditViewReport,
  IpcTraceEntry,
  MemoryGrowthSummary,
  PerformanceMetricsSnapshot,
  SemanticLocator,
  UxA11yAuditSummary,
} from '../types.js';
import { collectPerformanceSnapshot, computeMemoryGrowth } from './perf-collector.js';

const NAV_ROLES = new Set(['button', 'link', 'tab', 'menuitem']);

async function resolveViewLocator(session: SessionManager, viewName: string): Promise<SemanticLocator> {
  const q = await session.queryElements({ text: viewName, limit: 25 }).catch(() => null);
  if (q && q.matches.length > 0) {
    const targetLower = viewName.trim().toLowerCase();
    const sorted = [...q.matches].sort((a, b) => {
      const aExact = a.name.trim().toLowerCase() === targetLower ? 0 : 1;
      const bExact = b.name.trim().toLowerCase() === targetLower ? 0 : 1;
      if (aExact !== bExact) return aExact - bExact;
      const aNav = NAV_ROLES.has(a.role) ? 0 : 1;
      const bNav = NAV_ROLES.has(b.role) ? 0 : 1;
      return aNav - bNav;
    });
    return sorted[0].locator;
  }
  return { name: viewName };
}

function detectDuplicateBursts(traces: IpcTraceEntry[], threshold = 3): Array<{ cmd: string; count: number }> {
  const counts = new Map<string, number>();
  for (const t of traces) {
    // Ignore high-frequency internal event unlisten/listen bookkeeping unless very noisy
    if (t.cmd.startsWith('plugin:event|')) continue;
    counts.set(t.cmd, (counts.get(t.cmd) ?? 0) + 1);
  }
  return [...counts.entries()]
    .filter(([, count]) => count >= threshold)
    .sort((a, b) => b[1] - a[1])
    .map(([cmd, count]) => ({ cmd, count }));
}

export async function runAppAudit(
  session: SessionManager,
  options: {
    targetName: string;
    views: string[];
    settleMs?: number;
    slowIpcThresholdMs?: number;
    includePerformance?: boolean;
    includeA11yDeep?: boolean;
  }
): Promise<AppAuditReport> {
  const startAll = Date.now();
  const settleMs = options.settleMs ?? 800;
  const slowMs = options.slowIpcThresholdMs ?? 300;
  const includePerformance = options.includePerformance ?? true;
  const includeA11yDeep = options.includeA11yDeep ?? false;

  const initialDiag = await session.getDiagnostics({ includeLogs: true, limit: 150 });
  const startupIpcCalls = [...initialDiag.ipcTraces];
  const startupDuplicateIpcBursts = detectDuplicateBursts(startupIpcCalls, 3);

  const views: AuditViewReport[] = [];
  let seenConsoleCount = initialDiag.consoleLogs.length;
  let initialPerf: PerformanceMetricsSnapshot | undefined;
  let finalPerf: PerformanceMetricsSnapshot | undefined;

  session.setRecording(false);
  try {
    // First audit the current landing view before clicking away
    const landingStart = Date.now();
    const landingSnap = await session.captureSnapshot({ includeLayoutAudit: true });
    let landingLayoutIssues = [...landingSnap.raw.layoutIssues];
    let landingA11y: UxA11yAuditSummary | undefined;
    if (includeA11yDeep) {
      const ux = await session.auditUx({ includeA11yDeep: true }).catch(() => null);
      if (ux) {
        landingLayoutIssues = ux.issues;
        landingA11y = ux.a11y;
      }
    }
    if (includePerformance) {
      initialPerf = await collectPerformanceSnapshot(session, { collectGc: true }).catch(() => undefined);
    }
    views.push({
      viewName: '(Initial Landing View)',
      clicked: false,
      durationMs: Date.now() - landingStart,
      route: landingSnap.raw.route,
      interactiveCount: landingSnap.raw.stats.totalInteractive,
      unlabeledInteractive: landingSnap.raw.elements
        .filter((e) => !e.name || e.name.trim().length === 0)
        .map((e) => ({ ref: e.ref, role: e.role, tag: e.tag, testId: e.testId, css: e.locator.css })),
      layoutIssues: landingLayoutIssues,
      ipcCalls: [],
      ipcErrors: startupIpcCalls.filter((t) => t.status === 'error'),
      slowIpcCalls: startupIpcCalls.filter((t) => (t.durationMs ?? 0) >= slowMs),
      duplicateIpcBursts: startupDuplicateIpcBursts,
      consoleErrors: initialDiag.consoleLogs.filter((l) => l.level === 'error' || l.level === 'exception'),
      consoleWarnings: initialDiag.consoleLogs.filter((l) => l.level === 'warn'),
      snapshotText: landingSnap.formatted,
      ...(initialPerf ? { performance: initialPerf } : {}),
      ...(landingA11y ? { a11ySummary: landingA11y } : {}),
    });

    for (const viewName of options.views) {
      const vStart = Date.now();
      try {
        const viewLocator = await resolveViewLocator(session, viewName);
        const actRes = await session.act({
          action: 'click',
          locator: viewLocator,
          settleMs,
          quietMs: 60,
          includeLayoutAudit: true,
        });

        let rawSnap = actRes.snapshot;
        let formattedSnap = formatSemanticSnapshot(rawSnap, { includeLayoutAudit: true });

        // Wait event-driven for loading text to disappear if still loading
        if (formattedSnap.includes('加载中') || formattedSnap.toLowerCase().includes('loading')) {
          const loadingToken = formattedSnap.includes('加载中') ? '加载中' : 'loading';
          await session.waitFor({
            type: 'text_disappear',
            text: loadingToken,
            timeoutMs: 1200,
          });
          const refreshed = await session.captureSnapshot({ includeLayoutAudit: true });
          rawSnap = refreshed.raw;
          formattedSnap = refreshed.formatted;
        }

        let viewLayoutIssues = [...rawSnap.layoutIssues];
        let viewA11y: UxA11yAuditSummary | undefined;
        if (includeA11yDeep) {
          const ux = await session.auditUx({ includeA11yDeep: true }).catch(() => null);
          if (ux) {
            viewLayoutIssues = ux.issues;
            viewA11y = ux.a11y;
          }
        }
        const viewPerf = includePerformance
          ? await collectPerformanceSnapshot(session, { includeWaterfall: false }).catch(() => undefined)
          : undefined;

        const newIpc = actRes.newIpc;
        const diag = await session.getDiagnostics({ includeLogs: true, limit: 150 });
        const newConsole = diag.consoleLogs.slice(seenConsoleCount);
        seenConsoleCount = diag.consoleLogs.length;

        views.push({
          viewName,
          clicked: actRes.ok,
          error: actRes.ok ? undefined : actRes.error,
          durationMs: Date.now() - vStart,
          route: rawSnap.route,
          interactiveCount: rawSnap.stats.totalInteractive,
          unlabeledInteractive: rawSnap.elements
            .filter((e) => !e.name || e.name.trim().length === 0)
            .map((e) => ({ ref: e.ref, role: e.role, tag: e.tag, testId: e.testId, css: e.locator.css })),
          layoutIssues: viewLayoutIssues,
          ipcCalls: newIpc,
          ipcErrors: newIpc.filter((t) => t.status === 'error'),
          slowIpcCalls: newIpc.filter((t) => (t.durationMs ?? 0) >= slowMs),
          duplicateIpcBursts: detectDuplicateBursts(newIpc, 3),
          consoleErrors: newConsole.filter((l) => l.level === 'error' || l.level === 'exception'),
          consoleWarnings: newConsole.filter((l) => l.level === 'warn'),
          snapshotText: formattedSnap,
          ...(viewPerf ? { performance: viewPerf } : {}),
          ...(viewA11y ? { a11ySummary: viewA11y } : {}),
        });
      } catch (err) {
        const snap = await session.captureSnapshot({ includeLayoutAudit: true }).catch(() => null);
        views.push({
          viewName,
          clicked: false,
          error: err instanceof Error ? err.message : String(err),
          durationMs: Date.now() - vStart,
          route: snap?.raw.route ?? '',
          interactiveCount: snap?.raw.stats.totalInteractive ?? 0,
          unlabeledInteractive: [],
          layoutIssues: snap?.raw.layoutIssues ?? [],
          ipcCalls: [],
          ipcErrors: [],
          slowIpcCalls: [],
          duplicateIpcBursts: [],
          consoleErrors: [],
          consoleWarnings: [],
          snapshotText: snap?.formatted ?? '',
        });
      }
    }
  } finally {
    session.setRecording(true);
  }

  const finalDiag = await session.getDiagnostics({ includeLogs: true, limit: 150 });
  const procStdout = finalDiag.processLogs?.stdout ?? [];
  const procStderr = finalDiag.processLogs?.stderr ?? [];
  const processStdoutWarnings = procStdout.filter((line) =>
    /\[WARN\]|\[ERROR\]|warn|error|panic|失败/i.test(line)
  );

  if (includePerformance) {
    finalPerf = await collectPerformanceSnapshot(session, { collectGc: true }).catch(() => undefined);
  }
  const memoryGrowth: MemoryGrowthSummary | undefined = computeMemoryGrowth(
    initialPerf,
    finalPerf,
    options.views.length
  );

  return {
    target: options.targetName,
    auditedAt: new Date().toISOString(),
    durationMs: Date.now() - startAll,
    views,
    startupIpcCalls,
    startupDuplicateIpcBursts,
    processStderr: procStderr.filter((l) => !/Building \[|Compiling /.test(l)).slice(-30),
    processStdoutWarnings,
    ...(finalPerf ? { performance: finalPerf } : {}),
    ...(memoryGrowth ? { memoryGrowth } : {}),
  };
}

export function formatAuditMarkdown(report: AppAuditReport): string {
  const lines: string[] = [];
  lines.push(`# PushMe 语义自动化体检报告 — ${report.target}`);
  lines.push(`- 体检时间: \`${report.auditedAt}\``);
  lines.push(`- 覆盖视图数: ${report.views.length} · 总耗时: ${report.durationMs}ms`);
  lines.push('');

  lines.push('## 一、启动期与运行日志观察');
  lines.push(`- 启动阶段捕获 IPC / HTTP 请求总数: **${report.startupIpcCalls.length}**`);
  if (report.startupDuplicateIpcBursts.length > 0) {
    lines.push('- 启动期高频重复请求（>=3次）:');
    for (const b of report.startupDuplicateIpcBursts) {
      lines.push(`  - \`${b.cmd}\`: **${b.count} 次**`);
    }
  }
  if (report.processStdoutWarnings.length > 0) {
    lines.push('- 后端/进程运行期 WARN/ERROR 日志:');
    for (const w of report.processStdoutWarnings) {
      lines.push(`  - \`${w}\``);
    }
  }
  if (report.processStderr.length > 0) {
    lines.push('- 构建/运行时 stderr 警告（节选）:');
    for (const s of report.processStderr.slice(-10)) {
      lines.push(`  - \`${s}\``);
    }
  }
  if (report.performance) {
    const p = report.performance;
    const perfParts: string[] = [];
    if (p.lcpMs !== undefined) perfParts.push(`LCP=${p.lcpMs}ms`);
    if (p.cls !== undefined) perfParts.push(`CLS=${p.cls}`);
    if (p.inpMs !== undefined) perfParts.push(`INP=${p.inpMs}ms`);
    perfParts.push(`LongTasks=${p.longTaskCount} (max=${p.maxLongTaskMs}ms, TBT=${p.totalBlockingTimeMs}ms)`);
    if (p.jsHeapUsedMb !== undefined) perfParts.push(`Heap=${p.jsHeapUsedMb}MB`);
    if (p.domNodes !== undefined) perfParts.push(`DOM=${p.domNodes}`);
    if (p.ipcLatencyP95Ms !== undefined) perfParts.push(`IPC_P95=${p.ipcLatencyP95Ms}ms`);
    lines.push(`- 性能与 Web Vitals: ${perfParts.join(' · ')}`);
  }
  if (report.memoryGrowth) {
    const mg = report.memoryGrowth;
    lines.push(
      `- 多视图内存/DOM 增长 (${mg.viewsNavigated} 次切换): Heap ${mg.beforeHeapMb}MB -> ${mg.afterHeapMb}MB (${
        mg.heapGrowthMb >= 0 ? '+' : ''
      }${mg.heapGrowthMb}MB) · DOM ${mg.beforeDomNodes} -> ${mg.afterDomNodes} (${
        mg.domNodeGrowth >= 0 ? '+' : ''
      }${mg.domNodeGrowth})`
    );
  }

  lines.push('\n## 二、逐视图体检总览');
  lines.push('| 视图 | 交互控件 | 无标签控件 | 布局异常 | IPC/HTTP 调用 · 错误 · 慢调用 | 重复请求 | Console 错误/警告 |');
  lines.push('| :--- | :---: | :---: | :---: | :---: | :---: | :---: |');
  for (const v of report.views) {
    const dupText = v.duplicateIpcBursts.map((b) => `${b.cmd}×${b.count}`).join(', ') || '-';
    lines.push(
      `| ${v.viewName} | ${v.interactiveCount} | ${v.unlabeledInteractive.length} | ${v.layoutIssues.length} | ${v.ipcCalls.length} / ${v.ipcErrors.length} / ${v.slowIpcCalls.length} | ${dupText} | ${v.consoleErrors.length} / ${v.consoleWarnings.length} |`
    );
  }

  lines.push('\n## 三、各视图详细问题明细');
  for (const v of report.views) {
    const hasFindings =
      Boolean(v.error) ||
      v.unlabeledInteractive.length > 0 ||
      v.layoutIssues.length > 0 ||
      v.ipcErrors.length > 0 ||
      v.slowIpcCalls.length > 0 ||
      v.duplicateIpcBursts.length > 0 ||
      v.consoleErrors.length > 0 ||
      v.consoleWarnings.length > 0;
    if (!hasFindings) continue;

    lines.push(`\n### ${v.viewName}`);
    if (v.error) lines.push(`- **切换失败**: ${v.error}`);
    if (v.unlabeledInteractive.length > 0) {
      lines.push(`- **无语义标签的交互控件 (${v.unlabeledInteractive.length})**（缺少 \`aria-label\` / 文本 / \`title\`，AI 与屏幕阅读器均难以辨识）:`);
      for (const u of v.unlabeledInteractive.slice(0, 15)) {
        lines.push(`  - \`${u.ref}\` \`<${u.tag}>\` role=\`${u.role}\`${u.testId ? ` testid=\`${u.testId}\`` : ''}${u.css ? ` css=\`${u.css}\`` : ''}`);
      }
    }
    if (v.layoutIssues.length > 0) {
      lines.push(`- **几何布局异常 (${v.layoutIssues.length})**:`);
      for (const i of v.layoutIssues) {
        lines.push(`  - \`[${i.type}]\` ${i.ref ? `${i.ref} ` : ''}${i.target}: ${i.detail}`);
      }
    }
    if (v.ipcErrors.length > 0) {
      lines.push(`- **Tauri IPC 报错 (${v.ipcErrors.length})**:`);
      for (const t of v.ipcErrors) {
        lines.push(`  - \`${t.cmd}\` (${t.durationMs ?? 0}ms): ${t.error ?? 'unknown error'}`);
      }
    }
    if (v.slowIpcCalls.length > 0) {
      lines.push(`- **慢 IPC 调用 (${v.slowIpcCalls.length})**:`);
      for (const t of v.slowIpcCalls) {
        lines.push(`  - \`${t.cmd}\` [${t.status} ${t.durationMs}ms]`);
      }
    }
    if (v.duplicateIpcBursts.length > 0) {
      lines.push(`- **重复 IPC 爆发**:`);
      for (const b of v.duplicateIpcBursts) {
        lines.push(`  - \`${b.cmd}\` 触发了 **${b.count} 次**`);
      }
    }
    if (v.consoleErrors.length > 0 || v.consoleWarnings.length > 0) {
      lines.push(`- **Console 错误/警告 (${v.consoleErrors.length} err / ${v.consoleWarnings.length} warn)**:`);
      for (const e of [...v.consoleErrors, ...v.consoleWarnings].slice(0, 10)) {
        lines.push(`  - \`[${e.level}]\` ${e.text}`);
      }
    }
  }

  return lines.join('\n');
}
