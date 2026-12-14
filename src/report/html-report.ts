import fs from 'node:fs/promises';
import path from 'node:path';
import type { ReplayReport } from '../flow/flow-engine.js';
import type { AppAuditReport, AuditBaselineDiff } from '../types.js';

function esc(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const SHARED_CSS = `
:root {
  --bg: #0b1020;
  --panel: #121a2f;
  --panel-2: #18233f;
  --border: #263457;
  --text: #e6edf7;
  --muted: #93a4c3;
  --ok: #22c55e;
  --ok-bg: rgba(34,197,94,.14);
  --fail: #ef4444;
  --fail-bg: rgba(239,68,68,.14);
  --warn: #f59e0b;
  --warn-bg: rgba(245,158,11,.14);
  --accent: #60a5fa;
  --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  background: var(--bg);
  color: var(--text);
  line-height: 1.5;
  padding: 24px;
}
.container { max-width: 1180px; margin: 0 auto; }
header { display: flex; justify-content: space-between; align-items: flex-end; gap: 16px; border-bottom: 1px solid var(--border); padding-bottom: 16px; margin-bottom: 20px; }
h1 { margin: 0; font-size: 22px; font-weight: 650; }
.subtitle { color: var(--muted); font-size: 13px; margin-top: 4px; }
.kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 12px; margin-bottom: 24px; }
.kpi { background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 14px 16px; }
.kpi .label { color: var(--muted); font-size: 12px; text-transform: uppercase; letter-spacing: .04em; }
.kpi .val { font-size: 24px; font-weight: 700; margin-top: 4px; }
.kpi.ok .val { color: var(--ok); }
.kpi.fail .val { color: var(--fail); }
.kpi.warn .val { color: var(--warn); }
.card { background: var(--panel); border: 1px solid var(--border); border-radius: 10px; margin-bottom: 16px; overflow: hidden; }
.card-header { padding: 14px 18px; background: var(--panel-2); display: flex; justify-content: space-between; align-items: center; gap: 12px; }
.card-title { font-weight: 600; font-size: 15px; display: flex; align-items: center; gap: 10px; }
.badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 600; font-family: var(--mono); }
.badge.ok { background: var(--ok-bg); color: var(--ok); }
.badge.fail { background: var(--fail-bg); color: var(--fail); }
.badge.warn { background: var(--warn-bg); color: var(--warn); }
.badge.info { background: rgba(96,165,250,.15); color: var(--accent); }
.meta { color: var(--muted); font-size: 12px; font-family: var(--mono); }
.step-list { padding: 10px 14px; }
details.step { border: 1px solid var(--border); border-radius: 8px; margin-bottom: 8px; background: rgba(11,16,32,.45); }
details.step summary { cursor: pointer; padding: 10px 12px; list-style: none; display: flex; justify-content: space-between; align-items: center; gap: 12px; }
details.step summary::-webkit-details-marker { display: none; }
details.step[open] summary { border-bottom: 1px solid var(--border); }
.step-body { padding: 12px; display: grid; gap: 10px; }
pre { margin: 0; padding: 10px 12px; background: #070b16; border: 1px solid var(--border); border-radius: 6px; overflow-x: auto; font-family: var(--mono); font-size: 12px; color: #dbe7ff; white-space: pre-wrap; word-break: break-word; }
.sec-label { font-size: 11px; text-transform: uppercase; letter-spacing: .05em; color: var(--muted); margin-bottom: 4px; font-weight: 600; }
.err-box { background: var(--fail-bg); border: 1px solid rgba(239,68,68,.35); color: #fecaca; padding: 8px 12px; border-radius: 6px; font-family: var(--mono); font-size: 12px; }
table { width: 100%; border-collapse: collapse; font-size: 12px; font-family: var(--mono); }
th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--border); }
th { color: var(--muted); font-weight: 600; }
.pill-row { display: flex; flex-wrap: wrap; gap: 6px; }
`;

export function renderFlowSuiteHtml(
  reports: ReplayReport[],
  options: { title?: string; generatedAt?: string } = {}
): string {
  const title = options.title ?? 'PushMe Zero-Screenshot Test Report';
  const generatedAt = options.generatedAt ?? new Date().toISOString();

  const totalFlows = reports.length;
  const passedFlows = reports.filter((r) => r.passed).length;
  const failedFlows = totalFlows - passedFlows;
  const totalSteps = reports.reduce((acc, r) => acc + r.totalSteps, 0);
  const passedSteps = reports.reduce((acc, r) => acc + r.completedSteps, 0);
  const totalDuration = reports.reduce((acc, r) => acc + r.durationMs, 0);
  const totalIpc = reports.reduce(
    (acc, r) => acc + r.outcomes.reduce((s, o) => s + (o.ipcTraces?.length ?? 0), 0),
    0
  );
  const totalIpcErrors = reports.reduce(
    (acc, r) =>
      acc + r.outcomes.reduce((s, o) => s + (o.ipcTraces?.filter((t) => t.status === 'error').length ?? 0), 0),
    0
  );

  const flowCards = reports
    .map((r) => {
      const stepsHtml = r.outcomes
        .map((o) => {
          const ipcRows =
            o.ipcTraces && o.ipcTraces.length > 0
              ? `<div>
                  <div class="sec-label">Runtime IPC / Network Traces (${o.ipcTraces.length})</div>
                  <table>
                    <thead><tr><th>#</th><th>Transport</th><th>Command / Endpoint</th><th>Status</th><th>Latency</th><th>Error</th></tr></thead>
                    <tbody>
                      ${o.ipcTraces
                        .map(
                          (t) => `<tr>
                            <td>${t.id}</td>
                            <td>${esc(t.transport ?? 'tauri')}</td>
                            <td>${esc(t.cmd)}</td>
                            <td><span class="badge ${t.status === 'ok' ? 'ok' : 'fail'}">${esc(t.status)}${t.statusCode ? ` (${t.statusCode})` : ''}</span></td>
                            <td>${t.durationMs ?? '-'}ms</td>
                            <td>${esc(t.error ?? '')}</td>
                          </tr>`
                        )
                        .join('')}
                    </tbody>
                  </table>
                </div>`
              : '';

          const layoutHtml =
            o.layoutIssues && o.layoutIssues.length > 0
              ? `<div>
                  <div class="sec-label">Geometric Layout Issues (${o.layoutIssues.length})</div>
                  <pre>${esc(
                    o.layoutIssues
                      .map((i) => `[${i.type}] ${i.ref ? `${i.ref} ` : ''}${i.target}: ${i.detail}`)
                      .join('\n')
                  )}</pre>
                </div>`
              : '';

          const consoleHtml =
            o.consoleErrors && o.consoleErrors.length > 0
              ? `<div>
                  <div class="sec-label">Console Errors (${o.consoleErrors.length})</div>
                  <pre>${esc(o.consoleErrors.map((e) => `[${e.level}] ${e.text}`).join('\n'))}</pre>
                </div>`
              : '';

          return `<details class="step"${o.ok ? '' : ' open'}>
            <summary>
              <div class="card-title">
                <span class="badge ${o.ok ? 'ok' : 'fail'}">${o.ok ? 'PASS' : 'FAIL'}</span>
                <span class="badge info">${esc(o.action)}</span>
                <span>#${o.stepIndex} ${esc(o.name)}</span>
              </div>
              <span class="meta">${o.durationMs}ms</span>
            </summary>
            <div class="step-body">
              ${o.error ? `<div class="err-box">${esc(o.error)}</div>` : ''}
              ${o.diffText ? `<div><div class="sec-label">Semantic UI Diff</div><pre>${esc(o.diffText)}</pre></div>` : ''}
              ${o.detail && !o.diffText ? `<div><div class="sec-label">Result</div><pre>${esc(o.detail)}</pre></div>` : ''}
              ${ipcRows}
              ${consoleHtml}
              ${layoutHtml}
              ${o.snapshotText ? `<details><summary class="sec-label" style="cursor:pointer">Full Semantic UI Tree Snapshot</summary><pre>${esc(o.snapshotText)}</pre></details>` : ''}
            </div>
          </details>`;
        })
        .join('');

      const healHtml =
        r.healReviews && r.healReviews.length > 0
          ? `<div class="step-list" style="border-top:1px solid var(--border)">
              <div class="sec-label">Heal-as-Diff Review (${r.healReviews.length}, high-risk=${r.highRiskHealsCount})</div>
              ${r.healReviews
                .map(
                  (h) => `<details class="step"${h.risk === 'high_risk' ? ' open' : ''}>
                    <summary>
                      <div class="card-title">
                        <span class="badge ${h.risk === 'high_risk' ? 'fail' : 'ok'}">${h.risk.toUpperCase()}</span>
                        <span class="badge info">${esc(h.category)}</span>
                        <span>#${h.stepIndex} ${esc(h.stepName)}</span>
                      </div>
                      <span class="meta">${h.applied ? 'applied' : 'blocked'} · conf=${h.confidence.toFixed(2)}</span>
                    </summary>
                    <div class="step-body">
                      <div class="meta">${esc(h.riskRationale)}</div>
                      <pre>${esc(h.unifiedDiff)}</pre>
                    </div>
                  </details>`
                )
                .join('')}
            </div>`
          : '';

      return `<div class="card">
        <div class="card-header">
          <div class="card-title">
            <span class="badge ${r.passed ? 'ok' : 'fail'}">${r.passed ? 'PASSED' : 'FAILED'}</span>
            <span>${esc(r.flowName)}</span>
          </div>
          <div class="meta">${r.completedSteps}/${r.totalSteps} steps · ${r.durationMs}ms</div>
        </div>
        <div class="step-list">${stepsHtml}</div>
        ${healHtml}
      </div>`;
    })
    .join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${esc(title)}</title>
  <style>${SHARED_CSS}</style>
</head>
<body>
  <div class="container">
    <header>
      <div>
        <h1>${esc(title)}</h1>
        <div class="subtitle">Zero-Screenshot Semantic Trace · Generated ${esc(generatedAt)}</div>
      </div>
      <span class="badge ${failedFlows === 0 ? 'ok' : 'fail'}">${failedFlows === 0 ? 'ALL PASSED' : `${failedFlows} FAILED`}</span>
    </header>
    <section class="kpis">
      <div class="kpi ${failedFlows === 0 ? 'ok' : 'fail'}"><div class="label">Flows</div><div class="val">${passedFlows}/${totalFlows}</div></div>
      <div class="kpi"><div class="label">Steps Passed</div><div class="val">${passedSteps}/${totalSteps}</div></div>
      <div class="kpi"><div class="label">Total Duration</div><div class="val">${totalDuration}ms</div></div>
      <div class="kpi ${totalIpcErrors > 0 ? 'fail' : ''}"><div class="label">IPC / Network (Errors)</div><div class="val">${totalIpc} (${totalIpcErrors})</div></div>
    </section>
    ${flowCards}
  </div>
</body>
</html>`;
}

export function renderAuditHtml(report: AppAuditReport, baselineDiff?: AuditBaselineDiff): string {
  const totalUnlabeled = report.views.reduce((a, v) => a + v.unlabeledInteractive.length, 0);
  const totalLayout = report.views.reduce((a, v) => a + v.layoutIssues.length, 0);
  const totalIpcErrs = report.views.reduce((a, v) => a + v.ipcErrors.length, 0);
  const totalConsoleErrs = report.views.reduce((a, v) => a + v.consoleErrors.length, 0);
  const totalBursts =
    report.startupDuplicateIpcBursts.length +
    report.views.reduce((a, v) => a + v.duplicateIpcBursts.length, 0);

  const viewCards = report.views
    .map((v) => {
      const issueCount =
        (v.error ? 1 : 0) +
        v.unlabeledInteractive.length +
        v.layoutIssues.length +
        v.ipcErrors.length +
        v.consoleErrors.length +
        v.duplicateIpcBursts.length;
      const statusBadge = v.error || v.ipcErrors.length > 0 || v.consoleErrors.length > 0
        ? 'fail'
        : issueCount > 0
        ? 'warn'
        : 'ok';

      return `<details class="step"${issueCount > 0 ? ' open' : ''}>
        <summary>
          <div class="card-title">
            <span class="badge ${statusBadge}">${statusBadge.toUpperCase()}</span>
            <span>${esc(v.viewName)}</span>
            <span class="meta">(${v.interactiveCount} interactive)</span>
          </div>
          <div class="pill-row">
            ${v.unlabeledInteractive.length ? `<span class="badge warn">unlabeled:${v.unlabeledInteractive.length}</span>` : ''}
            ${v.layoutIssues.length ? `<span class="badge warn">layout:${v.layoutIssues.length}</span>` : ''}
            ${v.duplicateIpcBursts.length ? `<span class="badge warn">dup-ipc:${v.duplicateIpcBursts.length}</span>` : ''}
            ${v.ipcErrors.length ? `<span class="badge fail">ipc-err:${v.ipcErrors.length}</span>` : ''}
            ${v.consoleErrors.length ? `<span class="badge fail">console-err:${v.consoleErrors.length}</span>` : ''}
            <span class="meta">${v.durationMs}ms</span>
          </div>
        </summary>
        <div class="step-body">
          ${v.error ? `<div class="err-box">${esc(v.error)}</div>` : ''}
          ${
            v.unlabeledInteractive.length > 0
              ? `<div><div class="sec-label">Unlabeled Interactive Controls (${v.unlabeledInteractive.length})</div><pre>${esc(
                  v.unlabeledInteractive
                    .map((u) => `${u.ref} <${u.tag}> role=${u.role}${u.testId ? ` testid=${u.testId}` : ''}${u.css ? ` css=${u.css}` : ''}`)
                    .join('\n')
                )}</pre></div>`
              : ''
          }
          ${
            v.layoutIssues.length > 0
              ? `<div><div class="sec-label">Layout / Geometric Issues (${v.layoutIssues.length})</div><pre>${esc(
                  v.layoutIssues
                    .map((i) => `[${i.type}] ${i.ref ? `${i.ref} ` : ''}${i.target}: ${i.detail}`)
                    .join('\n')
                )}</pre></div>`
              : ''
          }
          ${
            v.duplicateIpcBursts.length > 0
              ? `<div><div class="sec-label">Duplicate IPC Bursts</div><pre>${esc(
                  v.duplicateIpcBursts.map((b) => `${b.cmd} called ${b.count}x in one view transition`).join('\n')
                )}</pre></div>`
              : ''
          }
          ${
            v.slowIpcCalls.length > 0
              ? `<div><div class="sec-label">Slow IPC Calls (>300ms)</div><pre>${esc(
                  v.slowIpcCalls.map((t) => `#${t.id} ${t.cmd} [${t.status} ${t.durationMs}ms]`).join('\n')
                )}</pre></div>`
              : ''
          }
          ${
            v.ipcErrors.length > 0
              ? `<div><div class="sec-label">Failed IPC Calls</div><pre>${esc(
                  v.ipcErrors.map((t) => `#${t.id} ${t.cmd}: ${t.error ?? 'error'}`).join('\n')
                )}</pre></div>`
              : ''
          }
          ${
            v.consoleErrors.length > 0 || v.consoleWarnings.length > 0
              ? `<div><div class="sec-label">Console Errors / Warnings</div><pre>${esc(
                  [...v.consoleErrors, ...v.consoleWarnings].map((e) => `[${e.level}] ${e.text}`).join('\n')
                )}</pre></div>`
              : ''
          }
          <details>
            <summary class="sec-label" style="cursor:pointer">Semantic UI Tree Snapshot</summary>
            <pre>${esc(v.snapshotText)}</pre>
          </details>
        </div>
      </details>`;
    })
    .join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>PushMe App Audit — ${esc(report.target)}</title>
  <style>${SHARED_CSS}</style>
