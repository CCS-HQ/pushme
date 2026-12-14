import { spawn, execFile, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findFreePort, waitForCdpTargets } from '../src/cdp/launcher.js';
import { PushmeLiveServer } from '../src/live/live-server.js';
import { SessionManager } from '../src/session/session-manager.js';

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

const ROUTES: Record<string, string> = {
  '/tier1-flutter': `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8" /><title>Tier 1A Flutter</title></head>
<body style="margin:0;padding:20px;font-family:sans-serif;">
  <div id="flutter-result">pending</div>
  <flt-glass-pane id="glass" style="display:block;width:300px;height:140px;border:1px solid #ccc;"></flt-glass-pane>
  <script>
    const glass = document.getElementById('glass');
    const root = glass.attachShadow({ mode: 'open' });
    const placeholder = document.createElement('flt-semantics-placeholder');
    placeholder.setAttribute('role', 'button');
    placeholder.setAttribute('aria-label', 'Enable accessibility');
    placeholder.style.cssText = 'position:fixed;left:20px;top:20px;width:40px;height:24px;display:block;';
    placeholder.addEventListener('click', () => {
      placeholder.remove();
      const sem = document.createElement('flt-semantics');
      sem.setAttribute('role', 'button');
      sem.setAttribute('aria-label', 'Flutter Submit');
      sem.setAttribute('tabindex', '0');
      sem.textContent = 'Flutter Submit';
      sem.style.cssText = 'display:inline-block;padding:8px 14px;background:#2563eb;color:#fff;cursor:pointer;';
      sem.addEventListener('click', () => {
        document.getElementById('flutter-result').textContent = 'submitted';
      });
      root.appendChild(sem);
    });
    root.appendChild(placeholder);
  </script>
</body>
</html>`,

  '/tier1-fallback': `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8" /><title>Tier 1B Fallback</title></head>
<body style="margin:0;padding:20px;font-family:sans-serif;">
  <div id="fb-status">Idle</div>
  <canvas id="audio-cv" width="320" height="100" style="width:320px;height:100px;border:1px solid #94a3b8;">
    <button id="fb-play" onclick="document.getElementById('fb-status').textContent='Playing'">Play Audio</button>
  </canvas>
</body>
</html>`,

  '/tier2-frameworks': `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>Tier 2 Frameworks</title>
  <style>
    body { margin: 0; padding: 16px; font-family: sans-serif; }
    .grid { display: grid; grid-template-columns: repeat(3, 220px); gap: 12px; }
    canvas { width: 200px; height: 120px; border: 1px solid #cbd5e1; display: block; }
  </style>
</head>
<body>
  <div id="fw-log">none</div>
  <div class="grid">
    <canvas id="ec-cv" width="200" height="120" aria-label="ECharts Canvas"></canvas>
    <canvas id="cj-cv" width="200" height="120" aria-label="ChartJS Canvas"></canvas>
    <canvas id="kv-cv" width="200" height="120" aria-label="Konva Canvas"></canvas>
    <canvas id="fb-cv" width="200" height="120" aria-label="Fabric Canvas"></canvas>
    <canvas id="px-cv" width="200" height="120" aria-label="Pixi Canvas"></canvas>
    <canvas id="th-cv" width="200" height="120" aria-label="Three Canvas"></canvas>
  </div>
  <script>
    window.__ecActions = [];
    const ecCv = document.getElementById('ec-cv');
    const ecInst = {
      getZr() {
        return {
          storage: {
            getDisplayList() {
              return [{
                invisible: false,
                cursor: 'pointer',
                seriesIndex: 0,
                dataIndex: 0,
                style: { text: 'Q1 Revenue' },
                getBoundingRect: () => ({ x: 20, y: 20, width: 90, height: 30 }),
              }];
            },
          },
        };
      },
      getOption: () => ({ series: [{ name: 'Sales', data: [120] }] }),
      dispatchAction(act) {
        window.__ecActions.push(act);
      },
    };
    window.echarts = { getInstanceByDom: (el) => (el === ecCv ? ecInst : null) };
    ecCv.addEventListener('click', () => { document.getElementById('fw-log').textContent = 'echarts-clicked'; });

    const cjCv = document.getElementById('cj-cv');
    const cjInst = {
      data: { labels: ['Jan'], datasets: [{ label: 'Users', data: [42] }] },
      getDatasetMeta: () => ({ data: [{ x: 45, y: 45, width: 28, height: 42 }] }),
    };
    window.Chart = { getChart: (el) => (el === cjCv ? cjInst : null) };

    const kvCv = document.getElementById('kv-cv');
    window.Konva = {
      stages: [{
        container: () => kvCv,
        find: () => [{
          getClassName: () => 'Rect',
          name: () => 'Konva Card',
          getClientRect: () => ({ x: 18, y: 18, width: 70, height: 32 }),
        }],
      }],
    };

    const fbCv = document.getElementById('fb-cv');
    fbCv.__fabric = {
      getObjects: () => [{
        visible: true,
        type: 'i-text',
        text: 'Fabric Tag',
        selectable: true,
        getBoundingRect: () => ({ left: 16, top: 20, width: 88, height: 28 }),
      }],
    };

    const pxCv = document.getElementById('px-cv');
    pxCv.__pixiApp = {
      stage: {
        children: [{
          visible: true,
          text: 'Pixi Button',
          getBounds: () => ({ x: 16, y: 22, width: 82, height: 28 }),
        }],
      },
    };

    const thCv = document.getElementById('th-cv');
    thCv.__three = {
      camera: {},
      scene: {
        traverse(fn) {
          fn({
            visible: true,
            name: 'Three Mesh',
            position: { clone: () => ({ project: () => ({ x: 0, y: 0, z: 0 }) }) },
          });
        },
      },
    };
  </script>
</body>
</html>`,

  '/tier3-canvas2d': `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>Tier 3 Canvas2D Stream</title>
  <style>body { margin: 0; padding: 20px; font-family: sans-serif; }</style>
</head>
<body>
  <canvas id="c2d" width="800" height="400" style="width:400px;height:200px;display:block;border:1px solid #94a3b8;" aria-label="Deployment Canvas"></canvas>
  <div id="c2d-clicks">0</div>
  <script>
    window.__zeroCheck = { toDataURL: 0, getImageData: 0 };
    const origToDataURL = HTMLCanvasElement.prototype.toDataURL;
    HTMLCanvasElement.prototype.toDataURL = function(...args) {
      window.__zeroCheck.toDataURL += 1;
      return origToDataURL.apply(this, args);
    };
    const origGetImageData = CanvasRenderingContext2D.prototype.getImageData;
    CanvasRenderingContext2D.prototype.getImageData = function(...args) {
      window.__zeroCheck.getImageData += 1;
      return origGetImageData.apply(this, args);
    };

    const cv = document.getElementById('c2d');
    const ctx = cv.getContext('2d');
    let deployed = false;

    function draw() {
      ctx.clearRect(0, 0, cv.width, cv.height);
      ctx.save();
      ctx.scale(2, 2);
      ctx.translate(40, 30);
      ctx.fillStyle = deployed ? '#16a34a' : '#2563eb';
      ctx.beginPath();
      ctx.roundRect(0, 0, 150, 44, 8);
      ctx.fill();
      ctx.fillStyle = '#ffffff';
      ctx.font = '16px sans-serif';
      ctx.fillText(deployed ? 'Deployed OK' : 'Deploy Now', 22, 28);
      ctx.restore();
    }

    draw();
    cv.addEventListener('click', (e) => {
      const r = cv.getBoundingClientRect();
      const x = e.clientX - r.left;
      const y = e.clientY - r.top;
      if (x >= 40 && x <= 190 && y >= 30 && y <= 74) {
        deployed = true;
        document.getElementById('c2d-clicks').textContent = String(Number(document.getElementById('c2d-clicks').textContent) + 1);
        draw();
      }
    });
  </script>
</body>
</html>`,

  '/tier4-adapter': `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8" /><title>Tier 4A Custom Adapter</title></head>
<body style="margin:0;padding:20px;font-family:sans-serif;">
  <canvas id="custom-cv" width="320" height="120" style="width:320px;height:120px;display:block;border:1px solid #ccc;" aria-label="Custom Canvas"></canvas>
  <canvas id="global-cv" width="320" height="120" style="width:320px;height:120px;display:block;margin-top:8px;border:1px solid #ccc;" aria-label="Global Adapter Canvas"></canvas>
  <div id="custom-state">waiting</div>
  <script>
    const cv = document.getElementById('custom-cv');
    cv.__pushmeCanvasAdapter = (el, rect) => [{
      role: 'canvas-button',
      name: 'Approve PR',
      bbox: { x: Math.round(rect.left + 20), y: Math.round(rect.top + 20), width: 110, height: 34 },
      interactive: true,
    }];
    window.__PUSHME_CANVAS_ADAPTER__ = (el, rect) => {
      if (el.id !== 'global-cv') return [];
      return [{
        role: 'canvas-button',
        name: 'Global Deploy',
        bbox: { x: Math.round(rect.left + 20), y: Math.round(rect.top + 20), width: 120, height: 34 },
        interactive: true,
      }];
    };
    cv.addEventListener('click', (e) => {
      const r = cv.getBoundingClientRect();
      if (e.clientX - r.left >= 20 && e.clientX - r.left <= 130 && e.clientY - r.top >= 20 && e.clientY - r.top <= 54) {
        document.getElementById('custom-state').textContent = 'approved';
      }
    });
  </script>
</body>
</html>`,

  '/tier4-hotspot': `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8" /><title>Tier 4B Hotspot Probe</title></head>
<body style="margin:0;padding:0;font-family:sans-serif;">
  <canvas id="opaque-cv" width="300" height="200" style="width:300px;height:200px;display:block;background:#f8fafc;border:1px solid #cbd5e1;" aria-label="Opaque Canvas"></canvas>
  <div id="tip" role="tooltip" style="display:none;position:fixed;left:10px;top:210px;padding:4px 8px;background:#111;color:#fff;"></div>
  <div id="opaque-clicked">no</div>
  <script>
    const cv = document.getElementById('opaque-cv');
    const tip = document.getElementById('tip');
    function inBox(e) {
      const r = cv.getBoundingClientRect();
      const x = e.clientX - r.left;
      const y = e.clientY - r.top;
      return x >= 50 && x <= 190 && y >= 40 && y <= 140;
    }
    cv.addEventListener('mousemove', (e) => {
      if (inBox(e)) {
        cv.style.cursor = 'pointer';
        tip.textContent = 'Hotspot Beta';
        tip.style.display = 'block';
      } else {
        cv.style.cursor = 'default';
        tip.textContent = '';
        tip.style.display = 'none';
      }
    });
    cv.addEventListener('click', (e) => {
      if (inBox(e)) {
        document.getElementById('opaque-clicked').textContent = 'yes';
      }
    });
  </script>
</body>
</html>`,
};

