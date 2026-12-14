import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { formatHealReviewMarkdown } from '../ai/auto-healer.js';
import { analyzeTestIntent } from '../ai/intent-analyzer.js';
import type { ReplayReport } from '../flow/flow-engine.js';
import type {
  AppAuditReport,
  AppMap,
  AuditBaselineDiff,
  ExplorationReport,
  HealReviewEntry,
} from '../types.js';

const execFileAsync = promisify(execFile);

export async function getGitChangedFiles(
  cwd: string,
  options: { gitBase?: string } = {}
): Promise<string[]> {
  const base = options.gitBase?.trim();
  const candidates: string[][] = base
    ? [
        ['diff', '--name-only', `${base}...HEAD`],
        ['diff', '--name-only', base],
      ]
    : [
        ['diff', '--name-only', 'HEAD'],
        ['diff', '--name-only', '--cached'],
      ];

  for (const args of candidates) {
    try {
      const { stdout } = await execFileAsync('git', args, { cwd, timeout: 5000 });
      const files = stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (files.length > 0) return files;
    } catch {
      // try fallback
    }
  }

  try {
    const { stdout } = await execFileAsync('git', ['status', '--porcelain'], { cwd, timeout: 5000 });
    return stdout
      .split(/\r?\n/)
      .map((line) => line.slice(3).trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

export interface PrCommentInput {
  title?: string;
  gitBase?: string;
  changedFiles: string[];
  appMap?: AppMap | null;
  exploration?: ExplorationReport | null;
  flowReports?: ReplayReport[];
  auditReport?: AppAuditReport | null;
  baselineDiff?: AuditBaselineDiff | null;
}

export async function generatePrCommentMarkdown(input: PrCommentInput): Promise<string> {
  const flows = input.flowReports ?? [];
  const allHeals: HealReviewEntry[] = flows.flatMap((f) => f.healReviews ?? []);
  const highRiskHeals = allHeals.filter((h) => h.risk === 'high_risk');
  const anyFlowFailed = flows.some((f) => !f.passed);
  const gateFailed = input.baselineDiff ? !input.baselineDiff.gatePassed : false;

  const verdict =
    anyFlowFailed || gateFailed
      ? 'FAIL'
      : highRiskHeals.length > 0
      ? 'NEEDS REVIEW'
      : 'PASS';

  const lines: string[] = [];
  lines.push(`## ${input.title ?? 'PushMe AI QA & Regression Report'} — **${verdict}**`);
  if (input.gitBase) {
    lines.push(`- Git Base: \`${input.gitBase}\` | Changed Files: **${input.changedFiles.length}**`);
  } else {
    lines.push(`- Changed Files: **${input.changedFiles.length}**`);
  }

  if (input.changedFiles.length > 0) {
    const intentPlan = await analyzeTestIntent({
      intent: 'Verify PR changed files regression impact',
      changedFiles: input.changedFiles,
      appMap: input.appMap ?? null,
    });
    if (intentPlan.profile.targetModules.length > 0) {
      lines.push(`- Impacted Modules/Routes: ${intentPlan.profile.targetModules.map((m) => `\`${m}\``).join(', ')}`);
    }
    lines.push(
      `- Files: ${input.changedFiles
        .slice(0, 12)
        .map((f) => `\`${f}\``)
        .join(', ')}${input.changedFiles.length > 12 ? ` (+${input.changedFiles.length - 12} more)` : ''}`
    );
  }

  // Page Coverage Matrix
  if (input.exploration && input.exploration.discoveredViews.length > 0) {
    lines.push('');
    lines.push('### Page Coverage Matrix');
    lines.push('| Page Path | Depth | Interactive | UX Score | Layout Issues | Errors |');
    lines.push('| :--- | :---: | :---: | :---: | :---: | :---: |');
    for (const v of input.exploration.discoveredViews) {
      lines.push(
        `| ${v.path || v.name} | ${v.depth ?? 0} | ${v.interactiveCount} | ${
          v.uxScore !== undefined ? `${v.uxScore}/100` : '-'
        } | ${v.layoutIssueCount} | ${v.errorCount ?? 0} |`
      );
    }
  } else if (input.auditReport && input.auditReport.views.length > 0) {
    lines.push('');
    lines.push('### Audited Views Coverage Matrix');
    lines.push('| View | Route | Interactive | Layout Issues | IPC Errors | Console Errors |');
    lines.push('| :--- | :--- | :---: | :---: | :---: | :---: |');
    for (const v of input.auditReport.views) {
      lines.push(
        `| ${v.viewName} | \`${v.route || '/'}\` | ${v.interactiveCount} | ${v.layoutIssues.length} | ${v.ipcErrors.length} | ${v.consoleErrors.length} |`
      );
    }
  }

  // Flow Results
  if (flows.length > 0) {
    lines.push('');
    lines.push('### Flow Execution Summary');
    lines.push('| Flow | Status | Steps | Healed | High-Risk Heals | Duration |');
    lines.push('| :--- | :---: | :---: | :---: | :---: | :---: |');
    for (const f of flows) {
      lines.push(
        `| ${f.flowName} | ${f.passed ? 'PASS' : 'FAIL'} | ${f.completedSteps}/${f.totalSteps} | ${f.healedStepsCount} | ${f.highRiskHealsCount ?? 0} | ${f.durationMs}ms |`
      );
    }
  }

  // Heal-as-Diff Review
  if (allHeals.length > 0) {
    lines.push('');
    const healSection = formatHealReviewMarkdown(allHeals);
    if (highRiskHeals.length > 0) {
      lines.push(healSection);
    } else {
      lines.push('<details>');
      lines.push(`<summary>Heal-as-Diff: ${allHeals.length} safe locator heal(s) applied (click to inspect diff)</summary>\n`);
      lines.push(healSection);
      lines.push('\n</details>');
    }
  }

  // Performance / Baseline Regression Gate
  if (input.baselineDiff) {
    const bd = input.baselineDiff;
    lines.push('');
    lines.push(`### Baseline Regression Gate: **${bd.gatePassed ? 'PASS' : 'FAIL'}**`);
    lines.push(
      `- Startup IPC: ${bd.startupIpcBefore} -> ${bd.startupIpcAfter} (${
        bd.startupIpcDeltaPct >= 0 ? `+${bd.startupIpcDeltaPct}%` : `${bd.startupIpcDeltaPct}%`
      })`
    );
    if (bd.perfDelta) {
      const pd = bd.perfDelta;
      const parts: string[] = [];
      if (pd.lcpAfter !== undefined) parts.push(`LCP=${pd.lcpAfter}ms`);
      if (pd.clsAfter !== undefined) parts.push(`CLS=${pd.clsAfter}`);
      if (pd.inpAfter !== undefined) parts.push(`INP=${pd.inpAfter}ms`);
      if (pd.heapGrowthMb !== undefined) parts.push(`HeapGrowth=${pd.heapGrowthMb}MB`);
      if (pd.domNodeGrowth !== undefined) parts.push(`DOMGrowth=${pd.domNodeGrowth}`);
      if (pd.ipcP95After !== undefined) parts.push(`IPC_P95=${pd.ipcP95After}ms`);
      if (pd.a11yAfter !== undefined) parts.push(`A11yIssues=${pd.a11yAfter}`);
      if (parts.length > 0) {
        lines.push(`- Runtime & A11y Telemetry: ${parts.join(' | ')}`);
      }
    }
    if (bd.violations.length > 0) {
      lines.push('- Violations:');
      for (const v of bd.violations) {
        lines.push(`  - ${v}`);
      }
    }
  }

  return lines.join('\n');
}
