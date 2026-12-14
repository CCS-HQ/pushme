import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { AutoHealer } from '../src/ai/auto-healer.js';
import { findChromiumBinary, findFreePort } from '../src/cdp/launcher.js';
import { buildNativeSnapshot } from '../src/drivers/native-common.js';
import { LiveHubClient, normalizeIngestWsUrl } from '../src/live/live-client.js';
import { PushmeLiveServer } from '../src/live/live-server.js';
import { renderLiveViewerHtml } from '../src/live/live-ui.js';
import { normalizeBoxToOrigin, renderLiveReplayHtml } from '../src/live/replay-export.js';
import type { LiveViewerServerMessage } from '../src/live/types.js';
import { PROBE_SCRIPT } from '../src/probe/probe-script.js';
import { formatSemanticSnapshot } from '../src/probe/snapshot-formatter.js';
import { SessionManager } from '../src/session/session-manager.js';
import type { OsUiaElement, OsWindowInfo, RawUiSnapshot } from '../src/types.js';

function makeMockSnapshot(route = '/settings', value = 'hello'): RawUiSnapshot {
  return {
    capturedAt: Date.now(),
    title: 'PushMe Live Demo',
    url: `http://127.0.0.1:3000${route}`,
    route,
    viewport: { width: 1280, height: 800 },
    activeElementRef: '@e1',
    tree: [
      {
        kind: 'landmark',
        role: 'main',
        bbox: { x: 20, y: 20, width: 1240, height: 760 },
        children: [
          {
            kind: 'heading',
            role: 'heading',
            level: 1,
            text: 'Settings',
            bbox: { x: 40, y: 40, width: 220, height: 32 },
          },
          {
            kind: 'interactive',
            role: 'textbox',
            ref: '@e1',
            name: 'Endpoint',
            value,
            bbox: { x: 40, y: 96, width: 320, height: 38 },
          },
          {
            kind: 'interactive',
            role: 'button',
            ref: '@e2',
            name: 'Save',
            bbox: { x: 40, y: 152, width: 110, height: 36 },
          },
        ],
      },
    ],
    elements: [
      {
        ref: '@e1',
        role: 'textbox',
        tag: 'input',
        name: 'Endpoint',
        value,
        states: { inViewport: true, focused: true },
        bbox: { x: 40, y: 96, width: 320, height: 38 },
        locator: { role: 'textbox', name: 'Endpoint', tag: 'input' },
      },
      {
        ref: '@e2',
        role: 'button',
        tag: 'button',
        name: 'Save',
        states: { inViewport: true },
        bbox: { x: 40, y: 152, width: 110, height: 36 },
        locator: { role: 'button', name: 'Save', tag: 'button' },
      },
    ],
    scrollables: [],
    layoutIssues: [],
    stats: { totalInteractive: 2, visibleInteractive: 2, totalNodes: 5 },
  };
}

function connectWsClient(wsUrl: string): Promise<{ ws: WebSocket; messages: LiveViewerServerMessage[] }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const messages: LiveViewerServerMessage[] = [];
    ws.on('message', (data) => {
      messages.push(JSON.parse(data.toString()));
    });
    ws.once('open', () => resolve({ ws, messages }));
    ws.once('error', reject);
  });
}