</head>
<body>
  <div class="container">
    <header>
      <div>
        <h1>PushMe Tauri Semantic Health Audit</h1>
        <div class="subtitle">${esc(report.target)} · Audited ${esc(report.auditedAt)} · ${report.durationMs}ms</div>
      </div>
    </header>
    <section class="kpis">
      <div class="kpi"><div class="label">Views Audited</div><div class="val">${report.views.length}</div></div>
      <div class="kpi ${totalUnlabeled > 0 ? 'warn' : 'ok'}"><div class="label">Unlabeled Controls</div><div class="val">${totalUnlabeled}</div></div>
      <div class="kpi ${totalLayout > 0 ? 'warn' : 'ok'}"><div class="label">Layout Issues</div><div class="val">${totalLayout}</div></div>
      <div class="kpi ${totalBursts > 0 ? 'warn' : 'ok'}"><div class="label">Duplicate IPC Bursts</div><div class="val">${totalBursts}</div></div>
      <div class="kpi ${totalIpcErrs + totalConsoleErrs > 0 ? 'fail' : 'ok'}"><div class="label">IPC + Console Errors</div><div class="val">${totalIpcErrs + totalConsoleErrs}</div></div>
      ${
        report.performance?.lcpMs !== undefined
          ? `<div class="kpi"><div class="label">LCP / LongTasks</div><div class="val">${report.performance.lcpMs}ms / ${report.performance.longTaskCount}</div></div>`
          : ''
      }
      ${
        report.memoryGrowth
          ? `<div class="kpi ${report.memoryGrowth.heapGrowthMb > 20 ? 'warn' : ''}"><div class="label">Heap / DOM Growth</div><div class="val">${report.memoryGrowth.heapGrowthMb >= 0 ? '+' : ''}${report.memoryGrowth.heapGrowthMb}MB / ${report.memoryGrowth.domNodeGrowth >= 0 ? '+' : ''}${report.memoryGrowth.domNodeGrowth}</div></div>`
          : ''
      }
    </section>
    ${
      baselineDiff
        ? `<div class="card">
            <div class="card-header">
              <div class="card-title">
                <span class="badge ${baselineDiff.gatePassed ? 'ok' : 'fail'}">${baselineDiff.gatePassed ? 'CI GATE PASS' : 'CI GATE FAIL'}</span>
                <span>Baseline Comparison (${esc(baselineDiff.baselineAuditedAt)} &rarr; ${esc(baselineDiff.currentAuditedAt)})</span>
              </div>
              <div class="meta">Startup IPC: ${baselineDiff.startupIpcBefore} &rarr; ${baselineDiff.startupIpcAfter} (${baselineDiff.startupIpcDeltaPct > 0 ? '+' : ''}${baselineDiff.startupIpcDeltaPct}%)</div>
            </div>
            <div class="step-list">
              ${
                baselineDiff.violations.length > 0
                  ? `<div class="err-box" style="margin-bottom:10px">${esc(baselineDiff.violations.join('\n'))}</div>`
                  : ''
              }
              <table>
                <thead><tr><th>View</th><th>IPC</th><th>Errors</th><th>Slow</th><th>Layout</th><th>Resolved Bursts</th><th>New Bursts</th></tr></thead>
                <tbody>
                  ${baselineDiff.viewDeltas
                    .map(
                      (d) => `<tr>
                        <td>${esc(d.viewName)}</td>
                        <td>${d.ipcBefore} &rarr; ${d.ipcAfter}</td>
                        <td>${d.ipcErrorsBefore} &rarr; ${d.ipcErrorsAfter}</td>
                        <td>${d.slowIpcBefore} &rarr; ${d.slowIpcAfter}</td>
                        <td>${d.layoutIssuesBefore} &rarr; ${d.layoutIssuesAfter}</td>
                        <td>${esc(d.resolvedDuplicateBursts.map((b) => `${b.cmd}×${b.count}`).join(', ') || '-')}</td>
                        <td>${esc(d.newDuplicateBursts.map((b) => `${b.cmd}×${b.count}`).join(', ') || '-')}</td>
                      </tr>`
                    )
                    .join('')}
                </tbody>
              </table>
            </div>
          </div>`
        : ''
    }
    ${
      report.startupDuplicateIpcBursts.length > 0 || report.processStdoutWarnings.length > 0
        ? `<div class="card">
            <div class="card-header"><div class="card-title">Startup &amp; Backend Observations</div></div>
            <div class="step-list">
              ${
                report.startupDuplicateIpcBursts.length > 0
                  ? `<div style="margin-bottom:10px"><div class="sec-label">Startup Duplicate IPC Bursts (total ${report.startupIpcCalls.length} IPC calls)</div><pre>${esc(
                      report.startupDuplicateIpcBursts.map((b) => `${b.cmd}: ${b.count}x`).join('\n')
                    )}</pre></div>`
                  : ''
              }
              ${
                report.processStdoutWarnings.length > 0
                  ? `<div><div class="sec-label">Rust / Process Warnings (${report.processStdoutWarnings.length})</div><pre>${esc(
                      report.processStdoutWarnings.join('\n')
                    )}</pre></div>`
                  : ''
              }
            </div>
          </div>`
        : ''
    }
    <div class="card">
      <div class="card-header"><div class="card-title">Per-View Audit Results</div></div>
      <div class="step-list">${viewCards}</div>
    </div>
  </div>
</body>
</html>`;
}

export async function writeHtmlReport(outputPath: string, html: string): Promise<string> {
  const abs = path.resolve(outputPath);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, html, 'utf8');
  return abs;
}