describe('Zero-Screenshot <canvas> Architecture (Tiers 1-4 + Phase 3 Live Viewer)', () => {
  let edgePath: string | null = null;
  let edgeProc: ChildProcess | null = null;
  let tempProfileDir: string | null = null;
  let httpServer: http.Server | null = null;
  let baseUrl = '';
  let session: SessionManager | null = null;

  beforeAll(async () => {
    edgePath = await findEdgeBinary();
    if (!edgePath) return;

    httpServer = http.createServer((req, res) => {
      const pathname = (req.url || '/').split('?')[0];
      const html = ROUTES[pathname] ?? ROUTES['/tier3-canvas2d'];
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    });

    await new Promise<void>((resolve) => {
      httpServer!.listen(0, '127.0.0.1', () => {
        const addr = httpServer!.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        baseUrl = `http://127.0.0.1:${port}`;
        resolve();
      });
    });

    const cdpPort = await findFreePort();
    tempProfileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pushme-canvas-edge-'));
    edgeProc = spawn(
      edgePath,
      [
        '--headless=new',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        '--window-size=1280,800',
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${tempProfileDir}`,
        `${baseUrl}/tier3-canvas2d`,
      ],
      { stdio: 'ignore', detached: false }
    );

    await waitForCdpTargets(cdpPort, { timeoutMs: 15_000, urlIncludes: '127.0.0.1' });
    session = new SessionManager();
    await session.connect({ port: cdpPort, urlIncludes: '127.0.0.1' });
  }, 30_000);

  afterAll(async () => {
    if (session) {
      await session.close(false).catch(() => {});
    }
    if (edgeProc?.pid) {
      await new Promise<void>((resolve) => {
        execFile('taskkill', ['/pid', String(edgeProc!.pid), '/t', '/f'], () => resolve());
      });
    }
    if (httpServer) {
      await new Promise<void>((resolve) => httpServer!.close(() => resolve()));
    }
    if (tempProfileDir) {
      await fs.rm(tempProfileDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('Tier 1A: auto-activates Flutter semantics placeholder and interacts with exposed semantic button', async (ctx) => {
    if (!session) return ctx.skip();

    await session.act({ action: 'navigate', url: `${baseUrl}/tier1-flutter` });
    const snap = await session.captureSnapshot({ includeLayoutAudit: false });

    expect(snap.raw.stats.flutterSemanticsActivated).toBe(true);
    const submitEl = snap.raw.elements.find((e) => e.name === 'Flutter Submit');
    expect(submitEl).toBeTruthy();

    const actRes = await session.act({ action: 'click', ref: submitEl!.ref });
    expect(actRes.ok).toBe(true);
    expect(await session.fastCheckText('submitted')).toBe(true);
  }, 20_000);

  it('Tier 1B: extracts and clicks HTML5 <canvas> fallback DOM subtree controls', async (ctx) => {
    if (!session) return ctx.skip();

    await session.act({ action: 'navigate', url: `${baseUrl}/tier1-fallback` });
    const snap = await session.captureSnapshot({ includeLayoutAudit: false });

    const playBtn = snap.raw.elements.find((e) => e.name === 'Play Audio');
    expect(playBtn).toBeTruthy();

    const actRes = await session.act({ action: 'click', ref: playBtn!.ref });
    expect(actRes.ok).toBe(true);
    expect(await session.fastCheckText('Playing')).toBe(true);
  }, 20_000);

  it('Tier 2: extracts ECharts, Chart.js, Konva, Fabric.js, PixiJS, and Three.js nodes & dispatches ECharts actions', async (ctx) => {
    if (!session) return ctx.skip();

    await session.act({ action: 'navigate', url: `${baseUrl}/tier2-frameworks` });
    const snap = await session.captureSnapshot({ includeLayoutAudit: false });
    const nodes = snap.raw.canvasNodes ?? [];

    const sources = new Set(nodes.map((n) => n.source));
    expect(sources.has('echarts')).toBe(true);
    expect(sources.has('chartjs')).toBe(true);
    expect(sources.has('konva')).toBe(true);
    expect(sources.has('fabric')).toBe(true);
    expect(sources.has('pixi')).toBe(true);
    expect(sources.has('three')).toBe(true);

    expect(snap.formatted).toContain('canvas_nodes (');
    expect(snap.formatted).toContain('Q1 Revenue');

    const ecNode = nodes.find((n) => n.source === 'echarts' && n.name === 'Q1 Revenue');
    expect(ecNode).toBeTruthy();

    const hoverRes = await session.act({ action: 'hover', ref: ecNode!.ref });
    expect(hoverRes.ok).toBe(true);

    const clickRes = await session.act({ action: 'click', ref: ecNode!.ref });
    expect(clickRes.ok).toBe(true);

    expect(await session.fastCheckText('echarts-clicked')).toBe(true);
    const ecActions = await session.evalProbePublic<Array<{ type: string }>>('window.__ecActions', false);
    expect(ecActions.some((a) => a.type === 'highlight')).toBe(true);
    expect(ecActions.some((a) => a.type === 'showTip')).toBe(true);
  }, 20_000);

  it('Tier 3: intercepts CanvasRenderingContext2D stream with DPR/CTM scaling, clustering, zero screenshots, and @cN click diff', async (ctx) => {
    if (!session) return ctx.skip();

    await session.act({ action: 'navigate', url: `${baseUrl}/tier3-canvas2d` });
    const snap = await session.captureSnapshot({ includeLayoutAudit: false });
    const c2dNodes = (snap.raw.canvasNodes ?? []).filter((n) => n.source === 'canvas2d-stream');

    const deployBtn = c2dNodes.find((n) => n.name === 'Deploy Now');
    expect(deployBtn).toBeTruthy();
    expect(deployBtn!.role).toBe('canvas-button');
    // Verify DPR/CSS scaling (physical canvas 800x400 -> CSS 400x200 with ctx.scale(2,2) + translate(40,30))
    expect(deployBtn!.bbox.x).toBeGreaterThanOrEqual(50);
    expect(deployBtn!.bbox.x).toBeLessThanOrEqual(75);
    expect(deployBtn!.bbox.width).toBeGreaterThanOrEqual(130);
    expect(deployBtn!.bbox.width).toBeLessThanOrEqual(165);

    expect(await session.fastCheckText('Deploy Now')).toBe(true);
    const queryRes = await session.queryElements({ text: 'Deploy Now' });
    expect(queryRes.total).toBeGreaterThanOrEqual(1);
    expect(queryRes.matches.some((m) => m.ref === deployBtn!.ref)).toBe(true);

    const clickRes = await session.act({ action: 'click', ref: deployBtn!.ref });
    expect(clickRes.ok).toBe(true);
    expect(clickRes.diff.hasChanges).toBe(true);
    expect(clickRes.diffText).toContain('Deployed OK');
    const afterCanvasNames = (clickRes.snapshot?.canvasNodes ?? []).map((n) => n.name);
    expect(afterCanvasNames).toContain('Deployed OK');
    expect(afterCanvasNames).not.toContain('Deploy Now');
    expect(await session.fastCheckText('Deployed OK')).toBe(true);
    expect(await session.fastCheckText('Deploy Now')).toBe(false);

    // Zero-screenshot verification: neither toDataURL nor getImageData was ever invoked
    const zeroCheck = await session.evalProbePublic<{ toDataURL: number; getImageData: number }>('window.__zeroCheck', false);
    expect(zeroCheck).toEqual({ toDataURL: 0, getImageData: 0 });
  }, 20_000);

  it('Tier 4A: extracts and clicks window/element custom adapter nodes', async (ctx) => {
    if (!session) return ctx.skip();

    await session.act({ action: 'navigate', url: `${baseUrl}/tier4-adapter` });
    const snap = await session.captureSnapshot({ includeLayoutAudit: false });
    const adapterNode = (snap.raw.canvasNodes ?? []).find(
      (n) => n.source === 'custom-adapter' && n.name === 'Approve PR'
    );
    expect(adapterNode).toBeTruthy();
    const globalAdapterNode = (snap.raw.canvasNodes ?? []).find(
      (n) => n.source === 'custom-adapter' && n.name === 'Global Deploy'
    );
    expect(globalAdapterNode).toBeTruthy();

    const actRes = await session.act({ action: 'click', ref: adapterNode!.ref });
    expect(actRes.ok).toBe(true);
    expect(await session.fastCheckText('approved')).toBe(true);
  }, 20_000);

  it('Tier 4B: discovers opaque canvas interactive hotspots via sparse mouseMove probe and clicks them', async (ctx) => {
    if (!session) return ctx.skip();

    await session.act({ action: 'navigate', url: `${baseUrl}/tier4-hotspot` });
    const probed = await session.probeCanvasHotspots({ canvasIndex: 0, gridCols: 5, gridRows: 4 });
    expect(probed.length).toBeGreaterThanOrEqual(1);
    const hotspot = probed.find((n) => n.source === 'cursor-probe' && n.name === 'Hotspot Beta');
    expect(hotspot).toBeTruthy();

    const clickRes = await session.act({ action: 'click', ref: hotspot!.ref });
    expect(clickRes.ok).toBe(true);
    expect(await session.fastCheckText('yes')).toBe(true);
  }, 20_000);

  it('Phase 3 Live Viewer: renders canvasRegions and @cN semantic nodes on wireframe stage without console errors', async (ctx) => {
    if (!session || !edgePath) return ctx.skip();

    const liveServer = new PushmeLiveServer({ port: 0, agentId: 'canvas-agent', agentLabel: 'Canvas Agent' });
    const { detach } = liveServer.attachSession(session);
    const viewerCdpPort = await findFreePort();
    const viewerProfile = await fs.mkdtemp(path.join(os.tmpdir(), 'pushme-canvas-viewer-'));
    let viewerProc: ChildProcess | null = null;
    const viewerSession = new SessionManager();

    try {
      const started = await liveServer.start();
      await session.act({ action: 'navigate', url: `${baseUrl}/tier3-canvas2d` });
      await session.captureSnapshot({ includeLayoutAudit: false });

      viewerProc = spawn(
        edgePath,
        [
          '--headless=new',
          '--disable-gpu',
          '--no-first-run',
          '--no-default-browser-check',
          '--window-size=1280,800',
          `--remote-debugging-port=${viewerCdpPort}`,
          `--user-data-dir=${viewerProfile}`,
          started.url,
        ],
        { stdio: 'ignore', detached: false }
      );
      await waitForCdpTargets(viewerCdpPort, { timeoutMs: 15_000, urlIncludes: '127.0.0.1' });
      await viewerSession.connect({ port: viewerCdpPort, urlIncludes: '127.0.0.1' });

      const waitCanvasEl = await viewerSession.waitFor({
        type: 'element_visible',
        locator: { css: '.wf-el.canvas-node[data-ref="@c1"]' },
        timeoutMs: 6000,
      });
      expect(waitCanvasEl.satisfied).toBe(true);

      const regions = await viewerSession.queryElements({ css: '.wf-canvas-region' });
      expect(regions.total).toBeGreaterThanOrEqual(1);

      const diag = await viewerSession.getDiagnostics({ includeLogs: false });
      const jsErrors = diag.consoleLogs.filter((l) => l.level === 'error' || l.level === 'exception');
      expect(jsErrors).toEqual([]);
    } finally {
      detach();
      await viewerSession.close(false).catch(() => {});
      if (viewerProc?.pid) {
        await new Promise<void>((resolve) => {
          execFile('taskkill', ['/pid', String(viewerProc!.pid), '/t', '/f'], () => resolve());
        });
      }
      await liveServer.close().catch(() => {});
      await fs.rm(viewerProfile, { recursive: true, force: true }).catch(() => {});
    }
  }, 30_000);
});