async function waitUntil(cond: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe('live-viewer (Phase 1)', () => {
  it('serves self-contained zero-screenshot HTML, health, state, and streams WS frames', async () => {
    const server = new PushmeLiveServer({ port: 0, agentId: 'test-agent', agentLabel: 'Test Agent' });
    const session = new SessionManager();
    let wsClient: WebSocket | null = null;
    let detach = () => {};

    try {
      const started = await server.start();
      expect(started.port).toBeGreaterThan(0);
      ({ detach } = server.attachSession(session));

      expect(session.status.liveUrl).toBe(started.url);

      const htmlRes = await fetch(started.url);
      expect(htmlRes.status).toBe(200);
      const html = await htmlRes.text();
      expect(html).toContain('PushMe Live');
      expect(html).toContain('Semantic Spatial Canvas');
      expect(html).not.toContain('data:image/');

      const healthRes = await fetch(`${started.url}/health`);
      expect(healthRes.status).toBe(200);
      const health = (await healthRes.json()) as { ok: boolean; clients: number; agents: number };
      expect(health.ok).toBe(true);
      expect(health.agents).toBe(1);

      const conn = await connectWsClient(started.wsUrl);
      wsClient = conn.ws;
      await waitUntil(() => conn.messages.some((m) => m.type === 'init'));

      const snap1 = makeMockSnapshot('/settings', 'before');
      session.emitLiveEvent({
        type: 'snapshot:captured',
        snapshot: snap1,
        formatted: formatSemanticSnapshot(snap1),
        surface: { surfaceId: 'main', kind: 'web', title: 'Demo App', url: snap1.url },
        agent: session.getLiveAgentMeta('agent'),
        seq: 1,
        timestamp: Date.now(),
      });

      session.emitLiveEvent({
        type: 'action:start',
        action: 'fill',
        ref: '@e1',
        target: 'textbox "Endpoint"',
        bbox: snap1.elements[0].bbox,
        center: { x: 200, y: 115 },
        value: 'after',
        beforeValue: 'before',
        agent: session.getLiveAgentMeta('actuator'),
        surface: { surfaceId: 'main', kind: 'web', title: 'Demo App', url: snap1.url },
        timestamp: Date.now(),
      });

      const snap2 = makeMockSnapshot('/settings', 'after');
      session.emitLiveEvent({
        type: 'action:end',
        action: 'fill',
        ref: '@e1',
        target: 'textbox "Endpoint"',
        ok: true,
        bbox: snap2.elements[0].bbox,
        center: { x: 200, y: 115 },
        beforeValue: 'before',
        afterValue: 'after',
        diff: {
          addedElements: [],
          removedElements: [],
          changedElements: ['@e1 textbox "Endpoint" (value="after")'],
          newAlerts: [],
          newDialogs: [],
          closedDialogs: [],
          hasChanges: true,
        },
        diffText: '~ changed (1): @e1 textbox "Endpoint" (value="after")',
        newIpc: [],
        newErrors: [],
        snapshot: snap2,
        formatted: formatSemanticSnapshot(snap2),
        agent: session.getLiveAgentMeta('actuator'),
        surface: { surfaceId: 'main', kind: 'web', title: 'Demo App', url: snap2.url },
        timestamp: Date.now(),
      });

      await waitUntil(() => conn.messages.filter((m) => m.type === 'frame').length >= 3);

      const frames = conn.messages.filter((m) => m.type === 'frame');
      expect(frames.length).toBe(3);
      if (frames[1].type === 'frame') {
        expect(frames[1].frame.kind).toBe('action:start');
        expect(frames[1].statePatch.cursor?.role).toBe('actuator');
        expect(frames[1].statePatch.cursor?.ref).toBe('@e1');
      }
      if (frames[2].type === 'frame') {
        expect(frames[2].frame.kind).toBe('action:end');
        expect(frames[2].statePatch.cursor?.textPreview).toEqual({ before: 'before', after: 'after' });
      }

      const stateRes = await fetch(`${started.url}/api/state`);
      const hydrated = (await stateRes.json()) as { timeline: unknown[]; agents: unknown[] };
      expect(hydrated.timeline.length).toBe(3);
      expect(hydrated.agents.length).toBe(1);
    } finally {
      detach();
      if (wsClient) wsClient.terminate();
      await server.close();
      await session.close(false);
    }
  });

  it('populates SemanticTreeNode.bbox when includeTreeBbox=true without altering LLM snapshot text', () => {
    const winInfo: OsWindowInfo = {
      handle: '0x1234',
      pid: 4242,
      title: 'Settings Dialog',
      className: '#32770',
      controlType: 'Window',
      bbox: { x: 100, y: 50, width: 600, height: 420 },
    };
    const controls: OsUiaElement[] = [
      {
        ref: 'n1',
        controlType: 'Text',
        name: 'Choose a file',
        enabled: true,
        offscreen: false,
        patterns: [],
        bbox: { x: 120, y: 90, width: 200, height: 24 },
        depth: 1,
      },
      {
        ref: 'n2',
        controlType: 'Button',
        name: 'Open',
        automationId: 'btn-open',
        enabled: true,
        offscreen: false,
        patterns: ['Invoke'],
        bbox: { x: 540, y: 410, width: 90, height: 32 },
        depth: 1,
      },
    ];

    const withoutBbox = buildNativeSnapshot(winInfo, controls, true, false);
    const withBbox = buildNativeSnapshot(winInfo, controls, true, true);

    expect(withoutBbox.snapshot.tree[0].bbox).toBeUndefined();
    expect(withBbox.snapshot.tree[0].bbox).toEqual(winInfo.bbox);
    expect(withBbox.snapshot.tree[0].children?.[0].bbox).toEqual(controls[0].bbox);
    expect(withBbox.snapshot.tree[0].children?.[1].bbox).toEqual(controls[1].bbox);

    expect(formatSemanticSnapshot(withBbox.snapshot)).toBe(formatSemanticSnapshot(withoutBbox.snapshot));
    expect(PROBE_SCRIPT).toContain('includeTreeBbox');
  });
});

describe('live-viewer (Phase 2)', () => {
  it('normalizes negative multi-monitor native coordinates cleanly', () => {
    const normalized = normalizeBoxToOrigin(
      { x: -1200, y: 140, width: 120, height: 36 },
      { x: -1280, y: 80 }
    );
    expect(normalized).toEqual({ x: 80, y: 60, width: 120, height: 36 });
  });

  it('exports self-contained zero-screenshot replay HTML via HTTP and file while escaping script tags', async () => {
    const server = new PushmeLiveServer({ port: 0, agentId: 'replay-agent', agentLabel: 'Replay Agent' });
    const session = new SessionManager();
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pushme-replay-'));
    let detach = () => {};

    try {
      const started = await server.start();
      ({ detach } = server.attachSession(session));

      const snap = makeMockSnapshot('/profile', 'test </script><script>alert(1)</script>');
      session.emitLiveEvent({
        type: 'snapshot:captured',
        snapshot: snap,
        formatted: formatSemanticSnapshot(snap),
        surface: { surfaceId: 'main', kind: 'web', title: 'Profile', url: snap.url },
        agent: session.getLiveAgentMeta('agent'),
        seq: 1,
        timestamp: Date.now(),
      });

      const res = await fetch(`${started.url}/api/export.html`);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-disposition')).toContain('pushme-replay.html');
      const html = await res.text();
      expect(html).toContain('"mode":"replay"');
      expect(html).toContain('Profile');
      expect(html).not.toContain('data:image/');
      expect(html).not.toContain('<script>alert(1)</script>');

      const outPath = path.join(tmpDir, 'nested', 'smoke-replay.html');
      const saved = await server.exportReplayToFile(outPath);
      expect(saved).toBe(path.resolve(outPath));
      const diskHtml = await fs.readFile(saved, 'utf8');
      expect(diskHtml).toContain('"mode":"replay"');
      expect(diskHtml).not.toContain('data:image/');
    } finally {
      detach();
      await server.close();
      await session.close(false);
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('records AutoHealer cursor activity and FlowStep telemetry in the live timeline', async () => {
    const server = new PushmeLiveServer({ port: 0, agentId: 'flow-agent', agentLabel: 'Flow Agent' });
    const session = new SessionManager();
    let detach = () => {};

    try {
      await server.start();
      ({ detach } = server.attachSession(session));

      session.emitLiveFlowStep({
        flowName: 'smoke',
        stepIndex: 1,
        totalSteps: 2,
        action: 'click',
        name: 'Click Save',
        status: 'running',
      });

      const snap = makeMockSnapshot('/settings', 'val');
      const healer = new AutoHealer(null);
      const healRes = await healer.attemptHeal(
        session,
        { action: 'click', name: 'Click Save', locator: { role: 'button', name: 'Save Changes' } },
        formatSemanticSnapshot(snap),
        snap
      );
      expect(healRes.healed).toBe(true);
      expect(healRes.healedRef).toBe('@e2');

      session.emitLiveFlowStep({
        flowName: 'smoke',
        stepIndex: 1,
        totalSteps: 2,
        action: 'click',
        name: 'Click Save',
        status: 'healed',
        durationMs: 42,
      });

      const hydrated = server.getHydratedState('live');
      expect(hydrated.timeline.some((f) => f.kind === 'flow:step' && f.flowStep?.status === 'running')).toBe(true);
      expect(hydrated.timeline.some((f) => f.kind === 'cursor' && f.cursor?.role === 'healer' && f.cursor?.ref === '@e2')).toBe(true);
      expect(hydrated.timeline.some((f) => f.kind === 'flow:step' && f.flowStep?.status === 'healed')).toBe(true);
    } finally {
      detach();
      await server.close();
      await session.close(false);
    }
  });
});

describe('live-viewer (Phase 3 — Swarm Hub & Real Headless Tree BBox)', () => {
  it('normalizes hub ingest URLs flexibly', () => {
    expect(normalizeIngestWsUrl('http://127.0.0.1:19888')).toBe('ws://127.0.0.1:19888/ws/ingest');
    expect(normalizeIngestWsUrl('ws://127.0.0.1:19888/ws/ingest')).toBe('ws://127.0.0.1:19888/ws/ingest');
    expect(normalizeIngestWsUrl('127.0.0.1:19888')).toBe('ws://127.0.0.1:19888/ws/ingest');
  });

  it('aggregates multiple LiveHubClients with distinct colors, shared surface, contention detection, and clean disconnect', async () => {
    const hub = new PushmeLiveServer({ port: 0 });
    const sessionA = new SessionManager();
    const sessionB = new SessionManager();
    let clientA: LiveHubClient | null = null;
    let clientB: LiveHubClient | null = null;
    let viewerWs: WebSocket | null = null;
    let detachA = () => {};
    let detachB = () => {};

    try {
      const started = await hub.start();
      const conn = await connectWsClient(started.wsUrl);
      viewerWs = conn.ws;
      await waitUntil(() => conn.messages.some((m) => m.type === 'init'));

      clientA = new LiveHubClient(started.url, { agentId: 'agent-a', agentLabel: 'Worker A' });
      clientB = new LiveHubClient(started.url, { agentId: 'agent-b', agentLabel: 'Worker B' });
      expect(await clientA.connect()).toBe(true);
      expect(await clientB.connect()).toBe(true);

      ({ detach: detachA } = clientA.attachSession(sessionA));
      ({ detach: detachB } = clientB.attachSession(sessionB));

      const sharedSnap = makeMockSnapshot('/dashboard', 'v1');
      const now = Date.now();
      sessionA.emitLiveEvent({
        type: 'snapshot:captured',
        snapshot: sharedSnap,
        formatted: formatSemanticSnapshot(sharedSnap),
        surface: { surfaceId: 'tab-1', kind: 'web', title: 'Shared App', url: sharedSnap.url },
        agent: sessionA.getLiveAgentMeta('agent'),
        seq: 1,
        timestamp: now,
      });

      sessionA.emitLiveEvent({
        type: 'action:start',
        action: 'fill',
        ref: '@e1',
        target: 'textbox "Endpoint"',
        bbox: sharedSnap.elements[0].bbox,
        center: { x: 200, y: 115 },
        value: 'alpha',
        agent: sessionA.getLiveAgentMeta('actuator'),
        surface: { surfaceId: 'tab-1', kind: 'web', title: 'Shared App', url: sharedSnap.url },
        timestamp: now + 10,
      });

      sessionB.emitLiveEvent({
        type: 'action:start',
        action: 'click',
        ref: '@e1',
        target: 'textbox "Endpoint"',
        bbox: sharedSnap.elements[0].bbox,
        center: { x: 200, y: 115 },
        agent: sessionB.getLiveAgentMeta('actuator'),
        surface: { surfaceId: 'tab-2', kind: 'web', title: 'Shared App', url: sharedSnap.url },
        timestamp: now + 20,
      });

      // Distinct second surface from agent-b (native dialog)
      sessionB.emitLiveEvent({
        type: 'snapshot:captured',
        snapshot: makeMockSnapshot('/native-dialog', 'file.txt'),
        formatted: 'dialog "Open File"',
        surface: {
          surfaceId: 'hwnd-999',
          kind: 'native',
          title: 'Open File',
          originOffset: { x: 100, y: 50 },
        },
        agent: sessionB.getLiveAgentMeta('agent'),
        seq: 2,
        timestamp: now + 30,
      });

      await waitUntil(() => conn.messages.filter((m) => m.type === 'frame').length >= 4);

      const state = hub.getHydratedState('live');
      expect(state.agents.length).toBe(2);
      expect(state.agents[0].color).not.toBe(state.agents[1].color);
      expect(Object.keys(state.surfaces).length).toBe(2);
      expect(state.surfaces['web:http://127.0.0.1:3000/dashboard']).toBeDefined();

      const cursorA = state.cursors['agent-a:actuator'];
      const cursorB = state.cursors['agent-b:actuator'];
      expect(cursorA).toBeDefined();
      expect(cursorB).toBeDefined();
      expect(cursorA.color).not.toBe(cursorB.color);
      expect(cursorB.contendedWith).toContain('agent-a');

      const healthRes = await fetch(`${started.url}/health`);
      const health = (await healthRes.json()) as { ingestClients: number; ingestUrl: string; agents: number };
      expect(health.ingestClients).toBe(2);
      expect(health.ingestUrl).toBe(started.ingestUrl);

      detachB();
      await clientB.close();
      await waitUntil(() =>
        conn.messages.some((m) => m.type === 'agent:left' && m.agentId === 'agent-b')
      );
      expect(hub.getHydratedState('live').agents.map((a) => a.agentId)).toEqual(['agent-a']);
    } finally {
      detachA();
      detachB();
      if (clientA) await clientA.close();
      if (clientB) await clientB.close();
      if (viewerWs) viewerWs.terminate();
      await hub.close();
      await sessionA.close(false);
      await sessionB.close(false);
    }
  });

  it.runIf(Boolean(findChromiumBinary()))(
    'streams real headless browser snapshots with SemanticTreeNode.bbox and actions without screenshots',
    async () => {
      const htmlServer = http.createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html>
<body style="margin:0;padding:20px;font-family:sans-serif">
  <nav aria-label="Primary" style="padding:8px;border:1px solid #ccc">
    <a href="#home">Home</a>
  </nav>
  <main style="margin-top:16px">
    <h1>Live Probe E2E</h1>
    <input aria-label="Project Name" placeholder="Enter name" style="width:240px;height:34px" />
    <button id="go-btn" style="width:100px;height:36px" onclick="document.querySelector('h1').textContent='Submitted'">Submit</button>
  </main>
</body>
</html>`);
      });
      await new Promise<void>((resolve) => htmlServer.listen(0, '127.0.0.1', () => resolve()));
      const appPort = (htmlServer.address() as AddressInfo).port;
      const appUrl = `http://127.0.0.1:${appPort}`;

      const liveServer = new PushmeLiveServer({ port: 0, agentId: 'e2e-agent', agentLabel: 'E2E Agent' });
      const session = new SessionManager();
      let detach = () => {};

      try {
        await liveServer.start();
        ({ detach } = liveServer.attachSession(session));

        await session.launch({
          targetKind: 'web',
          url: appUrl,
          headless: true,
        });

        await session.act({
          action: 'fill',
          locator: { role: 'textbox', name: 'Project Name' },
          value: 'PushMe Live',
        });
        await session.act({
          action: 'click',
          locator: { role: 'button', name: 'Submit' },
        });

        const state = liveServer.getHydratedState('live');
        const surface = Object.values(state.surfaces)[0];
        expect(surface).toBeDefined();
        expect(surface.snapshot?.tree.length).toBeGreaterThan(0);

        const navNode = surface.snapshot?.tree.find((n) => n.kind === 'landmark' && n.role === 'navigation');
        const mainNode = surface.snapshot?.tree.find((n) => n.kind === 'landmark' && n.role === 'main');
        expect(navNode?.bbox?.width).toBeGreaterThan(0);
        expect(mainNode?.bbox?.height).toBeGreaterThan(0);

        expect(state.timeline.some((f) => f.kind === 'action:start' && f.cursor?.action === 'fill')).toBe(true);
        expect(state.timeline.some((f) => f.kind === 'action:end' && f.ok === true && f.cursor?.action === 'click')).toBe(true);
      } finally {
        detach();
        await session.close(true).catch(() => {});
        await liveServer.close();
        await new Promise<void>((resolve) => htmlServer.close(() => resolve()));
      }
    },
    30_000
  );
});

describe('live-viewer (Default MCP Mode & Enhanced Replay)', () => {
  async function connectMcpCli(extraEnv: Record<string, string | undefined> = {}, args: string[] = []) {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) env[k] = v;
    }
    for (const [k, v] of Object.entries(extraEnv)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.resolve('dist/cli.js'), ...args],
      env,
    });
    const client = new Client({ name: 'live-default-test', version: '0.1.0' });
    await client.connect(transport);
    return { client, transport };
  }

  it('automatically enables the live viewer & replay endpoints when MCP starts with defaults', async () => {
    const { client } = await connectMcpCli({
      PUSHME_LIVE: undefined,
      PUSHME_LIVE_PORT: undefined,
      PUSHME_LIVE_HUB: undefined,
    });

    try {
      const statusRes = await client.callTool({ name: 'app_status', arguments: {} });
      const text = (statusRes.content as Array<{ type: string; text?: string }>)
        .map((c) => c.text ?? '')
        .join('\n');
      const status = JSON.parse(text) as { liveUrl?: string };
      expect(status.liveUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

      const healthRes = await fetch(`${status.liveUrl}/health`);
      expect(healthRes.status).toBe(200);
      const health = (await healthRes.json()) as { ok: boolean };
      expect(health.ok).toBe(true);

      const replayJsonRes = await fetch(`${status.liveUrl}/api/replay.json`);
      expect(replayJsonRes.status).toBe(200);
      const replayJson = (await replayJsonRes.json()) as { mode: string; timeline: unknown[] };
      expect(replayJson.mode).toBe('replay');
      expect(Array.isArray(replayJson.timeline)).toBe(true);

      const htmlRes = await fetch(`${status.liveUrl}/`);
      const html = await htmlRes.text();
      expect(html).toContain('btn-restart');
      expect(html).toContain('btn-loop');
      expect(html).toContain('btn-import');
      expect(html).toContain('stepReplayTo');
      expect(html).not.toContain('data:image/');
    } finally {
      await client.close().catch(() => {});
    }
  }, 15_000);

  it('auto-joins an existing Swarm Hub on EADDRINUSE when MCP starts on the same port', async () => {
    const busyPort = await findFreePort('127.0.0.1');
    const hub = new PushmeLiveServer({ port: busyPort });
    let client: Client | null = null;

    try {
      const started = await hub.start();
      ({ client } = await connectMcpCli({
        PUSHME_LIVE_PORT: String(busyPort),
        PUSHME_AGENT_ID: 'mcp-auto-join',
        PUSHME_AGENT_LABEL: 'MCP AutoJoin',
      }));

      const statusRes = await client.callTool({ name: 'app_status', arguments: {} });
      const text = (statusRes.content as Array<{ type: string; text?: string }>)
        .map((c) => c.text ?? '')
        .join('\n');
      const status = JSON.parse(text) as { liveUrl?: string };
      expect(status.liveUrl).toBe(started.url);

      await waitUntil(async () => {
        const res = await fetch(`${started.url}/health`);
        const data = (await res.json()) as { ingestClients: number };
        return data.ingestClients >= 1;
      });
    } finally {
      await client?.close().catch(() => {});
      await hub.close();
    }
  }, 15_000);

  it('auto-promotes surviving MCP session to Swarm Hub leader when the previous hub disconnects', async () => {
    const busyPort = await findFreePort('127.0.0.1');
    const hubA = new PushmeLiveServer({ port: busyPort });
    let client: Client | null = null;

    try {
      const started = await hubA.start();
      ({ client } = await connectMcpCli({
        PUSHME_LIVE_PORT: String(busyPort),
        PUSHME_AGENT_ID: 'mcp-failover',
        PUSHME_AGENT_LABEL: 'MCP Failover',
      }));

      await waitUntil(async () => {
        const res = await fetch(`${started.url}/health`);
        const data = (await res.json()) as { ingestClients: number };
        return data.ingestClients >= 1;
      });

      // Simulate old MCP / Hub exiting: surviving MCP should promote itself to leader on busyPort
      await hubA.close();

      await waitUntil(async () => {
        try {
          const res = await fetch(`${started.url}/health`);
          if (!res.ok) return false;
          const data = (await res.json()) as { ok: boolean; agents: number };
          return data.ok === true && data.agents >= 1;
        } catch {
          return false;
        }
      }, 4000);

      const htmlRes = await fetch(`${started.url}/`);
      expect(htmlRes.status).toBe(200);
      const html = await htmlRes.text();
      expect(html).toContain('PushMe Live');
    } finally {
      await client?.close().catch(() => {});
      await hubA.close().catch(() => {});
    }
  }, 15_000);

  it('allows disabling the default MCP live viewer via PUSHME_LIVE=false', async () => {
    const { client } = await connectMcpCli({
      PUSHME_LIVE: 'false',
      PUSHME_LIVE_PORT: undefined,
    });

    try {
      const statusRes = await client.callTool({ name: 'app_status', arguments: {} });
      const text = (statusRes.content as Array<{ type: string; text?: string }>)
        .map((c) => c.text ?? '')
        .join('\n');
      const status = JSON.parse(text) as { liveUrl?: string };
      expect(status.liveUrl).toBeUndefined();
    } finally {
      await client.close().catch(() => {});
    }
  }, 15_000);

  it('generates syntactically valid inline JavaScript in both live and replay HTML', () => {
    const extractScript = (html: string) => {
      const m = html.match(/<script>([\s\S]*?)<\/script>/);
      expect(m).toBeTruthy();
      return m![1];
    };

    const liveHtml = renderLiveViewerHtml({ mode: 'live', enableExport: true });
    expect(() => new Function(extractScript(liveHtml))).not.toThrow();

    const replayHtml = renderLiveReplayHtml({
      mode: 'replay',
      agents: [],
      cursors: {},
      surfaces: {},
      timeline: [],
    });
    expect(() => new Function(extractScript(replayHtml))).not.toThrow();
  });

  it.runIf(Boolean(findChromiumBinary()))(
    'renders spatial wireframes, linked @eN tree, and Swarm cursor cleanly in a real headless browser',
    async () => {
      const liveServer = new PushmeLiveServer({ port: 0, agentId: 'ui-test', agentLabel: 'UI Test' });
      const targetSession = new SessionManager();
      const browserVerifier = new SessionManager();
      let detach = () => {};

      try {
        const started = await liveServer.start();
        ({ detach } = liveServer.attachSession(targetSession));

        const snap = makeMockSnapshot('/settings', 'hello');
        targetSession.emitLiveEvent({
          type: 'snapshot:captured',
          snapshot: snap,
          formatted: formatSemanticSnapshot(snap),
          surface: { surfaceId: 'main', kind: 'web', title: 'Demo App', url: snap.url },
          agent: targetSession.getLiveAgentMeta('agent'),
          seq: 1,
          timestamp: Date.now(),
        });
        targetSession.emitLiveEvent({
          type: 'action:start',
          action: 'click',
          ref: '@e2',
          target: 'button "Save"',
          bbox: snap.elements[1].bbox,
          center: { x: 95, y: 170 },
          agent: targetSession.getLiveAgentMeta('actuator'),
          surface: { surfaceId: 'main', kind: 'web', title: 'Demo App', url: snap.url },
          timestamp: Date.now(),
        });

        await browserVerifier.launch({
          targetKind: 'web',
          url: started.url,
          headless: true,
        });

        const waitRes = await browserVerifier.waitFor({
          type: 'element_visible',
          locator: { css: '.wf-el[data-ref="@e1"]' },
          timeoutMs: 5000,
        });
        expect(waitRes.satisfied).toBe(true);

        const boxes = await browserVerifier.queryElements({ css: '.wf-el' });
        expect(boxes.total).toBe(2);

        const treeRows = await browserVerifier.queryElements({ css: '.tree-line[data-ref]' });
        expect(treeRows.total).toBe(2);

        const diag = await browserVerifier.getDiagnostics({ includeLogs: false });
        const jsErrors = diag.consoleLogs.filter(
          (l) => l.level === 'error' || l.level === 'exception'
        );
        expect(jsErrors).toEqual([]);
      } finally {
        detach();
        await browserVerifier.close(true).catch(() => {});
        await targetSession.close(false).catch(() => {});
        await liveServer.close();
      }
    },
    30_000
  );

  it.runIf(Boolean(findChromiumBinary()))(
    'supports responsive layout, panel toggles, tree filter, canvas zoom, and shortcuts without overflow or JS errors',
    async () => {
      const liveServer = new PushmeLiveServer({ port: 0, agentId: 'ux-test', agentLabel: 'UX Test' });
      const targetSession = new SessionManager();
      const browserVerifier = new SessionManager();
      let detach = () => {};

      try {
        const started = await liveServer.start();
        ({ detach } = liveServer.attachSession(targetSession));

        const snap = makeMockSnapshot('/settings', 'hello');
        targetSession.emitLiveEvent({
          type: 'snapshot:captured',
          snapshot: snap,
          formatted: formatSemanticSnapshot(snap),
          surface: { surfaceId: 'main', kind: 'web', title: 'Demo App', url: snap.url },
          agent: targetSession.getLiveAgentMeta('agent'),
          seq: 1,
          timestamp: Date.now(),
        });

        await browserVerifier.launch({
          targetKind: 'web',
          url: started.url,
          headless: true,
        });
        await browserVerifier.setViewport({ width: 1280, height: 800 });

        const ready = await browserVerifier.waitFor({
          type: 'element_visible',
          locator: { css: '.tree-line[data-ref="@e2"]' },
          timeoutMs: 5000,
        });
        expect(ready.satisfied).toBe(true);

        // Verify 3-tier responsive breakpoints & zero-distortion stage proportions
        const expectedAspect = 1280 / 800;

        // 1) Desktop (1280x800): 3-column layout with Tested Pages open & prominent Canvas
        expect((await browserVerifier.queryElements({ css: '.app.layout-desktop' })).total).toBe(1);
        expect((await browserVerifier.waitFor({ type: 'element_visible', locator: { css: '#pages-pane' }, timeoutMs: 2000 })).satisfied).toBe(true);
        const desktopAudit = await browserVerifier.auditUx();
        expect(desktopAudit.summary.horizontalOverflow).toBe(false);
        const desktopCanvas = (await browserVerifier.queryElements({ css: '.pane-left' })).matches[0]!;
        expect(desktopCanvas.bbox.width).toBeGreaterThanOrEqual(640);
        const desktopStage = (await browserVerifier.queryElements({ css: '#stage-shell' })).matches[0]!;
        expect(Math.abs(desktopStage.bbox.width / desktopStage.bbox.height - expectedAspect)).toBeLessThan(0.05);

        // 2) Compact / Half-screen (960x700): Pages auto-collapses into slide-over drawer
        await browserVerifier.setViewport({ width: 960, height: 700 });
        expect((await browserVerifier.waitFor({ type: 'element_visible', locator: { css: '.app.layout-compact' }, timeoutMs: 2000 })).satisfied).toBe(true);
        expect((await browserVerifier.waitFor({ type: 'element_hidden', locator: { css: '#pages-pane' }, timeoutMs: 2000 })).satisfied).toBe(true);
        const compactAudit = await browserVerifier.auditUx();
        expect(compactAudit.summary.horizontalOverflow).toBe(false);
        const compactCanvas = (await browserVerifier.queryElements({ css: '.pane-left' })).matches[0]!;
        expect(compactCanvas.bbox.width).toBeGreaterThanOrEqual(528);
        const compactStage = (await browserVerifier.queryElements({ css: '#stage-shell' })).matches[0]!;
        expect(Math.abs(compactStage.bbox.width / compactStage.bbox.height - expectedAspect)).toBeLessThan(0.05);

        // Opening drawer in compact mode overlays canvas without shrinking .pane-left, backdrop closes it
        await browserVerifier.act({ action: 'click', locator: { css: '#btn-pages' } });
        expect((await browserVerifier.waitFor({ type: 'element_visible', locator: { css: '#pages-pane' }, timeoutMs: 2000 })).satisfied).toBe(true);
        expect((await browserVerifier.queryElements({ css: '.pane-left' })).matches[0]!.bbox.width).toBeGreaterThanOrEqual(528);
        await browserVerifier.act({ action: 'click', locator: { css: '#drawer-backdrop' } });
        expect((await browserVerifier.waitFor({ type: 'element_hidden', locator: { css: '#pages-pane' }, timeoutMs: 2000 })).satisfied).toBe(true);

        // 3) Narrow / Stacked (640x800): Canvas stacked vertically above Semantic Tree
        await browserVerifier.setViewport({ width: 640, height: 800 });
        expect((await browserVerifier.waitFor({ type: 'element_visible', locator: { css: '.app.layout-stacked' }, timeoutMs: 2000 })).satisfied).toBe(true);
        const stackedAudit = await browserVerifier.auditUx();
        expect(stackedAudit.summary.horizontalOverflow).toBe(false);
        const stackedCanvas = (await browserVerifier.queryElements({ css: '.pane-left' })).matches[0]!;
        const stackedTree = (await browserVerifier.queryElements({ css: '#tree-pane' })).matches[0]!;
        expect(stackedCanvas.bbox.width).toBeGreaterThanOrEqual(600);
        expect(stackedCanvas.bbox.y + stackedCanvas.bbox.height).toBeLessThanOrEqual(stackedTree.bbox.y + 4);
        const stackedStage = (await browserVerifier.queryElements({ css: '#stage-shell' })).matches[0]!;
        expect(Math.abs(stackedStage.bbox.width / stackedStage.bbox.height - expectedAspect)).toBeLessThan(0.05);

        // Returning to desktop (1280x800) restores 3-column layout and Pages pane
        await browserVerifier.setViewport({ width: 1280, height: 800 });
        expect((await browserVerifier.waitFor({ type: 'element_visible', locator: { css: '.app.layout-desktop' }, timeoutMs: 2000 })).satisfied).toBe(true);
        expect((await browserVerifier.waitFor({ type: 'element_visible', locator: { css: '#pages-pane' }, timeoutMs: 2000 })).satisfied).toBe(true);

        // Tree filtering
        await browserVerifier.act({ action: 'fill', locator: { css: '#tree-filter' }, value: 'Save' });
        const filteredRows = await browserVerifier.queryElements({ css: '.tree-line[data-ref]' });
        expect(filteredRows.total).toBe(1);
        await browserVerifier.act({ action: 'fill', locator: { css: '#tree-filter' }, value: '' });
        const restoredRows = await browserVerifier.queryElements({ css: '.tree-line[data-ref]' });
        expect(restoredRows.total).toBe(2);

        // Panel toggles (#btn-tree & #btn-pages)
        await browserVerifier.act({ action: 'click', locator: { css: '#btn-tree' } });
        const treeHidden = await browserVerifier.waitFor({
          type: 'element_hidden',
          locator: { css: '#tree-pane' },
          timeoutMs: 2000,
        });
        expect(treeHidden.satisfied).toBe(true);
        await browserVerifier.act({ action: 'click', locator: { css: '#btn-tree' } });
        const treeShown = await browserVerifier.waitFor({
          type: 'element_visible',
          locator: { css: '#tree-pane' },
          timeoutMs: 2000,
        });
        expect(treeShown.satisfied).toBe(true);

        await browserVerifier.act({ action: 'click', locator: { css: '#btn-pages' } });
        const pagesHidden = await browserVerifier.waitFor({
          type: 'element_hidden',
          locator: { css: '#pages-pane' },
          timeoutMs: 2000,
        });
        expect(pagesHidden.satisfied).toBe(true);
        await browserVerifier.act({ action: 'click', locator: { css: '#btn-pages' } });
        const pagesShown = await browserVerifier.waitFor({
          type: 'element_visible',
          locator: { css: '#pages-pane' },
          timeoutMs: 2000,
        });
        expect(pagesShown.satisfied).toBe(true);

        // Canvas zoom controls
        await browserVerifier.act({ action: 'click', locator: { css: '#btn-zoom-in' } });
        const fitBtnZoomed = await browserVerifier.queryElements({ css: '#btn-zoom-fit' });
        expect(fitBtnZoomed.matches[0]?.name).toContain('%');
        await browserVerifier.act({ action: 'click', locator: { css: '#btn-zoom-fit' } });
        const fitBtnReset = await browserVerifier.queryElements({ css: '#btn-zoom-fit' });
        expect(fitBtnReset.matches[0]?.name).toBe('Fit');

        // Shortcuts popover open + Escape close
        await browserVerifier.act({ action: 'click', locator: { css: '#btn-help' } });
        const helpVisible = await browserVerifier.waitFor({
          type: 'element_visible',
          locator: { css: '#help-popover.open' },
          timeoutMs: 2000,
        });
        expect(helpVisible.satisfied).toBe(true);
        await browserVerifier.act({ action: 'press_key', key: 'Escape' });
        const helpClosed = await browserVerifier.waitFor({
          type: 'element_hidden',
          locator: { css: '#help-popover' },
          timeoutMs: 2000,
        });
        expect(helpClosed.satisfied).toBe(true);

        const diag = await browserVerifier.getDiagnostics({ includeLogs: false });
        const jsErrors = diag.consoleLogs.filter(
          (l) => l.level === 'error' || l.level === 'exception'
        );
        expect(jsErrors).toEqual([]);
      } finally {
        detach();
        await browserVerifier.close(true).catch(() => {});
        await targetSession.close(false).catch(() => {});
        await liveServer.close();
      }
    },
    30_000
  );

  it.runIf(Boolean(findChromiumBinary()))(
    'never introduces horizontal overflow or edge clipping when playing 130+ frames with long text across viewports',
    async () => {
      const liveServer = new PushmeLiveServer({ port: 0, agentId: 'play-stress', agentLabel: 'Play Stress' });
      const targetSession = new SessionManager();
      const browserVerifier = new SessionManager();
      let detach = () => {};

      try {
        const started = await liveServer.start();
        ({ detach } = liveServer.attachSession(targetSession));

        const longUrlSegment = 'https://example.invalid/api/v1/workspaces/extremely-long-endpoint-url-for-overflow-stress-testing-0123456789abcdef';
        const baseSnap = makeMockSnapshot('/settings/advanced/extremely-long-route-name-without-spaces-0123456789', longUrlSegment);
        baseSnap.elements[0]!.name = 'Primary API Endpoint Configuration Input With Very Long Descriptive Label';
        const formatted = formatSemanticSnapshot(baseSnap);

        // Emit 130 frames (>120 marker window) with long summaries, flow steps, and typing diffs
        const t0 = Date.now();
        for (let i = 0; i < 65; i++) {
          targetSession.emitLiveEvent({
            type: 'snapshot:captured',
            snapshot: baseSnap,
            formatted,
            surface: { surfaceId: 'main', kind: 'web', title: 'CC Switch Desktop Automation & Proxy Manager', url: baseSnap.url },
            agent: targetSession.getLiveAgentMeta('agent'),
            seq: i * 2 + 1,
            timestamp: t0 + i * 20,
          });
          targetSession.emitLiveEvent({
            type: 'action:end',
            action: 'fill',
            ref: '@e1',
            target: `textbox "${baseSnap.elements[0]!.name}" value="${longUrlSegment}" step=${i}`,
            ok: true,
            bbox: baseSnap.elements[0]!.bbox,
            center: { x: 200, y: 115 },
            beforeValue: 'https://old.example.invalid/endpoint',
            afterValue: longUrlSegment,
            diff: {
              addedElements: [],
              removedElements: [],
              changedElements: [`@e1 textbox "Endpoint" (value="${longUrlSegment}")`],
              newAlerts: [],
              newDialogs: [],
              closedDialogs: [],
              hasChanges: true,
            },
            diffText: `~ changed (1): @e1 textbox "Endpoint" (value="${longUrlSegment}")`,
            newIpc: [],
            newErrors: [],
            snapshot: baseSnap,
            formatted,
            agent: targetSession.getLiveAgentMeta('actuator'),
            surface: { surfaceId: 'main', kind: 'web', title: 'CC Switch Desktop Automation & Proxy Manager', url: baseSnap.url },
            timestamp: t0 + i * 20 + 10,
          });
        }
        targetSession.emitLiveFlowStep({
          flowName: 'long-flow',
          stepIndex: 12,
          totalSteps: 20,
          action: 'fill',
          name: 'Configure extremely long proxy endpoint URL with nested settings validation step name',
          status: 'running',
        });

        await browserVerifier.launch({
          targetKind: 'web',
          url: started.url,
          headless: true,
        });

        const assertNoPlaybackOverflow = async (vpW: number, vpH: number) => {
          await browserVerifier.setViewport({ width: vpW, height: vpH });
          // Wait for at least a tick so Play advances frames while at this viewport
          await new Promise((r) => setTimeout(r, 420));
          const audit = await browserVerifier.auditUx();
          expect(audit.summary.horizontalOverflow).toBe(false);

          for (const sel of ['#btn-help', '#btn-live-tail', '#btn-diag-toggle']) {
            const q = await browserVerifier.queryElements({ css: sel });
            expect(q.total).toBe(1);
            const box = q.matches[0]!.bbox;
            expect(box.x + box.width).toBeLessThanOrEqual(vpW + 1);
          }
          const canvasPane = (await browserVerifier.queryElements({ css: '.pane-left' })).matches[0]!;
          const stage = (await browserVerifier.queryElements({ css: '#stage-shell' })).matches[0]!;
          expect(stage.bbox.width).toBeLessThanOrEqual(canvasPane.bbox.width + 1);
        };

        await browserVerifier.setViewport({ width: 1280, height: 800 });
        expect((await browserVerifier.waitFor({ type: 'element_visible', locator: { css: '#btn-play' }, timeoutMs: 5000 })).satisfied).toBe(true);

        // Speed up to 2x (320ms) and click Play!
        await browserVerifier.act({ action: 'select_option', locator: { css: '#play-speed' }, value: '320' });
        await browserVerifier.act({ action: 'click', locator: { css: '#btn-play' } });
        const playBtn = await browserVerifier.queryElements({ css: '#btn-play' });
        expect(playBtn.matches[0]?.name).toContain('Pause');

        await assertNoPlaybackOverflow(1280, 800);
        await assertNoPlaybackOverflow(900, 700);
        await assertNoPlaybackOverflow(640, 800);

        const diag = await browserVerifier.getDiagnostics({ includeLogs: false });
        const jsErrors = diag.consoleLogs.filter(
          (l) => l.level === 'error' || l.level === 'exception'
        );
        expect(jsErrors).toEqual([]);
      } finally {
        detach();
        await browserVerifier.close(true).catch(() => {});
        await targetSession.close(false).catch(() => {});
        await liveServer.close();
      }
    },
    30_000
  );

  it('tracks logical SPA pages, ignores loading transients, exposes /api/pages, and renders Tested Pages panel', async () => {
    const liveServer = new PushmeLiveServer({ port: 0, agentId: 'pages-agent', agentLabel: 'Pages Agent' });
    const targetSession = new SessionManager();
    let detach = () => {};

    const makeSpaSnap = (activeNav: string, heading: string, subHeader = false): RawUiSnapshot => ({
      capturedAt: Date.now(),
      title: 'CC Switch',
      url: 'http://localhost:3000/',
      route: '/',
      viewport: { width: 1000, height: 650 },
      tree: [
        {
          kind: 'landmark',
          role: 'navigation',
          bbox: { x: 0, y: 0, width: 200, height: 650 },
          children: subHeader
            ? [
                { kind: 'interactive', role: 'button', ref: '@e1', name: '返回', bbox: { x: 10, y: 10, width: 60, height: 24 } },
                { kind: 'text', role: 'text', text: '设置', bbox: { x: 10, y: 40, width: 120, height: 20 } },
                { kind: 'interactive', role: 'button', ref: '@e2', name: activeNav, flags: ['current=page'], bbox: { x: 10, y: 70, width: 160, height: 28 } },
              ]
            : [
                { kind: 'interactive', role: 'button', ref: '@e1', name: 'Claude Code', ...(activeNav === 'Claude Code' ? { flags: ['current=page'] } : {}), bbox: { x: 10, y: 20, width: 160, height: 28 } },
                { kind: 'interactive', role: 'button', ref: '@e2', name: 'Plugins', bbox: { x: 10, y: 60, width: 160, height: 28 } },
              ],
        },
        {
          kind: 'landmark',
          role: 'main',
          bbox: { x: 200, y: 0, width: 800, height: 650 },
          children: [
            { kind: 'heading', role: 'heading', level: 1, text: heading, bbox: { x: 220, y: 20, width: 240, height: 32 } },
            { kind: 'interactive', role: 'button', ref: '@e3', name: 'Save', bbox: { x: 220, y: 80, width: 100, height: 32 } },
          ],
        },
      ],
      elements: [
        {
          ref: '@e1',
          role: 'button',
          tag: 'button',
          name: subHeader ? '返回' : 'Claude Code',
          states: { inViewport: true, ...(!subHeader && activeNav === 'Claude Code' ? { current: 'page' } : {}) },
          bbox: { x: 10, y: 20, width: 160, height: 28 },
          locator: { role: 'button', name: subHeader ? '返回' : 'Claude Code' },
        },
        {
          ref: '@e2',
          role: 'button',
          tag: 'button',
          name: subHeader ? activeNav : 'Plugins',
          states: { inViewport: true, ...(subHeader ? { current: 'page' } : {}) },
          bbox: { x: 10, y: 60, width: 160, height: 28 },
          locator: { role: 'button', name: subHeader ? activeNav : 'Plugins' },
        },
        {
          ref: '@e3',
          role: 'button',
          tag: 'button',
          name: 'Save',
          states: { inViewport: true },
          bbox: { x: 220, y: 80, width: 100, height: 32 },
          locator: { role: 'button', name: 'Save' },
        },
      ],
      scrollables: [],
      layoutIssues: [],
      stats: { totalInteractive: 3, visibleInteractive: 3, totalNodes: 6 },
    });

    try {
      const started = await liveServer.start();
      ({ detach } = liveServer.attachSession(targetSession));

      const claudeSnap = makeSpaSnap('Claude Code', 'Claude Code');
      targetSession.emitLiveEvent({
        type: 'snapshot:captured',
        snapshot: claudeSnap,
        formatted: formatSemanticSnapshot(claudeSnap),
        surface: { surfaceId: 'main', kind: 'web', title: 'CC Switch', url: claudeSnap.url },
        agent: targetSession.getLiveAgentMeta('agent'),
        seq: 1,
        timestamp: Date.now(),
      });

      // Transient loading snapshot must not create a bogus "加载中..." page
      const loadingSnap: RawUiSnapshot = {
        ...claudeSnap,
        tree: [{ kind: 'landmark', role: 'main', children: [{ kind: 'alert', role: 'status', text: '加载中...' }] }],
        elements: [],
        stats: { totalInteractive: 0, visibleInteractive: 0, totalNodes: 2 },
      };
      targetSession.emitLiveEvent({
        type: 'snapshot:captured',
        snapshot: loadingSnap,
        formatted: formatSemanticSnapshot(loadingSnap),
        surface: { surfaceId: 'main', kind: 'web', title: 'CC Switch', url: loadingSnap.url },
        agent: targetSession.getLiveAgentMeta('agent'),
        seq: 2,
        timestamp: Date.now(),
      });

      const settingsSnap = makeSpaSnap('General', 'General', true);
      targetSession.emitLiveEvent({
        type: 'action:end',
        action: 'click',
        ref: '@e3',
        target: 'button "Save"',
        ok: true,
        bbox: settingsSnap.elements[2].bbox,
        center: { x: 270, y: 96 },
        diff: {
          addedElements: [],
          removedElements: [],
          changedElements: [],
          newAlerts: [],
          newDialogs: [],
          closedDialogs: [],
          hasChanges: true,
        },
        diffText: '+ saved',
        newIpc: [{ id: 1, cmd: 'save_settings', transport: 'tauri', status: 'ok', timestamp: Date.now() }],
        newErrors: [],
        snapshot: settingsSnap,
        formatted: formatSemanticSnapshot(settingsSnap),
        agent: targetSession.getLiveAgentMeta('actuator'),
        surface: { surfaceId: 'main', kind: 'web', title: 'CC Switch', url: settingsSnap.url },
        timestamp: Date.now(),
      });

      targetSession.emitLiveEvent({
        type: 'audit:ux',
        report: {
          auditedAt: Date.now(),
          viewport: { width: 1000, height: 650, devicePixelRatio: 1 },
          detectedTheme: 'light',
          score: 76,
          issueCounts: {},
          issues: [],
          typography: { fontFamilies: [], fontSizes: [], headingHierarchy: [], headingIssues: [] },
          summary: {
            totalInteractive: 3,
            unlabeledInteractive: 0,
            lowContrastCount: 0,
            overlapCount: 0,
            truncatedCount: 0,
            smallTargetCount: 0,
            misalignedCount: 0,
            horizontalOverflow: false,
          },
        },
        surface: { surfaceId: 'main', kind: 'web', title: 'CC Switch', url: settingsSnap.url },
        agent: targetSession.getLiveAgentMeta('auditor'),
        timestamp: Date.now(),
      });

      const pagesRes = await fetch(`${started.url}/api/pages`);
      expect(pagesRes.status).toBe(200);
      const pagesData = (await pagesRes.json()) as {
        pages: Array<{ pageKey: string; title: string; actionCount: number; ipcCount: number; uxScore?: number; lastFrameIndex: number }>;
        unvisitedNavItems: Array<{ name: string; visited: boolean }>;
      };

      expect(pagesData.pages.map((p) => p.title)).toEqual(['Claude Code', '设置 > General']);
      expect(pagesData.pages[1].actionCount).toBe(1);
      expect(pagesData.pages[1].ipcCount).toBe(1);
      expect(pagesData.pages[1].uxScore).toBe(76);
      expect(pagesData.pages[0].lastFrameIndex).toBe(0);
      expect(pagesData.unvisitedNavItems.map((u) => u.name)).toContain('Plugins');

      const healthRes = await fetch(`${started.url}/health`);
      const healthJson = (await healthRes.json()) as { pages: number; version: string };
      expect(healthJson.pages).toBe(2);
      expect(healthJson.version).toBeTruthy();

      const replayRes = await fetch(`${started.url}/api/replay.json`);
      const replayJson = (await replayRes.json()) as { pages: unknown[] };
      expect(replayJson.pages).toHaveLength(2);

      if (await findChromiumBinary()) {
        const browserVerifier = new SessionManager();
        try {
          await browserVerifier.launch({ targetKind: 'web', url: started.url, headless: true });
          const waitPages = await browserVerifier.waitFor({
            type: 'element_visible',
            locator: { css: '#pages-pane .page-item[data-page-key]' },
            timeoutMs: 5000,
          });
          expect(waitPages.satisfied).toBe(true);

          const visitedBtns = await browserVerifier.queryElements({ css: '#pages-pane .page-item[data-page-key]' });
          expect(visitedBtns.total).toBe(2);

          const unvisitedCards = await browserVerifier.queryElements({ css: '#pages-pane .page-item.unvisited' });
          expect(unvisitedCards.total).toBeGreaterThanOrEqual(1);

          // Click first page ("Claude Code") to jump to its historical frame
          const clickRes = await browserVerifier.act({
            action: 'click',
            locator: { css: '#pages-pane .page-item[data-page-key]', index: 0 },
          });
          expect(clickRes.ok).toBe(true);

          const diag = await browserVerifier.getDiagnostics({ includeLogs: false });
          const jsErrors = diag.consoleLogs.filter((l) => l.level === 'error' || l.level === 'exception');
          expect(jsErrors).toEqual([]);
        } finally {
          await browserVerifier.close(true).catch(() => {});
        }
      }
    } finally {
      detach();
      await targetSession.close(false).catch(() => {});
      await liveServer.close();
    }
  }, 30_000);
});

describe('live-viewer (Ephemeral Screenshots in RAM, Zero Persistence & Zero AI)', () => {
  it('enforces bounded RAM eviction (maxScreenshots) and strips screenshotId from replay state', async () => {
    const server = new PushmeLiveServer({ port: 0, maxScreenshots: 2, agentId: 'ss-unit', agentLabel: 'SS Unit' });
    try {
      const started = await server.start();
      const snap = makeMockSnapshot('/home', 'hi');
      const fakeJpegBase64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]).toString('base64');
      const agent = {
        agentId: 'ss-unit',
        label: 'SS Unit',
        color: '#a855f7',
        role: 'agent' as const,
        sessionId: 'sess-unit',
      };
      const surface = { surfaceId: 'main', kind: 'web' as const, title: 'App', url: snap.url };

      for (let i = 1; i <= 3; i++) {
        const captureId = `cap-${i}`;
        server.ingestEvent({
          type: 'snapshot:captured',
          captureId,
          snapshot: snap,
          formatted: formatSemanticSnapshot(snap),
          surface,
          agent,
          seq: i,
          timestamp: Date.now() + i,
        });
        server.ingestEvent({
          type: 'frame:screenshot',
          captureId,
          screenshot: { base64: fakeJpegBase64, mimeType: 'image/jpeg' },
          surface,
          agent,
          timestamp: Date.now() + i,
        });
      }

      const healthRes = await fetch(`${started.url}/health`);
      const health = (await healthRes.json()) as { screenshots: number };
      expect(health.screenshots).toBe(2);

      // ss-1 was evicted when ss-3 arrived
      expect((await fetch(`${started.url}/api/screenshots/ss-1`)).status).toBe(404);
      expect((await fetch(`${started.url}/api/screenshots/ss-2`)).status).toBe(200);
      expect((await fetch(`${started.url}/api/screenshots/ss-3`)).status).toBe(200);

      const liveState = server.getHydratedState('live');
      expect(liveState.timeline[0].screenshotId).toBeUndefined();
      expect(liveState.timeline[1].screenshotId).toBe('ss-2');
      expect(liveState.timeline[2].screenshotId).toBe('ss-3');

      const replayState = server.getHydratedState('replay');
      expect(replayState.timeline.every((f) => f.screenshotId === undefined)).toBe(true);
      expect(Object.values(replayState.surfaces).every((s) => s.screenshotId === undefined)).toBe(true);
    } finally {
      await server.close();
    }
  });

  it.runIf(Boolean(findChromiumBinary()))(
    'captures ephemeral live playback screenshots in RAM without leaking to AI payloads or persisted exports',
    async () => {
      const htmlServer = http.createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html>
<body style="margin:0;padding:24px;font-family:sans-serif;background:#f8fafc;">
  <h1 style="margin:0 0 16px;color:#0f172a;">Live Screenshot App</h1>
  <button id="toggle-btn" style="padding:10px 18px;background:#2563eb;color:#fff;border:none;border-radius:6px;"
    onclick="this.textContent='Clicked!'">Click Target</button>
</body>
</html>`);
      });
      await new Promise<void>((resolve) => htmlServer.listen(0, '127.0.0.1', () => resolve()));
      const appUrl = `http://127.0.0.1:${(htmlServer.address() as AddressInfo).port}/`;

      const liveServer = new PushmeLiveServer({ port: 0, agentId: 'ss-e2e', agentLabel: 'SS E2E' });
      const targetSession = new SessionManager();
      const browserVerifier = new SessionManager();
      let detach = () => {};

      try {
        const started = await liveServer.start();
        ({ detach } = liveServer.attachSession(targetSession));

        await targetSession.launch({ targetKind: 'web', url: appUrl, headless: true });
        const snap = await targetSession.captureSnapshot({ includeLayoutAudit: false });
        const actRes = await targetSession.act({
          action: 'click',
          locator: { role: 'button', name: 'Click Target' },
        });

        // 1. Verify AI-facing snapshot and action payloads contain ZERO screenshots/image data
        const snapSerialized = JSON.stringify(snap.raw);
        const actSerialized = JSON.stringify(actRes);
        expect(snapSerialized).not.toContain('screenshotId');
        expect(snapSerialized).not.toContain('data:image/');
        expect(snap.formatted).not.toContain('data:image/');
        expect(actSerialized).not.toContain('screenshotId');
        expect(actSerialized).not.toContain('data:image/');

        // 2. Poll briefly for background out-of-band frame:screenshot arrival
        let ssIds: string[] = [];
        const deadline = Date.now() + 4000;
        while (Date.now() < deadline) {
          const st = liveServer.getHydratedState('live');
          ssIds = st.timeline.map((f) => f.screenshotId).filter((x): x is string => Boolean(x));
          if (ssIds.length >= 2) break;
          await new Promise((r) => setTimeout(r, 80));
        }
        expect(ssIds.length).toBeGreaterThanOrEqual(1);

        const latestId = ssIds[ssIds.length - 1];
        const imgRes = await fetch(`${started.url}/api/screenshots/${latestId}`);
        expect(imgRes.status).toBe(200);
        expect(imgRes.headers.get('content-type')).toBe('image/jpeg');
        const imgBuf = Buffer.from(await imgRes.arrayBuffer());
        expect(imgBuf.length).toBeGreaterThan(200);
        expect(imgBuf[0]).toBe(0xff);
        expect(imgBuf[1]).toBe(0xd8);

        // 3. Verify exported replay HTML & JSON do NOT persist screenshots
        const exportHtml = await (await fetch(`${started.url}/api/export.html`)).text();
        const exportJson = await (await fetch(`${started.url}/api/replay.json`)).text();
        expect(exportHtml).not.toContain('data:image/');
        expect(exportHtml).not.toContain(latestId);
        const initialStateMatch = exportHtml.match(/const INITIAL_STATE\s*=\s*(\{[\s\S]*?\});\r?\n/);
        expect(initialStateMatch).toBeTruthy();
        expect(initialStateMatch![1]).not.toContain('screenshotId');
        expect(initialStateMatch![1]).not.toContain(latestId);
        expect(exportJson).not.toContain('data:image/');
        expect(exportJson).not.toContain('screenshotId');
        expect(exportJson).not.toContain(latestId);

        // 4. Verify Live Viewer UI renders real screenshot + Screen/Wire toggles cleanly
        await browserVerifier.launch({ targetKind: 'web', url: started.url, headless: true });
        const imgVisible = await browserVerifier.waitFor({
          type: 'element_visible',
          locator: { css: '.stage-shell.has-screenshot #stage-screenshot' },
          timeoutMs: 5000,
        });
        expect(imgVisible.satisfied).toBe(true);

        const loadedImg = await browserVerifier.evalProbePublic<{ complete: boolean; naturalWidth: number }>(
          '(() => { const el = document.getElementById("stage-screenshot"); return { complete: Boolean(el && el.complete), naturalWidth: (el && el.naturalWidth) || 0 }; })()',
          false
        );
        expect(loadedImg.complete).toBe(true);
        expect(loadedImg.naturalWidth).toBeGreaterThan(100);

        // Toggle Screen off -> screenshot hides
        await browserVerifier.act({ action: 'click', locator: { css: '#btn-screenshot' } });
        const hiddenRes = await browserVerifier.waitFor({
          type: 'element_hidden',
          locator: { css: '#stage-screenshot' },
          timeoutMs: 3000,
        });
        expect(hiddenRes.satisfied).toBe(true);

        // Toggle Screen back on & Wire off -> pure screenshot mode (.wire-hidden)
        await browserVerifier.act({ action: 'click', locator: { css: '#btn-screenshot' } });
        await browserVerifier.act({ action: 'click', locator: { css: '#btn-wireframe' } });
        const wireHiddenRes = await browserVerifier.waitFor({
          type: 'element_visible',
          locator: { css: '.stage-shell.has-screenshot.wire-hidden #stage-screenshot' },
          timeoutMs: 3000,
        });
        expect(wireHiddenRes.satisfied).toBe(true);

        // Click Clear -> restores empty stage & clears RAM screenshots cleanly
        await browserVerifier.act({ action: 'click', locator: { css: '#btn-clear' } });
        const emptyAfterClear = await browserVerifier.waitFor({
          type: 'element_visible',
          locator: { css: '#stage-empty' },
          timeoutMs: 3000,
        });
        expect(emptyAfterClear.satisfied).toBe(true);
        const healthAfterClear = (await (await fetch(`${started.url}/health`)).json()) as {
          timelineLength: number;
          screenshots: number;
        };
        expect(healthAfterClear.timelineLength).toBe(0);
        expect(healthAfterClear.screenshots).toBe(0);

        const diag = await browserVerifier.getDiagnostics({ includeLogs: false });
        const jsErrors = diag.consoleLogs.filter((l) => l.level === 'error' || l.level === 'exception');
        expect(jsErrors).toEqual([]);
      } finally {
        detach();
        await browserVerifier.close(true).catch(() => {});
        await targetSession.close(true).catch(() => {});
        await liveServer.close();
        await new Promise<void>((resolve) => htmlServer.close(() => resolve()));
      }
    },
    35_000
  );

  it('auto-resets stale timeline/screenshots when all previous agents leave and a new session registers', async () => {
    const server = new PushmeLiveServer({ port: 0 });
    try {
      const started = await server.start();
      const snap = makeMockSnapshot('/old-route', 'stale');
      const fakeJpegBase64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]).toString('base64');
      const agentA = {
        agentId: 'agent-old',
        label: 'Old Agent',
        color: '#a855f7',
        role: 'agent' as const,
        sessionId: 'sess-old',
      };
      const surfaceOld = { surfaceId: 'main', kind: 'web' as const, title: 'Old App', url: snap.url };

      server.registerAgent(agentA);
      server.ingestEvent({
        type: 'snapshot:captured',
        captureId: 'old-1',
        snapshot: snap,
        formatted: formatSemanticSnapshot(snap),
        surface: surfaceOld,
        agent: agentA,
        seq: 1,
        timestamp: Date.now(),
      });
      server.ingestEvent({
        type: 'frame:screenshot',
        captureId: 'old-1',
        screenshot: { base64: fakeJpegBase64, mimeType: 'image/jpeg' },
        surface: surfaceOld,
        agent: agentA,
        timestamp: Date.now(),
      });
      expect(server.getHydratedState('live').timeline).toHaveLength(1);

      // Agent disconnects -> history stays inspectable while idle
      server.unregisterAgent(agentA.agentId);
      expect(server.getHydratedState('live').timeline).toHaveLength(1);

      // New agent connects -> stale session state auto-clears
      const agentB = {
        agentId: 'agent-new',
        label: 'New Agent',
        color: '#06b6d4',
        role: 'agent' as const,
        sessionId: 'sess-new',
      };
      server.registerAgent(agentB);

      const resetState = server.getHydratedState('live');
      expect(resetState.timeline).toHaveLength(0);
      expect(Object.keys(resetState.surfaces)).toHaveLength(0);
      const health = (await (await fetch(`${started.url}/health`)).json()) as { screenshots: number; capabilities?: { clear?: boolean } };
      expect(health.screenshots).toBe(0);
      expect(health.capabilities?.clear).toBe(true);
    } finally {
      await server.close();
    }
  });

  it('exits cleanly on MCP stdin EOF and releases the live port without leaving an orphan process', async () => {
    const freePort = await findFreePort();
    const child = spawn(process.execPath, [path.resolve('dist/cli.js')], {
      env: {
        ...process.env,
        PUSHME_LIVE_PORT: String(freePort),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    try {
      const deadline = Date.now() + 8000;
      let healthOk = false;
      while (Date.now() < deadline) {
        try {
          const res = await fetch(`http://127.0.0.1:${freePort}/health`, { signal: AbortSignal.timeout(300) });
          if (res.ok) {
            healthOk = true;
            break;
          }
        } catch {}
        await new Promise((r) => setTimeout(r, 80));
      }
      expect(healthOk).toBe(true);

      const exitCode = await new Promise<number | null>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('MCP process did not exit within 3.5s after stdin EOF')), 3500);
        child.once('exit', (code) => {
          clearTimeout(timer);
          resolve(code);
        });
        child.stdin?.end();
      });
      expect(exitCode).toBe(0);

      // Port must now be immediately free for a fresh PushmeLiveServer
      const rebound = new PushmeLiveServer({ port: freePort });
      try {
        const started = await rebound.start();
        expect(started.port).toBe(freePort);
      } finally {
        await rebound.close();
      }
    } finally {
      if (child.exitCode === null) {
        child.kill('SIGKILL');
      }
    }
  }, 15_000);

  it.runIf(Boolean(findChromiumBinary()))(
    'isolates uxReport issue overlays per SPA pageKey and drops (0, 0) cursors on non-spatial actions',
    async () => {
      const server = new PushmeLiveServer({ port: 0, agentId: 'iso-agent', agentLabel: 'Iso Agent' });
      const browserVerifier = new SessionManager();
      const makePageSnap = (heading: string): RawUiSnapshot => ({
        capturedAt: Date.now(),
        title: 'CC Switch',
        url: 'http://localhost:3000/',
        route: '/',
        viewport: { width: 984, height: 631 },
        tree: [
          {
            kind: 'landmark',
            role: 'main',
            bbox: { x: 200, y: 0, width: 784, height: 631 },
            children: [
              { kind: 'heading', role: 'heading', level: 1, text: heading, bbox: { x: 220, y: 20, width: 220, height: 32 } },
            ],
          },
        ],
        elements: [
          {
            ref: '@e1',
            role: 'button',
            tag: 'button',
            name: 'Save',
            states: { inViewport: true },
            bbox: { x: 240, y: 80, width: 80, height: 32 },
            locator: { role: 'button', name: 'Save', tag: 'button' },
          },
        ],
        scrollables: [],
        layoutIssues: [],
        stats: { totalInteractive: 1, visibleInteractive: 1, totalNodes: 4 },
      });

      const agent = {
        agentId: 'iso-agent',
        label: 'Iso Agent',
        color: '#a855f7',
        role: 'actuator' as const,
        sessionId: 'sess-iso',
      };
      const surface = { surfaceId: 'main', kind: 'web' as const, title: 'CC Switch', url: 'http://localhost:3000/' };

      try {
        const started = await server.start();
        server.registerAgent(agent);

        // 1. Page A ("本地路由") + UX Audit with an issue box
        const snapA = makePageSnap('本地路由');
        server.ingestEvent({
          type: 'snapshot:captured',
          snapshot: snapA,
          formatted: formatSemanticSnapshot(snapA),
          surface,
          agent,
          seq: 1,
          timestamp: Date.now(),
        });
        server.ingestEvent({
          type: 'audit:ux',
          report: {
            auditedAt: Date.now(),
            viewport: { width: 984, height: 631, devicePixelRatio: 1 },
            detectedTheme: 'light',
            score: 58,
            issueCounts: { small_target: 1 },
            issues: [
              {
                type: 'small_target',
                severity: 'warning',
                ref: '@e1',
                target: 'button "Save"',
                detail: 'Target is 20x20',
                bbox: { x: 240, y: 80, width: 20, height: 20 },
              },
            ],
            typography: { fontFamilies: [], fontSizes: [], headingHierarchy: [], headingIssues: [] },
            summary: {
              totalInteractive: 1,
              unlabeledInteractive: 0,
              lowContrastCount: 0,
              overlapCount: 0,
              truncatedCount: 0,
              smallTargetCount: 1,
              misalignedCount: 0,
              horizontalOverflow: false,
            },
          },
          surface,
          agent,
          timestamp: Date.now() + 10,
        });

        // 2. Non-spatial reload action without center/bbox -> must NOT inject a (0,0) cursor
        server.ingestEvent({
          type: 'action:start',
          action: 'reload',
          target: 'reload',
          agent,
          surface,
          timestamp: Date.now() + 20,
        });
        server.ingestEvent({
          type: 'action:end',
          action: 'reload',
          target: 'reload',
          ok: true,
          diff: { addedElements: [], removedElements: [], changedElements: [], newAlerts: [], newDialogs: [], closedDialogs: [], hasChanges: false },
          diffText: '',
          newIpc: [],
          newErrors: [],
          snapshot: snapA,
          formatted: formatSemanticSnapshot(snapA),
          agent,
          surface,
          timestamp: Date.now() + 30,
        });
        const afterReloadState = server.getHydratedState('live');
        expect(Object.keys(afterReloadState.cursors)).toHaveLength(0);
        expect(afterReloadState.timeline.filter((f) => f.kind === 'action:start' || f.kind === 'action:end').every((f) => f.cursor === undefined)).toBe(true);

        // 3. Switch to Page B ("用量统计") on the SAME SPA surfaceKey -> stale Page A uxReport MUST clear
        const snapB = makePageSnap('用量统计');
        server.ingestEvent({
          type: 'action:end',
          action: 'click',
          ref: '@e1',
          target: 'button "用量统计"',
          ok: true,
          center: { x: 100, y: 520 },
          bbox: { x: 12, y: 504, width: 176, height: 32 },
          diff: { addedElements: [], removedElements: [], changedElements: [], newAlerts: [], newDialogs: [], closedDialogs: [], hasChanges: true },
          diffText: '~ changed',
          newIpc: [],
          newErrors: [],
          snapshot: snapB,
          formatted: formatSemanticSnapshot(snapB),
          agent,
          surface,
          timestamp: Date.now() + 40,
        });

        const afterSwitchState = server.getHydratedState('live');
        const surfState = Object.values(afterSwitchState.surfaces)[0]!;
        expect(surfState.uxReport).toBeUndefined();

        // 4. Verify in real headless browser: Page B shows 0 .wf-issue overlays; scrubbing to frame 1 (audit:ux) shows 1
        await browserVerifier.launch({ targetKind: 'web', url: started.url, headless: true });
        await browserVerifier.waitFor({ type: 'element_visible', locator: { css: '#stage-shell' }, timeoutMs: 5000 });
        const pageBIssues = await browserVerifier.queryElements({ css: '.wf-issue' });
        expect(pageBIssues.total).toBe(0);

        // Step to frame #2 (index 1, audit:ux on Page A) using timeline slider/prev
        await browserVerifier.act({ action: 'click', locator: { css: '#btn-prev' } });
        await browserVerifier.act({ action: 'click', locator: { css: '#btn-prev' } });
        await browserVerifier.act({ action: 'click', locator: { css: '#btn-prev' } });
        const pageAIssues = await browserVerifier.waitFor({ type: 'element_visible', locator: { css: '.wf-issue' }, timeoutMs: 3000 });
        expect(pageAIssues.satisfied).toBe(true);

        const diag = await browserVerifier.getDiagnostics({ includeLogs: false });
        expect(diag.consoleLogs.filter((l) => l.level === 'error' || l.level === 'exception')).toEqual([]);
      } finally {
        await browserVerifier.close(true).catch(() => {});
        await server.close();
      }
    },
    25_000
  );
});
