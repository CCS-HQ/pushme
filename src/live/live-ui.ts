import type { LiveHydratedState } from './types.js';

export interface RenderLiveViewerOptions {
  mode: 'live' | 'replay';
  initialState?: LiveHydratedState;
  title?: string;
  enableExport?: boolean;
}

function safeJsonEmbed(data: unknown): string {
  return JSON.stringify(data)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function renderLiveViewerHtml(options: RenderLiveViewerOptions): string {
  const mode = options.mode;
  const title = options.title ?? (mode === 'replay' ? 'PushMe Replay Viewer (Zero-Screenshot)' : 'PushMe Live Swarm Viewer');
  const embeddedState = options.initialState ? safeJsonEmbed(options.initialState) : 'null';

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${title.replace(/</g, '&lt;')}</title>
<style>
:root {
  --bg: #070b14;
  --panel: #0e1526;
  --panel-2: #151e34;
  --panel-3: #1c2844;
  --border: #243354;
  --border-strong: #374d7d;
  --text: #edf2fa;
  --muted: #9eb0d1;
  --dim: #64748b;
  --ok: #22c55e;
  --fail: #ef4444;
  --warn: #f59e0b;
  --accent: #60a5fa;
  --purple: #a855f7;
  --cyan: #06b6d4;
  --pages-w: clamp(180px, 15.5vw, 235px);
  --tree-w: clamp(260px, 25vw, 370px);
  --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
}
* { box-sizing: border-box; }
::-webkit-scrollbar { width: 7px; height: 7px; }
::-webkit-scrollbar-track { background: transparent; }
::-webkit-scrollbar-thumb { background: #263659; border-radius: 99px; }
::-webkit-scrollbar-thumb:hover { background: #374d7d; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
html, body {
  margin: 0;
  padding: 0;
  width: 100%;
  max-width: 100%;
  height: 100%;
  background: var(--bg);
  color: var(--text);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  overflow: hidden;
}
.app {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  grid-template-rows: 52px minmax(0, 1fr) auto;
  width: 100%;
  max-width: 100vw;
  height: 100vh;
  overflow: hidden;
}
.topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 0 12px;
  background: var(--panel);
  border-bottom: 1px solid var(--border);
  font-size: 12px;
  min-height: 52px;
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
}
.brand {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1 1 auto;
  overflow: hidden;
}
.logo {
  font-weight: 700;
  font-size: 13px;
  letter-spacing: .02em;
  display: flex;
  align-items: center;
  gap: 7px;
  white-space: nowrap;
  flex-shrink: 0;
}
.dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--warn);
  box-shadow: 0 0 8px var(--warn);
  flex-shrink: 0;
}
.dot.connected {
  background: var(--ok);
  box-shadow: 0 0 8px var(--ok);
  animation: pulse-live 2.2s ease-in-out infinite;
}
.dot.replay { background: var(--cyan); box-shadow: 0 0 8px var(--cyan); }
.dot.closed { background: var(--fail); box-shadow: 0 0 8px var(--fail); }
@keyframes pulse-live {
  0%, 100% { box-shadow: 0 0 6px var(--ok); opacity: 1; }
  50% { box-shadow: 0 0 12px var(--ok); opacity: 0.72; }
}
.pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 8px;
  border-radius: 999px;
  background: var(--panel-2);
  border: 1px solid var(--border);
  color: var(--muted);
  font-family: var(--mono);
  font-size: 11px;
  white-space: nowrap;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}
