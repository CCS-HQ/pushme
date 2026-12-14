import { spawn, execFile, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findFreePort, waitForCdpTargets } from '../src/cdp/launcher.js';

const EDGE_PATHS = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];

async function findEdgeBinary(): Promise<string | null> {
  for (const p of EDGE_PATHS) {
    try {
      await fs.access(p);
      return p;
    } catch {
      // continue
    }
  }
  return null;
}

const MOCK_TAURI_HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <title>Mock Tauri Desktop App</title>
  <style>
    body { font-family: sans-serif; margin: 0; display: flex; height: 100vh; }
    nav { width: 180px; background: #1e293b; color: white; padding: 16px; display: flex; flex-direction: column; gap: 8px; }
    nav a { color: #cbd5e1; text-decoration: none; padding: 8px; border-radius: 4px; }
    nav a[aria-current="page"] { background: #334155; color: #fff; }
    main { flex: 1; padding: 24px; position: relative; overflow-y: auto; }
    .modal-backdrop { position: fixed; inset: 0; background: rgba(0,0,0,0.45); display: none; align-items: center; justify-content: center; z-index: 50; }
    .modal-backdrop.open { display: flex; }
    .modal { background: white; padding: 20px; border-radius: 8px; width: 340px; }
    .toast { position: fixed; top: 16px; right: 16px; background: #16a34a; color: white; padding: 10px 16px; border-radius: 6px; display: none; }
    .toast.show { display: block; }
    .drag-list { display: flex; flex-direction: column; gap: 6px; margin: 12px 0; max-width: 300px; }
    .drag-item { border: 1px solid #cbd5e1; padding: 8px 12px; background: #f8fafc; user-select: none; }
    .virtual-list { height: 140px; overflow-y: auto; border: 1px solid #cbd5e1; margin-top: 12px; padding: 6px; }
    .cm-editor { border: 1px solid #94a3b8; padding: 6px; min-height: 44px; font-family: monospace; margin-top: 10px; }
  </style>
</head>
<body>
  <nav aria-label="侧边栏">
    <a href="#/providers" data-testid="nav-providers" aria-current="page">供应商</a>
    <a href="#/settings" data-testid="nav-settings">设置</a>
  </nav>
  <main>
    <h1 id="page-title">供应商管理</h1>
    <div role="toolbar" aria-label="工具栏" style="margin-bottom: 16px; display: flex; gap: 8px;">
      <input type="search" id="search-input" placeholder="搜索供应商" aria-label="搜索供应商" />
      <select id="region-select" aria-label="区域选择">
        <option value="global">全球节点</option>
        <option value="cn">国内加速</option>
      </select>
      <button id="add-btn" data-testid="add-provider-btn">新增供应商</button>
      <button id="fail-ipc-btn" data-testid="fail-ipc-btn">触发后端报错</button>
      <button id="load-mock-btn" data-testid="load-mock-btn">拉取远程配置</button>
    </div>

    <table aria-label="供应商列表" border="1" cellpadding="6">
      <tbody id="provider-rows">
        <tr>
          <td>OpenAI</td>
          <td><button role="switch" aria-checked="true" aria-label="启用 OpenAI" onclick="toggleSwitch(this)">启用</button></td>
        </tr>
      </tbody>
    </table>

    <div class="drag-list" aria-label="优先级排序">
      <button class="drag-item" id="drag-a" data-testid="drag-a">节点 Alpha</button>
      <button class="drag-item" id="drag-b" data-testid="drag-b">节点 Beta</button>
    </div>

    <div class="cm-editor" aria-label="JSON配置编辑器">
      <div class="cm-content" contenteditable="true">{"mode":"direct"}</div>
    </div>

    <div id="virtual-box" class="virtual-list" aria-label="虚拟日志列表"></div>

    <img src="/does-not-exist.png" alt="损坏图标测试" width="24" height="24" />
  </main>

  <div id="modal-backdrop" class="modal-backdrop">
    <div role="dialog" aria-modal="true" aria-label="新增供应商弹窗" class="modal">
      <h2>新增供应商</h2>
      <label for="provider-name">供应商名称</label>
      <input id="provider-name" data-testid="provider-name-input" type="text" placeholder="输入名称" />
      <div style="margin-top: 12px; display: flex; gap: 8px;">
        <button id="cancel-modal">取消</button>
        <button id="save-provider" data-testid="save-provider-btn">保存</button>
      </div>
    </div>
  </div>

  <div id="toast" role="alert" class="toast"></div>

  <script>
    // Simulate frozen Tauri v2 internals + http://ipc.localhost IPC
    window.__TAURI_INTERNALS__ = {
      invoke: async function (cmd, args) {
        await new Promise((r) => setTimeout(r, 20));
        if (cmd === 'create_provider') {
          return { id: 'p_' + Date.now(), name: args.name };
        }
        if (cmd === 'broken_command') {
          throw new Error('Rust backend permission denied');
        }
        if (cmd === 'fetch_remote_profile') {
          return { source: 'real-backend', items: 1 };
        }
        return { ok: true };
      }
    };

    // Populate virtual-like scroll list where item #25 mounts lazily on scroll
    const vbox = document.getElementById('virtual-box');
    function renderVirtualItems() {
      const top = vbox.scrollTop;
      vbox.innerHTML = '<div style="height:900px;position:relative"></div>';
      const inner = vbox.firstChild;
      if (top < 250) {
        inner.innerHTML = '<button style="position:absolute;top:10px">日志第 1 条</button>';
      } else {
        inner.innerHTML = '<button style="position:absolute;top:' + (top + 20) + 'px">日志第 25 条</button>';
      }
    }
    renderVirtualItems();
    vbox.addEventListener('scroll', renderVirtualItems);

    // Drag reorder handler (simulating @dnd-kit pointer move threshold)
    let dragSrc = null;
    let dragMoved = false;
    document.getElementById('drag-a').addEventListener('pointerdown', (e) => {
      dragSrc = e.currentTarget;
      dragMoved = false;
    });
    window.addEventListener('pointermove', () => {
      if (dragSrc) dragMoved = true;
    });
    window.addEventListener('pointerup', (e) => {
      if (dragSrc && dragMoved) {
        const b = document.getElementById('drag-b');
        const rectB = b.getBoundingClientRect();
        if (e.clientY >= rectB.top - 10) {
          b.parentNode.insertBefore(b, dragSrc);
          showToast('排序已更新: Beta 移至首位');
        }
      }
      dragSrc = null;
      dragMoved = false;
    });

    function showToast(msg) {
      const el = document.getElementById('toast');
      el.textContent = msg;
      el.classList.add('show');
    }

    function toggleSwitch(btn) {
      const next = btn.getAttribute('aria-checked') !== 'true';
      btn.setAttribute('aria-checked', String(next));
      window.__TAURI_INTERNALS__.invoke('toggle_provider', { enabled: next });
    }

    document.getElementById('add-btn').addEventListener('click', () => {
      document.getElementById('modal-backdrop').classList.add('open');
    });

    document.getElementById('cancel-modal').addEventListener('click', () => {
      document.getElementById('modal-backdrop').classList.remove('open');
    });

    document.getElementById('save-provider').addEventListener('click', async () => {
      const name = document.getElementById('provider-name').value.trim();
      if (!name) return;
      await window.__TAURI_INTERNALS__.invoke('create_provider', { name });
      const tr = document.createElement('tr');
      tr.innerHTML = '<td>' + name + '</td><td><button role="switch" aria-checked="true" aria-label="启用 ' + name + '" onclick="toggleSwitch(this)">启用</button></td>';
      document.getElementById('provider-rows').appendChild(tr);
      document.getElementById('provider-name').value = '';
      document.getElementById('modal-backdrop').classList.remove('open');
      showToast('已保存供应商: ' + name);
    });

    document.getElementById('fail-ipc-btn').addEventListener('click', async () => {
      try {
        await window.__TAURI_INTERNALS__.invoke('broken_command', { force: true });
      } catch (e) {
        console.error('IPC failed:', e.message);
      }
    });

    document.getElementById('load-mock-btn').addEventListener('click', async () => {
      try {
        const res = await window.__TAURI_INTERNALS__.invoke('fetch_remote_profile', {});
        showToast('远程配置: ' + res.source);
      } catch (e) {
        showToast('远程配置错误: ' + e.message);
      }
    });
  </script>
</body>
</html>`;

describe('E2E MCP Server + Real WebView2/Edge CDP (Phase 3)', () => {
  let server: http.Server;
  let appUrl = '';
  let cdpPort = 0;
  let edgeProc: ChildProcess | null = null;
  let tempProfile = '';
  let mcpClient: Client;
  let edgeBinary: string | null = null;

  beforeAll(async () => {
    edgeBinary = await findEdgeBinary();
    if (!edgeBinary) return;

    server = http.createServer((req, res) => {
      if (req.url === '/does-not-exist.png') {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(MOCK_TAURI_HTML);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind test HTTP server');
    appUrl = `http://127.0.0.1:${addr.port}/`;

    cdpPort = await findFreePort('127.0.0.1');
    tempProfile = await fs.mkdtemp(path.join(os.tmpdir(), 'pushme-e2e-edge-'));

    edgeProc = spawn(
      edgeBinary,
      [
        '--headless=new',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        '--window-size=1280,800',
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${tempProfile}`,
        appUrl,
      ],
      { stdio: 'ignore' }
    );

    await waitForCdpTargets(cdpPort, { timeoutMs: 15_000, urlIncludes: '127.0.0.1' });

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.resolve('dist/cli.js')],
    });
    mcpClient = new Client({ name: 'pushme-test-client', version: '0.3.0' });
    await mcpClient.connect(transport);
  }, 30_000);

  afterAll(async () => {
    await mcpClient?.close().catch(() => {});
    if (edgeProc?.pid) {
      await new Promise<void>((resolve) => {
        execFile('taskkill', ['/pid', String(edgeProc!.pid), '/t', '/f'], () => resolve());
      });
    }
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    if (tempProfile) {
      await new Promise((r) => setTimeout(r, 300));
      await fs.rm(tempProfile, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('registers all 28 MCP tools including IPC mock, explore, intent_plan, bridge, UI/UX audit, session_seed, and Windows UIA', async () => {
    if (!edgeBinary) return;
    const { tools } = await mcpClient.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toHaveLength(28);
    expect(names).toEqual(
      expect.arrayContaining([
        'app_launch',
        'app_connect',
        'app_connect_bridge',
        'app_close',
        'app_status',
        'window_list',
        'window_switch',
        'ui_snapshot',
        'ui_query',
        'ui_act',
        'ui_editor_get',
        'ui_wait',
        'ui_diagnostics',
        'ipc_mock',
        'ipc_mock_clear',
        'app_analyze',
        'intent_plan',
        'app_explore',
        'flow_export',
        'flow_replay',
        'os_window_list',
        'os_ui_snapshot',
        'os_ui_act',
        'ui_inspect',
        'ui_ux_audit',
        'ui_viewport',
        'ui_screenshot',
        'session_seed',
      ])
    );

    if (process.platform === 'win32') {
      const osWins = await mcpClient.callTool({ name: 'os_window_list', arguments: {} });
      const osWinsText = (osWins.content as Array<{ type: string; text?: string }>)
        .map((c) => c.text ?? '')
        .join('\n');
      expect(osWins.isError, osWinsText).toBeFalsy();
    }
  }, 35_000);

  it('verifies IPC mock, drag_and_drop, virtual scroll, editor read/write, top-layer modal, proactive auto-healing, and goal steps', async () => {
    if (!edgeBinary) return;

    const textOf = (res: Awaited<ReturnType<typeof mcpClient.callTool>>): string => {
      const content = res.content as Array<{ type: string; text?: string }>;
      return content.map((c) => c.text ?? '').join('\n');
    };

    const connRes = await mcpClient.callTool({
      name: 'app_connect',
      arguments: { port: cdpPort, urlIncludes: '127.0.0.1' },
    });
    expect(connRes.isError).toBeFalsy();
    expect(textOf(connRes)).toContain('[broken_image]');

    // 1. Test zero-intrusive IPC mock (success + error)
    await mcpClient.callTool({
      name: 'ipc_mock',
      arguments: { command: 'fetch_remote_profile', response: { source: 'mocked-sandbox-v2' } },
    });
    const mockClick = await mcpClient.callTool({
      name: 'ui_act',
      arguments: { action: 'click', locator: { testId: 'load-mock-btn' }, settleMs: 150 },
    });
    expect(textOf(mockClick)).toContain('! alerts: "远程配置: mocked-sandbox-v2"');
    expect(textOf(mockClick)).toContain('fetch_remote_profile [ok mocked');

    await mcpClient.callTool({
      name: 'ipc_mock',
      arguments: { command: 'fetch_remote_profile', error: 'Simulated 503 outage', once: true },
    });
    const mockErrClick = await mcpClient.callTool({
      name: 'ui_act',
      arguments: { action: 'click', locator: { testId: 'load-mock-btn' }, settleMs: 150 },
    });
    expect(textOf(mockErrClick)).toContain('! alerts: "远程配置错误: Simulated 503 outage"');
    await mcpClient.callTool({ name: 'ipc_mock_clear', arguments: {} });

    // 2. Test drag_and_drop
    const dragRes = await mcpClient.callTool({
      name: 'ui_act',
      arguments: {
        action: 'drag_and_drop',
        locator: { testId: 'drag-a' },
        targetLocator: { testId: 'drag-b' },
        settleMs: 150,
      },
    });
    expect(dragRes.isError).toBeFalsy();
    expect(textOf(dragRes)).toContain('排序已更新: Beta 移至首位');

    // 3. Test scroll_until_visible on lazy virtualized list
    const scrollFind = await mcpClient.callTool({
      name: 'ui_act',
      arguments: {
        action: 'scroll_until_visible',
        locator: { role: 'generic', css: '#virtual-box' },
        targetLocator: { role: 'button', name: '日志第 25 条' },
        direction: 'down',
        amount: 320,
        maxScrolls: 6,
      },
    });
    expect(scrollFind.isError).toBeFalsy();
    expect(textOf(scrollFind)).toContain('日志第 25 条');

    // 4. Test editor_set + ui_editor_get
    const edSet = await mcpClient.callTool({
      name: 'ui_act',
      arguments: {
        action: 'editor_set',
        locator: { css: '.cm-editor' },
        value: '{"mode":"proxy","port":8080}',
      },
    });
    expect(edSet.isError).toBeFalsy();
    const edGet = await mcpClient.callTool({
      name: 'ui_editor_get',
      arguments: { locator: { css: '.cm-editor' } },
    });
    expect(textOf(edGet)).toContain('{"mode":"proxy","port":8080}');

    // 5. Test top-layer modal scoping
    await mcpClient.callTool({
      name: 'ui_act',
      arguments: { action: 'click', locator: { testId: 'add-provider-btn' } },
    });
    const topSnap = await mcpClient.callTool({
      name: 'ui_snapshot',
      arguments: { preferTopLayer: true },
    });
    const topText = textOf(topSnap);
    expect(topText).toContain('topLayer: dialog "新增供应商弹窗"');
    expect(topText).toContain('button "保存"');
    expect(topText).not.toContain('button "触发后端报错"');

    // Close modal using natural-language offline goal step
    await mcpClient.callTool({
      name: 'ui_act',
      arguments: { action: 'click', locator: { role: 'button', name: '取消' } },
    });

    // 6. Test proactive auto-healing (no --heal flag!) + goal step during flow_replay
    const flowWithDriftedLocator = `
name: proactive-heal-and-goal
steps:
  - name: Open add modal via slightly drifted label
    action: click
    locator:
      role: button
      name: 新增供应商按钮
  - name: Fill provider name via offline goal
    action: goal
    goal: 在 "输入名称" 输入 "HealedProxy"
  - name: Click Save
    action: click
    locator:
      testId: save-provider-btn
    settleMs: 200
  - name: Confirm saved toast
    action: assert_text
    expected: "HealedProxy"
`;
    const replayRes = await mcpClient.callTool({
      name: 'flow_replay',
      arguments: { yaml: flowWithDriftedLocator },
    });
    const replayText = textOf(replayRes);
    expect(replayRes.isError).toBeFalsy();
    expect(replayText).toContain('PASSED');
    expect(replayText).toContain('healed=1');
    expect(replayText).toContain('AUTO-HEALED');

    // 7. Test autonomous explorer
    const exploreRes = await mcpClient.callTool({
      name: 'app_explore',
      arguments: { maxViews: 3, settleMs: 200 },
    });
    expect(exploreRes.isError).toBeFalsy();
    expect(textOf(exploreRes)).toContain('Generated Smoke Workflow');

    await mcpClient.callTool({ name: 'app_close', arguments: { terminateApp: false } });
  }, 40_000);
});
