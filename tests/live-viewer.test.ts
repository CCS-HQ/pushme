import { describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { buildNativeSnapshot } from '../src/drivers/native-common.js';
import { PushmeLiveServer } from '../src/live/live-server.js';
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

async function waitUntil(cond: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return;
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