.pill strong { color: var(--text); font-weight: 600; }
#surface-pill { max-width: 240px; }
#route-pill { max-width: 260px; }
.controls {
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: nowrap;
  flex-shrink: 0;
}
.btn-group {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px;
  border-radius: 8px;
  background: rgba(7, 11, 20, 0.55);
  border: 1px solid var(--border);
}
.btn {
  background: var(--panel-2);
  color: var(--muted);
  border: 1px solid var(--border);
  border-radius: 6px;
  min-height: 26px;
  padding: 4px 9px;
  font-size: 11px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  white-space: nowrap;
  transition: background 120ms, color 120ms, border-color 120ms;
}
.btn:hover { color: var(--text); border-color: var(--border-strong); background: var(--panel-3); }
.btn.active {
  background: rgba(96, 165, 250, 0.18);
  color: #dbeafe;
  border-color: rgba(96, 165, 250, 0.65);
  box-shadow: inset 0 0 0 1px rgba(96, 165, 250, 0.18);
}
.btn.btn-icon {
  min-width: 26px;
  min-height: 26px;
  padding: 3px 7px;
  font-family: var(--mono);
}
.btn.has-alert {
  border-color: rgba(245, 158, 11, 0.6);
  color: #fcd34d;
}
.btn.has-error {
  border-color: rgba(239, 68, 68, 0.65);
  color: #fca5a5;
}
.btn.replay-mode {
  background: rgba(6, 182, 212, 0.16);
  color: var(--cyan);
  border-color: rgba(6, 182, 212, 0.55);
}
.surface-strip {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 14px;
  background: #0b1122;
  border-bottom: 1px solid var(--border);
  overflow-x: auto;
  font-size: 11px;
}
.surface-strip:empty { display: none; }
.surface-tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 9px;
  border-radius: 6px;
  background: var(--panel);
  border: 1px solid var(--border);
  color: var(--muted);
  cursor: pointer;
  font-family: var(--mono);
  white-space: nowrap;
}
.surface-tab.active {
  color: var(--text);
  border-color: var(--accent);
  background: rgba(96, 165, 250, 0.14);
}
.agent-roster {
  margin-left: auto;
  display: flex;
  align-items: center;
  gap: 5px;
}
.agent-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--panel);
  border: 1px solid var(--border);
  color: var(--muted);
  cursor: pointer;
  font-family: var(--mono);
  font-size: 10px;
  white-space: nowrap;
}
.agent-chip.active {
  color: var(--text);
  border-color: var(--accent);
  background: rgba(96, 165, 250, 0.16);
}
.agent-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex-shrink: 0;
}
.main-wrap {
  display: flex;
  flex-direction: column;
  min-height: 0;
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  position: relative;
}
.split {
  flex: 1;
  min-height: 0;
  min-width: 0;
  max-width: 100%;
  display: flex;
  position: relative;
  overflow: hidden;
}
.drawer-backdrop {
  position: absolute;
  inset: 0;
  background: rgba(4, 7, 15, 0.56);
  z-index: 34;
  display: none;
}
.drawer-backdrop.visible { display: block; }
.pane {
  display: flex;
  flex-direction: column;
  min-height: 0;
  min-width: 0;
  overflow: hidden;
}
.pane-pages {
  flex: 0 0 var(--pages-w);
  width: var(--pages-w);
  min-width: 170px;
  max-width: 420px;
  border-right: 1px solid var(--border);
  background: #0a1020;
}
.pane-resizer {
  width: 5px;
  flex: 0 0 5px;
  cursor: col-resize;
  background: transparent;
  position: relative;
  z-index: 25;
  transition: background 120ms;
  user-select: none;
}
.pane-resizer::after {
  content: '';
  position: absolute;
  top: 50%;
  left: 1px;
  width: 3px;
  height: 36px;
  transform: translateY(-50%);
  border-radius: 99px;
  background: rgba(158, 176, 209, 0.22);
  transition: background 120ms, height 120ms;
}
.pane-resizer:hover,
.pane-resizer.dragging {
  background: rgba(96, 165, 250, 0.2);
}
.pane-resizer:hover::after,
.pane-resizer.dragging::after {
  background: var(--accent);
  height: 54px;
}
.pages-filter-wrap {
  padding: 7px 10px;
  border-bottom: 1px solid var(--border);
  background: var(--panel);
}
.pages-filter {
  width: 100%;
  background: var(--panel-2);
  color: var(--text);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 5px 8px;
  font-size: 11px;
  font-family: var(--mono);
  outline: none;
}
.pages-filter:focus { border-color: var(--accent); }
.pages-list {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 6px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.pages-section-title {
  font-size: 10px;
  text-transform: uppercase;
  letter-spacing: .05em;
  color: var(--muted);
  padding: 6px 6px 2px;
  font-family: var(--mono);
  display: flex;
  justify-content: space-between;
}
.page-item {
  text-align: left;
  width: 100%;
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 6px 8px;
  color: var(--text);
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 4px;
  transition: border-color 120ms, background 120ms;
}
.page-item:hover { border-color: #3d548c; background: var(--panel-2); }
.page-item.active {
  border-color: var(--accent);
  background: rgba(96, 165, 250, 0.14);
}
.page-item.unvisited {
  cursor: default;
  opacity: 0.68;
  background: rgba(15, 22, 41, 0.5);
  border-style: dashed;
}
.page-item.unvisited:hover {
  border-color: var(--border);
  background: rgba(15, 22, 41, 0.5);
}
.page-item-title {
  font-size: 11px;
  font-weight: 600;
  display: flex;
  align-items: baseline;
  gap: 4px;
  word-break: break-word;
  line-height: 1.3;
}
.page-item-depth {
  color: var(--muted);
  font-family: var(--mono);
  font-size: 10px;
  flex-shrink: 0;
}
.page-badges {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  align-items: center;
}
.page-badge {
  font-family: var(--mono);
  font-size: 9px;
  padding: 1px 5px;
  border-radius: 999px;
  background: var(--panel-2);
  color: var(--muted);
  border: 1px solid var(--border);
}
.page-badge.ux-good { background: rgba(34, 197, 94, 0.16); color: var(--ok); border-color: rgba(34, 197, 94, 0.35); }
.page-badge.ux-warn { background: rgba(245, 158, 11, 0.16); color: var(--warn); border-color: rgba(245, 158, 11, 0.35); }
.page-badge.ux-bad { background: rgba(239, 68, 68, 0.16); color: var(--fail); border-color: rgba(239, 68, 68, 0.35); }
.page-badge.err { background: rgba(239, 68, 68, 0.18); color: #fca5a5; border-color: rgba(239, 68, 68, 0.45); }
.page-badge.warn { background: rgba(245, 158, 11, 0.16); color: #fcd34d; border-color: rgba(245, 158, 11, 0.4); }
.pane-left {
  flex: 1 1 0;
  min-width: 240px;
  position: relative;
  background: #070b15;
}
.pane-right {
  flex: 0 0 var(--tree-w);
  width: var(--tree-w);
  min-width: 240px;
  max-width: 640px;
  border-left: 1px solid var(--border);
  background: var(--panel);
}
.pane-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 10px;
  min-height: 36px;
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  background: var(--panel-2);
  border-bottom: 1px solid var(--border);
  font-size: 11px;
  color: var(--muted);
}
.pane-header .title {
  font-weight: 600;
  color: var(--text);
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.pane-actions {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-shrink: 0;
}
.zoom-group {
  display: inline-flex;
  align-items: center;
  gap: 3px;
}
.canvas-viewport {
  flex: 1;
  min-height: 0;
  display: flex;
  padding: 14px;
  position: relative;
  overflow: hidden;
  background:
    radial-gradient(circle at 1px 1px, rgba(59, 130, 246, 0.08) 1px, transparent 0) 0 0 / 22px 22px,
    #070b15;
}
.canvas-viewport.manual-zoom {
  overflow: auto;
}
.stage-shell {
  position: relative;
  margin: auto;
  flex-shrink: 0;
  background: #0d1426;
  border: 1px solid #2a3a63;
  border-radius: 8px;
  box-shadow: 0 18px 50px rgba(0, 0, 0, 0.45);
  overflow: hidden;
}
.stage-screenshot {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: fill;
  pointer-events: none;
  user-select: none;
  z-index: 1;
}
.stage-canvas {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  pointer-events: none;
  z-index: 2;
}
.stage-dom, .stage-overlay {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
}
.stage-dom { z-index: 10; }
.stage-overlay { pointer-events: none; overflow: hidden; z-index: 20; }
.stage-cursors { position: absolute; inset: 0; pointer-events: none; z-index: 30; }
.stage-empty {
  color: var(--muted);
  font-size: 13px;
  text-align: center;
  padding: 28px 32px;
  max-width: 460px;
  margin: auto;
  line-height: 1.6;
  background: rgba(14, 21, 38, 0.72);
  border: 1px solid var(--border);
  border-radius: 12px;
  box-shadow: 0 18px 45px rgba(0, 0, 0, 0.35);
}
.stage-empty-title {
  color: var(--text);
  font-size: 14px;
  font-weight: 600;
  margin: 10px 0 4px;
}
.stage-empty-sub {
  font-size: 12px;
  color: var(--muted);
  margin-bottom: 12px;
}
.stage-empty-chips {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 6px;
  font-size: 10px;
  font-family: var(--mono);
  color: var(--dim);
}
.canvas-legend {
  position: absolute;
  bottom: 12px;
  left: 12px;
  z-index: 24;
  pointer-events: none;
  display: none;
  align-items: center;
  gap: 10px;
  padding: 5px 10px;
  border-radius: 999px;
  background: rgba(14, 21, 38, 0.88);
  border: 1px solid var(--border);
  font-size: 10px;
  font-family: var(--mono);
  color: var(--muted);
  backdrop-filter: blur(6px);
}
.canvas-legend.visible { display: inline-flex; }
.legend-item { display: inline-flex; align-items: center; gap: 4px; }
.legend-dot { width: 7px; height: 7px; border-radius: 2px; display: inline-block; }
.wf-landmark {
  position: absolute;
  border: 1px dashed rgba(96, 165, 250, 0.25);
  background: rgba(30, 41, 72, 0.24);
  border-radius: 4px;
  pointer-events: none;
}
.wf-landmark-label {
  position: absolute;
  top: 2px;
  left: 4px;
  font-family: var(--mono);
  font-size: 9px;
  color: rgba(147, 197, 253, 0.65);
  background: rgba(8, 12, 24, 0.72);
  padding: 0 4px;
  border-radius: 3px;
}
.wf-dialog-backdrop {
  position: absolute;
  inset: 0;
  background: rgba(4, 7, 15, 0.56);
  pointer-events: none;
  z-index: 8;
}
.wf-dialog {
  position: absolute;
  border: 1.5px solid rgba(168, 85, 247, 0.7);
  background: rgba(18, 25, 48, 0.9);
  border-radius: 6px;
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.55);
  z-index: 9;
  pointer-events: none;
}
.wf-text {
  position: absolute;
  font-size: clamp(8px, calc(10.5px * var(--stage-scale, 1)), 11px);
  color: rgba(203, 213, 225, 0.78);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  pointer-events: none;
  padding: 1px 3px;
}
.wf-text.heading {
  color: #f8fafc;
  font-weight: 700;
  background: rgba(30, 41, 72, 0.4);
  border-left: 2px solid rgba(96, 165, 250, 0.55);
}
.wf-el {
  position: absolute;
  border: 1px solid rgba(100, 116, 139, 0.55);
  background: rgba(30, 41, 68, 0.72);
  border-radius: 4px;
  cursor: pointer;
  display: flex;
  align-items: center;
  padding: 0 5px;
  overflow: hidden;
  transition: border-color 120ms, background 120ms, box-shadow 120ms;
  z-index: 12;
}
.wf-el[data-role="button"], .wf-el[data-role="tab"], .wf-el[data-role="menuitem"] {
  background: rgba(59, 130, 246, 0.16);
  border-color: rgba(96, 165, 250, 0.52);
}
.wf-el[data-role="textbox"], .wf-el[data-role="searchbox"], .wf-el[data-role="combobox"] {
  background: rgba(10, 15, 30, 0.9);
  border-color: rgba(148, 163, 184, 0.58);
}
.wf-el[data-role="link"] {
  background: rgba(6, 182, 212, 0.1);
  border-color: rgba(6, 182, 212, 0.45);
}
.wf-canvas-region {
  position: absolute;
  border: 1.5px dashed rgba(45, 212, 191, 0.55);
  background: rgba(13, 148, 136, 0.06);
  border-radius: 6px;
  pointer-events: none;
  z-index: 8;
}
.wf-canvas-region-label {
  position: absolute;
  top: -1px;
  left: 4px;
  font-family: var(--mono);
  font-size: 9px;
  color: #5eead4;
  background: rgba(8, 12, 24, 0.85);
  padding: 0 4px;
  border-radius: 3px;
}
.wf-el.canvas-node {
  background: rgba(20, 184, 166, 0.14);
  border-color: rgba(45, 212, 191, 0.62);
  z-index: 13;
}
.wf-el.canvas-node .wf-el-ref {
  color: #5eead4;
}
.wf-el.disabled { opacity: 0.45; border-style: dashed; }
.wf-el.checked { border-color: var(--ok); background: rgba(34, 197, 94, 0.18); }
.wf-el.focused { box-shadow: 0 0 0 1.5px var(--cyan); }
.wf-el.active-hover {
  border-color: #38bdf8;
  background: rgba(56, 189, 248, 0.25);
  box-shadow: 0 0 0 2px rgba(56, 189, 248, 0.45);
  z-index: 16;
}
.wf-el.active-target {
  border-color: var(--purple);
  background: rgba(168, 85, 247, 0.24);
  box-shadow: 0 0 0 2px rgba(168, 85, 247, 0.6), 0 0 18px rgba(168, 85, 247, 0.35);
  z-index: 18;
}
.stage-shell.has-screenshot .wf-landmark {
  background: rgba(15, 23, 42, 0.08);
  border-color: rgba(96, 165, 250, 0.35);
}
.stage-shell.has-screenshot .wf-dialog-backdrop {
  background: rgba(4, 7, 15, 0.22);
}
.stage-shell.has-screenshot .wf-dialog {
  background: rgba(18, 25, 48, 0.14);
}
.stage-shell.has-screenshot .wf-text,
.stage-shell.has-screenshot .wf-text.heading,
.stage-shell.has-screenshot .wf-el-label {
  display: none;
}
.stage-shell.has-screenshot .wf-el {
  background: rgba(15, 23, 42, 0.04);
  border-color: rgba(96, 165, 250, 0.38);
}
.stage-shell.has-screenshot .wf-el[data-role="textbox"],
.stage-shell.has-screenshot .wf-el[data-role="searchbox"],
.stage-shell.has-screenshot .wf-el[data-role="combobox"] {
  background: rgba(10, 15, 30, 0.08);
}
.stage-shell.has-screenshot .wf-el.active-hover,
.stage-shell.has-screenshot .wf-el.active-target {
  background: rgba(168, 85, 247, 0.16);
}
.stage-shell.wire-hidden .stage-canvas,
.stage-shell.wire-hidden .stage-dom {
  opacity: 0;
  pointer-events: none;
}
.wf-el-label {
  font-size: clamp(8px, calc(10.5px * var(--stage-scale, 1)), 11px);
  color: #e2e8f0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
}
.wf-el-ref {
  position: absolute;
  top: -1px;
  right: 0;
  font-family: var(--mono);
  font-size: clamp(7.5px, calc(9px * var(--stage-scale, 1)), 9.5px);
  line-height: 1.2;
  padding: 0 3px;
  background: rgba(8, 12, 24, 0.88);
  color: #93c5fd;
  border-bottom-left-radius: 3px;
}
.wf-issue {
  position: absolute;
  border: 1.5px dashed var(--warn);
  background: rgba(245, 158, 11, 0.1);
  border-radius: 4px;
  z-index: 19;
  pointer-events: auto;
}
.wf-issue.error { border-color: var(--fail); background: rgba(239, 68, 68, 0.12); }
.wf-issue-tag {
  position: absolute;
  top: -14px;
  left: 0;
  font-family: var(--mono);
  font-size: 9px;
  padding: 0 4px;
  border-radius: 3px;
  background: var(--warn);
  color: #0b1020;
  font-weight: 700;
  white-space: nowrap;
}
.wf-issue.error .wf-issue-tag { background: var(--fail); color: #fff; }
.wf-scroll-bar {
  position: absolute;
  right: 2px;
  top: 4px;
  width: 4px;
  height: calc(100% - 8px);
  background: rgba(148, 163, 184, 0.16);
  border-radius: 99px;
  pointer-events: none;
  z-index: 11;
}
.wf-scroll-thumb {
  position: absolute;
  left: 0;
  width: 100%;
  background: rgba(96, 165, 250, 0.65);
  border-radius: 99px;
}
.swarm-cursor {
  position: absolute;
  left: 0;
  top: 0;
  transform: translate3d(-100px, -100px, 0);
  will-change: transform, opacity;
  transition: opacity 250ms ease;
}
.cursor-pill {
  position: absolute;
  left: 14px;
  top: 14px;
  padding: 2px 7px;
  border-radius: 999px;
  font-size: 10px;
  font-weight: 600;
  font-family: var(--mono);
  color: #090d16;
  white-space: nowrap;
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.45);
  display: flex;
  align-items: center;
  gap: 5px;
}
.cursor-ripple {
  position: absolute;
  left: -14px;
  top: -14px;
  width: 28px;
  height: 28px;
  border-radius: 50%;
  border: 2px solid currentColor;
  opacity: 0;
  transform: scale(0.3);
  pointer-events: none;
}
.cursor-ripple.anim {
  animation: pushme-ripple 550ms ease-out forwards;
}
@keyframes pushme-ripple {
  0% { opacity: 0.95; transform: scale(0.3); }
  100% { opacity: 0; transform: scale(1.7); }
}
.typing-callout {
  position: absolute;
  z-index: 32;
  padding: 3px 8px;
  border-radius: 6px;
  background: #0b1326;
  border: 1px solid var(--purple);
  color: #f8fafc;
  font-family: var(--mono);
  font-size: 10px;
  white-space: nowrap;
  max-width: 260px;
  overflow: hidden;
  text-overflow: ellipsis;
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.55);
  pointer-events: none;
}
.tree-toolbar {
  padding: 6px 10px;
  border-bottom: 1px solid var(--border);
  background: #0b1120;
  display: flex;
  align-items: center;
  gap: 6px;
}
.tree-filter {
  flex: 1;
  min-width: 0;
  background: var(--panel-2);
  color: var(--text);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 4px 8px;
  min-height: 26px;
  font-size: 11px;
  font-family: var(--mono);
  outline: none;
}
.tree-filter:focus { border-color: var(--accent); }
.tree-scroll {
  flex: 1;
  min-height: 0;
  width: 100%;
  max-width: 100%;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 8px 0;
  font-family: var(--mono);
  font-size: 12px;
  line-height: 1.55;
}
.tree-line {
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding: 2px 12px;
  border-left: 2px solid transparent;
  cursor: default;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-width: 100%;
}
.tree-line > span:last-child {
  flex: 1 1 0;
  min-width: 0;
  overflow-wrap: anywhere;
}
.tree-line.interactive { cursor: pointer; }
.tree-line.interactive:hover,
.tree-line.active-hover {
  background: rgba(56, 189, 248, 0.13);
  border-left-color: #38bdf8;
}
.tree-line.active-target {
  background: rgba(168, 85, 247, 0.18);
  border-left-color: var(--purple);
}
.tree-line.diff-added { background: rgba(34, 197, 94, 0.08); }
.tree-line.diff-changed { background: rgba(245, 158, 11, 0.1); }
.ln {
  color: #4c5d82;
  min-width: 28px;
  text-align: right;
  user-select: none;
  font-size: 10px;
}
.ref-tok {
  color: #7dd3fc;
  font-weight: 700;
  padding: 0 3px;
  border-radius: 3px;
  background: rgba(56, 189, 248, 0.12);
}
.tree-line.active-target .ref-tok {
  background: rgba(168, 85, 247, 0.35);
  color: #f3e8ff;
}
.diff-badge {
  font-size: 9px;
  padding: 0 4px;
  border-radius: 3px;
  margin-left: 6px;
}
.diff-badge.add { background: rgba(34, 197, 94, 0.2); color: var(--ok); }
.diff-badge.chg { background: rgba(245, 158, 11, 0.2); color: var(--warn); }
.val-ins { color: #86efac; background: rgba(34, 197, 94, 0.2); padding: 0 2px; border-radius: 2px; }
.val-del { color: #fca5a5; text-decoration: line-through; margin-right: 4px; opacity: 0.8; }
.inspector-bar {
  padding: 8px 10px;
  border-top: 1px solid var(--border);
  background: #0b1122;
  font-family: var(--mono);
  font-size: 11px;
  color: var(--muted);
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-height: 44px;
}
.insp-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  min-width: 0;
}
.insp-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 7px;
  border-radius: 5px;
  background: var(--panel-2);
  border: 1px solid var(--border);
  color: var(--text);
  font-size: 10px;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.insp-chip.ref { border-color: rgba(168, 85, 247, 0.55); color: #e9d5ff; background: rgba(168, 85, 247, 0.16); }
.insp-chip.copyable { cursor: pointer; color: var(--muted); }
.insp-chip.copyable:hover { color: var(--text); border-color: var(--accent); }
.insp-unpin {
  margin-left: auto;
  background: transparent;
  border: 1px solid var(--border);
  color: var(--muted);
  border-radius: 4px;
  font-size: 10px;
  padding: 1px 6px;
  cursor: pointer;
}
.insp-unpin:hover { color: var(--text); border-color: var(--border-strong); }
.bottom-panel {
  border-top: 1px solid var(--border);
  background: var(--panel);
  display: flex;
  flex-direction: column;
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
}
.timeline-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 12px;
  background: #0c1324;
  border-bottom: 1px solid var(--border);
  font-size: 11px;
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
}
.timeline-controls {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}
#btn-play { min-width: 74px; }
#btn-live-tail { min-width: 64px; flex-shrink: 0; }
.timeline-scrubber-wrap {
  flex: 1 1 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 48px;
  max-width: 100%;
  overflow: hidden;
}
.timeline-markers {
  display: flex;
  align-items: center;
  gap: 1px;
  width: 100%;
  max-width: 100%;
  height: 9px;
  overflow: hidden;
}
.t-marker {
  flex: 1 1 0;
  height: 100%;
  min-width: 0;
  border-radius: 2px;
  background: #334155;
  cursor: pointer;
  opacity: 0.72;
}
.t-marker:hover { opacity: 1; }
.t-marker.active { outline: 1px solid #f8fafc; opacity: 1; }
.t-marker.page-match { box-shadow: 0 -2px 0 0 #60a5fa inset; opacity: 0.96; }
.t-marker.snapshot { background: #3b82f6; }
.t-marker.ok { background: #22c55e; }
.t-marker.fail { background: #ef4444; }
.t-marker.healed { background: #f59e0b; }
.t-marker.audit { background: #10b981; }
.t-marker.switch { background: #06b6d4; }
.timeline-scrubber {
  width: 100%;
  accent-color: var(--accent);
  cursor: pointer;
  margin: 0;
}
.speed-select {
  background: var(--panel-2);
  color: var(--muted);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 3px 6px;
  font-size: 11px;
  font-family: var(--mono);
  cursor: pointer;
}
.diag-tabs {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 5px 12px;
  background: var(--panel-2);
  font-size: 11px;
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
}
.diag-tabs-left {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1 1 0;
  overflow: hidden;
}
#btn-diag-toggle { flex-shrink: 0; }
.step-summary {
  color: var(--muted);
  font-family: var(--mono);
  margin-left: 6px;
  min-width: 0;
  flex: 1 1 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
#flow-pill {
  min-width: 0;
  max-width: 150px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.diag-list {
  max-height: 150px;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 6px 12px 10px;
  font-family: var(--mono);
  font-size: 11px;
}
.diag-list.collapsed { display: none; }
.diag-row {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  min-width: 0;
  overflow-wrap: anywhere;
  padding: 4px 6px;
  border-radius: 4px;
  border-bottom: 1px solid rgba(37, 52, 89, 0.35);
}
.diag-row.clickable { cursor: pointer; }
.diag-row.clickable:hover { background: rgba(96, 165, 250, 0.1); }
.diag-row .st-ok { color: var(--ok); }
.diag-row .st-error { color: var(--fail); }
.diag-row .st-pending { color: var(--warn); }
.grid-view {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 16px;
  display: none;
  grid-template-columns: repeat(auto-fit, minmax(340px, 1fr));
  gap: 14px;
  background: #070b15;
}
.grid-view.active { display: grid; }
.grid-card {
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: 8px;
  overflow: hidden;
  cursor: pointer;
  display: flex;
  flex-direction: column;
}
.grid-card:hover { border-color: var(--accent); }
.grid-card-head {
  padding: 8px 10px;
  background: var(--panel-2);
  border-bottom: 1px solid var(--border);
  font-size: 11px;
  display: flex;
  justify-content: space-between;
  gap: 8px;
}
.grid-card-body {
  height: 220px;
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 8px;
}
.toast-banner {
  position: fixed;
  top: 58px;
  left: 50%;
  transform: translateX(-50%);
  max-width: calc(100vw - 24px);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  background: rgba(15, 22, 41, 0.96);
  border: 1px solid var(--accent);
  color: var(--text);
  padding: 6px 14px;
  border-radius: 999px;
  font-size: 12px;
  font-family: var(--mono);
  z-index: 60;
  pointer-events: none;
  opacity: 0;
  transition: opacity 200ms;
}
.toast-banner.show { opacity: 1; }
#leader-overlay {
  position: fixed;
  inset: 0;
  width: 100vw;
  height: 100vh;
  pointer-events: none;
  z-index: 45;
}
.help-popover {
  position: fixed;
  top: 58px;
  right: 12px;
  width: 310px;
  background: rgba(14, 21, 38, 0.98);
  border: 1px solid var(--border-strong);
  border-radius: 10px;
  box-shadow: 0 20px 48px rgba(0, 0, 0, 0.6);
  padding: 12px 14px;
  z-index: 70;
  display: none;
  font-size: 12px;
}
.help-popover.open { display: block; }
.help-popover-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 8px;
  font-weight: 600;
  color: var(--text);
}
.help-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 11px;
  color: var(--muted);
}
.help-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.kbd {
  font-family: var(--mono);
  font-size: 10px;
  color: var(--text);
  background: var(--panel-2);
  border: 1px solid var(--border);
  border-radius: 4px;
  padding: 1px 6px;
}
.app.layout-compact {
  --tree-w: clamp(240px, 32vw, 340px);
  grid-template-rows: auto minmax(0, 1fr) auto;
}
.app.layout-compact .topbar {
  flex-wrap: wrap;
  row-gap: 6px;
  padding: 6px 10px;
  gap: 6px;
}
.app.layout-compact .controls {
  flex-wrap: wrap;
  max-width: 100%;
}
.app.layout-compact .btn { padding: 4px 7px; }
.app.layout-compact #surface-pill { max-width: 150px; }
.app.layout-compact #route-pill { max-width: 140px; }
.app.layout-compact #cursor-status:not(.alert) { display: none; }
.app.layout-compact .pane-pages {
  position: absolute;
  top: 0;
  bottom: 0;
  left: 0;
  width: min(270px, 78vw);
  max-width: none;
  z-index: 40;
  box-shadow: 14px 0 36px rgba(0, 0, 0, 0.55);
}
.app.layout-compact #resizer-pages { display: none !important; }

.app.layout-stacked {
  grid-template-rows: auto minmax(0, 1fr) auto;
}
.app.layout-stacked .topbar {
  flex-wrap: wrap;
  row-gap: 6px;
  padding: 6px 10px;
}
.app.layout-stacked .brand { flex: 1 1 100%; }
.app.layout-stacked .controls { flex-wrap: wrap; max-width: 100%; }
.app.layout-stacked #surface-pill { max-width: 180px; }
.app.layout-stacked #route-pill { max-width: 150px; }
.app.layout-stacked #cursor-status:not(.alert) { display: none; }
.app.layout-stacked .split { flex-direction: column; }
.app.layout-stacked .canvas-viewport { padding: 8px; }
.app.layout-stacked .pane-left {
  flex: 1 1 56%;
  width: 100%;
  min-width: 0;
  min-height: 200px;
}
.app.layout-stacked .pane-right {
  flex: 0 0 42%;
  width: 100%;
  min-width: 0;
  max-width: none;
  min-height: 160px;
  border-left: none;
  border-top: 1px solid var(--border);
}
.app.layout-stacked .pane-pages {
  position: absolute;
  top: 0;
  bottom: 0;
  left: 0;
  width: min(280px, 84vw);
  max-width: none;
  z-index: 40;
  box-shadow: 14px 0 36px rgba(0, 0, 0, 0.55);
}
.app.layout-stacked #resizer-pages,
.app.layout-stacked #resizer-tree { display: none !important; }
.app.layout-stacked .timeline-bar { flex-wrap: wrap; }
.app.layout-stacked .timeline-scrubber-wrap { flex: 1 1 100%; order: 3; }
.app.layout-stacked .diag-tabs { flex-wrap: wrap; row-gap: 6px; }
.app.layout-stacked .diag-tabs-left { flex-wrap: wrap; }
@media (max-width: 720px), (max-height: 560px) {
  .canvas-legend { display: none !important; }
}
</style>
</head>
<body>
<div class="app">
  <header class="topbar">
    <div class="brand">
      <div class="logo"><span id="conn-dot" class="dot"></span>PushMe Live</div>
      <span id="surface-pill" class="pill">Waiting for target…</span>
      <span id="route-pill" class="pill" style="display:none"></span>
      <span id="agents-pill" class="pill">0 agents</span>
    </div>
    <div class="controls">
      <div class="btn-group">
        <button id="btn-pages" class="btn active" title="Toggle Tested Pages Coverage Panel ([)">Pages (0)</button>
        <button id="btn-tree" class="btn active" title="Toggle Linked Semantic Tree Panel (])">Tree</button>
        <button id="btn-grid" class="btn" title="Toggle Single / Swarm Grid View">Grid</button>
      </div>
      <div class="btn-group">
        ${mode === 'live' ? '<button id="btn-screenshot" class="btn active" title="Toggle Live App Screenshot (V)">Screen</button>' : ''}
        <button id="btn-wireframe" class="btn active" title="Toggle Semantic Wireframe Overlay (W)">Wire</button>
        <button id="btn-issues" class="btn active" title="Toggle Layout Issue Overlays">Issues</button>
        <button id="btn-leader" class="btn active" title="Toggle Character-to-Spatial Leader Line">Leader</button>
        <button id="btn-follow" class="btn active" title="Auto-follow live events">Follow</button>
      </div>
      <div class="btn-group">
        ${mode === 'live' ? '<button id="btn-clear" class="btn" title="Clear live timeline and screenshots">Clear</button>' : ''}
        <button id="btn-import" class="btn" title="Import Replay (.json or .html)">Import</button>
        <input id="import-file" type="file" accept=".json,.html" style="display:none" />
        ${mode === 'live' && options.enableExport ? '<a id="btn-export" class="btn" href="/api/export.html" download="pushme-replay.html" title="Export Replay HTML" style="text-decoration:none">Export</a><a id="btn-export-json" class="btn" href="/api/replay.json" download="pushme-replay.json" style="text-decoration:none">JSON</a>' : ''}
        <button id="btn-help" class="btn btn-icon" title="Keyboard shortcuts (?)" aria-label="Keyboard shortcuts">?</button>
      </div>
    </div>
  </header>

  <div class="main-wrap">
    <div id="surface-strip" class="surface-strip"></div>

    <div id="split-view" class="split with-pages">
      <div id="drawer-backdrop" class="drawer-backdrop"></div>
      <aside id="pages-pane" class="pane pane-pages">
        <div class="pane-header">
          <div class="title">Tested Pages</div>
          <div class="pane-actions">
            <span id="pages-stats" class="pill">0</span>
            <button id="btn-close-pages" class="btn btn-icon" title="Hide Tested Pages ([)" aria-label="Hide Tested Pages">×</button>
          </div>
        </div>
        <div class="pages-filter-wrap">
          <input id="pages-filter" class="pages-filter" type="search" placeholder="Filter pages…" aria-label="Filter tested pages" />
        </div>
        <div id="pages-list" class="pages-list">
          <div style="color:var(--muted);font-size:11px;padding:8px">No tested pages yet.</div>
        </div>
      </aside>

      <div id="resizer-pages" class="pane-resizer" data-resize="pages" title="Drag to resize Tested Pages"></div>

      <section class="pane pane-left">
        <div class="pane-header">
          <div class="title">Semantic Spatial Canvas <span id="vp-label" style="color:var(--muted);font-weight:400;font-family:var(--mono)"></span><span id="el-count-pill" class="pill" style="display:none">0 el</span></div>
          <div class="pane-actions">
            <div class="zoom-group">
              <button id="btn-zoom-out" class="btn btn-icon" title="Zoom Out (-)" aria-label="Zoom out">-</button>
              <button id="btn-zoom-fit" class="btn active" title="Fit Canvas (0)">Fit</button>
              <button id="btn-zoom-in" class="btn btn-icon" title="Zoom In (+)" aria-label="Zoom in">+</button>
            </div>
            <div id="cursor-status" style="font-family:var(--mono);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:155px">Zero-Screenshot Geometry</div>
          </div>
        </div>
        <div id="canvas-viewport" class="canvas-viewport">
          <div id="stage-empty" class="stage-empty">
            <svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="#60a5fa" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <rect x="3" y="3" width="18" height="14" rx="2"/>
              <path d="M7 9h4M7 13h6M15 9h2"/>
              <path d="M8 21h8M12 17v4"/>
            </svg>
            <div class="stage-empty-title">Connected to PushMe Live Viewer</div>
            <div class="stage-empty-sub">Waiting for the first semantic snapshot or agent action…</div>
            <div class="stage-empty-chips">
              <span class="pill">Zero-Screenshot</span>
              <span class="pill">Web / Electron / Tauri / UIA / AX</span>
              <span class="pill">Press ? for shortcuts</span>
            </div>
          </div>
          <div id="stage-shell" class="stage-shell" style="display:none">
            <img id="stage-screenshot" class="stage-screenshot" alt="" draggable="false" style="display:none" />
            <canvas id="stage-canvas" class="stage-canvas"></canvas>
            <div id="stage-dom" class="stage-dom"></div>
            <svg id="stage-overlay" class="stage-overlay"></svg>
            <div id="stage-cursors" class="stage-cursors"></div>
          </div>
        </div>
        <div id="canvas-legend" class="canvas-legend" aria-hidden="true">
          <span class="legend-item"><span class="legend-dot" style="background:#60a5fa"></span>Button</span>
          <span class="legend-item"><span class="legend-dot" style="background:#94a3b8"></span>Input</span>
          <span class="legend-item"><span class="legend-dot" style="background:#06b6d4"></span>Link</span>
          <span class="legend-item"><span class="legend-dot" style="background:#a855f7"></span>Target</span>
          <span class="legend-item"><span class="legend-dot" style="background:#f59e0b"></span>Issue</span>
        </div>
      </section>

      <div id="resizer-tree" class="pane-resizer" data-resize="tree" title="Drag to resize Semantic Tree"></div>

      <section id="tree-pane" class="pane pane-right">
        <div class="pane-header">
          <div class="title">Linked Semantic Tree (@eN)</div>
          <div class="pane-actions">
            <div id="flow-pill" style="font-family:var(--mono);color:var(--accent)"></div>
            <button id="btn-close-tree" class="btn btn-icon" title="Hide Semantic Tree (])" aria-label="Hide Semantic Tree">×</button>
          </div>
        </div>
        <div class="tree-toolbar">
          <input id="tree-filter" class="tree-filter" type="search" placeholder="Filter @eN, role, text…" aria-label="Filter semantic tree" />
          <button id="btn-tree-interactive" class="btn" title="Show only interactive @eN elements">@eN</button>
          <button id="btn-tree-diffs" class="btn" title="Show only changed/added elements">Diff</button>
          <span id="tree-match-count" class="pill" style="display:none">0</span>
        </div>
        <div id="tree-scroll" class="tree-scroll"></div>
        <div id="inspector-bar" class="inspector-bar">
          <span>Hover or click any @eN token or wireframe box to inspect spatial mapping</span>
        </div>
      </section>
    </div>

    <div id="grid-view" class="grid-view"></div>
  </div>

  <footer class="bottom-panel">
    <div class="timeline-bar">
      <div class="timeline-controls">
        <button id="btn-restart" class="btn" title="Restart from beginning (Home)">⏮</button>
        <button id="btn-prev" class="btn" title="Previous frame (←)">◀</button>
        <button id="btn-play" class="btn" title="Play / Pause replay (Space)">▶ Play</button>
        <button id="btn-next" class="btn" title="Next frame (→)">▶</button>
        <select id="play-speed" class="speed-select" title="Playback Speed">
          <option value="1300">0.5x</option>
          <option value="650" selected>1x</option>
          <option value="320">2x</option>
        </select>
        <button id="btn-loop" class="btn" title="Loop replay">↻</button>
      </div>
      <div class="timeline-scrubber-wrap">
        <div id="timeline-markers" class="timeline-markers"></div>
        <input id="timeline-range" class="timeline-scrubber" type="range" min="0" max="0" value="0" />
      </div>
      <span id="timeline-label" class="pill">0 / 0</span>
      <button id="btn-live-tail" class="btn active" title="Jump to live tail (End)">LIVE</button>
    </div>
    <div class="diag-tabs">
      <div class="diag-tabs-left">
        <button id="tab-ipc" class="btn active">IPC / HTTP (<span id="ipc-count">0</span>)</button>
        <button id="tab-console" class="btn">Console (<span id="console-count">0</span>)</button>
        <button id="tab-ux" class="btn">Layout Issues (<span id="ux-count">0</span>)</button>
        <span id="step-summary" class="step-summary"></span>
      </div>
      <button id="btn-diag-toggle" class="btn" title="Toggle Diagnostics Drawer">▲ Details</button>
    </div>
    <div id="diag-list" class="diag-list collapsed"></div>
  </footer>
</div>

<div id="help-popover" class="help-popover" role="dialog" aria-label="Keyboard shortcuts">
  <div class="help-popover-head">
    <span>Keyboard Shortcuts</span>
    <button id="btn-close-help" class="btn btn-icon" aria-label="Close shortcuts">×</button>
  </div>
  <div class="help-list">
    <div class="help-item"><span>Play / Pause Replay</span><span class="kbd">Space</span></div>
    <div class="help-item"><span>Previous / Next Frame</span><span><span class="kbd">←</span> <span class="kbd">→</span></span></div>
    <div class="help-item"><span>Jump Start / Live Tail</span><span><span class="kbd">Home</span> <span class="kbd">End</span></span></div>
    <div class="help-item"><span>Toggle Tested Pages / Tree</span><span><span class="kbd">[</span> <span class="kbd">]</span></span></div>
    <div class="help-item"><span>Toggle Live Screenshot / Wireframe</span><span><span class="kbd">V</span> <span class="kbd">W</span></span></div>
    <div class="help-item"><span>Canvas Zoom In / Out / Fit</span><span><span class="kbd">+</span> <span class="kbd">-</span> <span class="kbd">0</span></span></div>
    <div class="help-item"><span>Unpin Element / Close Popover</span><span class="kbd">Esc</span></div>
  </div>
</div>

<div id="toast-banner" class="toast-banner"></div>
<svg id="leader-overlay"></svg>

<script>
(() => {
  const MODE = ${JSON.stringify(mode)};
  const INITIAL_STATE = ${embeddedState};

  const state = {
    mode: MODE,
    surfaces: {},
    activeSurfaceKey: null,
    agents: {},
    cursors: {},
    timeline: [],
    viewIndex: -1,
    autoFollow: true,
    showScreenshot: MODE === 'live',
    showWireframe: true,
    showIssues: true,
    showLeader: true,
    gridMode: false,
    showPages: true,
    showTree: true,
    layoutMode: 'desktop',
    userToggledPagesInDesktop: false,
    pageFilter: '',
    treeFilter: '',
    treeOnlyInteractive: false,
    treeOnlyDiffs: false,
    zoomMode: 'fit',
    zoomScale: 1,
    helpOpen: false,
    pages: [],
    unvisitedNavItems: [],
    diagTab: 'ipc',
    diagOpen: false,
    hoverRef: null,
    activeRef: null,
    pinnedRef: null,
    focusAgentId: null,
    activeInputDiff: null,
    playing: false,
    loop: false,
    playTimer: null,
    flowStepText: ''
  };

  const els = {
    appRoot: document.querySelector('.app'),
    connDot: document.getElementById('conn-dot'),
    surfacePill: document.getElementById('surface-pill'),
    routePill: document.getElementById('route-pill'),
    agentsPill: document.getElementById('agents-pill'),
    surfaceStrip: document.getElementById('surface-strip'),
    splitView: document.getElementById('split-view'),
    drawerBackdrop: document.getElementById('drawer-backdrop'),
    pagesPane: document.getElementById('pages-pane'),
    resizerPages: document.getElementById('resizer-pages'),
    pagesStats: document.getElementById('pages-stats'),
    pagesFilter: document.getElementById('pages-filter'),
    pagesList: document.getElementById('pages-list'),
    gridView: document.getElementById('grid-view'),
    canvasViewport: document.getElementById('canvas-viewport'),
    stageEmpty: document.getElementById('stage-empty'),
    stageShell: document.getElementById('stage-shell'),
    stageScreenshot: document.getElementById('stage-screenshot'),
    stageCanvas: document.getElementById('stage-canvas'),
    stageDom: document.getElementById('stage-dom'),
    stageOverlay: document.getElementById('stage-overlay'),
    stageCursors: document.getElementById('stage-cursors'),
    canvasLegend: document.getElementById('canvas-legend'),
    vpLabel: document.getElementById('vp-label'),
    elCountPill: document.getElementById('el-count-pill'),
    btnZoomOut: document.getElementById('btn-zoom-out'),
    btnZoomFit: document.getElementById('btn-zoom-fit'),
    btnZoomIn: document.getElementById('btn-zoom-in'),
    cursorStatus: document.getElementById('cursor-status'),
    resizerTree: document.getElementById('resizer-tree'),
    treePane: document.getElementById('tree-pane'),
    treeFilter: document.getElementById('tree-filter'),
    btnTreeInteractive: document.getElementById('btn-tree-interactive'),
    btnTreeDiffs: document.getElementById('btn-tree-diffs'),
    treeMatchCount: document.getElementById('tree-match-count'),
    treeScroll: document.getElementById('tree-scroll'),
    flowPill: document.getElementById('flow-pill'),
    inspectorBar: document.getElementById('inspector-bar'),
    btnPages: document.getElementById('btn-pages'),
    btnTree: document.getElementById('btn-tree'),
    btnClosePages: document.getElementById('btn-close-pages'),
    btnCloseTree: document.getElementById('btn-close-tree'),
    btnGrid: document.getElementById('btn-grid'),
    btnScreenshot: document.getElementById('btn-screenshot'),
    btnWireframe: document.getElementById('btn-wireframe'),
    btnIssues: document.getElementById('btn-issues'),
    btnLeader: document.getElementById('btn-leader'),
    btnFollow: document.getElementById('btn-follow'),
    btnClear: document.getElementById('btn-clear'),
    btnImport: document.getElementById('btn-import'),
    importFile: document.getElementById('import-file'),
    btnHelp: document.getElementById('btn-help'),
    btnCloseHelp: document.getElementById('btn-close-help'),
    helpPopover: document.getElementById('help-popover'),
    btnRestart: document.getElementById('btn-restart'),
    btnPrev: document.getElementById('btn-prev'),
    btnPlay: document.getElementById('btn-play'),
    btnNext: document.getElementById('btn-next'),
    playSpeed: document.getElementById('play-speed'),
    btnLoop: document.getElementById('btn-loop'),
    timelineMarkers: document.getElementById('timeline-markers'),
    btnLiveTail: document.getElementById('btn-live-tail'),
    timelineRange: document.getElementById('timeline-range'),
    timelineLabel: document.getElementById('timeline-label'),
    tabIpc: document.getElementById('tab-ipc'),
    tabConsole: document.getElementById('tab-console'),
    tabUx: document.getElementById('tab-ux'),
    ipcCount: document.getElementById('ipc-count'),
    consoleCount: document.getElementById('console-count'),
    uxCount: document.getElementById('ux-count'),
    stepSummary: document.getElementById('step-summary'),
    btnDiagToggle: document.getElementById('btn-diag-toggle'),
    diagList: document.getElementById('diag-list'),
    toastBanner: document.getElementById('toast-banner'),
    leaderOverlay: document.getElementById('leader-overlay')
  };

  let currentScale = 1;
  let currentOrigin = { x: 0, y: 0 };
  let lastStageVpKey = '';
  let refitPending = false;
  let toastTimer = null;
  const cursorAnims = new Map();
  let animRaf = null;

  function computeLayoutMode(width) {
    if (width >= 1180) return 'desktop';
    if (width >= 820) return 'compact';
    return 'stacked';
  }

  function scheduleCanvasRefit() {
    if (refitPending) return;
    refitPending = true;
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        refitPending = false;
        if (!state.gridMode) {
          renderSpatialCanvas(getActiveSnapshotBundle());
          drawLeaderLine();
        }
      });
    });
  }

  function applyResponsiveLayout(force = false) {
    const nextMode = computeLayoutMode(window.innerWidth || 1280);
    const changed = force || nextMode !== state.layoutMode;
    state.layoutMode = nextMode;
    if (els.appRoot) {
      els.appRoot.classList.toggle('layout-desktop', nextMode === 'desktop');
      els.appRoot.classList.toggle('layout-compact', nextMode === 'compact');
      els.appRoot.classList.toggle('layout-stacked', nextMode === 'stacked');
    }
    if (changed) {
      if (nextMode === 'desktop') {
        state.showPages = !state.userToggledPagesInDesktop;
      } else {
        state.showPages = false;
      }
      if (nextMode === 'stacked') {
        document.documentElement.style.removeProperty('--pages-w');
        document.documentElement.style.removeProperty('--tree-w');
      }
      syncToggleButtons();
      renderAll();
      scheduleCanvasRefit();
    }
  }

  function togglePagesPanel(explicit) {
    const next = typeof explicit === 'boolean' ? explicit : !state.showPages;
    state.showPages = next;
    if (state.layoutMode === 'desktop') {
      state.userToggledPagesInDesktop = !next;
    }
    syncToggleButtons();
    renderAll();
    scheduleCanvasRefit();
  }

  function showToast(msg) {
    els.toastBanner.textContent = msg;
    els.toastBanner.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => els.toastBanner.classList.remove('show'), 2400);
  }

  function escHtml(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function normalizeBox(box, origin) {
    if (!box) return null;
    const ox = origin ? origin.x || 0 : 0;
    const oy = origin ? origin.y || 0 : 0;
    return { x: box.x - ox, y: box.y - oy, width: box.width, height: box.height };
  }

  function resetCursorAnims() {
    for (const anim of cursorAnims.values()) {
      anim.node.remove();
    }
    cursorAnims.clear();
  }

  function derivePagesFromTimeline(timeline) {
    const map = new Map();
    for (let i = 0; i < timeline.length; i++) {
      const f = timeline[i];
      const key = f.pageKey || (f.snapshot && f.snapshot.route) || f.surfaceKey;
      const title = f.pageTitle || (f.snapshot && (f.snapshot.route || f.snapshot.title)) || (f.surface && f.surface.title) || key;
      if (!key) continue;
      let entry = map.get(key);
      if (!entry) {
        entry = {
          pageKey: key,
          title,
          segments: String(title).split(' > '),
          depth: Math.max(0, String(title).split(' > ').length - 1),
          route: (f.snapshot && f.snapshot.route) || '/',
          surfaceKey: f.surfaceKey,
          firstSeq: f.seq,
          lastSeq: f.seq,
          firstFrameIndex: i,
          lastFrameIndex: i,
          visitCount: 1,
          actionCount: f.kind === 'action:end' ? 1 : 0,
          interactiveCount: (f.snapshot && f.snapshot.stats && f.snapshot.stats.totalInteractive) || 0,
          ipcCount: (f.newIpc && f.newIpc.length) || 0,
          errorCount: (f.ok === false ? 1 : 0) + ((f.newErrors && f.newErrors.length) || 0),
          layoutIssueCount: (f.snapshot && f.snapshot.layoutIssues && f.snapshot.layoutIssues.length) || 0,
          uxScore: f.uxReport ? f.uxReport.score : undefined
        };
        map.set(key, entry);
      } else {
        entry.lastSeq = f.seq;
        if (f.snapshot || entry.lastFrameIndex < 0) entry.lastFrameIndex = i;
        if (f.kind === 'action:end') entry.actionCount++;
        if (f.newIpc && f.newIpc.length) entry.ipcCount += f.newIpc.length;
        if (f.ok === false) entry.errorCount++;
        if (f.newErrors && f.newErrors.length) entry.errorCount += f.newErrors.length;
        if (f.uxReport) entry.uxScore = f.uxReport.score;
      }
    }
    return [...map.values()];
  }

  function hydrate(data, startAtBeginning = false) {
    if (!data) return;
    resetCursorAnims();
    state.pinnedRef = null;
    state.activeRef = null;
    state.hoverRef = null;
    state.activeInputDiff = null;
    state.flowStepText = '';
    lastStageVpKey = '';
    state.surfaces = data.surfaces || {};
    state.activeSurfaceKey = data.activeSurfaceKey || Object.keys(state.surfaces)[0] || null;
    state.agents = {};
    for (const a of data.agents || []) state.agents[a.agentId] = a;
    state.cursors = data.cursors || {};
    state.timeline = data.timeline || [];
    state.pages = Array.isArray(data.pages) ? data.pages : derivePagesFromTimeline(state.timeline);
    state.unvisitedNavItems = Array.isArray(data.unvisitedNavItems) ? data.unvisitedNavItems : [];
    if (state.timeline.length === 0) {
      if (els.stageScreenshot) {
        els.stageScreenshot.removeAttribute('src');
        els.stageScreenshot.removeAttribute('data-ss-id');
        els.stageScreenshot.style.display = 'none';
      }
      els.stageShell.classList.remove('has-screenshot');
      els.stageShell.classList.remove('wire-hidden');
      els.stageDom.innerHTML = '';
    }
    if (startAtBeginning && state.timeline.length > 0) {
      state.autoFollow = false;
      state.viewIndex = 0;
    } else {
      state.viewIndex = state.timeline.length > 0 ? state.timeline.length - 1 : -1;
      if (state.mode === 'replay') state.autoFollow = false;
    }
    syncFrameSelectionState();
    syncToggleButtons();
    renderAll();
    scheduleCanvasRefit();
  }

  function syncFrameSelectionState() {
    if (state.viewIndex < 0 || state.viewIndex >= state.timeline.length) return;
    const f = state.timeline[state.viewIndex];
    if (f.surfaceKey) state.activeSurfaceKey = f.surfaceKey;
    if (!state.pinnedRef) {
      state.activeRef = (f.cursor && f.cursor.ref) ? f.cursor.ref : null;
    } else {
      state.activeRef = state.pinnedRef;
    }
    if (f.cursor && f.cursor.textPreview) {
      state.activeInputDiff = {
        ref: f.cursor.ref,
        bbox: f.cursor.bbox,
        before: f.cursor.textPreview.before,
        after: f.cursor.textPreview.after ?? f.cursor.textPreview.input
      };
    } else {
      state.activeInputDiff = null;
    }
    let flowText = '';
    for (let i = state.viewIndex; i >= 0; i--) {
      if (state.timeline[i].flowStep) {
        const fs = state.timeline[i].flowStep;
        flowText = 'Step ' + fs.stepIndex + '/' + fs.totalSteps + ' [' + fs.status + '] ' + fs.name;
        break;
      }
    }
    state.flowStepText = flowText;
  }

  function getActiveSnapshotBundle() {
    if (state.viewIndex >= 0 && state.viewIndex < state.timeline.length) {
      const f = state.timeline[state.viewIndex];
      const isHistorical = state.mode === 'replay' || !state.autoFollow || state.viewIndex < state.timeline.length - 1;
      if (isHistorical) {
        const surfState = state.surfaces[f.surfaceKey];
        const targetPageKey = f.pageKey || null;
        let snap = f.snapshot || null;
        let screenshotId = f.screenshotId || null;
        let formatted = f.formatted || '';
        let diff = f.diff;
        let uxReport = f.uxReport;
        const ipcTraces = [];
        const consoleLogs = [];

        for (let i = state.viewIndex; i >= 0; i--) {
          const prev = state.timeline[i];
          if (prev.surfaceKey !== f.surfaceKey) continue;
          if (
            !screenshotId &&
            prev.screenshotId &&
            (!f.snapshot || !targetPageKey || !prev.pageKey || prev.pageKey === targetPageKey)
          ) {
            screenshotId = prev.screenshotId;
          }
          if (!snap && prev.snapshot) {
            snap = prev.snapshot;
            formatted = prev.formatted || formatted;
            if (!diff) diff = prev.diff;
          }
          if (!uxReport && prev.uxReport && targetPageKey && prev.pageKey === targetPageKey) {
            uxReport = prev.uxReport;
          }
          if (snap && (uxReport || !targetPageKey) && screenshotId) break;
        }

        for (let i = 0; i <= state.viewIndex; i++) {
          const item = state.timeline[i];
          if (item.surfaceKey !== f.surfaceKey) continue;
          if (item.newIpc && item.newIpc.length) ipcTraces.push(...item.newIpc);
          if (item.newErrors && item.newErrors.length) consoleLogs.push(...item.newErrors);
        }

        if (!snap && surfState) {
          snap = surfState.snapshot || null;
          formatted = formatted || surfState.formatted || '';
        }

        if (snap) {
          return {
            frameSeq: f.seq,
            surfaceKey: f.surfaceKey,
            surface: f.surface,
            snapshot: snap,
            screenshotId,
            formatted,
            diff,
            cursor: f.cursor,
            ipcTraces: ipcTraces.length > 0 ? ipcTraces.slice(-80) : (surfState && surfState.ipcTraces) || [],
            consoleLogs: consoleLogs.length > 0 ? consoleLogs.slice(-80) : (surfState && surfState.consoleLogs) || [],
            uxReport,
            summary: f.summary
          };
        }
      }
    }
    const key = state.activeSurfaceKey || Object.keys(state.surfaces)[0];
    const surfState = key ? state.surfaces[key] : null;
    if (!surfState) return null;
    const latestFrame = state.timeline.length ? state.timeline[state.timeline.length - 1] : null;
    const liveUxReport =
      latestFrame && latestFrame.pageKey && surfState.uxReportPageKey === latestFrame.pageKey
        ? surfState.uxReport
        : undefined;
    return {
      frameSeq: latestFrame ? latestFrame.seq : 0,
      surfaceKey: key,
      surface: surfState.surface,
      snapshot: surfState.snapshot,
      screenshotId: (latestFrame && latestFrame.surfaceKey === key && latestFrame.screenshotId) || surfState.screenshotId || null,
      formatted: surfState.formatted || '',
      diff: surfState.diff,
      cursor: null,
      ipcTraces: surfState.ipcTraces || [],
      consoleLogs: surfState.consoleLogs || [],
      uxReport: liveUxReport,
      summary: latestFrame ? latestFrame.summary : ''
    };
  }

  function renderHeaderAndTabs() {
    const keys = Object.keys(state.surfaces);
    const activeCount = Object.keys(state.agents).length;
    els.agentsPill.textContent = activeCount + (activeCount === 1 ? ' agent' : ' agents');

    const curFrame = (state.viewIndex >= 0 && state.viewIndex < state.timeline.length)
      ? state.timeline[state.viewIndex]
      : (state.timeline.length > 0 ? state.timeline[state.timeline.length - 1] : null);
    const activePageKey = curFrame && curFrame.pageKey ? curFrame.pageKey : null;
    const activePageObj = activePageKey ? state.pages.find((p) => p.pageKey === activePageKey) : null;
    const activePageTitle = (curFrame && curFrame.pageTitle) || (activePageObj && activePageObj.title) || '';

    const bundle = getActiveSnapshotBundle();
    if (bundle && bundle.surface) {
      const surfLabel = (bundle.surface.kind || '') + ' ' + (bundle.surface.title || bundle.surface.surfaceId || '');
      els.surfacePill.innerHTML = '<strong>' + escHtml(bundle.surface.kind) + '</strong> ' + escHtml(bundle.surface.title || bundle.surface.surfaceId);
      els.surfacePill.title = surfLabel.trim();
      const routeText = bundle.snapshot && bundle.snapshot.route ? bundle.snapshot.route : '';
      if (activePageTitle) {
        els.routePill.style.display = 'inline-flex';
        const showRouteSuffix = routeText && !activePageTitle.includes(routeText);
        const fullRoute = showRouteSuffix ? (activePageTitle + ' · ' + routeText) : activePageTitle;
        els.routePill.textContent = fullRoute;
        els.routePill.title = fullRoute;
      } else if (routeText) {
        els.routePill.style.display = 'inline-flex';
        els.routePill.textContent = routeText;
        els.routePill.title = routeText;
      } else {
        els.routePill.style.display = 'none';
        els.routePill.title = '';
      }
      if (bundle.snapshot && bundle.snapshot.viewport) {
        els.vpLabel.textContent = bundle.snapshot.viewport.width + '×' + bundle.snapshot.viewport.height;
      }
    } else {
      els.surfacePill.textContent = 'Waiting for target…';
      els.surfacePill.title = 'Waiting for target…';
      els.routePill.style.display = 'none';
      els.routePill.title = '';
    }

    const agentList = Object.values(state.agents);
    if (keys.length <= 1 && agentList.length <= 1) {
      els.surfaceStrip.innerHTML = '';
    } else {
      const surfaceHtml = keys.map((k) => {
        const s = state.surfaces[k];
        const count = Object.values(state.cursors).filter((c) => c.surfaceKey === k && Date.now() - c.timestamp < 15000).length;
        const cls = k === state.activeSurfaceKey ? 'surface-tab active' : 'surface-tab';
        return '<button class="' + cls + '" data-surface-key="' + escHtml(k) + '">[' + escHtml(s.surface.kind) + '] ' + escHtml(s.surface.title || s.surface.surfaceId) + (count ? ' (' + count + ')' : '') + '</button>';
      }).join('');
      const rosterHtml = agentList.length > 0
        ? '<div class="agent-roster">' + agentList.map((a) => {
            const cls = state.focusAgentId === a.agentId ? 'agent-chip active' : 'agent-chip';
            return '<button class="' + cls + '" data-agent-id="' + escHtml(a.agentId) + '" title="Filter/highlight ' + escHtml(a.label) + '"><span class="agent-dot" style="background:' + escHtml(a.color) + '"></span>' + escHtml(a.label) + '</button>';
          }).join('') + '</div>'
        : '';
      els.surfaceStrip.innerHTML = surfaceHtml + rosterHtml;
      els.surfaceStrip.querySelectorAll('[data-surface-key]').forEach((btn) => {
        btn.addEventListener('click', () => {
          state.activeSurfaceKey = btn.getAttribute('data-surface-key');
          state.gridMode = false;
          syncToggleButtons();
          renderAll();
        });
      });
      els.surfaceStrip.querySelectorAll('[data-agent-id]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const aid = btn.getAttribute('data-agent-id');
          state.focusAgentId = state.focusAgentId === aid ? null : aid;
          renderAll();
        });
      });
    }

    const total = state.timeline.length;
    const idx = total === 0 ? 0 : Math.min(total, Math.max(1, state.viewIndex + 1));
    els.timelineRange.max = String(Math.max(0, total - 1));
    els.timelineRange.value = String(Math.max(0, state.viewIndex));
    els.timelineLabel.textContent = idx + ' / ' + total;
    const isLiveTail = state.mode === 'live' && state.autoFollow && (total === 0 || state.viewIndex >= total - 1);
    els.btnLiveTail.classList.toggle('active', isLiveTail);
    els.btnLiveTail.classList.toggle('replay-mode', !isLiveTail);
    els.btnLiveTail.textContent = isLiveTail ? 'LIVE' : 'REPLAY';

    const totalNavCount = state.pages.length + state.unvisitedNavItems.length;
    els.btnPages.textContent = state.unvisitedNavItems.length > 0
      ? ('Pages (' + state.pages.length + '/' + totalNavCount + ')')
      : ('Pages (' + state.pages.length + ')');

    const markerWindow = state.timeline.slice(-120);
    const markerOffset = state.timeline.length - markerWindow.length;
    els.timelineMarkers.innerHTML = markerWindow.map((f, mi) => {
      const absIdx = markerOffset + mi;
      let kindCls = 'snapshot';
      if (f.kind === 'action:end' || f.kind === 'flow:step') {
        if (f.ok === false) kindCls = 'fail';
        else if (f.flowStep && f.flowStep.status === 'healed') kindCls = 'healed';
        else kindCls = 'ok';
      } else if (f.kind === 'cursor') {
        kindCls = f.cursor && f.cursor.role === 'healer' ? 'healed' : 'ok';
      } else if (f.kind === 'audit:ux') {
        kindCls = 'audit';
      } else if (f.kind === 'surface:switch') {
        kindCls = 'switch';
      }
      const actCls = absIdx === state.viewIndex ? ' active' : '';
      const pageCls = activePageKey && f.pageKey === activePageKey ? ' page-match' : '';
      const tip = (f.pageTitle ? ('[' + f.pageTitle + '] ') : '') + f.summary;
      return '<span class="t-marker ' + kindCls + actCls + pageCls + '" data-tidx="' + absIdx + '" title="' + escHtml(tip) + '"></span>';
    }).join('');
    els.timelineMarkers.querySelectorAll('[data-tidx]').forEach((mk) => {
      mk.addEventListener('click', () => {
        stopPlayback();
        stepReplayTo(Number(mk.getAttribute('data-tidx')));
      });
    });

    els.flowPill.textContent = state.flowStepText || '';
    if (bundle && bundle.summary) {
      els.stepSummary.textContent = bundle.summary;
      els.stepSummary.title = bundle.summary;
    } else {
      els.stepSummary.textContent = '';
      els.stepSummary.title = '';
    }
  }

  function renderSpatialCanvas(bundle) {
    if (!bundle || !bundle.snapshot) {
      lastStageVpKey = '';
      els.stageEmpty.style.display = 'block';
      els.stageShell.style.display = 'none';
      els.canvasLegend.classList.remove('visible');
      els.elCountPill.style.display = 'none';
      return;
    }
    if (els.canvasViewport.clientWidth < 40 || els.canvasViewport.clientHeight < 40) {
      scheduleCanvasRefit();
      return;
    }
    const snap = bundle.snapshot;
    const origin = (bundle.surface && bundle.surface.originOffset) || { x: 0, y: 0 };
    currentOrigin = origin;

    const vpW = Math.max(240, (snap.viewport && snap.viewport.width) || 1280);
    const vpH = Math.max(180, (snap.viewport && snap.viewport.height) || 800);
    lastStageVpKey = vpW + 'x' + vpH;
    const cs = getComputedStyle(els.canvasViewport);
    const padX = (parseFloat(cs.paddingLeft) || 14) + (parseFloat(cs.paddingRight) || 14);
    const padY = (parseFloat(cs.paddingTop) || 14) + (parseFloat(cs.paddingBottom) || 14);
    const availW = Math.max(80, els.canvasViewport.clientWidth - padX - 2);
    const availH = Math.max(80, els.canvasViewport.clientHeight - padY - 2);
    const fitScale = Math.max(0.05, Math.min(availW / vpW, availH / vpH, 1.4));
    const scale = state.zoomMode === 'manual' ? state.zoomScale : fitScale;
    currentScale = scale;

    els.canvasViewport.classList.toggle('manual-zoom', state.zoomMode === 'manual');
    els.btnZoomFit.textContent = state.zoomMode === 'fit' ? 'Fit' : Math.round(scale * 100) + '%';
    els.btnZoomFit.classList.toggle('active', state.zoomMode === 'fit');

    const stageW = Math.max(1, Math.round(vpW * scale));
    const stageH = Math.max(1, Math.round(vpH * scale));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);

    els.stageEmpty.style.display = 'none';
    els.stageShell.style.display = 'block';
    els.stageShell.style.setProperty('--stage-scale', scale.toFixed(3));
    els.canvasLegend.classList.add('visible');
    els.stageShell.style.width = stageW + 'px';
    els.stageShell.style.height = stageH + 'px';
    els.stageCanvas.width = Math.round(stageW * dpr);
    els.stageCanvas.height = Math.round(stageH * dpr);
    els.stageOverlay.setAttribute('viewBox', '0 0 ' + stageW + ' ' + stageH);

    const ssId = state.mode === 'live' && state.showScreenshot && bundle.screenshotId ? bundle.screenshotId : null;
    if (els.stageScreenshot) {
      if (ssId) {
        if (els.stageScreenshot.getAttribute('data-ss-id') !== ssId) {
          els.stageScreenshot.setAttribute('data-ss-id', ssId);
          els.stageScreenshot.src = '/api/screenshots/' + encodeURIComponent(ssId);
        }
        els.stageScreenshot.style.display = 'block';
        els.stageShell.classList.add('has-screenshot');
      } else {
        els.stageScreenshot.removeAttribute('data-ss-id');
        els.stageScreenshot.removeAttribute('src');
        els.stageScreenshot.style.display = 'none';
        els.stageShell.classList.remove('has-screenshot');
      }
    }
    els.stageShell.classList.toggle('wire-hidden', !state.showWireframe && Boolean(ssId));

    const ctx = els.stageCanvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, stageW, stageH);

    const visibleEls = (snap.elements || []).filter((e) => e.states && e.states.inViewport !== false);
    const canvasEls = snap.canvasNodes || [];
    els.elCountPill.textContent = (visibleEls.length + canvasEls.length) + ' el';
    els.elCountPill.style.display = 'inline-flex';
    const highDensity = visibleEls.length > 300;
    const frag = document.createDocumentFragment();

    for (const cr of (snap.stats && snap.stats.canvasRegions) || []) {
      const box = normalizeBox(cr, origin);
      if (!box) continue;
      const frame = document.createElement('div');
      frame.className = 'wf-canvas-region';
      frame.style.left = (box.x * scale) + 'px';
      frame.style.top = (box.y * scale) + 'px';
      frame.style.width = Math.max(12, box.width * scale) + 'px';
      frame.style.height = Math.max(12, box.height * scale) + 'px';
      const clbl = document.createElement('span');
      clbl.className = 'wf-canvas-region-label';
      clbl.textContent = 'canvas' + (cr.label ? ' "' + cr.label + '"' : '');
      frame.appendChild(clbl);
      frag.appendChild(frame);
    }

    function drawTreeNode(node) {
      if (!node) return;
      const box = normalizeBox(node.bbox, origin);
      if (box && box.width > 1 && box.height > 1) {
        const sx = box.x * scale;
        const sy = box.y * scale;
        const sw = box.width * scale;
        const sh = box.height * scale;

        if (node.kind === 'landmark' || node.kind === 'table') {
          if (highDensity) {
            ctx.strokeStyle = 'rgba(96,165,250,0.22)';
            ctx.strokeRect(sx, sy, sw, sh);
          } else {
            const div = document.createElement('div');
            div.className = 'wf-landmark';
            div.style.left = sx + 'px';
            div.style.top = sy + 'px';
            div.style.width = sw + 'px';
            div.style.height = sh + 'px';
            if (node.role || node.name) {
              const lbl = document.createElement('span');
              lbl.className = 'wf-landmark-label';
              lbl.textContent = (node.role || 'region') + (node.name ? ' "' + node.name + '"' : '');
              div.appendChild(lbl);
            }
            frag.appendChild(div);
          }
        } else if (node.kind === 'dialog') {
          const div = document.createElement('div');
          div.className = 'wf-dialog';
          div.style.left = sx + 'px';
          div.style.top = sy + 'px';
          div.style.width = sw + 'px';
          div.style.height = sh + 'px';
          if (node.name) {
            const lbl = document.createElement('span');
            lbl.className = 'wf-landmark-label';
            lbl.textContent = 'dialog "' + node.name + '"';
            div.appendChild(lbl);
          }
          frag.appendChild(div);
        } else if (node.kind === 'heading' || node.kind === 'text') {
          if (highDensity) {
            ctx.fillStyle = node.kind === 'heading' ? 'rgba(226,232,240,0.28)' : 'rgba(148,163,184,0.16)';
            ctx.fillRect(sx, sy, Math.min(sw, stageW - sx), Math.max(2, Math.min(sh, 10)));
          } else if (sw > 10 && sh > 6 && (node.text || '').trim()) {
            const div = document.createElement('div');
            div.className = 'wf-text' + (node.kind === 'heading' ? ' heading' : '');
            div.style.left = sx + 'px';
            div.style.top = sy + 'px';
            div.style.width = sw + 'px';
            div.style.height = Math.max(14, sh) + 'px';
            div.textContent = node.text;
            frag.appendChild(div);
          }
        }
      }
      if (node.children) {
        for (const c of node.children) drawTreeNode(c);
      }
    }

    if (snap.activeTopLayer) {
      const bd = document.createElement('div');
      bd.className = 'wf-dialog-backdrop';
      frag.appendChild(bd);
    }

    for (const n of snap.tree || []) drawTreeNode(n);

    for (const sc of (snap.scrollables || []).slice(0, 4)) {
      if (sc.maxScrollTop > 0) {
        const bar = document.createElement('div');
        bar.className = 'wf-scroll-bar';
        const thumb = document.createElement('div');
        thumb.className = 'wf-scroll-thumb';
        const ratio = Math.max(0.12, Math.min(1, vpH / (vpH + sc.maxScrollTop)));
        const topRatio = sc.scrollTop / Math.max(1, sc.maxScrollTop) * (1 - ratio);
        thumb.style.height = Math.round(ratio * 100) + '%';
        thumb.style.top = Math.round(topRatio * 100) + '%';
        bar.appendChild(thumb);
        frag.appendChild(bar);
      }
    }

    const highlightRef = state.hoverRef || state.activeRef;
    for (const el of visibleEls) {
      const box = normalizeBox(el.bbox, origin);
      if (!box) continue;
      const sx = box.x * scale;
      const sy = box.y * scale;
      const sw = Math.max(8, box.width * scale);
      const sh = Math.max(8, box.height * scale);

      const boxEl = document.createElement('div');
      boxEl.className = 'wf-el';
      boxEl.setAttribute('data-ref', el.ref);
      boxEl.setAttribute('data-role', el.role);
      if (el.states && el.states.disabled) boxEl.classList.add('disabled');
      if (el.states && (el.states.checked || el.states.selected || el.states.pressed)) boxEl.classList.add('checked');
      if (el.states && el.states.focused) boxEl.classList.add('focused');
      if (el.ref === state.hoverRef) boxEl.classList.add('active-hover');
      if (el.ref === state.activeRef) boxEl.classList.add('active-target');

      boxEl.style.left = sx + 'px';
      boxEl.style.top = sy + 'px';
      boxEl.style.width = sw + 'px';
      boxEl.style.height = sh + 'px';

      const lbl = document.createElement('span');
      lbl.className = 'wf-el-label';
      lbl.textContent = el.name || el.value || el.placeholder || el.role;
      boxEl.appendChild(lbl);

      if (sw >= 34 && sh >= 14) {
        const refTag = document.createElement('span');
        refTag.className = 'wf-el-ref';
        refTag.textContent = el.ref;
        boxEl.appendChild(refTag);
      }

      boxEl.addEventListener('mouseenter', () => setHoverRef(el.ref));
      boxEl.addEventListener('mouseleave', () => setHoverRef(null));
      boxEl.addEventListener('click', (ev) => {
        ev.stopPropagation();
        state.pinnedRef = state.pinnedRef === el.ref ? null : el.ref;
        state.activeRef = state.pinnedRef;
        updateCrossHighlights();
      });

      frag.appendChild(boxEl);
    }

    for (const cn of canvasEls) {
      const box = normalizeBox(cn.bbox, origin);
      if (!box) continue;
      const sx = box.x * scale;
      const sy = box.y * scale;
      const sw = Math.max(8, box.width * scale);
      const sh = Math.max(8, box.height * scale);

      const boxEl = document.createElement('div');
      boxEl.className = 'wf-el canvas-node';
      boxEl.setAttribute('data-ref', cn.ref);
      boxEl.setAttribute('data-role', cn.role);
      if (cn.ref === state.hoverRef) boxEl.classList.add('active-hover');
      if (cn.ref === state.activeRef) boxEl.classList.add('active-target');

      boxEl.style.left = sx + 'px';
      boxEl.style.top = sy + 'px';
      boxEl.style.width = sw + 'px';
      boxEl.style.height = sh + 'px';

      const lbl = document.createElement('span');
      lbl.className = 'wf-el-label';
      lbl.textContent = cn.name || cn.value || cn.role;
      boxEl.appendChild(lbl);

      if (sw >= 30 && sh >= 12) {
        const refTag = document.createElement('span');
        refTag.className = 'wf-el-ref';
        refTag.textContent = cn.ref;
        boxEl.appendChild(refTag);
      }

      boxEl.addEventListener('mouseenter', () => setHoverRef(cn.ref));
      boxEl.addEventListener('mouseleave', () => setHoverRef(null));
      boxEl.addEventListener('click', (ev) => {
        ev.stopPropagation();
        state.pinnedRef = state.pinnedRef === cn.ref ? null : cn.ref;
        state.activeRef = state.pinnedRef;
        updateCrossHighlights();
      });

      frag.appendChild(boxEl);
    }

    if (state.showIssues) {
      const issues = (bundle.uxReport && bundle.uxReport.issues) || snap.layoutIssues || [];
      for (const iss of issues.slice(0, 30)) {
        const box = normalizeBox(iss.bbox, origin);
        if (!box || box.width <= 0 || box.height <= 0) continue;
        const div = document.createElement('div');
        div.className = 'wf-issue' + (iss.severity === 'error' ? ' error' : '');
        div.style.left = (box.x * scale) + 'px';
        div.style.top = (box.y * scale) + 'px';
        div.style.width = Math.max(8, box.width * scale) + 'px';
        div.style.height = Math.max(8, box.height * scale) + 'px';
        div.title = '[' + iss.type + '] ' + iss.target + ': ' + iss.detail;
        const tag = document.createElement('span');
        tag.className = 'wf-issue-tag';
        tag.textContent = iss.type;
        div.appendChild(tag);
        frag.appendChild(div);
      }
    }

    if (state.activeInputDiff && state.activeInputDiff.ref && state.activeInputDiff.bbox) {
      const db = normalizeBox(state.activeInputDiff.bbox, origin);
      if (db) {
        const callout = document.createElement('div');
        callout.className = 'typing-callout';
        callout.style.left = Math.max(4, Math.min(stageW - 180, db.x * scale)) + 'px';
        callout.style.top = Math.max(4, db.y * scale - 24) + 'px';
        const beforeTxt = state.activeInputDiff.before ? '"' + state.activeInputDiff.before + '" → ' : '';
        callout.textContent = '⌨ ' + beforeTxt + '"' + (state.activeInputDiff.after ?? '') + '"';
        frag.appendChild(callout);
      }
    }

    els.stageDom.innerHTML = '';
    els.stageDom.appendChild(frag);
    renderCursorsOverlay(bundle);
  }

  function renderTree(bundle) {
    els.treePane.style.display = state.showTree ? 'flex' : 'none';
    els.resizerTree.style.display = (state.showTree && state.layoutMode !== 'stacked') ? 'block' : 'none';
    if (!state.showTree) return;

    if (!bundle || !bundle.formatted) {
      els.treeMatchCount.style.display = 'none';
      els.treeScroll.innerHTML = '<div style="padding:16px;color:var(--muted)">No semantic tree captured yet.</div>';
      updateInspectorBar(new Map());
      return;
    }

    const lines = bundle.formatted.split('\\n');
    const addedSet = new Set((bundle.diff && bundle.diff.addedElements || []).map((s) => s.split(' ')[0]));
    const changedSet = new Set((bundle.diff && bundle.diff.changedElements || []).map((s) => s.split(' ')[0]));
    const elMap = new Map((bundle.snapshot && bundle.snapshot.elements || []).map((e) => [e.ref, e]));
    for (const cn of (bundle.snapshot && bundle.snapshot.canvasNodes) || []) {
      elMap.set(cn.ref, {
        ref: cn.ref,
        role: cn.role,
        name: cn.name,
        bbox: cn.bbox,
        locator: { role: cn.role, name: cn.name, tag: 'canvas (' + cn.source + ')' },
      });
    }

    const query = (state.treeFilter || '').trim().toLowerCase();
    const isFiltering = Boolean(query || state.treeOnlyInteractive || state.treeOnlyDiffs);
    const rowsHtml = [];

    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx];
      const m = line.match(/\\[(?:[^\\]]*?)(@[ec]\\d+)/);
      const ref = m ? m[1] : null;
      const isAdded = Boolean(ref && addedSet.has(ref));
      const isChanged = Boolean(ref && changedSet.has(ref));

      if (state.treeOnlyInteractive && !ref) continue;
      if (state.treeOnlyDiffs && !isAdded && !isChanged) continue;
      if (query && !line.toLowerCase().includes(query)) continue;

      let cls = 'tree-line' + (ref ? ' interactive' : '');
      if (ref && ref === state.hoverRef) cls += ' active-hover';
      if (ref && ref === state.activeRef) cls += ' active-target';
      if (isAdded) cls += ' diff-added';
      else if (isChanged) cls += ' diff-changed';

      let rendered = escHtml(line);
      if (ref) {
        rendered = rendered.replace(ref, '<span class="ref-tok">' + ref + '</span>');
      }
      if (
        state.activeInputDiff &&
        ref &&
        ref === state.activeInputDiff.ref &&
        state.activeInputDiff.after !== undefined
      ) {
        const afterStr = escHtml(JSON.stringify(state.activeInputDiff.after));
        const beforeStr = state.activeInputDiff.before !== undefined ? escHtml(JSON.stringify(state.activeInputDiff.before)) : null;
        if (beforeStr && rendered.includes('value=' + afterStr)) {
          rendered = rendered.replace(
            'value=' + afterStr,
            'value=<span class="val-del">' + beforeStr + '</span><span class="val-ins">' + afterStr + '</span>'
          );
        } else if (beforeStr && rendered.includes('value=' + beforeStr)) {
          rendered = rendered.replace(
            'value=' + beforeStr,
            'value=<span class="val-del">' + beforeStr + '</span><span class="val-ins">' + afterStr + '</span>'
          );
        } else {
          rendered += ' <span class="val-ins">⌨ ' + afterStr + '</span>';
        }
      }
      const badge = isAdded
        ? '<span class="diff-badge add">+new</span>'
        : isChanged
        ? '<span class="diff-badge chg">~chg</span>'
        : '';
      rowsHtml.push('<div class="' + cls + '" data-ln="' + (idx + 1) + '"' + (ref ? ' data-ref="' + ref + '"' : '') + '><span class="ln">' + (idx + 1) + '</span><span>' + rendered + badge + '</span></div>');
    }

    if (isFiltering) {
      els.treeMatchCount.textContent = rowsHtml.length + '/' + lines.length;
      els.treeMatchCount.style.display = 'inline-flex';
    } else {
      els.treeMatchCount.style.display = 'none';
    }

    els.treeScroll.innerHTML = rowsHtml.length > 0
      ? rowsHtml.join('')
      : '<div style="padding:16px;color:var(--muted)">No matching semantic tree nodes.</div>';
    els.treeScroll.querySelectorAll('.tree-line[data-ref]').forEach((row) => {
      const ref = row.getAttribute('data-ref');
      row.addEventListener('mouseenter', () => setHoverRef(ref));
      row.addEventListener('mouseleave', () => setHoverRef(null));
      row.addEventListener('click', () => {
        state.pinnedRef = state.pinnedRef === ref ? null : ref;
        state.activeRef = state.pinnedRef;
        updateCrossHighlights();
      });
    });

    const activeRow = els.treeScroll.querySelector('.tree-line.active-target');
    if (activeRow) {
      scrollTreeRowIntoView(activeRow, false);
    }
    updateInspectorBar(elMap);
  }

  function scrollTreeRowIntoView(row, center = false) {
    const container = els.treeScroll;
    if (!row || !container) return;
    const cRect = container.getBoundingClientRect();
    const rRect = row.getBoundingClientRect();
    if (center) {
      const targetTop = container.scrollTop + (rRect.top - cRect.top) - (cRect.height - rRect.height) / 2;
      container.scrollTop = Math.max(0, targetTop);
      return;
    }
    if (rRect.top < cRect.top) {
      container.scrollTop = Math.max(0, container.scrollTop + (rRect.top - cRect.top));
    } else if (rRect.bottom > cRect.bottom) {
      container.scrollTop = Math.max(0, container.scrollTop + (rRect.bottom - cRect.bottom));
    }
  }

  function copyTextValue(val) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(val).then(() => showToast('Copied locator')).catch(() => showToast('Copied locator'));
      return;
    }
    showToast('Locator: ' + val);
  }

  function updateInspectorBar(elMap) {
    const ref = state.hoverRef || state.activeRef;
    const bundle = getActiveSnapshotBundle();
    const map = elMap || new Map([
      ...((bundle && bundle.snapshot && bundle.snapshot.elements) || []).map((e) => [e.ref, e]),
      ...((bundle && bundle.snapshot && bundle.snapshot.canvasNodes) || []).map((c) => [
        c.ref,
        { ref: c.ref, role: c.role, name: c.name, bbox: c.bbox, locator: { role: c.role, name: c.name } },
      ]),
    ]);
    const el = ref ? map.get(ref) : null;
    if (!el) {
      els.inspectorBar.innerHTML = '<span>Hover or click any @eN token or wireframe box to inspect spatial mapping</span>';
      return;
    }
    const loc = el.locator || {};
    const isPinned = state.pinnedRef === el.ref;
    const row1 =
      '<div class="insp-row">' +
      '<span class="insp-chip ref">' + escHtml(el.ref) + '</span>' +
      '<span class="insp-chip">' + escHtml(el.role + (el.name ? ' "' + el.name + '"' : '')) + '</span>' +
      '<span class="insp-chip">' + el.bbox.x + ',' + el.bbox.y + ' · ' + el.bbox.width + '×' + el.bbox.height + '</span>' +
      (isPinned ? '<button id="btn-unpin-ref" class="insp-unpin" title="Unpin (Esc)">Pinned ×</button>' : '') +
      '</div>';

    const row2Chips = [];
    if (loc.testId) {
      row2Chips.push('<button class="insp-chip copyable" data-copy="' + escHtml(loc.testId) + '" title="Click to copy testId">testid=' + escHtml(loc.testId) + '</button>');
    }
    if (loc.css) {
      row2Chips.push('<button class="insp-chip copyable" data-copy="' + escHtml(loc.css) + '" title="Click to copy CSS selector">css=' + escHtml(loc.css) + '</button>');
    }
    if (state.activeInputDiff && state.activeInputDiff.ref === el.ref) {
      row2Chips.push('<span class="insp-chip">input=' + escHtml(JSON.stringify(state.activeInputDiff.before ?? '') + ' → ' + JSON.stringify(state.activeInputDiff.after ?? '')) + '</span>');
    }

    els.inspectorBar.innerHTML = row1 + (row2Chips.length > 0 ? '<div class="insp-row">' + row2Chips.join('') + '</div>' : '');
    const unpinBtn = document.getElementById('btn-unpin-ref');
    if (unpinBtn) {
      unpinBtn.addEventListener('click', () => {
        state.pinnedRef = null;
        state.activeRef = null;
        updateCrossHighlights();
      });
    }
    els.inspectorBar.querySelectorAll('[data-copy]').forEach((btn) => {
      btn.addEventListener('click', () => copyTextValue(btn.getAttribute('data-copy') || ''));
    });
  }

  function setHoverRef(ref) {
    if (state.hoverRef === ref) return;
    state.hoverRef = ref;
    updateCrossHighlights();
  }

  function updateCrossHighlights() {
    els.stageDom.querySelectorAll('.wf-el').forEach((n) => {
      const r = n.getAttribute('data-ref');
      n.classList.toggle('active-hover', r === state.hoverRef);
      n.classList.toggle('active-target', r === state.activeRef);
    });
    els.treeScroll.querySelectorAll('.tree-line[data-ref]').forEach((n) => {
      const r = n.getAttribute('data-ref');
      n.classList.toggle('active-hover', r === state.hoverRef);
      n.classList.toggle('active-target', r === state.activeRef);
    });
    updateInspectorBar();
    drawLeaderLine();
  }

  function drawLeaderLine() {
    const svg = els.leaderOverlay;
    if (!state.showLeader || state.gridMode || !state.showTree || state.layoutMode === 'stacked') {
      svg.innerHTML = '';
      return;
    }
    const ref = state.hoverRef || state.activeRef;
    if (!ref) {
      svg.innerHTML = '';
      return;
    }
    const boxEl = els.stageDom.querySelector('.wf-el[data-ref="' + ref + '"]');
    const treeEl = els.treeScroll.querySelector('.tree-line[data-ref="' + ref + '"]');
    if (!boxEl || !treeEl) {
      svg.innerHTML = '';
      return;
    }
    const tokEl = treeEl.querySelector('.ref-tok') || treeEl;
    const br = boxEl.getBoundingClientRect();
    const tr = tokEl.getBoundingClientRect();
    const treeRect = els.treeScroll.getBoundingClientRect();
    if (tr.bottom < treeRect.top || tr.top > treeRect.bottom) {
      svg.innerHTML = '';
      return;
    }
    const x1 = br.right;
    const y1 = br.top + br.height / 2;
    const x2 = tr.left - 4;
    const y2 = tr.top + tr.height / 2;
    const dx = Math.max(48, Math.abs(x2 - x1) * 0.45);
    const color = state.hoverRef === ref ? '#38bdf8' : '#a855f7';
    const d = 'M ' + x1 + ' ' + y1 + ' C ' + (x1 + dx) + ' ' + y1 + ', ' + (x2 - dx) + ' ' + y2 + ', ' + x2 + ' ' + y2;

    svg.innerHTML =
      '<path d="' + d + '" fill="none" stroke="' + color + '" stroke-width="1.75" stroke-dasharray="4 3" opacity="0.9" />' +
      '<circle cx="' + x1 + '" cy="' + y1 + '" r="3.5" fill="' + color + '" />' +
      '<circle cx="' + x2 + '" cy="' + y2 + '" r="3.5" fill="' + color + '" />';
  }

  function renderCursorsOverlay(bundle) {
    const activeCursors = [];
    const isReplayFrame = Boolean(
      bundle && bundle.cursor && (state.mode === 'replay' || !state.autoFollow || state.viewIndex < state.timeline.length - 1)
    );
    if (isReplayFrame && bundle && bundle.cursor) {
      activeCursors.push(bundle.cursor);
    } else {
      const key = bundle && bundle.surfaceKey;
      for (const c of Object.values(state.cursors)) {
        if (!key || !c.surfaceKey || c.surfaceKey === key) {
          activeCursors.push(c);
        }
      }
    }

    const overlaySvg = [];
    const seenIds = new Set();
    const now = Date.now();
    const frameMarker = bundle && bundle.frameSeq ? bundle.frameSeq : 0;

    for (const c of activeCursors) {
      if (!c.bbox && c.x === 0 && c.y === 0) continue;
      const id = c.agentId + ':' + c.role;
      seenIds.add(id);
      const sx = (c.x - currentOrigin.x) * currentScale;
      const sy = (c.y - currentOrigin.y) * currentScale;

      if (c.fromPoint) {
        const fx = (c.fromPoint.x - currentOrigin.x) * currentScale;
        const fy = (c.fromPoint.y - currentOrigin.y) * currentScale;
        overlaySvg.push(
          '<line x1="' + fx + '" y1="' + fy + '" x2="' + sx + '" y2="' + sy + '" stroke="' + c.color + '" stroke-width="2" stroke-dasharray="5 4" />'
        );
      }

      let anim = cursorAnims.get(id);
      if (!anim) {
        const node = document.createElement('div');
        node.className = 'swarm-cursor';
        node.innerHTML =
          '<div class="cursor-ripple"></div>' +
          '<svg width="18" height="18" viewBox="0 0 18 18" style="display:block;filter:drop-shadow(0 2px 4px rgba(0,0,0,0.6))"><path d="M2 2 L15 8 L9 10 L7 16 Z" fill="' + c.color + '" stroke="#080c18" stroke-width="1.2"/></svg>' +
          '<div class="cursor-pill" style="background:' + c.color + '"></div>';
        els.stageCursors.appendChild(node);
        anim = { node, x: sx, y: sy, tx: sx, ty: sy, trail: [], lastKey: '' };
        cursorAnims.set(id, anim);
      }

      anim.tx = sx;
      anim.ty = sy;
      const triggerKey = frameMarker + ':' + (c.timestamp || 0);
      if (triggerKey !== anim.lastKey) {
        anim.lastKey = triggerKey;
        anim.trail.push({ x: sx, y: sy });
        if (anim.trail.length > 10) anim.trail.shift();
        const ripple = anim.node.querySelector('.cursor-ripple');
        if (ripple && (c.status === 'acting' || c.status === 'ok' || c.status === 'error')) {
          ripple.style.color = c.status === 'error' ? '#ef4444' : c.color;
          ripple.classList.remove('anim');
          void ripple.offsetWidth;
          ripple.classList.add('anim');
        }
      }

      if (anim.trail.length > 1) {
        const pts = anim.trail.map((p) => p.x.toFixed(1) + ',' + p.y.toFixed(1)).join(' ');
        overlaySvg.push('<polyline points="' + pts + '" fill="none" stroke="' + c.color + '" stroke-width="1.5" opacity="0.38" />');
      }

      if (c.contendedWith && c.contendedWith.length > 0) {
        overlaySvg.push('<circle cx="' + sx + '" cy="' + sy + '" r="18" fill="none" stroke="#f59e0b" stroke-width="2" stroke-dasharray="4 2" />');
      }

      const pill = anim.node.querySelector('.cursor-pill');
      const roleTag = c.agentLabel ? c.agentLabel : c.role;
      const actTag = c.action || c.label || '';
      pill.textContent = roleTag + (actTag ? ' · ' + actTag : '') + (c.ref ? ' ' + c.ref : '');
      pill.style.background = c.status === 'error' ? '#ef4444' : c.color;
      pill.style.color = c.status === 'error' ? '#ffffff' : '#090d16';

      const ageMs = now - (c.timestamp || now);
      const dimmedByFilter = state.focusAgentId && c.agentId !== state.focusAgentId;
      anim.node.style.opacity = dimmedByFilter ? '0.2' : (state.autoFollow && ageMs > 10000 ? '0.35' : '1');
    }

    const contended = activeCursors.filter((c) => c.contendedWith && c.contendedWith.length > 0);
    if (contended.length > 0) {
      els.cursorStatus.classList.add('alert');
      els.cursorStatus.style.color = '#f59e0b';
      els.cursorStatus.textContent = '⚠ Contention (' + contended.map((c) => c.ref || c.agentLabel).join(', ') + ')';
    } else {
      els.cursorStatus.classList.toggle('alert', activeCursors.length > 1);
      els.cursorStatus.style.color = '';
      els.cursorStatus.textContent = activeCursors.length > 1 ? activeCursors.length + ' active cursors' : 'Zero-Screenshot Geometry';
    }

    for (const [id, anim] of cursorAnims.entries()) {
      if (!seenIds.has(id)) {
        anim.node.remove();
        cursorAnims.delete(id);
      }
    }

    els.stageOverlay.innerHTML = overlaySvg.join('');
    startCursorLoop();
  }

  function startCursorLoop() {
    if (animRaf) return;
    const tick = () => {
      let moving = false;
      for (const anim of cursorAnims.values()) {
        const dx = anim.tx - anim.x;
        const dy = anim.ty - anim.y;
        if (Math.abs(dx) > 0.4 || Math.abs(dy) > 0.4) {
          anim.x += dx * 0.25;
          anim.y += dy * 0.25;
          moving = true;
        } else {
          anim.x = anim.tx;
          anim.y = anim.ty;
        }
        anim.node.style.transform = 'translate3d(' + anim.x.toFixed(1) + 'px,' + anim.y.toFixed(1) + 'px,0)';
      }
      if (moving) {
        animRaf = requestAnimationFrame(tick);
      } else {
        animRaf = null;
      }
    };
    animRaf = requestAnimationFrame(tick);
  }

  function renderDiagnostics(bundle) {
    const ipcs = (bundle && bundle.ipcTraces) || [];
    const logs = (bundle && bundle.consoleLogs) || [];
    const issues = (bundle && ((bundle.uxReport && bundle.uxReport.issues) || (bundle.snapshot && bundle.snapshot.layoutIssues))) || [];

    els.ipcCount.textContent = String(ipcs.length);
    els.consoleCount.textContent = String(logs.length);
    els.uxCount.textContent = String(issues.length);

    const hasLogErrors = logs.some((l) => l.level === 'error' || l.level === 'exception');
    els.tabConsole.classList.toggle('has-error', hasLogErrors);
    els.tabConsole.classList.toggle('has-alert', logs.length > 0 && !hasLogErrors);

    const hasUxErrors = issues.some((i) => i.severity === 'error');
    els.tabUx.classList.toggle('has-error', hasUxErrors);
    els.tabUx.classList.toggle('has-alert', issues.length > 0 && !hasUxErrors);

    els.btnDiagToggle.textContent = state.diagOpen ? '▼ Hide' : '▲ Details';
    els.btnDiagToggle.classList.toggle('active', state.diagOpen);

    els.diagList.classList.toggle('collapsed', !state.diagOpen);
    if (!state.diagOpen) return;

    if (state.diagTab === 'ipc') {
      els.diagList.innerHTML = ipcs.slice(-30).reverse().map((t) =>
        '<div class="diag-row"><span class="st-' + escHtml(t.status) + '">[' + escHtml(t.status) + ']</span><span>' + escHtml(t.cmd) + '</span><span style="color:var(--muted)">' + (t.durationMs !== undefined ? t.durationMs + 'ms' : '') + (t.mocked ? ' mocked' : '') + (t.error ? ' · ' + escHtml(t.error) : '') + '</span></div>'
      ).join('') || '<div style="color:var(--muted)">No IPC/HTTP traces recorded yet.</div>';
    } else if (state.diagTab === 'console') {
      els.diagList.innerHTML = logs.slice(-30).reverse().map((l) =>
        '<div class="diag-row"><span class="st-' + (l.level === 'error' || l.level === 'exception' ? 'error' : 'pending') + '">[' + escHtml(l.level) + ']</span><span>' + escHtml(l.text) + '</span></div>'
      ).join('') || '<div style="color:var(--muted)">No console warnings/errors recorded.</div>';
    } else {
      els.diagList.innerHTML = issues.slice(0, 30).map((i) =>
        '<div class="diag-row' + (i.ref ? ' clickable' : '') + '"' + (i.ref ? ' data-issue-ref="' + escHtml(i.ref) + '" title="Click to highlight ' + escHtml(i.ref) + '"' : '') + '><span class="st-' + (i.severity === 'error' ? 'error' : 'pending') + '">[' + escHtml(i.type) + ']</span><span>' + escHtml(i.ref ? i.ref + ' ' : '') + escHtml(i.target) + '</span><span style="color:var(--muted)">' + escHtml(i.detail) + '</span></div>'
      ).join('') || '<div style="color:var(--muted)">No layout issues detected.</div>';

      els.diagList.querySelectorAll('[data-issue-ref]').forEach((row) => {
        row.addEventListener('click', () => {
          const ref = row.getAttribute('data-issue-ref');
          if (!ref) return;
          state.pinnedRef = ref;
          state.activeRef = ref;
          state.showTree = true;
          syncToggleButtons();
          renderAll();
          const treeRow = els.treeScroll.querySelector('.tree-line[data-ref="' + ref + '"]');
          if (treeRow) scrollTreeRowIntoView(treeRow, true);
        });
      });
    }
  }

  function renderGridView() {
    els.splitView.style.display = state.gridMode ? 'none' : 'flex';
    els.gridView.classList.toggle('active', state.gridMode);
    if (!state.gridMode) return;
    const keys = Object.keys(state.surfaces);
    if (keys.length === 0) {
      els.gridView.innerHTML = '<div style="color:var(--muted);padding:24px">No active surfaces yet.</div>';
      return;
    }
    els.gridView.innerHTML = keys.map((k) => {
      const s = state.surfaces[k];
      const snap = s.snapshot;
      const vp = (snap && snap.viewport) || { width: 1280, height: 800 };
      const origin = (s.surface && s.surface.originOffset) || { x: 0, y: 0 };
      const miniScale = Math.min(310 / Math.max(200, vp.width), 195 / Math.max(150, vp.height));
      const boxes = ((snap && snap.elements) || []).filter((e) => e.states && e.states.inViewport !== false).slice(0, 80).map((e) => {
        const bx = (e.bbox.x - origin.x) * miniScale;
        const by = (e.bbox.y - origin.y) * miniScale;
        const bw = Math.max(4, e.bbox.width * miniScale);
        const bh = Math.max(4, e.bbox.height * miniScale);
        return '<rect x="' + bx + '" y="' + by + '" width="' + bw + '" height="' + bh + '" fill="rgba(96,165,250,0.22)" stroke="rgba(96,165,250,0.6)" stroke-width="0.8" rx="1"/>';
      }).join('');
      const canvasBoxes = ((snap && snap.canvasNodes) || []).slice(0, 40).map((c) => {
        const bx = (c.bbox.x - origin.x) * miniScale;
        const by = (c.bbox.y - origin.y) * miniScale;
        const bw = Math.max(4, c.bbox.width * miniScale);
        const bh = Math.max(4, c.bbox.height * miniScale);
        return '<rect x="' + bx + '" y="' + by + '" width="' + bw + '" height="' + bh + '" fill="rgba(45,212,191,0.22)" stroke="rgba(45,212,191,0.75)" stroke-width="0.8" rx="1"/>';
      }).join('');
      const cursors = Object.values(state.cursors).filter((c) => c.surfaceKey === k).map((c) => {
        const cx = (c.x - origin.x) * miniScale;
        const cy = (c.y - origin.y) * miniScale;
        return '<circle cx="' + cx + '" cy="' + cy + '" r="4.5" fill="' + c.color + '" stroke="#080c18" stroke-width="1"/>';
      }).join('');
      const svgW = Math.round(vp.width * miniScale);
      const svgH = Math.round(vp.height * miniScale);
      return '<div class="grid-card" data-grid-key="' + escHtml(k) + '"><div class="grid-card-head"><strong>[' + escHtml(s.surface.kind) + '] ' + escHtml(s.surface.title || s.surface.surfaceId) + '</strong><span style="color:var(--muted);font-family:var(--mono)">' + escHtml((snap && snap.route) || '') + '</span></div><div class="grid-card-body"><svg width="' + svgW + '" height="' + svgH + '" style="background:#0d1426;border:1px solid #263457;border-radius:4px">' + boxes + canvasBoxes + cursors + '</svg></div></div>';
    }).join('');
    els.gridView.querySelectorAll('[data-grid-key]').forEach((card) => {
      card.addEventListener('click', () => {
        state.activeSurfaceKey = card.getAttribute('data-grid-key');
        state.gridMode = false;
        syncToggleButtons();
        renderAll();
      });
    });
  }

  function renderPagesPanel() {
    const isDrawer = state.layoutMode !== 'desktop';
    els.splitView.classList.toggle('with-pages', state.showPages && !isDrawer);
    els.pagesPane.style.display = state.showPages ? 'flex' : 'none';
    els.resizerPages.style.display = (state.showPages && !isDrawer) ? 'block' : 'none';
    els.drawerBackdrop.classList.toggle('visible', isDrawer && state.showPages && !state.gridMode);
    if (!state.showPages) return;

    const totalPages = state.pages.length;
    const unvisited = state.unvisitedNavItems || [];
    els.pagesStats.textContent = unvisited.length > 0
      ? (totalPages + ' / ' + (totalPages + unvisited.length))
      : String(totalPages);

    const filterText = (state.pageFilter || '').trim().toLowerCase();
    const curFrame = (state.viewIndex >= 0 && state.viewIndex < state.timeline.length)
      ? state.timeline[state.viewIndex]
      : null;
    const activePageKey = curFrame && curFrame.pageKey ? curFrame.pageKey : null;

    const filteredPages = state.pages.filter((p) => {
      if (!filterText) return true;
      return String(p.title || '').toLowerCase().includes(filterText) || String(p.route || '').toLowerCase().includes(filterText);
    });

    const filteredUnvisited = unvisited.filter((u) => {
      if (!filterText) return true;
      return String(u.name || '').toLowerCase().includes(filterText) || String(u.parentTitle || '').toLowerCase().includes(filterText);
    });

    if (filteredPages.length === 0 && filteredUnvisited.length === 0) {
      els.pagesList.innerHTML = '<div style="color:var(--muted);font-size:11px;padding:8px">No matching pages.</div>';
      return;
    }

    let html = '';
    if (filteredPages.length > 0) {
      html += '<div class="pages-section-title"><span>Visited</span><span>' + filteredPages.length + '</span></div>';
      html += filteredPages.map((p) => {
        const isActive = activePageKey && p.pageKey === activePageKey;
        const indentPx = Math.min(3, p.depth || 0) * 10;
        const depthPrefix = (p.depth || 0) > 0 ? '<span class="page-item-depth">└</span>' : '';
        const badges = [];
        badges.push('<span class="page-badge">' + (p.actionCount || 0) + ' act · ×' + (p.visitCount || 1) + '</span>');
        if (p.uxScore !== undefined && p.uxScore !== null) {
          const uxCls = p.uxScore >= 85 ? 'ux-good' : (p.uxScore >= 70 ? 'ux-warn' : 'ux-bad');
          badges.push('<span class="page-badge ' + uxCls + '">UX ' + p.uxScore + '</span>');
        }
        if ((p.errorCount || 0) > 0) {
          badges.push('<span class="page-badge err">' + p.errorCount + ' err</span>');
        } else if ((p.layoutIssueCount || 0) > 0) {
          badges.push('<span class="page-badge warn">' + p.layoutIssueCount + ' issue</span>');
        }
        return '<button class="page-item' + (isActive ? ' active' : '') + '" data-page-key="' + escHtml(p.pageKey) + '" style="margin-left:' + indentPx + 'px;width:calc(100% - ' + indentPx + 'px)" title="' + escHtml(p.title) + '">' +
          '<div class="page-item-title">' + depthPrefix + '<span>' + escHtml(p.title) + '</span></div>' +
          '<div class="page-badges">' + badges.join('') + '</div>' +
        '</button>';
      }).join('');
    }

    if (filteredUnvisited.length > 0) {
      html += '<div class="pages-section-title"><span>Unvisited Nav</span><span>' + filteredUnvisited.length + '</span></div>';
      html += filteredUnvisited.map((u) => {
        const display = u.parentTitle ? (u.parentTitle + ' > ' + u.name) : u.name;
        return '<div class="page-item unvisited" title="Not visited yet (' + escHtml(u.kind) + ')">' +
          '<div class="page-item-title"><span class="page-item-depth">○</span><span>' + escHtml(display) + '</span></div>' +
          '<div class="page-badges"><span class="page-badge">' + escHtml(u.kind) + '</span></div>' +
        '</div>';
      }).join('');
    }

    els.pagesList.innerHTML = html;
    els.pagesList.querySelectorAll('[data-page-key]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.getAttribute('data-page-key');
        const page = state.pages.find((p) => p.pageKey === key);
        if (!page) return;
        const snapIndices = [];
        const allIndices = [];
        for (let i = 0; i < state.timeline.length; i++) {
          if (state.timeline[i].pageKey === key) {
            allIndices.push(i);
            if (state.timeline[i].snapshot) snapIndices.push(i);
          }
        }
        const candidates = snapIndices.length > 0 ? snapIndices : allIndices;
        let targetIdx = page.lastFrameIndex >= 0 && page.lastFrameIndex < state.timeline.length
          ? page.lastFrameIndex
          : (candidates.length > 0 ? candidates[candidates.length - 1] : -1);
        if (candidates.length > 1 && state.viewIndex === targetIdx) {
          targetIdx = candidates[0];
        }
        if (targetIdx >= 0) {
          stopPlayback();
          stepReplayTo(targetIdx);
          if (state.layoutMode !== 'desktop') {
            togglePagesPanel(false);
          }
        } else {
          showToast('Frame for "' + page.title + '" fell outside timeline buffer');
        }
      });
    });
  }

  function renderAll() {
    renderHeaderAndTabs();
    renderPagesPanel();
    renderGridView();
    if (!state.gridMode) {
      const bundle = getActiveSnapshotBundle();
      renderSpatialCanvas(bundle);
      renderTree(bundle);
      renderDiagnostics(bundle);
      requestAnimationFrame(drawLeaderLine);
    } else {
      els.leaderOverlay.innerHTML = '';
    }
  }

  function syncToggleButtons() {
    els.btnPages.classList.toggle('active', state.showPages);
    els.btnTree.classList.toggle('active', state.showTree);
    els.btnGrid.classList.toggle('active', state.gridMode);
    if (els.btnScreenshot) els.btnScreenshot.classList.toggle('active', state.showScreenshot);
    if (els.btnWireframe) els.btnWireframe.classList.toggle('active', state.showWireframe);
    els.btnIssues.classList.toggle('active', state.showIssues);
    els.btnLeader.classList.toggle('active', state.showLeader);
    els.btnFollow.classList.toggle('active', state.autoFollow);
    els.btnLoop.classList.toggle('active', state.loop);
    els.btnTreeInteractive.classList.toggle('active', state.treeOnlyInteractive);
    els.btnTreeDiffs.classList.toggle('active', state.treeOnlyDiffs);
    els.btnHelp.classList.toggle('active', state.helpOpen);
    els.helpPopover.classList.toggle('open', state.helpOpen);
  }

  function stopPlayback() {
    if (!state.playing) return;
    state.playing = false;
    clearInterval(state.playTimer);
    state.playTimer = null;
    els.btnPlay.textContent = '▶ Play';
  }

  function stepReplayTo(nextIdx) {
    if (state.timeline.length === 0) return;
    state.autoFollow = false;
    state.pinnedRef = null;
    if (nextIdx <= 0) {
      resetCursorAnims();
    }
    state.viewIndex = Math.max(0, Math.min(state.timeline.length - 1, nextIdx));
    syncFrameSelectionState();
    syncToggleButtons();
    renderAll();
    scheduleCanvasRefit();
  }

  function startPlayback() {
    if (state.timeline.length === 0) return;
    stopPlayback();
    state.autoFollow = false;
    state.pinnedRef = null;
    if (state.viewIndex >= state.timeline.length - 1) {
      resetCursorAnims();
      state.viewIndex = 0;
    }
    syncFrameSelectionState();
    state.playing = true;
    els.btnPlay.textContent = '❚❚ Pause';
    syncToggleButtons();
    renderAll();
    const intervalMs = Number(els.playSpeed.value || 650);
    state.playTimer = setInterval(() => {
      if (state.viewIndex >= state.timeline.length - 1) {
        if (state.loop) {
          resetCursorAnims();
          state.viewIndex = 0;
          syncFrameSelectionState();
          renderAll();
          return;
        }
        stopPlayback();
        return;
      }
      state.viewIndex++;
      syncFrameSelectionState();
      renderAll();
    }, intervalMs);
  }

  function jumpToLiveTail() {
    stopPlayback();
    state.pinnedRef = null;
    state.autoFollow = true;
    if (state.timeline.length > 0) {
      state.viewIndex = state.timeline.length - 1;
      syncFrameSelectionState();
    }
    syncToggleButtons();
    renderAll();
  }

  function importReplayText(rawText) {
    let parsed = null;
    const trimmed = String(rawText || '').trim();
    if (!trimmed) return false;
    if (trimmed.startsWith('{')) {
      parsed = JSON.parse(trimmed);
    } else {
      const m = trimmed.match(/const INITIAL_STATE\\s*=\\s*(\\{[\\s\\S]*?\\});\\s*\\r?\\n/);
      if (m) {
        parsed = JSON.parse(m[1]);
      }
    }
    if (!parsed || !Array.isArray(parsed.timeline)) {
      throw new Error('Unrecognized replay file format (expected pushme-replay.json or pushme-replay.html)');
    }
    stopPlayback();
    state.mode = 'replay';
    els.connDot.className = 'dot replay';
    hydrate(parsed, true);
    showToast('Loaded replay (' + parsed.timeline.length + ' frames)');
    return true;
  }

  function handleServerMessage(msg) {
    if (msg.type === 'init') {
      hydrate(msg.state);
      return;
    }
    if (msg.type === 'agent:left') {
      delete state.agents[msg.agentId];
      for (const k of Object.keys(state.cursors)) {
        if (state.cursors[k].agentId === msg.agentId) {
          delete state.cursors[k];
        }
      }
      renderAll();
      return;
    }
    if (msg.type === 'frame:screenshot') {
      const targetFrame = state.timeline.find((f) => f.seq === msg.seq);
      if (targetFrame) targetFrame.screenshotId = msg.screenshotId;
      if (state.surfaces[msg.surfaceKey]) {
        state.surfaces[msg.surfaceKey].screenshotId = msg.screenshotId;
      }
      const cur = getActiveSnapshotBundle();
      if (cur && cur.surfaceKey === msg.surfaceKey && cur.screenshotId === msg.screenshotId) {
        renderSpatialCanvas(cur);
      }
      return;
    }
    if (msg.type === 'frame') {
      const hadStage = Boolean(lastStageVpKey);
      const { frame, statePatch } = msg;
      state.timeline.push(frame);
      if (state.timeline.length > 400) state.timeline.shift();
      if (statePatch.agent) state.agents[statePatch.agent.agentId] = statePatch.agent;
      if (statePatch.surfaceState) state.surfaces[statePatch.surfaceState.surfaceKey] = statePatch.surfaceState;
      if (statePatch.cursor) state.cursors[statePatch.cursor.agentId + ':' + statePatch.cursor.role] = statePatch.cursor;
      if (Array.isArray(statePatch.pages)) state.pages = statePatch.pages;
      if (Array.isArray(statePatch.unvisitedNavItems)) state.unvisitedNavItems = statePatch.unvisitedNavItems;
      if (statePatch.flowStep) {
        const fs = statePatch.flowStep;
        state.flowStepText = 'Step ' + fs.stepIndex + '/' + fs.totalSteps + ' [' + fs.status + '] ' + fs.name;
      }
      if (statePatch.surfaceSwitch) {
        const sw = statePatch.surfaceSwitch;
        showToast('Surface → [' + sw.toSurface.kind + '] ' + sw.toSurface.title);
      }
      if (state.autoFollow) {
        if (statePatch.activeSurfaceKey) state.activeSurfaceKey = statePatch.activeSurfaceKey;
        state.viewIndex = state.timeline.length - 1;
        state.pinnedRef = null;
        state.activeRef = frame.cursor && frame.cursor.ref ? frame.cursor.ref : state.activeRef;
        if (frame.cursor && frame.cursor.textPreview) {
          state.activeInputDiff = {
            ref: frame.cursor.ref,
            bbox: frame.cursor.bbox,
            before: frame.cursor.textPreview.before,
            after: frame.cursor.textPreview.after ?? frame.cursor.textPreview.input
          };
        } else if (frame.kind === 'snapshot') {
          state.activeInputDiff = null;
        }
      }
      renderAll();
      const nextBundle = getActiveSnapshotBundle();
      const nextVp = nextBundle && nextBundle.snapshot && nextBundle.snapshot.viewport;
      const nextVpKey = nextVp ? (nextVp.width + 'x' + nextVp.height) : '';
      if (!hadStage || (nextVpKey && nextVpKey !== lastStageVpKey)) {
        scheduleCanvasRefit();
      }
    }
  }

  function setCanvasZoom(nextMode, nextScale) {
    state.zoomMode = nextMode;
    if (nextScale !== undefined) {
      state.zoomScale = Math.max(0.4, Math.min(2.5, Number(nextScale.toFixed(2))));
    }
    const bundle = getActiveSnapshotBundle();
    renderSpatialCanvas(bundle);
    requestAnimationFrame(drawLeaderLine);
  }

  function stepZoom(delta) {
    const base = state.zoomMode === 'manual' ? state.zoomScale : (currentScale || 1);
    setCanvasZoom('manual', base + delta);
  }

  function attachPaneResizer(resizerEl, side) {
    if (!resizerEl) return;
    resizerEl.addEventListener('pointerdown', (ev) => {
      ev.preventDefault();
      const startX = ev.clientX;
      const rootStyle = document.documentElement.style;
      const startWidth = side === 'pages'
        ? els.pagesPane.getBoundingClientRect().width
        : els.treePane.getBoundingClientRect().width;
      resizerEl.classList.add('dragging');
      document.body.style.cursor = 'col-resize';

      const onMove = (moveEv) => {
        const dx = moveEv.clientX - startX;
        const splitW = els.splitView.getBoundingClientRect().width || 1200;
        const minCanvasW = Math.max(320, Math.round(splitW * 0.42));
        const otherW = side === 'pages'
          ? (state.showTree ? els.treePane.getBoundingClientRect().width : 0)
          : (state.showPages && state.layoutMode === 'desktop' ? els.pagesPane.getBoundingClientRect().width : 0);
        const maxSidebarW = Math.max(200, splitW - minCanvasW - otherW - 12);
        if (side === 'pages') {
          const w = Math.max(170, Math.min(420, maxSidebarW, Math.round(startWidth + dx)));
          rootStyle.setProperty('--pages-w', w + 'px');
        } else {
          const w = Math.max(240, Math.min(640, maxSidebarW, Math.round(startWidth - dx)));
          rootStyle.setProperty('--tree-w', w + 'px');
        }
      };

      const onUp = () => {
        resizerEl.classList.remove('dragging');
        document.body.style.cursor = '';
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        if (!state.gridMode) {
          renderSpatialCanvas(getActiveSnapshotBundle());
          requestAnimationFrame(drawLeaderLine);
        }
      };

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    });
  }

  attachPaneResizer(els.resizerPages, 'pages');
  attachPaneResizer(els.resizerTree, 'tree');

  let lastVpW = 0;
  let lastVpH = 0;
  if (typeof ResizeObserver !== 'undefined') {
    const vpObserver = new ResizeObserver(() => {
      const cw = els.canvasViewport.clientWidth;
      const ch = els.canvasViewport.clientHeight;
      if (Math.abs(cw - lastVpW) < 2 && Math.abs(ch - lastVpH) < 2) return;
      lastVpW = cw;
      lastVpH = ch;
      scheduleCanvasRefit();
    });
    vpObserver.observe(els.canvasViewport);
    vpObserver.observe(els.splitView);
  }

  els.drawerBackdrop.addEventListener('click', () => togglePagesPanel(false));
  els.btnPages.addEventListener('click', () => togglePagesPanel());
  els.btnClosePages.addEventListener('click', () => togglePagesPanel(false));
  els.btnTree.addEventListener('click', () => { state.showTree = !state.showTree; syncToggleButtons(); renderAll(); scheduleCanvasRefit(); });
  els.btnCloseTree.addEventListener('click', () => { state.showTree = false; syncToggleButtons(); renderAll(); scheduleCanvasRefit(); });
  els.pagesFilter.addEventListener('input', () => { state.pageFilter = els.pagesFilter.value || ''; renderPagesPanel(); });
  els.treeFilter.addEventListener('input', () => { state.treeFilter = els.treeFilter.value || ''; renderTree(getActiveSnapshotBundle()); requestAnimationFrame(drawLeaderLine); });
  els.btnTreeInteractive.addEventListener('click', () => { state.treeOnlyInteractive = !state.treeOnlyInteractive; syncToggleButtons(); renderTree(getActiveSnapshotBundle()); requestAnimationFrame(drawLeaderLine); });
  els.btnTreeDiffs.addEventListener('click', () => { state.treeOnlyDiffs = !state.treeOnlyDiffs; syncToggleButtons(); renderTree(getActiveSnapshotBundle()); requestAnimationFrame(drawLeaderLine); });
  els.btnZoomOut.addEventListener('click', () => stepZoom(-0.15));
  els.btnZoomIn.addEventListener('click', () => stepZoom(0.15));
  els.btnZoomFit.addEventListener('click', () => setCanvasZoom('fit'));
  els.canvasViewport.addEventListener('dblclick', (ev) => {
    if (ev.target === els.canvasViewport) setCanvasZoom('fit');
  });
  els.canvasViewport.addEventListener('wheel', (ev) => {
    if (!ev.ctrlKey && !ev.metaKey) return;
    ev.preventDefault();
    stepZoom(ev.deltaY < 0 ? 0.12 : -0.12);
  }, { passive: false });
  els.canvasViewport.addEventListener('scroll', drawLeaderLine);
  els.btnHelp.addEventListener('click', () => { state.helpOpen = !state.helpOpen; syncToggleButtons(); });
  els.btnCloseHelp.addEventListener('click', () => { state.helpOpen = false; syncToggleButtons(); });
  if (els.stageScreenshot) {
    els.stageScreenshot.addEventListener('error', () => {
      els.stageScreenshot.style.display = 'none';
      els.stageScreenshot.removeAttribute('data-ss-id');
      els.stageShell.classList.remove('has-screenshot');
      els.stageShell.classList.remove('wire-hidden');
    });
  }
  if (els.btnScreenshot) {
    els.btnScreenshot.addEventListener('click', () => {
      state.showScreenshot = !state.showScreenshot;
      syncToggleButtons();
      renderAll();
    });
  }
  if (els.btnWireframe) {
    els.btnWireframe.addEventListener('click', () => {
      state.showWireframe = !state.showWireframe;
      syncToggleButtons();
      renderAll();
    });
  }
  els.btnGrid.addEventListener('click', () => { state.gridMode = !state.gridMode; syncToggleButtons(); renderAll(); });
  els.btnIssues.addEventListener('click', () => { state.showIssues = !state.showIssues; syncToggleButtons(); renderAll(); });
  els.btnLeader.addEventListener('click', () => { state.showLeader = !state.showLeader; syncToggleButtons(); drawLeaderLine(); });
  els.btnFollow.addEventListener('click', () => {
    if (state.autoFollow) {
      state.autoFollow = false;
      syncToggleButtons();
      renderAll();
    } else {
      jumpToLiveTail();
    }
  });
  if (els.btnClear) {
    els.btnClear.addEventListener('click', async () => {
      try {
        const res = await fetch('/api/clear', { method: 'POST' });
        if (res.ok) showToast('Cleared live session');
      } catch (err) {
        showToast('Clear failed: ' + (err && err.message ? err.message : err));
      }
    });
  }
  els.btnImport.addEventListener('click', () => els.importFile.click());
  els.importFile.addEventListener('change', async () => {
    const file = els.importFile.files && els.importFile.files[0];
    if (!file) return;
    try {
      const txt = await file.text();
      importReplayText(txt);
    } catch (err) {
      showToast('Import failed: ' + (err && err.message ? err.message : err));
    } finally {
      els.importFile.value = '';
    }
  });
  els.btnLiveTail.addEventListener('click', () => {
    if (state.mode === 'replay') {
      stepReplayTo(0);
    } else {
      jumpToLiveTail();
    }
  });
  els.btnRestart.addEventListener('click', () => {
    stopPlayback();
    stepReplayTo(0);
  });
  els.timelineRange.addEventListener('input', () => {
    stopPlayback();
    stepReplayTo(Number(els.timelineRange.value));
  });
  els.btnPrev.addEventListener('click', () => {
    stopPlayback();
    stepReplayTo(state.viewIndex - 1);
  });
  els.btnNext.addEventListener('click', () => {
    stopPlayback();
    if (state.viewIndex >= state.timeline.length - 1) {
      if (state.mode === 'live') jumpToLiveTail();
      return;
    }
    stepReplayTo(state.viewIndex + 1);
  });
  els.btnPlay.addEventListener('click', () => {
    if (state.playing) {
      stopPlayback();
      return;
    }
    startPlayback();
  });
  els.btnLoop.addEventListener('click', () => {
    state.loop = !state.loop;
    syncToggleButtons();
  });
  els.playSpeed.addEventListener('change', () => {
    if (state.playing) {
      startPlayback();
    }
  });
  window.addEventListener('keydown', (ev) => {
    const tag = (ev.target && ev.target.tagName) || '';
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
    if (ev.code === 'Space') {
      ev.preventDefault();
      if (state.playing) stopPlayback();
      else startPlayback();
    } else if (ev.code === 'ArrowLeft') {
      ev.preventDefault();
      stopPlayback();
      stepReplayTo(state.viewIndex - 1);
    } else if (ev.code === 'ArrowRight') {
      ev.preventDefault();
      stopPlayback();
      stepReplayTo(state.viewIndex + 1);
    } else if (ev.code === 'Home') {
      ev.preventDefault();
      stopPlayback();
      stepReplayTo(0);
    } else if (ev.code === 'End' || ev.key === 'l' || ev.key === 'L') {
      ev.preventDefault();
      if (state.mode === 'live') jumpToLiveTail();
    } else if (ev.key === '[') {
      ev.preventDefault();
      togglePagesPanel();
    } else if (ev.key === ']') {
      ev.preventDefault();
      state.showTree = !state.showTree;
      syncToggleButtons();
      renderAll();
      scheduleCanvasRefit();
    } else if (ev.key === '+' || ev.key === '=') {
      ev.preventDefault();
      stepZoom(0.15);
    } else if (ev.key === '-') {
      ev.preventDefault();
      stepZoom(-0.15);
    } else if (ev.key === '0') {
      ev.preventDefault();
      setCanvasZoom('fit');
    } else if ((ev.key === 'v' || ev.key === 'V') && state.mode === 'live') {
      ev.preventDefault();
      state.showScreenshot = !state.showScreenshot;
      syncToggleButtons();
      renderAll();
    } else if (ev.key === 'w' || ev.key === 'W') {
      ev.preventDefault();
      state.showWireframe = !state.showWireframe;
      syncToggleButtons();
      renderAll();
    } else if (ev.key === '?') {
      ev.preventDefault();
      state.helpOpen = !state.helpOpen;
      syncToggleButtons();
    } else if (ev.code === 'Escape') {
      if (state.helpOpen) {
        state.helpOpen = false;
        syncToggleButtons();
      } else if (state.pinnedRef) {
        state.pinnedRef = null;
        state.activeRef = null;
        updateCrossHighlights();
      }
    }
  });

  els.btnDiagToggle.addEventListener('click', () => {
    state.diagOpen = !state.diagOpen;
    renderDiagnostics(getActiveSnapshotBundle());
  });
  for (const [tabName, btn] of [['ipc', els.tabIpc], ['console', els.tabConsole], ['ux', els.tabUx]]) {
    btn.addEventListener('click', () => {
      state.diagTab = tabName;
      state.diagOpen = true;
      [els.tabIpc, els.tabConsole, els.tabUx].forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      renderDiagnostics(getActiveSnapshotBundle());
    });
  }

  els.treeScroll.addEventListener('scroll', drawLeaderLine);
  window.addEventListener('resize', () => {
    applyResponsiveLayout();
    renderAll();
    scheduleCanvasRefit();
  });

  applyResponsiveLayout(true);

  if (MODE === 'replay') {
    els.connDot.classList.add('replay');
    hydrate(INITIAL_STATE);
  } else {
    function connectWs() {
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = new WebSocket(proto + '//' + location.host + '/ws');
      ws.addEventListener('open', () => {
        els.connDot.className = 'dot connected';
      });
      ws.addEventListener('message', (ev) => {
        try {
          handleServerMessage(JSON.parse(ev.data));
        } catch {}
      });
      ws.addEventListener('close', () => {
        els.connDot.className = 'dot closed';
        setTimeout(connectWs, 1200);
      });
    }
    connectWs();
  }
})();
</script>
</body>
</html>`;
}
