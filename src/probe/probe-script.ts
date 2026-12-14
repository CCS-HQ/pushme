/**
 * Self-contained browser probe injected into WebView2 (CDP) or cross-platform Tauri Bridge.
 * Zero external dependencies — extracts compact semantic UI trees in O(N),
 * runs adaptive event-driven waits, deep CSS/WCAG UI/UX audits,
 * Tauri v1/v2 IPC traces & mocks, and editor/scroll helpers.
 */
export const PROBE_VERSION = '0.6.0';

export const PROBE_SCRIPT = `(() => {
  if (window.__PUSHME__ && window.__PUSHME__.version === ${JSON.stringify(PROBE_VERSION)}) {
    window.__PUSHME__.ensureIpcHook();
    return;
  }

  const MAX_IPC_TRACES = 150;
  const ipcTraces = [];
  const ipcMocks = [];
  const ipcListeners = new Set();
  let pendingIpcCount = 0;
  let ipcSeq = 1;
  let refMap = new Map();
  let elToRef = new WeakMap();
  let lastSnapshotElements = [];
  let lastScrollableEls = [];
  let canvasNodeMap = new Map();
  let lastCanvasNodes = [];
  const probedCanvasHotspots = new WeakMap();
  const canvasGraphs = new WeakMap();
  const MAX_CANVAS_PRIMITIVES = 300;

  function installCanvas2dInterceptor() {
    if (typeof CanvasRenderingContext2D !== 'function') return;
    const proto = CanvasRenderingContext2D.prototype;
    if (!proto || proto.__pushmeCanvasHooked) return;

    function ensureGraph(ctx) {
      const cv = ctx && ctx.canvas;
      if (!cv) return null;
      let g = canvasGraphs.get(cv);
      if (!g) {
        g = { committed: [], pending: [] };
        canvasGraphs.set(cv, g);
      }
      return g;
    }

    function mapPt(m, x, y) {
      return { x: m.a * x + m.c * y + m.e, y: m.b * x + m.d * y + m.f };
    }

    function mapBox(ctx, x, y, w, h) {
      let m;
      try {
        m = typeof ctx.getTransform === 'function' ? ctx.getTransform() : { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
      } catch {
        m = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
      }
      const p1 = mapPt(m, x, y);
      const p2 = mapPt(m, x + w, y);
      const p3 = mapPt(m, x, y + h);
      const p4 = mapPt(m, x + w, y + h);
      const minX = Math.min(p1.x, p2.x, p3.x, p4.x);
      const maxX = Math.max(p1.x, p2.x, p3.x, p4.x);
      const minY = Math.min(p1.y, p2.y, p3.y, p4.y);
      const maxY = Math.max(p1.y, p2.y, p3.y, p4.y);
      return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
    }

    function recordTextCall(ctx, text, x, y) {
      const g = ensureGraph(ctx);
      if (!g || g.pending.length >= MAX_CANVAS_PRIMITIVES) return;
      const str = String(text ?? '').replace(/\\s+/g, ' ').trim();
      if (!str) return;
      let bw = str.length * 8;
      let ascent = 12;
      let descent = 4;
      try {
        const metrics = ctx.measureText(str);
        if (metrics && typeof metrics.width === 'number' && metrics.width > 0) bw = metrics.width;
        if (metrics && typeof metrics.actualBoundingBoxAscent === 'number' && metrics.actualBoundingBoxAscent > 0) {
          ascent = metrics.actualBoundingBoxAscent;
        }
        if (metrics && typeof metrics.actualBoundingBoxDescent === 'number' && metrics.actualBoundingBoxDescent >= 0) {
          descent = metrics.actualBoundingBoxDescent;
        }
      } catch {}
      const bh = Math.max(10, ascent + descent);
      let tx = Number(x) || 0;
      let ty = (Number(y) || 0) - ascent;
      const align = ctx.textAlign;
      if (align === 'center') tx -= bw / 2;
      else if (align === 'right' || align === 'end') tx -= bw;
      const base = ctx.textBaseline;
      if (base === 'top' || base === 'hanging') ty = Number(y) || 0;
      else if (base === 'middle') ty = (Number(y) || 0) - bh / 2;
      else if (base === 'bottom' || base === 'ideographic') ty = (Number(y) || 0) - bh;

      const box = mapBox(ctx, tx, ty, bw, bh);
      if (box.width >= 2 && box.height >= 2) {
        g.pending.push({
          kind: 'text',
          text: str.length > 120 ? str.slice(0, 119) + '…' : str,
          box,
          color: typeof ctx.fillStyle === 'string' ? ctx.fillStyle : '',
        });
      }
    }

    function recordShapeCall(ctx, kind, x, y, w, h) {
      const g = ensureGraph(ctx);
      if (!g || g.pending.length >= MAX_CANVAS_PRIMITIVES) return;
      const box = mapBox(ctx, Number(x) || 0, Number(y) || 0, Number(w) || 0, Number(h) || 0);
      if (box.width >= 8 && box.height >= 8) {
        g.pending.push({
          kind,
          box,
          color: typeof ctx.fillStyle === 'string' ? ctx.fillStyle : '',
        });
      }
    }

    const origClearRect = proto.clearRect;
    const origFillText = proto.fillText;
    const origStrokeText = proto.strokeText;
    const origFillRect = proto.fillRect;
    const origStrokeRect = proto.strokeRect;
    const origRoundRect = proto.roundRect;
    const origArc = proto.arc;

    proto.clearRect = function (x, y, w, h) {
      try {
        const g = ensureGraph(this);
        if (g && this.canvas) {
          const box = mapBox(this, Number(x) || 0, Number(y) || 0, Number(w) || 0, Number(h) || 0);
          const totalArea = Math.max(1, this.canvas.width * this.canvas.height);
          if (box.width * box.height >= totalArea * 0.65) {
            if (g.pending.length > 0) g.committed = g.pending;
            g.pending = [];
          }
        }
      } catch {}
      return origClearRect.apply(this, arguments);
    };

    proto.fillText = function (text, x, y) {
      try { recordTextCall(this, text, x, y); } catch {}
      return origFillText.apply(this, arguments);
    };

    proto.strokeText = function (text, x, y) {
      try { recordTextCall(this, text, x, y); } catch {}
      return origStrokeText.apply(this, arguments);
    };

    proto.fillRect = function (x, y, w, h) {
      try { recordShapeCall(this, 'rect', x, y, w, h); } catch {}
      return origFillRect.apply(this, arguments);
    };

    proto.strokeRect = function (x, y, w, h) {
      try { recordShapeCall(this, 'rect', x, y, w, h); } catch {}
      return origStrokeRect.apply(this, arguments);
    };

    if (typeof origRoundRect === 'function') {
      proto.roundRect = function (x, y, w, h) {
        try { recordShapeCall(this, 'rect', x, y, w, h); } catch {}
        return origRoundRect.apply(this, arguments);
      };
    }

    if (typeof origArc === 'function') {
      proto.arc = function (x, y, r) {
        try {
          const rad = Math.abs(Number(r) || 0);
          if (rad >= 6) {
            recordShapeCall(this, 'circle', (Number(x) || 0) - rad, (Number(y) || 0) - rad, rad * 2, rad * 2);
          }
        } catch {}
        return origArc.apply(this, arguments);
      };
    }

    proto.__pushmeCanvasHooked = true;
  }
  installCanvas2dInterceptor();

  // Performance / Core Web Vitals observers
  const perfMetricsState = {
    lcpMs: undefined,
    cls: 0,
    inpMs: 0,
    longTaskCount: 0,
    maxLongTaskMs: 0,
    totalBlockingTimeMs: 0,
    observersInstalled: false,
  };

  function installPerfObservers() {
    if (perfMetricsState.observersInstalled || typeof PerformanceObserver !== 'function') return;
    perfMetricsState.observersInstalled = true;
    const supported = Array.isArray(PerformanceObserver.supportedEntryTypes)
      ? PerformanceObserver.supportedEntryTypes
      : [];
    try {
      if (supported.includes('largest-contentful-paint')) {
        new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            const val = Math.round(entry.startTime);
            if (perfMetricsState.lcpMs === undefined || val > perfMetricsState.lcpMs) {
              perfMetricsState.lcpMs = val;
            }
          }
        }).observe({ type: 'largest-contentful-paint', buffered: true });
      }
    } catch {}
    try {
      if (supported.includes('layout-shift')) {
        new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            if (!entry.hadRecentInput && typeof entry.value === 'number') {
              perfMetricsState.cls = Math.round((perfMetricsState.cls + entry.value) * 10000) / 10000;
            }
          }
        }).observe({ type: 'layout-shift', buffered: true });
      }
    } catch {}
    try {
      if (supported.includes('event')) {
        new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            if (typeof entry.duration === 'number' && entry.duration > perfMetricsState.inpMs) {
              perfMetricsState.inpMs = Math.round(entry.duration);
            }
          }
        }).observe({ type: 'event', buffered: true, durationThreshold: 16 });
      }
    } catch {}
    try {
      if (supported.includes('longtask')) {
        new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            const dur = Math.round(entry.duration || 0);
            perfMetricsState.longTaskCount++;
            if (dur > perfMetricsState.maxLongTaskMs) perfMetricsState.maxLongTaskMs = dur;
            if (dur > 50) perfMetricsState.totalBlockingTimeMs += (dur - 50);
          }
        }).observe({ type: 'longtask', buffered: true });
      }
    } catch {}
  }
  installPerfObservers();

  function getPerformanceSnapshot() {
    installPerfObservers();
    let lcpMs = perfMetricsState.lcpMs;
    try {
      if (lcpMs === undefined && typeof performance !== 'undefined' && performance.getEntriesByType) {
        const nav = performance.getEntriesByType('navigation')[0];
        if (nav && nav.domContentLoadedEventEnd > 0) {
          lcpMs = Math.round(nav.domContentLoadedEventEnd);
        }
      }
    } catch {}
    let jsHeapUsedMb;
    try {
      if (performance && performance.memory && typeof performance.memory.usedJSHeapSize === 'number') {
        jsHeapUsedMb = Math.round((performance.memory.usedJSHeapSize / (1024 * 1024)) * 100) / 100;
      }
    } catch {}
    return {
      lcpMs,
      cls: perfMetricsState.cls,
      inpMs: perfMetricsState.inpMs > 0 ? perfMetricsState.inpMs : undefined,
      longTaskCount: perfMetricsState.longTaskCount,
      maxLongTaskMs: perfMetricsState.maxLongTaskMs,
      totalBlockingTimeMs: perfMetricsState.totalBlockingTimeMs,
      ...(jsHeapUsedMb !== undefined ? { jsHeapUsedMb } : {}),
      domNodes: document.getElementsByTagName('*').length,
    };
  }

  function resetPerformanceMetrics() {
    perfMetricsState.lcpMs = undefined;
    perfMetricsState.cls = 0;
    perfMetricsState.inpMs = 0;
    perfMetricsState.longTaskCount = 0;
    perfMetricsState.maxLongTaskMs = 0;
    perfMetricsState.totalBlockingTimeMs = 0;
  }

  function notifyIpcListeners() {
    for (const fn of ipcListeners) {
      try { fn(); } catch {}
    }
  }

  function truncateStr(str, max = 140) {
    if (str == null) return '';
    const clean = String(str).replace(/\\s+/g, ' ').trim();
    if (clean.length <= max) return clean;
    return clean.slice(0, max - 1) + '…';
  }

  function safePreview(obj, max = 160) {
    if (obj === undefined) return undefined;
    try {
      const s = JSON.stringify(obj);
      return s.length > max ? s.slice(0, max - 1) + '…' : s;
    } catch {
      return '[unserializable]';
    }
  }

  // Zero-reflow fast text extractor (avoids el.innerText layout flushes)
  const SKIP_TEXT_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG', 'TEMPLATE']);
  function fastText(el, max = 120) {
    if (!el) return '';
    if (el.childElementCount === 0) {
      return truncateStr(el.textContent || '', max);
    }
    const limit = max * 2 + 16;
    const chunks = [];
    let total = 0;
    function collect(node) {
      if (total >= limit) return;
      for (let c = node.firstChild; c; c = c.nextSibling) {
        if (c.nodeType === 3) {
          const v = c.nodeValue;
          if (v) {
            chunks.push(v);
            total += v.length;
            if (total >= limit) return;
          }
        } else if (c.nodeType === 1) {
          if (SKIP_TEXT_TAGS.has(c.tagName)) continue;
          if (c.hidden || c.getAttribute('aria-hidden') === 'true') continue;
          collect(c);
        }
      }
    }
    collect(el);
    return truncateStr(chunks.join(' '), max);
  }

  function globMatch(pattern, text) {
    if (!pattern || text == null) return false;
    if (pattern === text) return true;
    if (!pattern.includes('*')) return false;
    const escaped = pattern.replace(/[.+?^{}()|[\\]\\\\$]/g, '\\\\$&').replace(/\\*/g, '.*');
    try {
      return new RegExp('^' + escaped + '$').test(text);
    } catch {
      return false;
    }
  }

  function matchMockRule(cmd, parsedArgs, ctx) {
    const transport = (ctx && ctx.transport) || 'tauri';
    const method = ctx && ctx.method ? String(ctx.method).toUpperCase() : '';
    const pathname = (ctx && ctx.pathname) || '';
    const url = (ctx && ctx.url) || '';

    for (let i = 0; i < ipcMocks.length; i++) {
      const m = ipcMocks[i];
      if (m.transport && m.transport !== 'auto') {
        if (m.transport === 'fetch') {
          if (transport !== 'fetch' && transport !== 'xhr') continue;
        } else if (m.transport !== transport) {
          continue;
        }
      }
      if (m.method && method && String(m.method).toUpperCase() !== method) {
        continue;
      }

      let cmdMatched = m.command === cmd;
      if (!cmdMatched && (transport === 'fetch' || transport === 'xhr')) {
        const spaceIdx = m.command.indexOf(' ');
        if (spaceIdx > 0) {
          const ruleMethod = m.command.slice(0, spaceIdx).trim().toUpperCase();
          const rulePath = m.command.slice(spaceIdx + 1).trim();
          if (ruleMethod === method && (globMatch(rulePath, pathname) || globMatch(rulePath, url))) {
            cmdMatched = true;
          }
        } else if (globMatch(m.command, pathname) || globMatch(m.command, url) || globMatch(m.command, cmd)) {
          cmdMatched = true;
        }
      }
      if (!cmdMatched) continue;

      if (m.matchArgs && typeof m.matchArgs === 'object') {
        if (!parsedArgs || typeof parsedArgs !== 'object') continue;
        let ok = true;
        for (const k of Object.keys(m.matchArgs)) {
          if (parsedArgs[k] !== m.matchArgs[k]) {
            ok = false;
            break;
          }
        }
        if (!ok) continue;
      }
      if (typeof m.failureRate === 'number' && m.failureRate >= 0 && m.failureRate < 1) {
        if (Math.random() > m.failureRate) continue;
      }
      if (m.once) ipcMocks.splice(i, 1);
      return m;
    }
    return null;
  }

  function buildSyntheticLargeList(size) {
    const count = Math.max(1, Math.min(5000, Number(size) || 500));
    const arr = new Array(count);
    for (let i = 0; i < count; i++) {
      arr[i] = {
        id: i + 1,
        name: 'Chaos Item #' + (i + 1),
        title: 'Chaos Item #' + (i + 1),
        status: i % 2 === 0 ? 'active' : 'pending',
        value: i * 10,
        createdAt: '2026-01-01T00:00:00Z',
      };
    }
    return arr;
  }

  function resolveFaultBehavior(mock) {
    const fault = mock.fault;
    if (!fault) {
      return { mode: 'mock', delayMs: mock.delayMs || 0 };
    }
    if (fault === 'offline') {
      return {
        mode: 'reject',
        delayMs: mock.delayMs || 0,
        errorText: mock.error || 'Simulated offline fault',
        errName: 'TypeError',
      };
    }
    if (fault === 'timeout') {
      return {
        mode: 'reject',
        delayMs: mock.timeoutMs || mock.delayMs || 8000,
        errorText: mock.error || 'Simulated timeout fault',
        errName: 'AbortError',
      };
    }
    if (fault === 'slow_3g') {
      const hasPayload = mock.response !== undefined || mock.error !== undefined || mock.statusCode !== undefined;
      return {
        mode: hasPayload ? 'mock' : 'delay_passthrough',
        delayMs: mock.delayMs && mock.delayMs > 0 ? mock.delayMs : 1600,
      };
    }
    if (fault === 'http_500') {
      return {
        mode: 'mock',
        delayMs: mock.delayMs || 0,
        statusCode: mock.statusCode || 500,
        errorText: mock.error || 'Simulated HTTP 500 fault',
        response: mock.response !== undefined ? mock.response : { error: mock.error || 'Simulated HTTP 500 fault' },
      };
    }
    if (fault === 'empty_list') {
      return {
        mode: 'mock',
        delayMs: mock.delayMs || 0,
        statusCode: mock.statusCode || 200,
        response: [],
      };
    }
    if (fault === 'large_list') {
      return {
        mode: 'mock',
        delayMs: mock.delayMs || 0,
        statusCode: mock.statusCode || 200,
        response: buildSyntheticLargeList(mock.listSize || 500),
      };
    }
    if (fault === 'malformed_json') {
      return {
        mode: 'mock',
        delayMs: mock.delayMs || 0,
        statusCode: mock.statusCode || 200,
        rawText: '{malformed_json_payload',
      };
    }
    return { mode: 'mock', delayMs: mock.delayMs || 0 };
  }

  function setIpcMocks(rules) {
    ipcMocks.length = 0;
    if (Array.isArray(rules)) {
      for (const r of rules) ipcMocks.push(Object.assign({}, r));
    }
    return ipcMocks.length;
  }

  function addIpcMock(rule) {
    if (!rule || !rule.command) return ipcMocks.length;
    ipcMocks.unshift(Object.assign({}, rule));
    return ipcMocks.length;
  }

  function clearIpcMocks(command) {
    if (!command) {
      ipcMocks.length = 0;
      return 0;
    }
    for (let i = ipcMocks.length - 1; i >= 0; i--) {
      if (ipcMocks[i].command === command) ipcMocks.splice(i, 1);
    }
    return ipcMocks.length;
  }

  function listIpcMocks() {
    return ipcMocks.map((m) => Object.assign({}, m));
  }

  function hookInvokeOnObject(holder, propName, transport = 'tauri') {
    if (!holder || typeof holder[propName] !== 'function') return false;
    if (holder[propName].__pushmeHooked) return true;

    const orig = holder[propName];
    const wrapped = function (...args) {
      const cmd = typeof args[0] === 'string' ? args[0] : String(args[0] ?? 'unknown');
      const id = ipcSeq++;
      const start = performance.now();
      const entry = {
        id,
        cmd,
        transport,
        argsPreview: safePreview(args[1], 140),
        status: 'pending',
        timestamp: Date.now(),
      };
      ipcTraces.push(entry);
      if (ipcTraces.length > MAX_IPC_TRACES) ipcTraces.shift();
      pendingIpcCount++;

      const finishTrace = () => {
        pendingIpcCount = Math.max(0, pendingIpcCount - 1);
        notifyIpcListeners();
      };

      const mock = matchMockRule(cmd, args[1], { transport });
      if (mock) {
        const fb = resolveFaultBehavior(mock);
        if (fb.mode === 'delay_passthrough') {
          return new Promise((resolve, reject) => {
            setTimeout(() => {
              try {
                const res = orig.apply(this, args);
                Promise.resolve(res).then(
                  (val) => {
                    entry.status = 'ok';
                    entry.durationMs = Math.round(performance.now() - start);
                    finishTrace();
                    resolve(val);
                  },
                  (err) => {
                    entry.status = 'error';
                    entry.durationMs = Math.round(performance.now() - start);
                    entry.error = truncateStr(err && err.message ? err.message : String(err), 200);
                    finishTrace();
                    reject(err);
                  }
                );
              } catch (err) {
                entry.status = 'error';
                entry.durationMs = Math.round(performance.now() - start);
                entry.error = truncateStr(err && err.message ? err.message : String(err), 200);
                finishTrace();
                reject(err);
              }
            }, fb.delayMs);
          });
        }
        entry.mocked = true;
        return new Promise((resolve, reject) => {
          const finish = () => {
            entry.durationMs = Math.round(performance.now() - start);
            if (fb.mode === 'reject') {
              entry.status = 'error';
              entry.error = truncateStr(fb.errorText || 'Fault rejected', 200);
              finishTrace();
              reject(new Error(fb.errorText || 'Fault rejected'));
              return;
            }
            const errMsg = fb.errorText || mock.error;
            if (errMsg) {
              entry.status = 'error';
              entry.error = truncateStr(errMsg, 200);
              finishTrace();
              reject(new Error(errMsg));
            } else {
              entry.status = 'ok';
              finishTrace();
              const val = fb.rawText !== undefined
                ? fb.rawText
                : fb.response !== undefined
                ? fb.response
                : mock.response !== undefined
                ? mock.response
                : null;
              resolve(val);
            }
          };
          if (fb.delayMs && fb.delayMs > 0) setTimeout(finish, fb.delayMs);
          else finish();
        });
      }

      try {
        const res = orig.apply(this, args);
        if (res && typeof res.then === 'function') {
          return res.then(
            (val) => {
              entry.status = 'ok';
              entry.durationMs = Math.round(performance.now() - start);
              finishTrace();
              return val;
            },
            (err) => {
              entry.status = 'error';
              entry.durationMs = Math.round(performance.now() - start);
              entry.error = truncateStr(err && err.message ? err.message : String(err), 200);
              finishTrace();
              throw err;
            }
          );
        }
        entry.status = 'ok';
        entry.durationMs = Math.round(performance.now() - start);
        finishTrace();
        return res;
      } catch (err) {
        entry.status = 'error';
        entry.durationMs = Math.round(performance.now() - start);
        entry.error = truncateStr(err && err.message ? err.message : String(err), 200);
        finishTrace();
        throw err;
      }
    };
    wrapped.__pushmeHooked = true;
    try {
      holder[propName] = wrapped;
      if (holder[propName] === wrapped) return true;
    } catch {}
    try {
      Object.defineProperty(holder, propName, {
        value: wrapped,
        writable: true,
        configurable: true,
        enumerable: true,
      });
      return holder[propName] === wrapped;
    } catch {
      return false;
    }
  }

  let tauriInternalsHooked = false;

  function isIgnoredNetworkUrl(urlStr) {
    if (!urlStr) return true;
    const lower = String(urlStr).trim().toLowerCase();
    if (
      lower.startsWith('data:') ||
      lower.startsWith('blob:') ||
      lower.startsWith('chrome-extension:') ||
      lower.startsWith('about:') ||
      lower.startsWith('javascript:')
    ) {
      return true;
    }
    if (
      lower.includes('/__pushme_eval_result') ||
      lower.includes('/@vite/') ||
      lower.includes('/__vite_ping') ||
      lower.includes('/@react-refresh') ||
      lower.includes('hot-update')
    ) {
      return true;
    }
    try {
      const u = new URL(urlStr, window.location.href);
      if (u.pathname === '/favicon.ico') return true;
    } catch {}
    return false;
  }

  function resolveHttpInfo(urlStr, method) {
    const upperMethod = String(method || 'GET').toUpperCase();
    try {
      const u = new URL(urlStr, window.location.href);
      const pathname = u.pathname || '/';
      return { href: u.href, pathname, method: upperMethod, cmd: upperMethod + ' ' + pathname };
    } catch {
      const cleanPath = String(urlStr || '/').split(/[?#]/)[0] || '/';
      return { href: String(urlStr || ''), pathname: cleanPath, method: upperMethod, cmd: upperMethod + ' ' + cleanPath };
    }
  }

  function isSseHeaders(headersLike) {
    if (!headersLike) return false;
    try {
      if (typeof headersLike.get === 'function') {
        const v = headersLike.get('accept') || headersLike.get('Accept') || '';
        return String(v).toLowerCase().includes('text/event-stream');
      }
      if (Array.isArray(headersLike)) {
        return headersLike.some((pair) => Array.isArray(pair) && String(pair[0]).toLowerCase() === 'accept' && String(pair[1]).toLowerCase().includes('text/event-stream'));
      }
      if (typeof headersLike === 'object') {
        for (const k of Object.keys(headersLike)) {
          if (k.toLowerCase() === 'accept' && String(headersLike[k]).toLowerCase().includes('text/event-stream')) {
            return true;
          }
        }
      }
    } catch {}
    return false;
  }

  function tryParseJsonBody(body) {
    if (typeof body !== 'string' || !body.trim()) return undefined;
    try {
      return JSON.parse(body);
    } catch {
      return undefined;
    }
  }

  function hookFetchNetwork() {
    if (typeof window.fetch !== 'function' || window.fetch.__pushmeHooked) return;
    const origFetch = window.fetch.bind(window);
    const wrappedFetch = function (input, init) {
      let urlStr = '';
      try {
        urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : (input && input.url) || '';
      } catch {}

      const ipcMatch = urlStr.match(/^https?:\\/\\/ipc\\.localhost\\/([^?#]+)/i);
      if (ipcMatch) {
        if (tauriInternalsHooked) {
          return origFetch(input, init);
        }
        const cmd = decodeURIComponent(ipcMatch[1]);
        const id = ipcSeq++;
        const start = performance.now();
        const parsedArgs = tryParseJsonBody(init && init.body);
        const entry = {
          id,
          cmd,
          transport: 'tauri',
          ...(parsedArgs !== undefined ? { argsPreview: safePreview(parsedArgs, 140) } : {}),
          status: 'pending',
          timestamp: Date.now(),
        };
        ipcTraces.push(entry);
        if (ipcTraces.length > MAX_IPC_TRACES) ipcTraces.shift();
        pendingIpcCount++;

        const finishTrace = () => {
          pendingIpcCount = Math.max(0, pendingIpcCount - 1);
          notifyIpcListeners();
        };

        const mock = matchMockRule(cmd, parsedArgs, { transport: 'tauri' });
        if (mock) {
          const fb = resolveFaultBehavior(mock);
          if (fb.mode === 'delay_passthrough') {
            return new Promise((resolve, reject) => {
              setTimeout(() => {
                origFetch(input, init).then(
                  (res) => {
                    entry.durationMs = Math.round(performance.now() - start);
                    const tauriErr = res.headers && res.headers.get && res.headers.get('Tauri-Response');
                    if (!res.ok || tauriErr === 'error') {
                      entry.status = 'error';
                      entry.error = tauriErr === 'error' ? 'Tauri IPC error' : ('HTTP ' + res.status);
                    } else {
                      entry.status = 'ok';
                    }
                    finishTrace();
                    resolve(res);
                  },
                  (err) => {
                    entry.status = 'error';
                    entry.durationMs = Math.round(performance.now() - start);
                    entry.error = truncateStr(err && err.message ? err.message : String(err), 200);
                    finishTrace();
                    reject(err);
                  }
                );
              }, fb.delayMs);
            });
          }
          entry.mocked = true;
          return new Promise((resolve, reject) => {
            const respond = () => {
              entry.durationMs = Math.round(performance.now() - start);
              if (fb.mode === 'reject') {
                entry.status = 'error';
                entry.error = truncateStr(fb.errorText || 'Tauri IPC fault', 200);
                finishTrace();
                const err = fb.errName === 'TypeError'
                  ? new TypeError(fb.errorText || 'Failed to fetch')
                  : new Error(fb.errorText || 'Tauri IPC timeout');
                if (fb.errName && fb.errName !== 'TypeError') err.name = fb.errName;
                reject(err);
                return;
              }
              const effectiveErr = fb.errorText || mock.error;
              const statusCode = fb.statusCode || mock.statusCode || (effectiveErr ? 400 : 200);
              const isErr = Boolean(effectiveErr) || statusCode >= 400;
              entry.status = isErr ? 'error' : 'ok';
              if (isErr) entry.error = truncateStr(effectiveErr || ('HTTP ' + statusCode), 200);
              let payload;
              if (fb.rawText !== undefined) {
                payload = fb.rawText;
              } else {
                const rawResp = fb.response !== undefined
                  ? fb.response
                  : effectiveErr && mock.response === undefined
                  ? effectiveErr
                  : (mock.response !== undefined ? mock.response : null);
                payload = typeof rawResp === 'string' ? rawResp : JSON.stringify(rawResp);
              }
              const headers = new Headers(Object.assign({
                'Content-Type': 'application/json',
                'Tauri-Response': isErr ? 'error' : 'ok',
              }, mock.headers || {}));
              finishTrace();
              resolve(new Response(payload, { status: statusCode, headers }));
            };
            if (fb.delayMs && fb.delayMs > 0) setTimeout(respond, fb.delayMs);
            else respond();
          });
        }

        return origFetch(input, init).then(
          (res) => {
            entry.durationMs = Math.round(performance.now() - start);
            const tauriErr = res.headers && res.headers.get && res.headers.get('Tauri-Response');
            if (!res.ok || tauriErr === 'error') {
              entry.status = 'error';
              entry.error = tauriErr === 'error' ? 'Tauri IPC error' : ('HTTP ' + res.status);
              try {
                res.clone().text().then((txt) => {
                  if (txt) entry.error = truncateStr(txt, 200);
                }).catch(() => {});
              } catch {}
            } else {
              entry.status = 'ok';
            }
            finishTrace();
            return res;
          },
          (err) => {
            entry.status = 'error';
            entry.durationMs = Math.round(performance.now() - start);
            entry.error = truncateStr(err && err.message ? err.message : String(err), 200);
            finishTrace();
            throw err;
          }
        );
      }

      if (isIgnoredNetworkUrl(urlStr)) {
        return origFetch(input, init);
      }

      const rawMethod = (init && init.method) || (input && typeof input === 'object' && input.method) || 'GET';
      const info = resolveHttpInfo(urlStr, rawMethod);
      const parsedArgs = tryParseJsonBody(init && init.body);
      const rawPreview = parsedArgs !== undefined
        ? safePreview(parsedArgs, 140)
        : (init && typeof init.body === 'string' ? truncateStr(init.body, 140) : undefined);
      const isSse = isSseHeaders(init && init.headers) || isSseHeaders(input && typeof input === 'object' && input.headers);

      const id = ipcSeq++;
      const start = performance.now();
      const entry = {
        id,
        cmd: info.cmd,
        transport: 'fetch',
        method: info.method,
        url: info.href,
        ...(rawPreview ? { argsPreview: rawPreview } : {}),
        status: 'pending',
        timestamp: Date.now(),
      };
      ipcTraces.push(entry);
      if (ipcTraces.length > MAX_IPC_TRACES) ipcTraces.shift();
      if (!isSse) pendingIpcCount++;

      const finishTrace = () => {
        if (!isSse) pendingIpcCount = Math.max(0, pendingIpcCount - 1);
        notifyIpcListeners();
      };

      const mock = matchMockRule(info.cmd, parsedArgs, {
        transport: 'fetch',
        method: info.method,
        pathname: info.pathname,
        url: info.href,
      });
      if (mock) {
        const fb = resolveFaultBehavior(mock);
        if (fb.mode === 'delay_passthrough') {
          return new Promise((resolve, reject) => {
            setTimeout(() => {
              origFetch(input, init).then(
                (res) => {
                  entry.durationMs = Math.round(performance.now() - start);
                  entry.statusCode = res.status;
                  entry.status = res.ok ? 'ok' : 'error';
                  if (!res.ok) entry.error = 'HTTP ' + res.status;
                  finishTrace();
                  resolve(res);
                },
                (err) => {
                  entry.status = 'error';
                  entry.durationMs = Math.round(performance.now() - start);
                  entry.error = truncateStr(err && err.message ? err.message : String(err), 200);
                  finishTrace();
                  reject(err);
                }
              );
            }, fb.delayMs);
          });
        }
        entry.mocked = true;
        return new Promise((resolve, reject) => {
          const respond = () => {
            entry.durationMs = Math.round(performance.now() - start);
            if (fb.mode === 'reject') {
              entry.status = 'error';
              entry.error = truncateStr(fb.errorText || 'Network error', 200);
              finishTrace();
              const err = fb.errName === 'TypeError'
                ? new TypeError(fb.errorText || 'Failed to fetch')
                : new Error(fb.errorText || 'Request aborted');
              if (fb.errName && fb.errName !== 'TypeError') err.name = fb.errName;
              reject(err);
              return;
            }
            const effectiveErr = fb.errorText || mock.error;
            const statusCode = fb.statusCode || mock.statusCode || (effectiveErr ? 500 : 200);
            const isErr = Boolean(effectiveErr) || statusCode >= 400;
            entry.statusCode = statusCode;
            entry.status = isErr ? 'error' : 'ok';
            if (isErr) entry.error = truncateStr(effectiveErr || ('HTTP ' + statusCode), 200);
            let payload;
            if (fb.rawText !== undefined) {
              payload = fb.rawText;
            } else {
              const rawResp = fb.response !== undefined
                ? fb.response
                : effectiveErr && mock.response === undefined
                ? { error: effectiveErr }
                : (mock.response !== undefined ? mock.response : null);
              payload = typeof rawResp === 'string' ? rawResp : JSON.stringify(rawResp);
            }
            const headers = new Headers(Object.assign({ 'Content-Type': 'application/json' }, mock.headers || {}));
            finishTrace();
            resolve(new Response(payload, { status: statusCode, headers }));
          };
          if (fb.delayMs && fb.delayMs > 0) setTimeout(respond, fb.delayMs);
          else respond();
        });
      }

      return origFetch(input, init).then(
        (res) => {
          entry.durationMs = Math.round(performance.now() - start);
          entry.statusCode = res.status;
          if (!res.ok) {
            entry.status = 'error';
            entry.error = 'HTTP ' + res.status;
            try {
              res.clone().text().then((txt) => {
                if (txt) entry.error = truncateStr(txt, 200);
              }).catch(() => {});
            } catch {}
          } else {
            entry.status = 'ok';
          }
          finishTrace();
          return res;
        },
        (err) => {
          entry.status = 'error';
          entry.durationMs = Math.round(performance.now() - start);
          entry.error = truncateStr(err && err.message ? err.message : String(err), 200);
          finishTrace();
          throw err;
        }
      );
    };
    wrappedFetch.__pushmeHooked = true;
    try {
      window.fetch = wrappedFetch;
    } catch {}
  }

  function hookXhrNetwork() {
    if (typeof XMLHttpRequest !== 'function') return;
    const proto = XMLHttpRequest.prototype;
    if (!proto || proto.__pushmeHooked) return;

    const origOpen = proto.open;
    const origSetHeader = proto.setRequestHeader;
    const origSend = proto.send;

    proto.open = function (method, url) {
      this.__pushmeXhr = {
        method: String(method || 'GET').toUpperCase(),
        url: typeof url === 'string' ? url : String(url || ''),
        headers: {},
      };
      return origOpen.apply(this, arguments);
    };

    proto.setRequestHeader = function (name, value) {
      if (this.__pushmeXhr) {
        this.__pushmeXhr.headers[String(name).toLowerCase()] = String(value);
      }
      return origSetHeader.apply(this, arguments);
    };

    proto.send = function (body) {
      const meta = this.__pushmeXhr;
      if (!meta || isIgnoredNetworkUrl(meta.url) || /^https?:\\/\\/ipc\\.localhost\\//i.test(meta.url)) {
        return origSend.apply(this, arguments);
      }

      const xhr = this;
      const info = resolveHttpInfo(meta.url, meta.method);
      const parsedArgs = tryParseJsonBody(body);
      const rawPreview = parsedArgs !== undefined
        ? safePreview(parsedArgs, 140)
        : (typeof body === 'string' ? truncateStr(body, 140) : undefined);
      const isSse = isSseHeaders(meta.headers);

      const id = ipcSeq++;
      const start = performance.now();
      const entry = {
        id,
        cmd: info.cmd,
        transport: 'xhr',
        method: info.method,
        url: info.href,
        ...(rawPreview ? { argsPreview: rawPreview } : {}),
        status: 'pending',
        timestamp: Date.now(),
      };
      ipcTraces.push(entry);
      if (ipcTraces.length > MAX_IPC_TRACES) ipcTraces.shift();
      if (!isSse) pendingIpcCount++;

      let finished = false;
      const finishTrace = () => {
        if (finished) return;
        finished = true;
        if (!isSse) pendingIpcCount = Math.max(0, pendingIpcCount - 1);
        notifyIpcListeners();
      };

      const mock = matchMockRule(info.cmd, parsedArgs, {
        transport: 'xhr',
        method: info.method,
        pathname: info.pathname,
        url: info.href,
      });
      if (mock) {
        const fb = resolveFaultBehavior(mock);
        if (fb.mode === 'delay_passthrough') {
          const sendArgs = arguments;
          xhr.addEventListener('loadend', () => {
            entry.durationMs = Math.round(performance.now() - start);
            entry.statusCode = xhr.status;
            entry.status = xhr.status === 0 || xhr.status >= 400 ? 'error' : 'ok';
            if (entry.status === 'error') entry.error = 'HTTP ' + xhr.status;
            finishTrace();
          }, { once: true });
          setTimeout(() => {
            try { origSend.apply(xhr, sendArgs); } catch {}
          }, fb.delayMs);
          return;
        }
        entry.mocked = true;
        const respond = () => {
          entry.durationMs = Math.round(performance.now() - start);
          if (fb.mode === 'reject') {
            entry.status = 'error';
            entry.statusCode = 0;
            entry.error = truncateStr(fb.errorText || 'XHR network error', 200);
            try {
              Object.defineProperty(xhr, 'readyState', { configurable: true, get: () => 4 });
              Object.defineProperty(xhr, 'status', { configurable: true, get: () => 0 });
            } catch {}
            finishTrace();
            try {
              xhr.dispatchEvent(new Event('readystatechange'));
              xhr.dispatchEvent(new ProgressEvent(fb.errName === 'AbortError' ? 'timeout' : 'error'));
              xhr.dispatchEvent(new ProgressEvent('loadend'));
            } catch {}
            return;
          }
          const effectiveErr = fb.errorText || mock.error;
          const statusCode = fb.statusCode || mock.statusCode || (effectiveErr ? 500 : 200);
          const isErr = Boolean(effectiveErr) || statusCode >= 400;
          entry.statusCode = statusCode;
          entry.status = isErr ? 'error' : 'ok';
          if (isErr) entry.error = truncateStr(effectiveErr || ('HTTP ' + statusCode), 200);
          let payload;
          let respValue;
          if (fb.rawText !== undefined) {
            payload = fb.rawText;
            respValue = fb.rawText;
          } else {
            const rawResp = fb.response !== undefined
              ? fb.response
              : effectiveErr && mock.response === undefined
              ? { error: effectiveErr }
              : (mock.response !== undefined ? mock.response : null);
            payload = typeof rawResp === 'string' ? rawResp : JSON.stringify(rawResp);
            respValue = xhr.responseType === 'json' && typeof rawResp !== 'string' ? rawResp : payload;
          }
          const respHeaders = Object.assign({ 'content-type': 'application/json' }, mock.headers || {});
          const rawHeaderText = Object.entries(respHeaders).map(([k, v]) => k + ': ' + v).join('\\r\\n');

          try {
            Object.defineProperty(xhr, 'readyState', { configurable: true, get: () => 4 });
            Object.defineProperty(xhr, 'status', { configurable: true, get: () => statusCode });
            Object.defineProperty(xhr, 'statusText', { configurable: true, get: () => (isErr ? 'Error' : 'OK') });
            Object.defineProperty(xhr, 'responseText', { configurable: true, get: () => payload });
            Object.defineProperty(xhr, 'response', { configurable: true, get: () => respValue });
            Object.defineProperty(xhr, 'responseURL', { configurable: true, get: () => info.href });
            xhr.getAllResponseHeaders = () => rawHeaderText;
            xhr.getResponseHeader = (name) => respHeaders[String(name).toLowerCase()] ?? null;
          } catch {}

          finishTrace();
          try {
            xhr.dispatchEvent(new Event('readystatechange'));
            xhr.dispatchEvent(new ProgressEvent('load', { loaded: payload.length, total: payload.length, lengthComputable: true }));
            xhr.dispatchEvent(new ProgressEvent('loadend', { loaded: payload.length, total: payload.length, lengthComputable: true }));
          } catch {}
        };
        setTimeout(respond, fb.delayMs && fb.delayMs > 0 ? fb.delayMs : 0);
        return;
      }

      xhr.addEventListener('loadend', () => {
        entry.durationMs = Math.round(performance.now() - start);
        entry.statusCode = xhr.status;
        if (xhr.status === 0 || xhr.status >= 400) {
          entry.status = 'error';
          let errText = '';
          try { errText = typeof xhr.responseText === 'string' ? xhr.responseText : ''; } catch {}
          entry.error = truncateStr(errText || ('HTTP ' + xhr.status), 200);
        } else {
          entry.status = 'ok';
        }
        finishTrace();
      }, { once: true });

      try {
        return origSend.apply(this, arguments);
      } catch (err) {
        entry.status = 'error';
        entry.durationMs = Math.round(performance.now() - start);
        entry.error = truncateStr(err && err.message ? err.message : String(err), 200);
        finishTrace();
        throw err;
      }
    };
    proto.__pushmeHooked = true;
  }

  function hookTauriIpc() {
    const hookedInternals = hookInvokeOnObject(window.__TAURI_INTERNALS__, 'invoke', 'tauri');
    hookInvokeOnObject(window.__TAURI__ && window.__TAURI__.core, 'invoke', 'tauri');
    hookInvokeOnObject(window.__TAURI__, 'invoke', 'tauri');
    if (hookedInternals) tauriInternalsHooked = true;
    return hookedInternals;
  }

  function hookElectronIpc() {
    hookInvokeOnObject(window.__PUSHME_ELECTRON_IPC__, 'invoke', 'electron');
    hookInvokeOnObject(window.ipcRenderer, 'invoke', 'electron');
    try {
      if (typeof window.require === 'function') {
        const electronMod = window.require('electron');
        if (electronMod && electronMod.ipcRenderer) {
          hookInvokeOnObject(electronMod.ipcRenderer, 'invoke', 'electron');
        }
      }
    } catch {}
  }

  function ensureIpcHook() {
    hookTauriIpc();
    hookElectronIpc();
    hookFetchNetwork();
    hookXhrNetwork();
  }

  ensureIpcHook();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', ensureIpcHook, { once: true });
  }

  const INTERACTIVE_ROLES = new Set([
    'button', 'link', 'textbox', 'searchbox', 'combobox', 'listbox', 'option',
    'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox',
    'menuitemradio', 'slider', 'spinbutton', 'treeitem'
  ]);

  const LANDMARK_ROLES = new Set([
    'navigation', 'main', 'banner', 'complementary', 'contentinfo', 'form',
    'region', 'tablist', 'toolbar', 'menu', 'menubar', 'listbox', 'tabpanel', 'search'
  ]);

  const DIALOG_ROLES = new Set(['dialog', 'alertdialog']);
  const ALERT_ROLES = new Set(['alert', 'status']);

  const LANDMARK_TAGS = {
    NAV: 'navigation',
    MAIN: 'main',
    HEADER: 'banner',
    ASIDE: 'complementary',
    FOOTER: 'contentinfo',
    FORM: 'form',
  };

  function getTestId(el) {
    return (
      el.getAttribute('data-testid') ||
      el.getAttribute('data-test-id') ||
      el.getAttribute('data-cy') ||
      undefined
    );
  }

  const NATIVE_INTERACTIVE_TAGS = new Set(['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'SUMMARY']);
  const INTERACTIVE_DESCENDANT_SELECTOR =
    'button, a[href], input:not([type="hidden"]), select, textarea, summary, [role="button"], [role="link"], [role="tab"], [role="switch"], [role="checkbox"], [role="radio"], [role="menuitem"], [role="option"], [role="combobox"], [role="textbox"], [role="searchbox"], [role="slider"]';

  function hasInteractiveDescendant(el) {
    if (el.childElementCount === 0) return false;
    try {
      return Boolean(el.querySelector(INTERACTIVE_DESCENDANT_SELECTOR));
    } catch {
      return false;
    }
  }

  const FLUTTER_SEMANTICS_TAGS = new Set([
    'FLT-GLASS-PANE',
    'FLUTTER-VIEW',
    'FLT-SEMANTICS-HOST',
    'FLT-SEMANTICS',
  ]);

  function tryActivateFlutterSemantics() {
    let activated = false;
    try {
      const roots = [document];
      const hosts = document.querySelectorAll('flt-glass-pane, flutter-view');
      for (let i = 0; i < hosts.length; i++) {
        if (hosts[i].shadowRoot) roots.push(hosts[i].shadowRoot);
      }
      for (const root of roots) {
        const semHost = root.querySelector('flt-semantics-host');
        if ((semHost && semHost.querySelector('flt-semantics')) || (root !== document && root.querySelector('flt-semantics'))) {
          activated = true;
          continue;
        }
        const placeholder = root.querySelector(
          'flt-semantics-placeholder, [aria-label="Enable accessibility"]'
        );
        if (placeholder && !placeholder.__pushmeActivated) {
          placeholder.__pushmeActivated = true;
          try {
            placeholder.click();
            activated = true;
          } catch {}
        }
      }
    } catch {}
    return activated;
  }

  // Fast visibility check inside top-down walk() where invisible/inert/clipped ancestors are already pruned
  function isVisibleInWalk(el, cs) {
    if (el.hidden || el.getAttribute('aria-hidden') === 'true' || el.hasAttribute('inert')) return false;
    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') return false;
    if (FLUTTER_SEMANTICS_TAGS.has(el.tagName)) return true;
    if (cs.overflow === 'hidden' || cs.overflowY === 'hidden' || cs.overflow === 'clip' || cs.overflowY === 'clip') {
      const r = el.getBoundingClientRect();
      if (r.width <= 0.5 || r.height <= 0.5) return false;
      return r;
    }
    return true;
  }

  // Full visibility check for standalone lookups outside walk()
  function isElementVisible(el, style) {
    if (!el || el.nodeType !== 1) return false;
    if (el.hidden || el.getAttribute('aria-hidden') === 'true' || el.hasAttribute('inert')) return false;
    if (typeof el.closest === 'function' && el.closest('[inert]')) return false;
    const cs = style || window.getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') {
      return false;
    }
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0.5 && rect.height <= 0.5) {
      if (cs.display === 'contents') return true;
      if (FLUTTER_SEMANTICS_TAGS.has(el.tagName)) return true;
      return false;
    }
    if (parseFloat(cs.opacity) === 0 && !isInteractiveElement(el, cs, rect) && !FLUTTER_SEMANTICS_TAGS.has(el.tagName)) {
      return false;
    }
    let anc = el.parentElement;
    for (let i = 0; i < 6 && anc && anc !== document.body; i++) {
      if (anc.hidden || anc.getAttribute('aria-hidden') === 'true') return false;
      const acs = window.getComputedStyle(anc);
      if (acs.display === 'none' || acs.visibility === 'hidden') return false;
      if (acs.overflow === 'hidden' || acs.overflowY === 'hidden' || acs.overflow === 'clip' || acs.overflowY === 'clip') {
        const ar = anc.getBoundingClientRect();
        if (ar.height <= 0.5 || ar.width <= 0.5) return false;
      }
      anc = anc.parentElement;
    }
    return true;
  }

  function getImplicitRole(el) {
    const explicit = el.getAttribute('role');
    if (explicit) return explicit.trim().toLowerCase().split(/\\s+/)[0];
    const tag = el.tagName;
    if (tag === 'BUTTON' || tag === 'SUMMARY') return 'button';
    if (tag === 'A' && el.hasAttribute('href')) return 'link';
    if (tag === 'TEXTAREA') return 'textbox';
    if (tag === 'SELECT') return 'combobox';
    if (tag === 'DIALOG') return 'dialog';
    if (tag === 'TABLE') return 'table';
    if (tag === 'TR') return 'row';
    if (/^H[1-6]$/.test(tag)) return 'heading';
    if (tag === 'INPUT') {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      if (type === 'hidden') return 'none';
      if (type === 'button' || type === 'submit' || type === 'reset') return 'button';
      if (type === 'checkbox') return 'checkbox';
      if (type === 'radio') return 'radio';
      if (type === 'range') return 'slider';
      if (type === 'number') return 'spinbutton';
      if (type === 'search') return 'searchbox';
      return 'textbox';
    }
    if (LANDMARK_TAGS[tag]) return LANDMARK_TAGS[tag];
    if (tag === 'SECTION' && (el.getAttribute('aria-label') || el.getAttribute('aria-labelledby'))) {
      return 'region';
    }
    return 'generic';
  }

  function isInteractiveElement(el, style, precomputedRect) {
    const tag = el.tagName;
    if (tag === 'BODY' || tag === 'HTML') return false;
    if (tag === 'INPUT') {
      return (el.getAttribute('type') || 'text').toLowerCase() !== 'hidden';
    }
    if (NATIVE_INTERACTIVE_TAGS.has(tag)) {
      return true;
    }
    if (tag === 'A' && (el.hasAttribute('href') || el.getAttribute('role') === 'button')) {
      return true;
    }
    if (el.getAttribute('contenteditable') === 'true') return true;

    const explicitRole = el.getAttribute('role');
    if (explicitRole) {
      const role = explicitRole.trim().toLowerCase().split(/\\s+/)[0];
      if (INTERACTIVE_ROLES.has(role)) return true;
    }

    const cs = style || window.getComputedStyle(el);
    const tabIdx = el.getAttribute('tabindex');
    const hasTab = tabIdx !== null && tabIdx !== '-1';
    const hasClick = typeof el.onclick === 'function' || el.hasAttribute('onclick');
    const isPointer = cs.cursor === 'pointer';

    if (!hasTab && !hasClick && !isPointer) {
      return false;
    }

    const rect = precomputedRect || el.getBoundingClientRect();
    if (rect.width <= 0.5 || rect.height <= 0.5) return false;
    if (rect.width > 560 && rect.height > 260) return false;
    if (hasInteractiveDescendant(el)) return false;

    if (hasTab || hasClick) {
      return Boolean(getAccessibleName(el));
    }
    if (isPointer && rect.width < 520 && rect.height < 140) {
      return Boolean(el.getAttribute('aria-label') || el.getAttribute('title') || fastText(el, 40));
    }
    return false;
  }

  function getAccessibleName(el, labelForMap) {
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const parts = labelledBy.split(/\\s+/).map((id) => {
        const ref = document.getElementById(id);
        return ref ? fastText(ref, 80) : '';
      }).filter(Boolean);
      if (parts.length > 0) return truncateStr(parts.join(' '), 120);
    }

    const ariaLabel = el.getAttribute('aria-label');
    if (ariaLabel) return truncateStr(ariaLabel, 120);

    const tag = el.tagName;
    if (el.id && (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT')) {
      if (labelForMap) {
        const mapped = labelForMap.get(el.id);
        if (mapped) return mapped;
      } else {
        try {
          const label = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
          if (label) {
            const t = fastText(label, 120);
            if (t) return t;
          }
        } catch {}
      }
    }
    if ((tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') && el.closest) {
      const wrappingLabel = el.closest('label');
      if (wrappingLabel) {
        const parts = [];
        for (let c = wrappingLabel.firstChild; c; c = c.nextSibling) {
          if (c.nodeType === 3 && c.nodeValue) parts.push(c.nodeValue);
          else if (c.nodeType === 1 && c.tagName !== 'INPUT' && c.tagName !== 'SELECT' && c.tagName !== 'TEXTAREA') {
            parts.push(c.textContent || '');
          }
        }
        const lblText = truncateStr(parts.join(' '), 120);
        if (lblText) return lblText;
      }
    }

    if (tag === 'INPUT') {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      if ((type === 'button' || type === 'submit' || type === 'reset') && el.value) {
        return truncateStr(el.value, 120);
      }
      if (el.placeholder) return truncateStr(el.placeholder, 120);
      if (el.name) return truncateStr(el.name, 80);
    }

    if (tag === 'TEXTAREA' || tag === 'SELECT') {
      if (el.placeholder) return truncateStr(el.placeholder, 120);
      if (el.name) return truncateStr(el.name, 80);
    }

    const title = el.getAttribute('title');
    const alt = el.getAttribute('alt');
    const text = fastText(el, 120);
    if (text) return text;
    if (title) return truncateStr(title, 120);
    if (alt) return truncateStr(alt, 120);

    const imgAlt = el.querySelector && el.querySelector('img[alt], svg[aria-label]');
    if (imgAlt) {
      return truncateStr(imgAlt.getAttribute('alt') || imgAlt.getAttribute('aria-label') || '', 120);
    }
    return '';
  }

  function getElementValue(el) {
    const tag = el.tagName;
    if (tag === 'INPUT') {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      if (type === 'password') {
        return el.value ? '•'.repeat(Math.min(el.value.length, 8)) : '';
      }
      if (type === 'checkbox' || type === 'radio' || type === 'button' || type === 'submit') {
        return undefined;
      }
      return truncateStr(el.value ?? '', 120);
    }
    if (tag === 'TEXTAREA') {
      return truncateStr(el.value ?? '', 120);
    }
    if (tag === 'SELECT') {
      const opt = el.options && el.options[el.selectedIndex];
      return opt ? truncateStr(opt.text || opt.value, 100) : truncateStr(el.value ?? '', 100);
    }
    if (el.getAttribute('contenteditable') === 'true') {
      return fastText(el, 120);
    }
    return undefined;
  }

  const CLIP_OVERFLOW_VALUES = new Set(['hidden', 'clip', 'auto', 'scroll']);

  function intersectClip(clip, rect, clipX, clipY) {
    return {
      left: clipX ? Math.max(clip.left, rect.left) : clip.left,
      top: clipY ? Math.max(clip.top, rect.top) : clip.top,
      right: clipX ? Math.min(clip.right, rect.right) : clip.right,
      bottom: clipY ? Math.min(clip.bottom, rect.bottom) : clip.bottom,
    };
  }

  function getVisibleRect(rect, clip) {
    const left = Math.max(rect.left, clip.left);
    const top = Math.max(rect.top, clip.top);
    const right = Math.min(rect.right, clip.right);
    const bottom = Math.min(rect.bottom, clip.bottom);
    return {
      left,
      top,
      right,
      bottom,
      width: Math.max(0, right - left),
      height: Math.max(0, bottom - top),
    };
  }

  function computeAncestorClipRect(el) {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let clip = { left: 0, top: 0, right: vw, bottom: vh };
    if (!el) return clip;
    try {
      const selfCs = window.getComputedStyle(el);
      if (selfCs.position === 'fixed') return clip;
    } catch {}
    let anc = el.parentElement;
    for (let i = 0; i < 20 && anc && anc !== document.body && anc !== document.documentElement; i++) {
      const acs = window.getComputedStyle(anc);
      if (acs.display !== 'contents') {
        const clipX = CLIP_OVERFLOW_VALUES.has(acs.overflowX);
        const clipY = CLIP_OVERFLOW_VALUES.has(acs.overflowY);
        if (clipX || clipY) {
          const ar = anc.getBoundingClientRect();
          clip = intersectClip(clip, ar, clipX, clipY);
        }
      }
      if (acs.position === 'fixed') break;
      anc = anc.parentElement;
    }
    return clip;
  }

  function checkOcclusion(el, rect, doHitTest, clipRect) {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const clip = clipRect || computeAncestorClipRect(el);
    const vis = getVisibleRect(rect, clip);
    if (vis.width <= 1 || vis.height <= 1) {
      return { inViewport: false, occludedBy: undefined };
    }
    if (!doHitTest || vis.width < 2 || vis.height < 2) {
      return { inViewport: true, occludedBy: undefined };
    }

    const cx = Math.min(Math.max(vis.left + vis.width / 2, 1), vw - 1);
    const cy = Math.min(Math.max(vis.top + vis.height / 2, 1), vh - 1);
    const hit = document.elementFromPoint(cx, cy);
    if (!hit) return { inViewport: true, occludedBy: undefined };
    if (hit === el || el.contains(hit) || hit.contains(el)) {
      return { inViewport: true, occludedBy: undefined };
    }
    const hitRole = getImplicitRole(hit);
    const hitDesc =
      hit.getAttribute('aria-label') ||
      getTestId(hit) ||
      (hitRole !== 'generic' ? hitRole : hit.tagName.toLowerCase() + (hit.className && typeof hit.className === 'string' ? '.' + hit.className.trim().split(/\\s+/)[0] : ''));
    return { inViewport: true, occludedBy: truncateStr(hitDesc, 60) };
  }

  function buildCssHint(el) {
    const testId = getTestId(el);
    if (testId) return '[data-testid="' + testId.replace(/"/g, '\\\\"') + '"]';
    if (el.id && !/^[0-9]/.test(el.id) && el.id.length < 48) {
      if (document.getElementById(el.id) === el) {
        return '#' + CSS.escape(el.id);
      }
    }
    const tag = el.tagName.toLowerCase();
    const nameAttr = el.getAttribute('name');
    if (nameAttr) return tag + '[name="' + nameAttr.replace(/"/g, '\\\\"') + '"]';
    const aria = el.getAttribute('aria-label');
    if (aria) return tag + '[aria-label="' + aria.replace(/"/g, '\\\\"') + '"]';
    return tag;
  }

  function getDirectOwnText(el) {
    let text = '';
    for (let node = el.firstChild; node; node = node.nextSibling) {
      if (node.nodeType === 3) {
        text += node.nodeValue || '';
      }
    }
    return truncateStr(text, 140);
  }

  const TOP_LAYER_SELECTOR =
    '[role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog[open], [cmdk-dialog], [role="menu"][data-state="open"], [data-slot="dialog-content"], [data-slot="sheet-content"], [data-radix-popper-content-wrapper] [role="listbox"], [data-radix-popper-content-wrapper] [role="menu"]';

  function detectActiveTopLayerElement() {
    const candidates = Array.from(document.querySelectorAll(TOP_LAYER_SELECTOR)).filter((el) =>
      isElementVisible(el)
    );
    if (candidates.length === 0) return null;
    return candidates[candidates.length - 1];
  }

  function extractCanvas2DStreamNodes(cv, rect, canvasLabel) {
    const g = canvasGraphs.get(cv);
    if (!g) return [];
    const primitives = g.pending.length > 0 ? g.pending : g.committed;
    if (!primitives || primitives.length === 0) return [];

    const sx = rect.width / Math.max(1, cv.width);
    const sy = rect.height / Math.max(1, cv.height);
    const mapToViewport = (b) => ({
      x: Math.round(rect.left + b.x * sx),
      y: Math.round(rect.top + b.y * sy),
      width: Math.max(2, Math.round(b.width * sx)),
      height: Math.max(2, Math.round(b.height * sy)),
    });

    const shapes = [];
    const texts = [];
    for (let i = 0; i < primitives.length; i++) {
      const p = primitives[i];
      const vb = mapToViewport(p.box);
      if (p.kind === 'text') {
        texts.push({ text: p.text, bbox: vb, color: p.color });
      } else {
        if (vb.width >= rect.width * 0.88 && vb.height >= rect.height * 0.88) continue;
        shapes.push({ kind: p.kind, bbox: vb, color: p.color });
      }
    }

    const usedShapes = new Set();
    const out = [];
    const seenKeys = new Set();

    for (let i = 0; i < texts.length; i++) {
      const t = texts[i];
      const tcx = t.bbox.x + t.bbox.width / 2;
      const tcy = t.bbox.y + t.bbox.height / 2;
      let matchedShape = null;
      let matchedArea = Infinity;

      for (let j = 0; j < shapes.length; j++) {
        if (usedShapes.has(j)) continue;
        const sb = shapes[j].bbox;
        if (sb.width < 24 || sb.width > 420 || sb.height < 16 || sb.height > 120) continue;
        if (tcx >= sb.x - 4 && tcx <= sb.x + sb.width + 4 && tcy >= sb.y - 4 && tcy <= sb.y + sb.height + 4) {
          const area = sb.width * sb.height;
          if (area < matchedArea) {
            matchedArea = area;
            matchedShape = { idx: j, bbox: sb };
          }
        }
      }

      const finalBox = matchedShape ? matchedShape.bbox : t.bbox;
      if (matchedShape) usedShapes.add(matchedShape.idx);
      const role = matchedShape ? 'canvas-button' : 'canvas-text';
      const dedupKey = role + '::' + t.text + '::' + Math.round(finalBox.x / 4) + ':' + Math.round(finalBox.y / 4);
      if (seenKeys.has(dedupKey)) continue;
      seenKeys.add(dedupKey);

      out.push({
        role,
        name: t.text,
        source: 'canvas2d-stream',
        canvasLabel,
        bbox: finalBox,
        interactive: true,
        canvasEl: cv,
      });
    }
    return out;
  }

  function extractFrameworkCanvasNodes(cv, rect, canvasLabel) {
    const out = [];

    // 1. ECharts / ZRender
    try {
      const ec = window.echarts;
      const ecInst =
        (ec && typeof ec.getInstanceByDom === 'function' && (ec.getInstanceByDom(cv) || (cv.parentElement && ec.getInstanceByDom(cv.parentElement)))) ||
        cv.__echarts_instance__ ||
        (cv.parentElement && cv.parentElement.__echarts_instance__);
      if (ecInst) {
        const zr = typeof ecInst.getZr === 'function' ? ecInst.getZr() : null;
        const list = zr && zr.storage && typeof zr.storage.getDisplayList === 'function'
          ? zr.storage.getDisplayList()
          : [];
        const opt = typeof ecInst.getOption === 'function' ? ecInst.getOption() : null;
        for (let i = 0; i < list.length && out.length < 60; i++) {
          const item = list[i];
          if (!item || item.invisible) continue;
          const txt = item.style && (item.style.text || item.style.title);
          const isPtr = item.cursor === 'pointer' || Boolean(txt);
          if (!isPtr) continue;
          const b = typeof item.getBoundingRect === 'function' ? item.getBoundingRect() : null;
          if (!b || b.width <= 1 || b.height <= 1) continue;
          const name = txt ? truncateStr(String(txt), 80) : (item.name || ('series-item-' + i));
          out.push({
            role: txt ? 'chart-label' : 'chart-element',
            name,
            source: 'echarts',
            canvasLabel,
            bbox: {
              x: Math.round(rect.left + b.x),
              y: Math.round(rect.top + b.y),
              width: Math.max(4, Math.round(b.width)),
              height: Math.max(4, Math.round(b.height)),
            },
            interactive: true,
            canvasEl: cv,
            echartsInst: ecInst,
            meta: {
              framework: 'echarts',
              ...(opt && Array.isArray(opt.series) && opt.series[0] ? { seriesName: opt.series[0].name } : {}),
              ...(item.seriesIndex !== undefined ? { seriesIndex: item.seriesIndex } : {}),
              ...(item.dataIndex !== undefined ? { dataIndex: item.dataIndex } : {}),
            },
          });
        }
        if (out.length === 0 && opt && Array.isArray(opt.series)) {
          for (let s = 0; s < opt.series.length && out.length < 40; s++) {
            const ser = opt.series[s];
            const dataArr = Array.isArray(ser.data) ? ser.data : [];
            for (let d = 0; d < dataArr.length && out.length < 40; d++) {
              const rawVal = dataArr[d];
              const val = rawVal && typeof rawVal === 'object' ? (rawVal.value ?? rawVal.name) : rawVal;
              out.push({
                role: 'chart-datapoint',
                name: (ser.name || ('series-' + s)) + '[' + d + ']',
                value: val !== undefined ? String(val) : undefined,
                source: 'echarts',
                canvasLabel,
                bbox: {
                  x: Math.round(rect.left + ((d + 0.5) / Math.max(1, dataArr.length)) * rect.width - 12),
                  y: Math.round(rect.top + rect.height * 0.5 - 12),
                  width: 24,
                  height: 24,
                },
                interactive: true,
                canvasEl: cv,
                echartsInst: ecInst,
                meta: { framework: 'echarts', seriesIndex: s, dataIndex: d },
              });
            }
          }
        }
        if (out.length > 0) return out;
      }
    } catch {}

    // 2. Chart.js
    try {
      const ChartCtor = window.Chart;
      const chart =
        (ChartCtor && typeof ChartCtor.getChart === 'function' && ChartCtor.getChart(cv)) ||
        cv.__chartjs;
      if (chart && chart.data && Array.isArray(chart.data.datasets)) {
        const labels = Array.isArray(chart.data.labels) ? chart.data.labels : [];
        for (let dsIdx = 0; dsIdx < chart.data.datasets.length && out.length < 60; dsIdx++) {
          const ds = chart.data.datasets[dsIdx];
          const meta = typeof chart.getDatasetMeta === 'function' ? chart.getDatasetMeta(dsIdx) : null;
          const elems = (meta && meta.data) || [];
          for (let j = 0; j < elems.length && out.length < 60; j++) {
            const pt = elems[j];
            if (!pt || typeof pt.x !== 'number' || typeof pt.y !== 'number') continue;
            const w = Math.max(14, Math.round(pt.width || 18));
            const h = Math.max(14, Math.round(pt.height || 18));
            const rawVal = Array.isArray(ds.data) ? ds.data[j] : undefined;
            const ptLabel = labels[j] !== undefined ? String(labels[j]) : String(j);
            out.push({
              role: 'chart-datapoint',
              name: (ds.label ? ds.label + ': ' : '') + ptLabel,
              ...(rawVal !== undefined ? { value: String(rawVal) } : {}),
              source: 'chartjs',
              canvasLabel,
              bbox: {
                x: Math.round(rect.left + pt.x - w / 2),
                y: Math.round(rect.top + pt.y - h / 2),
                width: w,
                height: h,
              },
              interactive: true,
              canvasEl: cv,
            });
          }
        }
        if (out.length > 0) return out;
      }
    } catch {}

    // 3. Konva
    try {
      const stages = window.Konva && Array.isArray(window.Konva.stages) ? window.Konva.stages : [];
      for (const stage of stages) {
        const container = typeof stage.container === 'function' ? stage.container() : null;
        if (!container || (container !== cv && !container.contains(cv))) continue;
        const nodes = typeof stage.find === 'function' ? stage.find('*') : [];
        for (let i = 0; i < nodes.length && out.length < 60; i++) {
          const kn = nodes[i];
          const cls = typeof kn.getClassName === 'function' ? kn.getClassName() : '';
          if (cls === 'Layer' || cls === 'Stage') continue;
          const nm = (typeof kn.text === 'function' && kn.text()) ||
            (typeof kn.name === 'function' && kn.name()) ||
            (typeof kn.id === 'function' && kn.id()) ||
            '';
          if (!nm) continue;
          const cr = typeof kn.getClientRect === 'function' ? kn.getClientRect() : null;
          if (!cr || cr.width <= 1 || cr.height <= 1) continue;
          out.push({
            role: cls === 'Text' ? 'canvas-text' : 'canvas-shape',
            name: truncateStr(String(nm), 80),
            source: 'konva',
            canvasLabel,
            bbox: {
              x: Math.round(rect.left + cr.x),
              y: Math.round(rect.top + cr.y),
              width: Math.max(4, Math.round(cr.width)),
              height: Math.max(4, Math.round(cr.height)),
            },
            interactive: true,
            canvasEl: cv,
          });
        }
        if (out.length > 0) return out;
      }
    } catch {}

    // 4. Fabric.js
    try {
      const fab = cv.__fabric || cv.fabric || window.fabricCanvas || window.__fabricCanvas;
      if (fab && typeof fab.getObjects === 'function') {
        const objs = fab.getObjects();
        for (let i = 0; i < objs.length && out.length < 60; i++) {
          const o = objs[i];
          if (!o || o.visible === false) continue;
          const br = typeof o.getBoundingRect === 'function' ? o.getBoundingRect(true) : null;
          if (!br || br.width <= 1 || br.height <= 1) continue;
          const nm = o.text || o.name || o.id || o.type || ('object-' + i);
          out.push({
            role: o.type === 'i-text' || o.type === 'text' || o.type === 'textbox' ? 'canvas-text' : 'canvas-shape',
            name: truncateStr(String(nm), 80),
            source: 'fabric',
            canvasLabel,
            bbox: {
              x: Math.round(rect.left + br.left),
              y: Math.round(rect.top + br.top),
              width: Math.max(4, Math.round(br.width)),
              height: Math.max(4, Math.round(br.height)),
            },
            interactive: o.selectable !== false,
            canvasEl: cv,
          });
        }
        if (out.length > 0) return out;
      }
    } catch {}

    // 5. PixiJS
    try {
      const pixi = cv.__pixiApp || window.__PIXI_APP__;
      if (pixi && pixi.stage && Array.isArray(pixi.stage.children)) {
        const visitPixi = (node) => {
          if (!node || node.visible === false || out.length >= 60) return;
          const nm = node.text || node.name || node.label;
          if (nm && typeof node.getBounds === 'function') {
            const b = node.getBounds();
            if (b && b.width > 1 && b.height > 1) {
              out.push({
                role: node.text ? 'canvas-text' : 'canvas-shape',
                name: truncateStr(String(nm), 80),
                source: 'pixi',
                canvasLabel,
                bbox: {
                  x: Math.round(rect.left + b.x),
                  y: Math.round(rect.top + b.y),
                  width: Math.max(4, Math.round(b.width)),
                  height: Math.max(4, Math.round(b.height)),
                },
                interactive: true,
                canvasEl: cv,
              });
            }
          }
          if (Array.isArray(node.children)) {
            for (const c of node.children) visitPixi(c);
          }
        };
        visitPixi(pixi.stage);
        if (out.length > 0) return out;
      }
    } catch {}

    // 6. Three.js
    try {
      const threeCtx = cv.__three || (window.__THREE_SCENE__ && window.__THREE_CAMERA__
        ? { scene: window.__THREE_SCENE__, camera: window.__THREE_CAMERA__ }
        : null);
      if (threeCtx && threeCtx.scene && threeCtx.camera && typeof threeCtx.scene.traverse === 'function') {
        threeCtx.scene.traverse((obj) => {
          if (out.length >= 60 || !obj || obj.visible === false) return;
          const nm = obj.name || (obj.userData && obj.userData.label);
          if (!nm || !obj.position || typeof obj.position.clone !== 'function') return;
          const proj = obj.position.clone().project(threeCtx.camera);
          if (proj.z > 1) return;
          const vx = rect.left + (proj.x * 0.5 + 0.5) * rect.width;
          const vy = rect.top + (-proj.y * 0.5 + 0.5) * rect.height;
          if (vx >= rect.left && vx <= rect.right && vy >= rect.top && vy <= rect.bottom) {
            out.push({
              role: '3d-object',
              name: truncateStr(String(nm), 80),
              source: 'three',
              canvasLabel,
              bbox: { x: Math.round(vx - 16), y: Math.round(vy - 16), width: 32, height: 32 },
              interactive: true,
              canvasEl: cv,
            });
          }
        });
        if (out.length > 0) return out;
      }
    } catch {}

    return out;
  }

  function extractCustomAdapterNodes(cv, rect, canvasLabel) {
    const out = [];
    try {
      const fn =
        (typeof cv.__pushmeCanvasAdapter === 'function' && cv.__pushmeCanvasAdapter) ||
        (typeof window.__PUSHME_CANVAS_ADAPTER__ === 'function' && window.__PUSHME_CANVAS_ADAPTER__);
      if (!fn) return out;
      const rawItems = fn(cv, rect);
      if (!Array.isArray(rawItems)) return out;
      for (let i = 0; i < rawItems.length && out.length < 80; i++) {
        const it = rawItems[i];
        if (!it || !it.bbox) continue;
        const bx = it.relative ? rect.left + it.bbox.x : it.bbox.x;
        const by = it.relative ? rect.top + it.bbox.y : it.bbox.y;
        out.push({
          role: it.role || 'canvas-node',
          name: truncateStr(String(it.name || it.id || ('item-' + i)), 80),
          source: 'custom-adapter',
          canvasLabel,
          bbox: {
            x: Math.round(bx),
            y: Math.round(by),
            width: Math.max(4, Math.round(it.bbox.width)),
            height: Math.max(4, Math.round(it.bbox.height)),
          },
          interactive: it.interactive !== false,
          ...(it.value !== undefined ? { value: String(it.value) } : {}),
          ...(it.meta ? { meta: it.meta } : {}),
          canvasEl: cv,
        });
      }
    } catch {}
    return out;
  }

  function snapshot(options = {}) {
    const flutterSemanticsActivated = tryActivateFlutterSemantics();
    ensureIpcHook();
    const maxElements = options.maxElements || 250;
    const maxTextNodes = options.maxTextNodes ?? 200;
    const includeLayoutAudit = options.includeLayoutAudit !== false;
    const includeTreeBbox = Boolean(options.includeTreeBbox);

    const labelForMap = new Map();
    const labelEls = document.querySelectorAll('label[for]');
    for (let i = 0; i < labelEls.length; i++) {
      const lbl = labelEls[i];
      const f = lbl.getAttribute('for');
      if (f && !labelForMap.has(f)) {
        const t = fastText(lbl, 120);
        if (t) labelForMap.set(f, t);
      }
    }

    const topLayerEl = detectActiveTopLayerElement();
    const activeTopLayer = topLayerEl
      ? {
          role: getImplicitRole(topLayerEl) === 'generic' ? 'dialog' : getImplicitRole(topLayerEl),
          ...(getAccessibleName(topLayerEl, labelForMap)
            ? { name: truncateStr(getAccessibleName(topLayerEl, labelForMap), 80) }
            : {}),
        }
      : undefined;

    let rootEl = document.body;
    if (options.scope === 'top-layer' && topLayerEl) {
      rootEl = topLayerEl;
    } else if (options.scope && options.scope !== 'top-layer') {
      rootEl = document.querySelector(options.scope);
    } else if (options.preferTopLayer && topLayerEl) {
      rootEl = topLayerEl;
    }

    if (!rootEl) {
      throw new Error('Scope selector not found: ' + options.scope);
    }

    refMap = new Map();
    elToRef = new WeakMap();
    const elements = [];
    const scrollables = [];
    const scrollableEls = [];
    const layoutIssues = [];
    const roleNameCounter = new Map();
    const interactiveElsForHitTest = [];
    let totalNodes = 0;
    let emittedTextNodes = 0;
    let omittedTextNodes = 0;
    let activeElementRef = undefined;
    const activeEl = document.activeElement;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const rootClip = { left: 0, top: 0, right: vw, bottom: vh };

    function registerInteractive(el, cs, preRect, clipRect) {
      if (elements.length >= maxElements) return null;
      const role = getImplicitRole(el);
      const effectiveRole = role === 'generic' ? 'button' : role;
      const name = getAccessibleName(el, labelForMap);
      const ref = '@e' + (elements.length + 1);
      const rect = preRect || el.getBoundingClientRect();
      if (rect.width <= 0.5 && rect.height <= 0.5 && cs.display !== 'contents') return null;

      const clip = clipRect || rootClip;
      const vis = getVisibleRect(rect, clip);
      const inViewport = vis.width > 1 && vis.height > 1;
      const testId = getTestId(el);
      const value = getElementValue(el);
      const truncated =
        el.scrollWidth > el.clientWidth + 3 &&
        cs.overflowX !== 'visible' &&
        (el.tagName === 'BUTTON' || el.tagName === 'A' || effectiveRole === 'tab');

      const disabled = Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true');
      const checkedAttr = el.getAttribute('aria-checked');
      const checked =
        el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio')
          ? Boolean(el.checked)
          : checkedAttr === 'true'
          ? true
          : checkedAttr === 'false'
          ? false
          : undefined;
      const selectedAttr = el.getAttribute('aria-selected');
      const selected = selectedAttr === 'true' ? true : selectedAttr === 'false' ? false : undefined;
      const expandedAttr = el.getAttribute('aria-expanded');
      const expanded = expandedAttr === 'true' ? true : expandedAttr === 'false' ? false : undefined;
      const hasPopupAttr = el.getAttribute('aria-haspopup');
      const hasPopup = hasPopupAttr && hasPopupAttr !== 'false' ? hasPopupAttr : undefined;
      const pressedAttr = el.getAttribute('aria-pressed');
      const pressed = pressedAttr === 'true' ? true : pressedAttr === 'false' ? false : undefined;
      const current = el.getAttribute('aria-current') || undefined;
      const focused = activeEl === el;
      const invalid = el.getAttribute('aria-invalid') === 'true' || (typeof el.matches === 'function' && el.matches(':invalid') && el.value !== '');

      if (focused) activeElementRef = ref;

      const key = effectiveRole + '::' + name;
      const idx = roleNameCounter.get(key) || 0;
      roleNameCounter.set(key, idx + 1);

      const states = {
        inViewport,
        ...(disabled ? { disabled: true } : {}),
        ...(checked !== undefined ? { checked } : {}),
        ...(selected !== undefined ? { selected } : {}),
        ...(expanded !== undefined ? { expanded } : {}),
        ...(hasPopup ? { hasPopup } : {}),
        ...(pressed !== undefined ? { pressed } : {}),
        ...(el.readOnly ? { readonly: true } : {}),
        ...(el.required || el.getAttribute('aria-required') === 'true' ? { required: true } : {}),
        ...(invalid ? { invalid: true } : {}),
        ...(focused ? { focused: true } : {}),
        ...(current ? { current } : {}),
        ...(truncated ? { truncated: true } : {}),
      };

      const item = {
        ref,
        role: effectiveRole,
        tag: el.tagName.toLowerCase(),
        name,
        ...(value !== undefined ? { value } : {}),
        ...(el.placeholder ? { placeholder: truncateStr(el.placeholder, 80) } : {}),
        ...(el.tagName === 'A' && el.getAttribute('href') ? { href: truncateStr(el.getAttribute('href'), 120) } : {}),
        ...(testId ? { testId } : {}),
        states,
        bbox: {
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        },
        locator: {
          ...(testId ? { testId } : {}),
          role: effectiveRole,
          ...(name ? { name } : {}),
          tag: el.tagName.toLowerCase(),
          css: buildCssHint(el),
          ...(idx > 0 ? { index: idx } : {}),
        },
      };

      refMap.set(ref, el);
      elToRef.set(el, ref);
      elements.push(item);

      if (includeLayoutAudit) {
        if (inViewport && vis.width >= 2 && vis.height >= 2) {
          interactiveElsForHitTest.push({ el, item, rect, clip, disabled });
        }
        if (truncated) {
          layoutIssues.push({
            type: 'truncated',
            severity: 'warning',
            ref,
            target: effectiveRole + (name ? ' "' + name + '"' : ''),
            detail: 'Text overflows width (' + el.scrollWidth + 'px > ' + el.clientWidth + 'px)',
            bbox: item.bbox,
          });
        }
        if (focused && !inViewport) {
          layoutIssues.push({
            type: 'offscreen_focused',
            severity: 'warning',
            ref,
            target: effectiveRole + (name ? ' "' + name + '"' : ''),
            detail: 'Focused element is outside viewport',
            bbox: item.bbox,
          });
        }
      }

      return item;
    }

    function buildFlags(item) {
      const f = [];
      const s = item.states;
      if (s.disabled) f.push('disabled');
      if (s.checked === true) f.push('checked');
      if (s.checked === false) f.push('unchecked');
      if (s.selected === true) f.push('selected');
      if (s.expanded === true) f.push('expanded');
      if (s.expanded === false) f.push('collapsed');
      if (s.hasPopup) f.push('haspopup=' + s.hasPopup);
      if (s.pressed === true) f.push('pressed');
      if (s.readonly) f.push('readonly');
      if (s.required) f.push('required');
      if (s.invalid) f.push('invalid');
      if (s.focused) f.push('focused');
      if (s.current) f.push('current=' + s.current);
      if (!s.inViewport) f.push('offscreen');
      if (s.occludedBy) f.push('occluded:' + s.occludedBy);
      if (s.truncated) f.push('truncated');
      return f;
    }

    function roundNodeBox(el, preRect) {
      if (!includeTreeBbox) return undefined;
      try {
        const r = preRect || el.getBoundingClientRect();
        if (!r || (r.width <= 0.5 && r.height <= 0.5)) return undefined;
        return {
          x: Math.round(r.x),
          y: Math.round(r.y),
          width: Math.round(r.width),
          height: Math.round(r.height),
        };
      } catch {
        return undefined;
      }
    }

    function shouldEmitTextNode(el, preRect, curClip, inScrollContainer) {
      if (inScrollContainer) {
        const rect = preRect || el.getBoundingClientRect();
        const vis = getVisibleRect(rect, curClip);
        if (!(vis.width > 1 && vis.height > 1)) {
          omittedTextNodes++;
          return false;
        }
      }
      if (emittedTextNodes >= maxTextNodes) {
        omittedTextNodes++;
        return false;
      }
      emittedTextNodes++;
      return true;
    }

    function walk(el, depth, clipRect, inScrollContainer = false) {
      if (!el || el.nodeType !== 1 || depth > 40) return [];
      const tag = el.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'META' || tag === 'LINK' || tag === 'SVG') {
        return [];
      }

      const cs = window.getComputedStyle(el);
      const visRes = isVisibleInWalk(el, cs);
      if (!visRes) return [];
      const preRect = visRes === true ? null : visRes;
      totalNodes++;

      const curClip = cs.position === 'fixed' ? rootClip : clipRect;
      let childClip = curClip;
      if (el !== document.body && el !== document.documentElement && cs.display !== 'contents') {
        const clipX = CLIP_OVERFLOW_VALUES.has(cs.overflowX);
        const clipY = CLIP_OVERFLOW_VALUES.has(cs.overflowY);
        if (clipX || clipY) {
          const clipBox = preRect || el.getBoundingClientRect();
          childClip = intersectClip(curClip, clipBox, clipX, clipY);
        }
      }

      if (includeLayoutAudit && tag === 'IMG' && el.complete && el.naturalWidth === 0) {
        layoutIssues.push({
          type: 'broken_image',
          severity: 'error',
          target: 'img' + (el.alt ? ' "' + truncateStr(el.alt, 50) + '"' : ''),
          detail: 'src=' + truncateStr(el.getAttribute('src') || '(empty)', 100),
        });
      }

      const isScrollableContainer =
        (cs.overflowY === 'auto' || cs.overflowY === 'scroll' || cs.overflowX === 'auto' || cs.overflowX === 'scroll') &&
        (el.scrollHeight > el.clientHeight + 20 || el.scrollWidth > el.clientWidth + 20);
      const childInScroll = inScrollContainer || isScrollableContainer;

      if (isScrollableContainer && scrollables.length < 10) {
        scrollables.push({
          label: el.getAttribute('aria-label') || getTestId(el) || getImplicitRole(el) + '(' + tag.toLowerCase() + ')',
          scrollTop: Math.round(el.scrollTop),
          maxScrollTop: Math.round(el.scrollHeight - el.clientHeight),
          scrollLeft: Math.round(el.scrollLeft),
          maxScrollLeft: Math.round(el.scrollWidth - el.clientWidth),
        });
        scrollableEls.push(el);
      }

      const role = getImplicitRole(el);

      if (
        inScrollContainer &&
        elements.length >= maxElements &&
        !DIALOG_ROLES.has(role) &&
        !ALERT_ROLES.has(role)
      ) {
        const rect = preRect || el.getBoundingClientRect();
        const vis = getVisibleRect(rect, curClip);
        if (!(vis.width > 1 && vis.height > 1)) {
          omittedTextNodes++;
          return [];
        }
      }

      if (tag === 'CANVAS' && el.childElementCount > 0) {
        const cvRect = preRect || el.getBoundingClientRect();
        const cvLabel = el.getAttribute('aria-label') || el.id || getTestId(el) || 'canvas';
        const fallbackChildren = [];
        try {
          const fbEls = el.querySelectorAll(FAST_INTERACTIVE_SELECTOR);
          for (let i = 0; i < fbEls.length; i++) {
            const fb = fbEls[i];
            const fbCs = window.getComputedStyle(fb);
            if (fbCs.display === 'none' || fbCs.visibility === 'hidden') continue;
            const fbRect = fb.getBoundingClientRect();
            const useRect = fbRect.width > 1 && fbRect.height > 1 ? fbRect : cvRect;
            const item = registerInteractive(fb, fbCs, useRect, curClip);
            if (item) {
              fallbackChildren.push({
                kind: 'interactive',
                role: item.role,
                ref: item.ref,
                _item: item,
                ...(item.name ? { name: item.name } : {}),
                ...(item.value !== undefined ? { value: item.value } : {}),
                ...(item.testId ? { testId: item.testId } : {}),
                ...(includeTreeBbox ? { bbox: item.bbox } : {}),
              });
            }
          }
        } catch {}
        if (fallbackChildren.length > 0) {
          return [{
            kind: 'group',
            role: 'canvas-fallback',
            name: truncateStr(cvLabel, 60),
            children: fallbackChildren,
          }];
        }
      }

      if (isInteractiveElement(el, cs, preRect)) {
        const item = registerInteractive(el, cs, preRect, curClip);
        if (!item) return [];
        const keepChildren = !NATIVE_INTERACTIVE_TAGS.has(tag) && hasInteractiveDescendant(el);
        let nestedChildren = [];
        if (keepChildren) {
          const childElements = el.shadowRoot ? el.shadowRoot.children : el.children;
          for (let i = 0; i < childElements.length; i++) {
            const res = walk(childElements[i], depth + 1, childClip, childInScroll);
            if (res.length > 0) nestedChildren.push(...res);
          }
        }
        return [{
          kind: 'interactive',
          role: item.role,
          ref: item.ref,
          _item: item,
          ...(item.name ? { name: item.name } : {}),
          ...(item.value !== undefined ? { value: item.value } : {}),
          ...(item.placeholder && item.placeholder !== item.name ? { placeholder: item.placeholder } : {}),
          ...(item.testId ? { testId: item.testId } : {}),
          ...(includeTreeBbox ? { bbox: item.bbox } : {}),
          ...(nestedChildren.length > 0 ? { children: nestedChildren } : {}),
        }];
      }

      const childElements = el.shadowRoot ? el.shadowRoot.children : el.children;
      let childNodes = [];
      for (let i = 0; i < childElements.length; i++) {
        const res = walk(childElements[i], depth + 1, childClip, childInScroll);
        if (res.length > 0) childNodes.push(...res);
      }

      if (DIALOG_ROLES.has(role) || el.getAttribute('aria-modal') === 'true') {
        const name = el.getAttribute('aria-label') || getAccessibleName(el, labelForMap);
        const ownText = childNodes.length === 0 ? fastText(el, 160) : '';
        const box = roundNodeBox(el, preRect);
        return [{
          kind: 'dialog',
          role: role === 'generic' ? 'dialog' : role,
          ...(name ? { name: truncateStr(name, 80) } : {}),
          ...(ownText ? { text: ownText } : {}),
          ...(box ? { bbox: box } : {}),
          ...(childNodes.length > 0 ? { children: childNodes } : {}),
        }];
      }

      if (
        ALERT_ROLES.has(role) ||
        el.getAttribute('aria-live') === 'assertive' ||
        el.hasAttribute('data-sonner-toast')
      ) {
        const text = fastText(el, 160);
        if (!text && childNodes.length === 0) return [];
        const box = roundNodeBox(el, preRect);
        return [{
          kind: 'alert',
          role: role === 'generic' ? 'alert' : role,
          ...(box ? { bbox: box } : {}),
          ...(childNodes.length === 0 ? { text } : { children: childNodes }),
        }];
      }

      if (role === 'heading') {
        const text = fastText(el, 120);
        if (!text && childNodes.length === 0) return [];
        const level = /^H([1-6])$/.test(tag) ? Number(tag[1]) : Number(el.getAttribute('aria-level') || 2);
        const box = roundNodeBox(el, preRect);
        return [{
          kind: 'heading',
          role: 'heading',
          level,
          ...(text ? { text } : {}),
          ...(box ? { bbox: box } : {}),
          ...(childNodes.length > 0 ? { children: childNodes } : {}),
        }];
      }

      if (role === 'table' || role === 'grid') {
        const cap = el.querySelector('caption');
        const name = el.getAttribute('aria-label') || (cap && fastText(cap, 80)) || undefined;
        const box = roundNodeBox(el, preRect);
        return [{
          kind: 'table',
          role,
          ...(name ? { name } : {}),
          ...(box ? { bbox: box } : {}),
          children: childNodes,
        }];
      }
      if (role === 'row') {
        const cellTexts = [];
        for (let i = 0; i < el.children.length; i++) {
          const c = el.children[i];
          if (!hasInteractiveDescendant(c) && !NATIVE_INTERACTIVE_TAGS.has(c.tagName)) {
            const t = fastText(c, 60);
            if (t) cellTexts.push(t);
          }
        }
        if (cellTexts.length === 0 && childNodes.length === 0) return [];
        if (childNodes.length === 0 && !shouldEmitTextNode(el, preRect, curClip, inScrollContainer)) {
          return [];
        }
        const box = roundNodeBox(el, preRect);
        return [{
          kind: 'row',
          role: 'row',
          ...(cellTexts.length > 0 ? { text: cellTexts.join(' | ') } : {}),
          ...(box ? { bbox: box } : {}),
          ...(childNodes.length > 0 ? { children: childNodes } : {}),
        }];
      }

      if (LANDMARK_ROLES.has(role)) {
        const box = roundNodeBox(el, preRect);
        if (childNodes.length === 0) {
          const fallbackText = fastText(el, 120);
          if (!fallbackText) return [];
          return [{
            kind: 'landmark',
            role,
            ...(el.getAttribute('aria-label') ? { name: truncateStr(el.getAttribute('aria-label'), 80) } : {}),
            ...(box ? { bbox: box } : {}),
            text: fallbackText,
          }];
        }
        return [{
          kind: 'landmark',
          role,
          ...(el.getAttribute('aria-label') ? { name: truncateStr(el.getAttribute('aria-label'), 80) } : {}),
          ...(box ? { bbox: box } : {}),
          children: childNodes,
        }];
      }

      const ownText = getDirectOwnText(el);
      if (ownText && childNodes.length === 0) {
        if (!shouldEmitTextNode(el, preRect, curClip, inScrollContainer)) {
          return [];
        }
        const box = roundNodeBox(el, preRect);
        return [{
          kind: 'text',
          role: tag.toLowerCase(),
          text: ownText,
          ...(box ? { bbox: box } : {}),
        }];
      }
      if (ownText && childNodes.length > 0) {
        if (!shouldEmitTextNode(el, preRect, curClip, inScrollContainer)) {
          return childNodes;
        }
        const box = roundNodeBox(el, preRect);
        return [{ kind: 'text', role: tag.toLowerCase(), text: ownText, ...(box ? { bbox: box } : {}) }, ...childNodes];
      }

      return childNodes;
    }

    const tree = walk(rootEl, 0, rootClip, false);

    // Run occlusion hit-testing AFTER walk so Blink serves from cached layout without flush
    if (includeLayoutAudit) {
      for (const rec of interactiveElsForHitTest) {
        const occ = checkOcclusion(rec.el, rec.rect, true, rec.clip);
        if (occ.occludedBy) {
          rec.item.states.occludedBy = occ.occludedBy;
          if (!rec.disabled) {
            layoutIssues.push({
              type: 'occluded',
              severity: 'error',
              ref: rec.item.ref,
              target: rec.item.role + (rec.item.name ? ' "' + rec.item.name + '"' : ''),
              detail: 'Covered by ' + occ.occludedBy,
              bbox: rec.item.bbox,
            });
          }
        }
      }
    }

    // Finalize flags on interactive tree nodes and drop internal _item reference
    function finalizeTree(nodes) {
      for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        if (n._item) {
          const flags = buildFlags(n._item);
          if (flags.length > 0) n.flags = flags;
          delete n._item;
        }
        if (n.children) finalizeTree(n.children);
      }
    }
    finalizeTree(tree);

    const docEl = document.scrollingElement || document.documentElement;
    if (docEl && docEl.scrollHeight > vh + 20) {
      scrollables.unshift({
        label: 'page',
        scrollTop: Math.round(docEl.scrollTop),
        maxScrollTop: Math.round(docEl.scrollHeight - vh),
        scrollLeft: Math.round(docEl.scrollLeft),
        maxScrollLeft: Math.round(Math.max(0, docEl.scrollWidth - vw)),
      });
    }

    lastSnapshotElements = elements;
    lastScrollableEls = scrollableEls;

    const canvasRegions = [];
    const canvasNodes = [];
    canvasNodeMap = new Map();
    const collectedCanvasItems = [];
    try {
      const canvases = document.querySelectorAll('canvas');
      for (let i = 0; i < canvases.length && canvasRegions.length < 8; i++) {
        const cv = canvases[i];
        const r = cv.getBoundingClientRect();
        if (r.width >= 40 && r.height >= 40 && r.bottom > 0 && r.right > 0 && r.top < vh && r.left < vw) {
          const lbl = cv.getAttribute('aria-label') || cv.id || cv.getAttribute('data-testid') || '';
          const canvasLabel = lbl ? truncateStr(lbl, 60) : ('canvas#' + i);
          if (r.width >= 80 && r.height >= 60 && canvasRegions.length < 5) {
            canvasRegions.push({
              x: Math.round(r.left),
              y: Math.round(r.top),
              width: Math.round(r.width),
              height: Math.round(r.height),
              tag: 'canvas',
              ...(lbl ? { label: truncateStr(lbl, 60) } : {}),
            });
          }

          const custom = extractCustomAdapterNodes(cv, r, canvasLabel);
          const fw = custom.length > 0 ? [] : extractFrameworkCanvasNodes(cv, r, canvasLabel);
          const stream = custom.length === 0 && fw.length === 0 ? extractCanvas2DStreamNodes(cv, r, canvasLabel) : [];
          const probed = custom.length === 0 && fw.length === 0 && stream.length === 0 ? (probedCanvasHotspots.get(cv) || []) : [];
          const picked = custom.length > 0 ? custom : fw.length > 0 ? fw : stream.length > 0 ? stream : probed;
          for (const item of picked) {
            if (collectedCanvasItems.length >= 150) break;
            collectedCanvasItems.push(item);
          }
        }
      }
    } catch {}

    for (let i = 0; i < collectedCanvasItems.length; i++) {
      const rawItem = collectedCanvasItems[i];
      const ref = '@c' + (i + 1);
      const node = {
        ref,
        role: rawItem.role,
        name: rawItem.name,
        source: rawItem.source,
        ...(rawItem.canvasLabel ? { canvasLabel: rawItem.canvasLabel } : {}),
        bbox: rawItem.bbox,
        ...(rawItem.interactive !== undefined ? { interactive: rawItem.interactive } : {}),
        ...(rawItem.value !== undefined ? { value: rawItem.value } : {}),
        ...(rawItem.meta ? { meta: rawItem.meta } : {}),
      };
      canvasNodes.push(node);
      canvasNodeMap.set(ref, {
        node,
        canvasEl: rawItem.canvasEl,
        echartsInst: rawItem.echartsInst,
      });
    }
    lastCanvasNodes = canvasNodes;

    let coordinateFallbackHint;
    if (canvasNodes.length > 0) {
      coordinateFallbackHint =
        'Canvas semantic node(s) extracted (' +
        canvasNodes.length +
        ': ' +
        canvasNodes.slice(0, 4).map((c) => c.ref + ' ' + c.role + ' "' + c.name + '"').join(', ') +
        (canvasNodes.length > 4 ? '…' : '') +
        '). Target @cN directly via ui_act, or use click_point/drag_point if targeting unmapped graphics.';
    } else if (canvasRegions.length > 0) {
      coordinateFallbackHint =
        'Canvas region(s) detected: ' +
        canvasRegions
          .map((c) => (c.label || c.tag) + '@(' + c.x + ',' + c.y + ' ' + c.width + 'x' + c.height + ')')
          .join(', ') +
        '. Try ui_query({ probeCanvasHotspots: true }) or ui_act click_point/drag_point if semantic controls are not exposed.';
    } else if (elements.length === 0 && totalNodes > 0) {
      coordinateFallbackHint =
        'No interactive semantic controls detected; use ui_act click_point/drag_point with viewport coordinates if targeting custom-rendered UI.';
    }

    const route = (window.location.pathname || '/') + (window.location.hash || '') + (window.location.search || '');
    return {
      capturedAt: Date.now(),
      title: document.title || '',
      url: window.location.href,
      route,
      viewport: { width: vw, height: vh },
      ...(activeElementRef ? { activeElementRef } : {}),
      ...(activeTopLayer ? { activeTopLayer } : {}),
      tree,
      elements,
      ...(canvasNodes.length > 0 ? { canvasNodes } : {}),
      scrollables,
      layoutIssues: layoutIssues.slice(0, 30),
      stats: {
        totalInteractive: elements.length,
        visibleInteractive: elements.filter((e) => e.states.inViewport).length,
        totalNodes,
        ...(omittedTextNodes > 0 ? { omittedTextNodes } : {}),
        ...(canvasNodes.length > 0 ? { canvasNodeCount: canvasNodes.length } : {}),
        ...(flutterSemanticsActivated ? { flutterSemanticsActivated: true } : {}),
        ...(canvasRegions.length > 0 ? { canvasRegions } : {}),
        ...(coordinateFallbackHint ? { coordinateFallbackHint } : {}),
      },
    };
  }

  function collectAllInteractive() {
    const all = [];
    function scan(root) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      let node = walker.nextNode();
      while (node) {
        const tag = node.tagName;
        if (tag !== 'SCRIPT' && tag !== 'STYLE' && tag !== 'SVG' && tag !== 'NOSCRIPT') {
          const cs = window.getComputedStyle(node);
          if (isElementVisible(node, cs) && isInteractiveElement(node, cs)) {
            all.push(node);
          }
          if (node.shadowRoot) scan(node.shadowRoot);
        }
        node = walker.nextNode();
      }
    }
    if (document.body) scan(document.body);
    return all;
  }

  const FAST_INTERACTIVE_SELECTOR =
    INTERACTIVE_DESCENDANT_SELECTOR + ', [tabindex]:not([tabindex="-1"]), [onclick], [contenteditable="true"]';

  function matchCandidateList(candidates, targetRole, nameCandidates, index) {
    const precomputed = candidates.map((el) => {
      const r = getImplicitRole(el);
      return {
        el,
        role: r === 'generic' ? 'button' : r,
        nameLower: getAccessibleName(el).toLowerCase(),
      };
    });

    for (const candidateName of (nameCandidates.length > 0 ? nameCandidates : [null])) {
      const exact = [];
      for (let i = 0; i < precomputed.length; i++) {
        const c = precomputed[i];
        if (targetRole && c.role !== targetRole) continue;
        if (candidateName && c.nameLower !== candidateName) continue;
        exact.push(c.el);
      }
      if (exact.length > 0) {
        return exact[index || 0] || exact[0];
      }
    }

    for (const candidateName of nameCandidates) {
      const fuzzy = [];
      for (let i = 0; i < precomputed.length; i++) {
        const c = precomputed[i];
        if (targetRole && c.role !== targetRole) continue;
        if (c.nameLower.includes(candidateName)) fuzzy.push(c.el);
      }
      if (fuzzy.length > 0) {
        return fuzzy[index || 0] || fuzzy[0];
      }
    }
    return null;
  }

  function findByRefOrLocator(target) {
    if (!target) return null;
    if (target.ref) {
      const el = refMap.get(target.ref);
      if (el && el.isConnected) {
        return { el, resolvedRef: target.ref };
      }
    }

    const loc = target.locator;
    if (!loc) return null;

    if (loc.testId) {
      const esc = CSS.escape(loc.testId);
      const matches = Array.from(
        document.querySelectorAll('[data-testid="' + esc + '"], [data-test-id="' + esc + '"], [data-cy="' + esc + '"]')
      ).filter((el) => isElementVisible(el));
      if (matches.length > 0) {
        const el = matches[loc.index || 0] || matches[0];
        return { el, resolvedRef: elToRef.get(el) };
      }
    }

    if (loc.role || loc.name || (Array.isArray(loc.nameAliases) && loc.nameAliases.length > 0)) {
      const targetRole = loc.role ? loc.role.toLowerCase() : null;
      const nameCandidates = [];
      if (loc.name) nameCandidates.push(loc.name.trim().toLowerCase());
      if (Array.isArray(loc.nameAliases)) {
        for (const a of loc.nameAliases) {
          const al = String(a).trim().toLowerCase();
          if (al && !nameCandidates.includes(al)) nameCandidates.push(al);
        }
      }

      // Fast path 1: search cached refMap elements first (O(K), zero DOM walk)
      if (refMap.size > 0) {
        const cached = [];
        for (const el of refMap.values()) {
          if (el.isConnected && isElementVisible(el)) cached.push(el);
        }
        const hitCached = matchCandidateList(cached, targetRole, nameCandidates, loc.index);
        if (hitCached) return { el: hitCached, resolvedRef: elToRef.get(hitCached) };
      }

      // Fast path 2: native C++ selector match
      const nativeCandidates = Array.from(document.querySelectorAll(FAST_INTERACTIVE_SELECTOR)).filter((el) =>
        isElementVisible(el)
      );
      const hitNative = matchCandidateList(nativeCandidates, targetRole, nameCandidates, loc.index);
      if (hitNative) return { el: hitNative, resolvedRef: elToRef.get(hitNative) };

      // Fallback 3: full TreeWalker for custom cursor:pointer divs
      const allCandidates = collectAllInteractive();
      const hitAll = matchCandidateList(allCandidates, targetRole, nameCandidates, loc.index);
      if (hitAll) return { el: hitAll, resolvedRef: elToRef.get(hitAll) };
    }

    if (loc.css) {
      try {
        const matches = Array.from(document.querySelectorAll(loc.css)).filter((el) => isElementVisible(el));
        if (matches.length > 0) {
          const el = matches[loc.index || 0] || matches[0];
          return { el, resolvedRef: elToRef.get(el) };
        }
      } catch {}
    }

    return null;
  }

  function resolveElementDomNode(target) {
    if (target && (target.ref || target.locator)) {
      const found = findByRefOrLocator(target);
      if (found && found.el) return found.el;
      if (target.locator && target.locator.css) {
        try {
          const direct = document.querySelector(target.locator.css);
          if (direct) return direct;
        } catch {}
      }
      return null;
    }
    return document.querySelector('input[type="file"]');
  }

  function resolveCanvasTarget(target) {
    if (!target) return null;
    if (target.ref && canvasNodeMap.has(target.ref)) {
      return canvasNodeMap.get(target.ref);
    }
    const loc = target.locator;
    if (!loc || lastCanvasNodes.length === 0) return null;
    const roleLower = loc.role ? loc.role.toLowerCase() : null;
    const names = [];
    if (loc.name) names.push(loc.name.trim().toLowerCase());
    if (Array.isArray(loc.nameAliases)) {
      for (const a of loc.nameAliases) {
        const s = String(a).trim().toLowerCase();
        if (s && !names.includes(s)) names.push(s);
      }
    }
    const exact = [];
    const partial = [];
    for (const entry of canvasNodeMap.values()) {
      const n = entry.node;
      if (roleLower && n.role.toLowerCase() !== roleLower) continue;
      if (names.length === 0) {
        exact.push(entry);
        continue;
      }
      const nl = (n.name || '').toLowerCase();
      if (names.some((q) => nl === q)) exact.push(entry);
      else if (names.some((q) => nl.includes(q))) partial.push(entry);
    }
    const pool = exact.length > 0 ? exact : partial;
    if (pool.length === 0) return null;
    return pool[loc.index || 0] || pool[0];
  }

  function dispatchCanvasSemanticAction(ref, action) {
    const rec = canvasNodeMap.get(ref);
    if (!rec || !rec.echartsInst || typeof rec.echartsInst.dispatchAction !== 'function') {
      return { ok: false };
    }
    const meta = rec.node.meta || {};
    try {
      if (action === 'hover') {
        rec.echartsInst.dispatchAction({
          type: 'highlight',
          ...(meta.seriesIndex !== undefined ? { seriesIndex: meta.seriesIndex } : {}),
          ...(meta.dataIndex !== undefined ? { dataIndex: meta.dataIndex } : {}),
          ...(meta.seriesName ? { seriesName: meta.seriesName } : {}),
          name: rec.node.name,
        });
        return { ok: true, method: 'echarts.highlight' };
      }
      if (action === 'click') {
        rec.echartsInst.dispatchAction({
          type: 'showTip',
          ...(meta.seriesIndex !== undefined ? { seriesIndex: meta.seriesIndex } : {}),
          ...(meta.dataIndex !== undefined ? { dataIndex: meta.dataIndex } : {}),
          name: rec.node.name,
        });
        return { ok: true, method: 'echarts.showTip' };
      }
    } catch {}
    return { ok: false };
  }

  function sampleCanvasCursorAndTooltip(canvasIndex = 0) {
    const canvases = Array.from(document.querySelectorAll('canvas')).filter((cv) => {
      const r = cv.getBoundingClientRect();
      return r.width >= 80 && r.height >= 60;
    });
    const cv = canvases[canvasIndex];
    if (!cv) return { cursor: 'default', tooltipText: '' };
    const cursor = window.getComputedStyle(cv).cursor || 'default';
    let tooltipText = '';
    try {
      const tips = document.querySelectorAll(
        '[role="tooltip"], .tooltip, [data-tooltip], [data-radix-popper-content-wrapper]'
      );
      for (let i = 0; i < tips.length; i++) {
        if (isElementVisible(tips[i])) {
          const t = fastText(tips[i], 100);
          if (t) {
            tooltipText = t;
            break;
          }
        }
      }
    } catch {}
    return { cursor, tooltipText };
  }

  function registerProbedCanvasHotspots(canvasIndex = 0, hotspots = []) {
    const canvases = Array.from(document.querySelectorAll('canvas')).filter((cv) => {
      const r = cv.getBoundingClientRect();
      return r.width >= 80 && r.height >= 60;
    });
    const cv = canvases[canvasIndex];
    if (!cv) return 0;
    const mapped = (Array.isArray(hotspots) ? hotspots : []).map((h) => ({
      role: h.role || 'canvas-hotspot',
      name: truncateStr(String(h.name || 'hotspot'), 80),
      source: 'cursor-probe',
      canvasLabel: cv.getAttribute('aria-label') || cv.id || ('canvas#' + canvasIndex),
      bbox: h.bbox,
      interactive: true,
      canvasEl: cv,
    }));
    probedCanvasHotspots.set(cv, mapped);
    return mapped.length;
  }

  function prepareForInteraction(target) {
    if (target && target.ref && String(target.ref).startsWith('@c')) {
      const cHit = resolveCanvasTarget(target);
      if (!cHit) return { found: false };
      if (cHit.canvasEl && cHit.canvasEl.isConnected) {
        try {
          cHit.canvasEl.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        } catch {}
      }
      const b = cHit.node.bbox;
      return {
        found: true,
        isCanvasNode: true,
        canvasSource: cHit.node.source,
        ref: cHit.node.ref,
        tag: 'canvas',
        role: cHit.node.role,
        name: cHit.node.name,
        disabled: false,
        inViewport: true,
        bbox: b,
        center: {
          x: Math.round(b.x + b.width / 2),
          y: Math.round(b.y + b.height / 2),
        },
        locator: {
          role: cHit.node.role,
          name: cHit.node.name,
          tag: 'canvas',
        },
      };
    }

    const found = findByRefOrLocator(target);
    if (!found) {
      const cHit = resolveCanvasTarget(target);
      if (cHit) {
        if (cHit.canvasEl && cHit.canvasEl.isConnected) {
          try {
            cHit.canvasEl.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
          } catch {}
        }
        const b = cHit.node.bbox;
        return {
          found: true,
          isCanvasNode: true,
          canvasSource: cHit.node.source,
          ref: cHit.node.ref,
          tag: 'canvas',
          role: cHit.node.role,
          name: cHit.node.name,
          disabled: false,
          inViewport: true,
          bbox: b,
          center: {
            x: Math.round(b.x + b.width / 2),
            y: Math.round(b.y + b.height / 2),
          },
          locator: {
            role: cHit.node.role,
            name: cHit.node.name,
            tag: 'canvas',
          },
        };
      }
      return { found: false };
    }
    const { el, resolvedRef } = found;
    const parentCanvas = typeof el.closest === 'function' ? el.closest('canvas') : null;
    const isCanvasFallback = Boolean(parentCanvas && parentCanvas !== el);
    const scrollTargetEl = isCanvasFallback ? parentCanvas : el;
    try {
      scrollTargetEl.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    } catch {}

    let rect = el.getBoundingClientRect();
    if (isCanvasFallback && rect.width <= 0.5 && rect.height <= 0.5 && parentCanvas) {
      rect = parentCanvas.getBoundingClientRect();
    }
    const occ = isCanvasFallback
      ? checkOcclusion(parentCanvas, rect, true)
      : checkOcclusion(el, rect, true);
    const role = getImplicitRole(el);
    const effectiveRole = role === 'generic' ? 'button' : role;
    const name = getAccessibleName(el);
    const testId = getTestId(el);

    return {
      found: true,
      ...(isCanvasFallback ? { isCanvasFallback: true } : {}),
      ref: resolvedRef,
      tag: el.tagName.toLowerCase(),
      role: effectiveRole,
      name,
      disabled: Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true'),
      checked:
        el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio')
          ? Boolean(el.checked)
          : el.getAttribute('aria-checked') === 'true',
      inViewport: occ.inViewport,
      occludedBy: isCanvasFallback ? undefined : occ.occludedBy,
      bbox: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      center: {
        x: Math.round(rect.left + rect.width / 2),
        y: Math.round(rect.top + rect.height / 2),
      },
      locator: {
        ...(testId ? { testId } : {}),
        role: effectiveRole,
        ...(name ? { name } : {}),
        tag: el.tagName.toLowerCase(),
        css: buildCssHint(el),
      },
    };
  }

  function activateCanvasFallback(target) {
    const found = findByRefOrLocator(target);
    if (!found || !found.el) return false;
    try {
      if (typeof found.el.focus === 'function') found.el.focus();
    } catch {}
    try {
      if (typeof found.el.click === 'function') {
        found.el.click();
        return true;
      }
    } catch {}
    return false;
  }

  function prepareAndGetIpc(target) {
    return {
      lastIpcId: getLastIpcId(),
      target: target ? prepareForInteraction(target) : null,
    };
  }

  function resolveEditorNode(target) {
    let el = null;
    if (target && (target.ref || target.locator)) {
      const found = findByRefOrLocator(target);
      if (found) el = found.el;
    }
    if (!el) {
      el = document.querySelector('.cm-editor, .monaco-editor, textarea, [contenteditable="true"]');
    }
    if (!el) return null;
    const cmEditor = el.classList.contains('cm-editor') ? el : el.closest('.cm-editor') || el.querySelector('.cm-editor');
    if (cmEditor) return { kind: 'codemirror', root: cmEditor, contentEl: cmEditor.querySelector('.cm-content') || cmEditor };
    const monacoEditor = el.classList.contains('monaco-editor') ? el : el.closest('.monaco-editor') || el.querySelector('.monaco-editor');
    if (monacoEditor) return { kind: 'monaco', root: monacoEditor, contentEl: monacoEditor.querySelector('textarea') || monacoEditor };
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') return { kind: 'textarea', root: el, contentEl: el };
    if (el.getAttribute('contenteditable') === 'true') return { kind: 'contenteditable', root: el, contentEl: el };
    return null;
  }

  function getEditorContent(target) {
    const ed = resolveEditorNode(target);
    if (!ed) return { ok: false, error: 'Editor element not found' };
    if (ed.kind === 'codemirror') {
      const view = (ed.contentEl && ed.contentEl.cmView && ed.contentEl.cmView.view) || (ed.root && ed.root.cmView && ed.root.cmView.view);
      if (view && view.state && view.state.doc) {
        return { ok: true, kind: 'codemirror', content: view.state.doc.toString() };
      }
      const lines = Array.from(ed.root.querySelectorAll('.cm-line')).map((l) => l.textContent || '');
      return { ok: true, kind: 'codemirror', content: lines.length > 0 ? lines.join('\\n') : fastText(ed.contentEl, 100000) };
    }
    if (ed.kind === 'monaco') {
      const lines = Array.from(ed.root.querySelectorAll('.view-line')).map((l) => l.textContent || '');
      return { ok: true, kind: 'monaco', content: lines.join('\\n') };
    }
    if (ed.kind === 'textarea') {
      return { ok: true, kind: 'textarea', content: ed.contentEl.value || '' };
    }
    return { ok: true, kind: 'contenteditable', content: ed.contentEl.textContent || '' };
  }

  function setEditorContent(target, value) {
    const ed = resolveEditorNode(target);
    if (!ed) return { ok: false, error: 'Editor element not found' };
    const text = String(value ?? '');
    if (ed.kind === 'codemirror') {
      const view = (ed.contentEl && ed.contentEl.cmView && ed.contentEl.cmView.view) || (ed.root && ed.root.cmView && ed.root.cmView.view);
      if (view && typeof view.dispatch === 'function' && view.state && view.state.doc) {
        view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
        return { ok: true, kind: 'codemirror', method: 'cmView.dispatch' };
      }
    }
    if (ed.kind === 'textarea') {
      ed.contentEl.focus();
      const proto = ed.contentEl.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(ed.contentEl, text);
      else ed.contentEl.value = text;
      ed.contentEl.dispatchEvent(new Event('input', { bubbles: true }));
      ed.contentEl.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true, kind: 'textarea', method: 'nativeSetter' };
    }
    if (ed.kind === 'contenteditable') {
      ed.contentEl.focus();
      ed.contentEl.textContent = text;
      ed.contentEl.dispatchEvent(new Event('input', { bubbles: true }));
      return { ok: true, kind: 'contenteditable', method: 'textContent' };
    }
    const rect = ed.contentEl.getBoundingClientRect();
    ed.contentEl.focus();
    return {
      ok: true,
      kind: ed.kind,
      needsCdpReplace: true,
      center: { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) },
    };
  }

  function clearInput(target) {
    const found = findByRefOrLocator(target);
    if (!found) return { ok: false, error: 'Element not found' };
    const { el } = found;
    el.focus();
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(el, '');
      else el.value = '';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true };
    }
    if (el.getAttribute('contenteditable') === 'true') {
      el.textContent = '';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return { ok: true };
    }
    return { ok: false, error: 'Element is not a text input' };
  }

  function setSelectOption(target, value) {
    const found = findByRefOrLocator(target);
    if (!found) return { ok: false, error: 'Element not found' };
    const { el } = found;
    if (el.tagName !== 'SELECT') {
      return { ok: false, isCustomSelect: true };
    }
    const targetLower = String(value).trim().toLowerCase();
    let matchedIdx = -1;
    for (let i = 0; i < el.options.length; i++) {
      const opt = el.options[i];
      if (opt.value === value || opt.text.trim() === value) {
        matchedIdx = i;
        break;
      }
      if (matchedIdx === -1 && (opt.value.toLowerCase() === targetLower || opt.text.trim().toLowerCase().includes(targetLower))) {
        matchedIdx = i;
      }
    }
    if (matchedIdx === -1) {
      const available = Array.from(el.options).map((o) => o.text.trim() + ' (' + o.value + ')').slice(0, 15);
      return { ok: false, error: 'Option "' + value + '" not found. Available: ' + available.join(', ') };
    }
    el.selectedIndex = matchedIdx;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true, selectedText: el.options[matchedIdx].text.trim(), selectedValue: el.options[matchedIdx].value };
  }

  async function selectCustomOption(target, value) {
    const found = findByRefOrLocator(target);
    if (!found) return { ok: false, error: 'Custom select trigger not found' };
    const { el } = found;
    const rect = el.getBoundingClientRect();
    const cx = Math.round(rect.left + rect.width / 2);
    const cy = Math.round(rect.top + rect.height / 2);

    // Open dropdown if not already expanded
    if (el.getAttribute('aria-expanded') !== 'true') {
      dispatchDomMouse('mousedown', cx, cy, 'left', 1);
      dispatchDomMouse('mouseup', cx, cy, 'left', 1);
      await waitForIdle({ maxWaitMs: 250, quietMs: 30, minWaitMs: 16 });
    }

    const targetLower = String(value).trim().toLowerCase();
    const findOption = () => {
      const opts = Array.from(
        document.querySelectorAll('[role="option"], [role="menuitem"], [data-radix-collection-item]')
      ).filter((o) => isElementVisible(o));
      let exact = null;
      let partial = null;
      for (const o of opts) {
        const txt = fastText(o, 120).toLowerCase();
        const dv = (o.getAttribute('data-value') || '').toLowerCase();
        if (txt === targetLower || dv === targetLower) { exact = o; break; }
        if (!partial && (txt.includes(targetLower) || dv.includes(targetLower))) partial = o;
      }
      return { match: exact || partial, available: opts.map((o) => fastText(o, 40)).slice(0, 12) };
    };

    let res = findOption();
    if (!res.match) {
      await new Promise((r) => setTimeout(r, 80));
      res = findOption();
    }
    if (!res.match) {
      return {
        ok: false,
        error: 'Custom option "' + value + '" not found. Available: ' + (res.available.join(', ') || '(none)'),
      };
    }

    const oRect = res.match.getBoundingClientRect();
    const ox = Math.round(oRect.left + oRect.width / 2);
    const oy = Math.round(oRect.top + oRect.height / 2);
    dispatchDomMouse('mousedown', ox, oy, 'left', 1);
    dispatchDomMouse('mouseup', ox, oy, 'left', 1);
    return { ok: true, selectedText: fastText(res.match, 120) };
  }

  function focusElement(target) {
    const found = findByRefOrLocator(target);
    if (!found) return { ok: false, error: 'Element not found' };
    found.el.focus();
    return { ok: true };
  }

  function findPrimaryScrollable() {
    for (let i = 0; i < lastScrollableEls.length; i++) {
      const el = lastScrollableEls[i];
      if (el && el.isConnected && el.scrollHeight - el.clientHeight > 20) {
        return el;
      }
    }
    let best = null;
    let bestScore = 0;
    const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_ELEMENT);
    let el = walker.nextNode();
    while (el) {
      const tag = el.tagName;
      if (tag !== 'SCRIPT' && tag !== 'STYLE' && tag !== 'SVG') {
        const diff = el.scrollHeight - el.clientHeight;
        if (diff > 20 && diff > bestScore) {
          const cs = window.getComputedStyle(el);
          if (cs.overflowY === 'auto' || cs.overflowY === 'scroll') {
            bestScore = diff;
            best = el;
          }
        }
      }
      el = walker.nextNode();
    }
    return best || document.scrollingElement || document.documentElement;
  }

  function scrollTarget(target, direction, amount) {
    const delta = amount || 400;
    const dx = direction === 'right' ? delta : direction === 'left' ? -delta : 0;
    const dy = direction === 'down' ? delta : direction === 'up' ? -delta : 0;

    if (target && (target.ref || target.locator)) {
      const found = findByRefOrLocator(target);
      if (found) {
        const el = found.el;
        const prevTop = el.scrollTop;
        const prevLeft = el.scrollLeft;
        el.scrollBy({ left: dx, top: dy, behavior: 'instant' });
        const maxScrollTop = Math.max(0, Math.round(el.scrollHeight - el.clientHeight));
        const atEnd = dy > 0 ? el.scrollTop >= maxScrollTop - 2 : dy < 0 ? el.scrollTop <= 1 : false;
        return {
          ok: true,
          scrolled: el.scrollTop !== prevTop || el.scrollLeft !== prevLeft,
          atEnd,
          scrollTop: Math.round(el.scrollTop),
          maxScrollTop,
          scrollLeft: Math.round(el.scrollLeft),
        };
      }
    }
    const scroller = findPrimaryScrollable();
    const prevTop = scroller.scrollTop;
    const prevLeft = scroller.scrollLeft;
    scroller.scrollBy({ left: dx, top: dy, behavior: 'instant' });
    const maxScrollTop = Math.max(0, Math.round(scroller.scrollHeight - scroller.clientHeight));
    const atEnd = dy > 0 ? scroller.scrollTop >= maxScrollTop - 2 : dy < 0 ? scroller.scrollTop <= 1 : false;
    return {
      ok: true,
      scrolled: scroller.scrollTop !== prevTop || scroller.scrollLeft !== prevLeft,
      atEnd,
      scrollTop: Math.round(scroller.scrollTop),
      maxScrollTop,
      scrollLeft: Math.round(scroller.scrollLeft),
    };
  }

  function buildSemanticItemQuick(el, tempIdx) {
    const role = getImplicitRole(el);
    const effectiveRole = role === 'generic' ? 'button' : role;
    const name = getAccessibleName(el);
    const rect = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const inViewport = !(rect.right <= 0 || rect.bottom <= 0 || rect.left >= vw || rect.top >= vh);
    const testId = getTestId(el);
    const value = getElementValue(el);
    const ref = elToRef.get(el) || ('@q' + tempIdx);
    const disabled = Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true');
    const checkedAttr = el.getAttribute('aria-checked');
    const checked =
      el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio')
        ? Boolean(el.checked)
        : checkedAttr === 'true'
        ? true
        : checkedAttr === 'false'
        ? false
        : undefined;
    const selectedAttr = el.getAttribute('aria-selected');
    const expandedAttr = el.getAttribute('aria-expanded');
    const pressedAttr = el.getAttribute('aria-pressed');
    const current = el.getAttribute('aria-current') || undefined;

    return {
      ref,
      role: effectiveRole,
      tag: el.tagName.toLowerCase(),
      name,
      ...(value !== undefined ? { value } : {}),
      ...(el.placeholder ? { placeholder: truncateStr(el.placeholder, 80) } : {}),
      ...(testId ? { testId } : {}),
      states: {
        inViewport,
        ...(disabled ? { disabled: true } : {}),
        ...(checked !== undefined ? { checked } : {}),
        ...(selectedAttr === 'true' ? { selected: true } : selectedAttr === 'false' ? { selected: false } : {}),
        ...(expandedAttr === 'true' ? { expanded: true } : expandedAttr === 'false' ? { expanded: false } : {}),
        ...(pressedAttr === 'true' ? { pressed: true } : pressedAttr === 'false' ? { pressed: false } : {}),
        ...(current ? { current } : {}),
        ...(document.activeElement === el ? { focused: true } : {}),
      },
      bbox: {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      },
      locator: {
        ...(testId ? { testId } : {}),
        role: effectiveRole,
        ...(name ? { name } : {}),
        tag: el.tagName.toLowerCase(),
        css: buildCssHint(el),
      },
    };
  }

  function queryElements(query = {}) {
    const textLower = query.text ? query.text.trim().toLowerCase() : null;
    const roleLower = query.role ? query.role.trim().toLowerCase() : null;
    const limit = query.limit || 25;

    let candidates;
    if (query.css) {
      try {
        candidates = Array.from(document.querySelectorAll(query.css)).filter((el) => isElementVisible(el));
      } catch {
        return { error: 'Invalid CSS selector: ' + query.css, total: 0, matches: [] };
      }
    } else if (query.testId) {
      const esc = CSS.escape(query.testId);
      candidates = Array.from(
        document.querySelectorAll('[data-testid="' + esc + '"], [data-test-id="' + esc + '"], [data-cy="' + esc + '"]')
      ).filter((el) => isElementVisible(el));
    } else {
      candidates = collectAllInteractive();
    }

    const matches = [];
    for (let i = 0; i < candidates.length; i++) {
      const el = candidates[i];
      if (query.testId && getTestId(el) !== query.testId) continue;
      const role = getImplicitRole(el);
      const effectiveRole = role === 'generic' ? 'button' : role;
      if (roleLower && effectiveRole.toLowerCase() !== roleLower) continue;
      if (textLower) {
        const name = getAccessibleName(el);
        const val = getElementValue(el) || '';
        const ph = el.placeholder || '';
        const hay = (name + ' ' + val + ' ' + ph).toLowerCase();
        if (!hay.includes(textLower)) continue;
      }
      matches.push(buildSemanticItemQuick(el, matches.length + 1));
    }

    for (let i = 0; i < lastCanvasNodes.length; i++) {
      const cn = lastCanvasNodes[i];
      if (query.css || query.testId) continue;
      if (roleLower && cn.role.toLowerCase() !== roleLower) continue;
      if (textLower) {
        const hay = ((cn.name || '') + ' ' + (cn.value || '') + ' ' + (cn.canvasLabel || '')).toLowerCase();
        if (!hay.includes(textLower)) continue;
      }
      matches.push({
        ref: cn.ref,
        role: cn.role,
        tag: 'canvas',
        name: cn.name,
        ...(cn.value !== undefined ? { value: cn.value } : {}),
        states: { inViewport: true },
        bbox: cn.bbox,
        locator: { role: cn.role, name: cn.name, tag: 'canvas' },
      });
    }

    return { total: matches.length, matches: matches.slice(0, limit) };
  }

  function fastCheckText(text) {
    const needle = String(text || '').toLowerCase();
    if (!needle) return true;
    const bodyTxt = document.body
      ? String(typeof document.body.innerText === 'string' ? document.body.innerText : (document.body.textContent || '')).toLowerCase()
      : '';
    if (bodyTxt.includes(needle)) return true;
    for (let i = 0; i < lastCanvasNodes.length; i++) {
      const cn = lastCanvasNodes[i];
      if ((cn.name && cn.name.toLowerCase().includes(needle)) || (cn.value && cn.value.toLowerCase().includes(needle))) {
        return true;
      }
    }
    return false;
  }

  function getRoute() {
    return (window.location.pathname || '/') + (window.location.hash || '') + (window.location.search || '');
  }

  function checkCondition(cond) {
    const route = getRoute();
    if (cond.type === 'route_change') {
      if (cond.expected) return route.includes(cond.expected);
      return route !== cond.initialRoute;
    }
    if (cond.type === 'text_appear' || cond.type === 'text_disappear') {
      const present = fastCheckText(cond.text);
      return cond.type === 'text_appear' ? present : !present;
    }
    if (cond.type === 'element_visible' || cond.type === 'element_hidden') {
      const found = findByRefOrLocator({ ref: cond.ref, locator: cond.locator });
      const cHit = !found ? resolveCanvasTarget({ ref: cond.ref, locator: cond.locator }) : null;
      const visible = Boolean((found && isElementVisible(found.el)) || cHit);
      return cond.type === 'element_visible' ? visible : !visible;
    }
    if (cond.type === 'ipc_call') {
      const sinceId = cond.sinceIpcId || 0;
      return ipcTraces.some((t) => t.id > sinceId && (!cond.command || t.cmd === cond.command) && t.status !== 'pending');
    }
    return false;
  }

  // Adaptive event-driven idle detector (MutationObserver + pending IPC + rAF)
  function waitForIdle(opts = {}) {
    const maxWaitMs = opts.maxWaitMs ?? 150;
    const quietMs = opts.quietMs ?? 35;
    const minWaitMs = Math.min(opts.minWaitMs ?? 16, maxWaitMs);
    if (maxWaitMs <= 0) return Promise.resolve();

    return new Promise((resolve) => {
      const start = performance.now();
      let lastActivity = start;
      let settled = false;
      let quietTimer = null;
      let maxTimer = null;
      let observer = null;

      const finish = () => {
        if (settled) return;
        settled = true;
        if (quietTimer) clearTimeout(quietTimer);
        if (maxTimer) clearTimeout(maxTimer);
        if (observer) observer.disconnect();
        ipcListeners.delete(onActivity);
        resolve();
      };

      const scheduleCheck = () => {
        if (settled) return;
        if (quietTimer) clearTimeout(quietTimer);
        if (pendingIpcCount > 0) return;
        const elapsed = performance.now() - start;
        const waitMore = Math.max(quietMs - (performance.now() - lastActivity), minWaitMs - elapsed, 0);
        quietTimer = setTimeout(() => {
          if (settled) return;
          if (pendingIpcCount > 0) return;
          if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(() => finish());
          } else {
            finish();
          }
        }, waitMore);
      };

      const onActivity = () => {
        lastActivity = performance.now();
        scheduleCheck();
      };

      if (typeof MutationObserver === 'function' && document.documentElement) {
        observer = new MutationObserver(onActivity);
        observer.observe(document.documentElement, {
          childList: true,
          subtree: true,
          attributes: true,
          characterData: true,
        });
      }
      ipcListeners.add(onActivity);
      maxTimer = setTimeout(finish, maxWaitMs);
      scheduleCheck();
    });
  }

  async function postActionCapture(opts = {}) {
    await waitForIdle({
      maxWaitMs: opts.settleMs ?? 150,
      quietMs: opts.quietMs ?? 35,
      minWaitMs: 12,
    });
    return {
      snapshot: snapshot({
        includeLayoutAudit: opts.includeLayoutAudit ?? false,
        includeTreeBbox: Boolean(opts.includeTreeBbox),
        maxElements: opts.maxElements,
      }),
      newIpc: getIpcTraces(opts.beforeIpcId || 0, 50),
    };
  }

  function waitForConditionAsync(cond, timeoutMs = 8000) {
    const start = Date.now();
    if (checkCondition(cond)) {
      return Promise.resolve({ satisfied: true, elapsedMs: 0 });
    }
    return new Promise((resolve) => {
      let done = false;
      let observer = null;
      let pollTimer = null;
      let endTimer = null;

      const finish = (satisfied) => {
        if (done) return;
        done = true;
        if (observer) observer.disconnect();
        if (pollTimer) clearInterval(pollTimer);
        if (endTimer) clearTimeout(endTimer);
        ipcListeners.delete(check);
        window.removeEventListener('hashchange', check);
        window.removeEventListener('popstate', check);
        resolve({ satisfied, elapsedMs: Date.now() - start });
      };

      const check = () => {
        if (!done && checkCondition(cond)) {
          finish(true);
        }
      };

      if (typeof MutationObserver === 'function' && document.documentElement) {
        observer = new MutationObserver(check);
        observer.observe(document.documentElement, {
          childList: true,
          subtree: true,
          attributes: true,
          characterData: true,
        });
      }
      ipcListeners.add(check);
      window.addEventListener('hashchange', check);
      window.addEventListener('popstate', check);
      pollTimer = setInterval(check, 80);
      endTimer = setTimeout(() => finish(checkCondition(cond)), timeoutMs);
    });
  }

  async function scrollUntilVisibleAsync(opts = {}) {
    const maxScrolls = opts.maxScrolls ?? 15;
    const dir = opts.direction ?? 'down';
    const amt = opts.amount ?? 360;
    const cond = opts.searchLocator
      ? { type: 'element_visible', locator: opts.searchLocator }
      : { type: 'text_appear', text: opts.searchText };

    for (let step = 0; step <= maxScrolls; step++) {
      if (checkCondition(cond)) {
        return { found: true, scrollsDone: step };
      }
      if (step === maxScrolls) break;
      const scrollRes = scrollTarget(opts.containerTarget, dir, amt);
      await new Promise((r) => setTimeout(r, 25));
      if (typeof requestAnimationFrame === 'function') {
        await new Promise((r) => requestAnimationFrame(r));
      }
      if (scrollRes.atEnd && !scrollRes.scrolled) {
        if (checkCondition(cond)) return { found: true, scrollsDone: step + 1 };
        break;
      }
    }
    return { found: false, scrollsDone: maxScrolls };
  }

  function getIpcTraces(sinceId = 0, limit = 50) {
    const filtered = sinceId > 0 ? ipcTraces.filter((t) => t.id > sinceId) : ipcTraces;
    return filtered.slice(-limit);
  }

  function getLastIpcId() {
    return ipcTraces.length > 0 ? ipcTraces[ipcTraces.length - 1].id : 0;
  }

  // DOM event fallback helpers for cross-platform BridgeClient (WKWebView / WebKitGTK)
  function dispatchDomMouse(type, x, y, button = 'left', clickCount = 1) {
    const target = document.elementFromPoint(x, y) || document.body;
    const btnNum = button === 'right' ? 2 : button === 'middle' ? 1 : 0;
    const buttons = type === 'mouseup' ? 0 : button === 'right' ? 2 : 1;
    try {
      target.dispatchEvent(new PointerEvent(type === 'mousedown' ? 'pointerdown' : type === 'mouseup' ? 'pointerup' : 'pointermove', {
        bubbles: true, cancelable: true, clientX: x, clientY: y, button: btnNum, buttons, pointerId: 1, pointerType: 'mouse'
      }));
    } catch {}
    target.dispatchEvent(new MouseEvent(type, {
      bubbles: true, cancelable: true, view: window, clientX: x, clientY: y, button: btnNum, buttons, detail: clickCount
    }));
    if (type === 'mouseup' && button === 'left') {
      target.dispatchEvent(new MouseEvent('click', {
        bubbles: true, cancelable: true, view: window, clientX: x, clientY: y, button: 0, detail: clickCount
      }));
      if (typeof target.focus === 'function') target.focus();
    }
    return true;
  }

  async function dispatchDomDragAndDrop(fromX, fromY, toX, toY, steps = 8) {
    const numSteps = Math.max(4, steps);
    dispatchDomMouse('mousemove', fromX, fromY, 'left', 1);
    dispatchDomMouse('mousedown', fromX, fromY, 'left', 1);
    await new Promise((r) => setTimeout(r, 12));
    for (let i = 1; i <= numSteps; i++) {
      const t = i / numSteps;
      const cx = Math.round(fromX + (toX - fromX) * t);
      const cy = Math.round(fromY + (toY - fromY) * t);
      dispatchDomMouse('mousemove', cx, cy, 'left', 1);
      await new Promise((r) => setTimeout(r, 6));
    }
    dispatchDomMouse('mouseup', toX, toY, 'left', 1);
    return true;
  }

  function insertDomText(text) {
    const el = document.activeElement;
    if (!el) return false;
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      const next = (el.value || '') + text;
      if (setter) setter.call(el, next);
      else el.value = next;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }
    if (el.getAttribute && el.getAttribute('contenteditable') === 'true') {
      el.textContent = (el.textContent || '') + text;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    }
    return false;
  }

  function dispatchDomKey(key, modifiers = []) {
    const el = document.activeElement || document.body;
    const opts = {
      key,
      bubbles: true,
      cancelable: true,
      altKey: modifiers.includes('Alt'),
      ctrlKey: modifiers.includes('Control'),
      metaKey: modifiers.includes('Meta'),
      shiftKey: modifiers.includes('Shift'),
    };
    el.dispatchEvent(new KeyboardEvent('keydown', opts));
    el.dispatchEvent(new KeyboardEvent('keyup', opts));
    return true;
  }

  // ==================== UI/UX Color, Contrast, Style & Audit Engine ====================

  function parseCssColor(str) {
    if (!str) return null;
    const s = String(str).trim().toLowerCase();
    if (s === 'transparent' || s === 'none') return [0, 0, 0, 0];

    // color(srgb r g b / a)
    let m = s.match(/^color\\(\\s*srgb\\s+([\\d.e-]+)\\s+([\\d.e-]+)\\s+([\\d.e-]+)(?:\\s*\\/\\s*([\\d.e%-]+))?\\s*\\)$/i);
    if (m) {
      const a = m[4] !== undefined ? (m[4].endsWith('%') ? parseFloat(m[4]) / 100 : parseFloat(m[4])) : 1;
      return [
        Math.min(255, Math.max(0, Math.round(parseFloat(m[1]) * 255))),
        Math.min(255, Math.max(0, Math.round(parseFloat(m[2]) * 255))),
        Math.min(255, Math.max(0, Math.round(parseFloat(m[3]) * 255))),
        Math.min(1, Math.max(0, a)),
      ];
    }

    // rgb(r, g, b) / rgba(r, g, b, a) / rgb(r g b / a)
    m = s.match(/^rgba?\\(([^)]+)\\)$/i);
    if (m) {
      const inner = m[1].trim();
      const slashParts = inner.split('/');
      const rgbParts = slashParts[0].trim().split(/[\\s,]+/).filter(Boolean);
      if (rgbParts.length >= 3) {
        const parseCh = (v) => (v.endsWith('%') ? Math.round((parseFloat(v) / 100) * 255) : parseFloat(v));
        const r = parseCh(rgbParts[0]);
        const g = parseCh(rgbParts[1]);
        const b = parseCh(rgbParts[2]);
        let a = 1;
        if (slashParts[1] !== undefined) {
          const av = slashParts[1].trim();
          a = av.endsWith('%') ? parseFloat(av) / 100 : parseFloat(av);
        } else if (rgbParts[3] !== undefined) {
          const av = rgbParts[3].trim();
          a = av.endsWith('%') ? parseFloat(av) / 100 : parseFloat(av);
        }
        return [
          Math.min(255, Math.max(0, Math.round(r))),
          Math.min(255, Math.max(0, Math.round(g))),
          Math.min(255, Math.max(0, Math.round(b))),
          Math.min(1, Math.max(0, isNaN(a) ? 1 : a)),
        ];
      }
    }
    return null;
  }

  function formatRgba(c) {
    if (!c) return 'transparent';
    if (c[3] >= 0.999) return 'rgb(' + c[0] + ', ' + c[1] + ', ' + c[2] + ')';
    return 'rgba(' + c[0] + ', ' + c[1] + ', ' + c[2] + ', ' + Math.round(c[3] * 100) / 100 + ')';
  }

  function compositeOver(fg, bg) {
    const a = fg[3];
    if (a >= 0.999) return [fg[0], fg[1], fg[2], 1];
    if (a <= 0.001) return bg;
    const inv = 1 - a;
    return [
      Math.round(fg[0] * a + bg[0] * inv),
      Math.round(fg[1] * a + bg[1] * inv),
      Math.round(fg[2] * a + bg[2] * inv),
      1,
    ];
  }

  function relativeLuminance(rgb) {
    const ch = [rgb[0] / 255, rgb[1] / 255, rgb[2] / 255].map((c) =>
      c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
    );
    return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
  }

  function contrastRatio(fg, bg) {
    const l1 = relativeLuminance(fg);
    const l2 = relativeLuminance(bg);
    const lighter = Math.max(l1, l2);
    const darker = Math.min(l1, l2);
    return Math.round(((lighter + 0.05) / (darker + 0.05)) * 100) / 100;
  }

  function getEffectiveBackground(el) {
    const layers = [];
    let hasBackgroundImage = false;
    let cur = el;
    while (cur && cur.nodeType === 1) {
      const cs = window.getComputedStyle(cur);
      if (cs.backgroundImage && cs.backgroundImage !== 'none') {
        hasBackgroundImage = true;
      }
      const parsed = parseCssColor(cs.backgroundColor);
      const op = parseFloat(cs.opacity || '1');
      if (parsed && parsed[3] > 0.01) {
        layers.push([parsed[0], parsed[1], parsed[2], parsed[3] * (isNaN(op) ? 1 : op)]);
        if (parsed[3] * op >= 0.999) break;
      }
      cur = cur.parentElement;
    }
    const baseDark =
      typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: dark)').matches;
    let acc = baseDark ? [18, 18, 18, 1] : [255, 255, 255, 1];
    for (let i = layers.length - 1; i >= 0; i--) {
      acc = compositeOver(layers[i], acc);
    }
    return { rgb: acc, css: formatRgba(acc), hasBackgroundImage };
  }

  function computeContrastForElement(el, cs) {
    const fgParsed = parseCssColor(cs.color);
    if (!fgParsed) return null;
    const effBg = getEffectiveBackground(el);
    if (effBg.hasBackgroundImage) return null;
    const fgOp = parseFloat(cs.opacity || '1');
    const effFg = compositeOver(
      [fgParsed[0], fgParsed[1], fgParsed[2], fgParsed[3] * (isNaN(fgOp) ? 1 : fgOp)],
      effBg.rgb
    );
    const ratio = contrastRatio(effFg, effBg.rgb);
    const fontSizePx = parseFloat(cs.fontSize || '14');
    const fontWeightNum = parseInt(cs.fontWeight || '400', 10) || 400;
    const isLargeText = fontSizePx >= 24 || (fontSizePx >= 18.66 && fontWeightNum >= 700);
    return {
      foreground: formatRgba(effFg),
      background: effBg.css,
      ratio,
      isLargeText,
      aa: ratio >= (isLargeText ? 3.0 : 4.5),
      aaa: ratio >= (isLargeText ? 4.5 : 7.0),
    };
  }

  function captureVisualSnapshot(target) {
    const found = findByRefOrLocator(target);
    if (!found) return null;
    const cs = window.getComputedStyle(found.el);
    return {
      color: cs.color,
      backgroundColor: cs.backgroundColor,
      borderColor: cs.borderColor,
      outline: cs.outline,
      boxShadow: cs.boxShadow,
      opacity: cs.opacity,
      transform: cs.transform,
      textDecoration: cs.textDecorationLine || cs.textDecoration,
    };
  }

  function inspectElement(target, options = {}) {
    const found = findByRefOrLocator(target);
    if (!found) {
      return { found: false, error: 'Target element not found' };
    }
    const { el, resolvedRef } = found;
    const cs = window.getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    const role = getImplicitRole(el);
    const effRole = role === 'generic' ? 'button' : role;
    const name = getAccessibleName(el);
    const effBg = getEffectiveBackground(el);
    const contrast = computeContrastForElement(el, cs);
    const isTruncated =
      (el.scrollWidth > el.clientWidth + 2 && cs.overflowX !== 'visible') ||
      (el.scrollHeight > el.clientHeight + 2 && cs.overflowY !== 'visible');

    const w = Math.round(rect.width);
    const h = Math.round(rect.height);

    const out = {
      found: true,
      ref: resolvedRef || elToRef.get(el),
      tag: el.tagName.toLowerCase(),
      role: effRole,
      name,
      bbox: {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: w,
        height: h,
      },
      boxModel: {
        padding: cs.padding,
        margin: cs.margin,
        borderWidth: cs.borderWidth,
        boxSizing: cs.boxSizing,
      },
      layout: {
        display: cs.display,
        position: cs.position,
        ...(cs.display.includes('flex')
          ? { flexDirection: cs.flexDirection, justifyContent: cs.justifyContent, alignItems: cs.alignItems, gap: cs.gap }
          : {}),
        ...(cs.display.includes('grid')
          ? { gridTemplateColumns: cs.gridTemplateColumns, gap: cs.gap, alignItems: cs.alignItems }
          : {}),
        overflowX: cs.overflowX,
        overflowY: cs.overflowY,
        zIndex: cs.zIndex,
        opacity: cs.opacity,
        pointerEvents: cs.pointerEvents,
      },
      typography: {
        fontFamily: cs.fontFamily,
        fontSize: cs.fontSize,
        fontWeight: cs.fontWeight,
        lineHeight: cs.lineHeight,
        letterSpacing: cs.letterSpacing,
        textAlign: cs.textAlign,
        whiteSpace: cs.whiteSpace,
        textOverflow: cs.textOverflow,
        isTruncated,
      },
      visual: {
        color: cs.color,
        backgroundColor: cs.backgroundColor,
        effectiveBackgroundColor: effBg.css,
        borderColor: cs.borderColor,
        borderRadius: cs.borderRadius,
        boxShadow: cs.boxShadow,
        backdropFilter: cs.backdropFilter || cs.webkitBackdropFilter || 'none',
        cursor: cs.cursor,
        transition: cs.transition,
        transform: cs.transform,
      },
      ...(contrast ? { contrast } : {}),
      hitTarget: {
        width: w,
        height: h,
        meetsMin24: w >= 24 && h >= 24,
        meetsMin32: w >= 32 && h >= 32,
      },
    };

    if (options.compareWith) {
      const otherFound = findByRefOrLocator(options.compareWith);
      if (otherFound) {
        const oEl = otherFound.el;
        const oRect = oEl.getBoundingClientRect();
        const oRole = getImplicitRole(oEl);
        const oName = getAccessibleName(oEl);
        const ix = Math.max(0, Math.min(rect.right, oRect.right) - Math.max(rect.left, oRect.left));
        const iy = Math.max(0, Math.min(rect.bottom, oRect.bottom) - Math.max(rect.top, oRect.top));
        const overlapAreaPx = Math.round(ix * iy);
        const gapX = rect.right <= oRect.left
          ? Math.round(oRect.left - rect.right)
          : oRect.right <= rect.left
          ? Math.round(rect.left - oRect.right)
          : 0;
        const gapY = rect.bottom <= oRect.top
          ? Math.round(oRect.top - rect.bottom)
          : oRect.bottom <= rect.top
          ? Math.round(rect.top - oRect.bottom)
          : 0;
        const c1x = rect.left + rect.width / 2;
        const c1y = rect.top + rect.height / 2;
        const c2x = oRect.left + oRect.width / 2;
        const c2y = oRect.top + oRect.height / 2;

        out.relation = {
          targetRef: otherFound.resolvedRef || elToRef.get(oEl),
          targetName: (oRole === 'generic' ? oEl.tagName.toLowerCase() : oRole) + (oName ? ' "' + oName + '"' : ''),
          dx: Math.round(oRect.left - rect.left),
          dy: Math.round(oRect.top - rect.top),
          gapX,
          gapY,
          alignedTop: Math.abs(rect.top - oRect.top) <= 1.5,
          alignedCenterY: Math.abs(c1y - c2y) <= 1.5,
          alignedBottom: Math.abs(rect.bottom - oRect.bottom) <= 1.5,
          alignedLeft: Math.abs(rect.left - oRect.left) <= 1.5,
          alignedCenterX: Math.abs(c1x - c2x) <= 1.5,
          alignedRight: Math.abs(rect.right - oRect.right) <= 1.5,
          overlaps: ix > 0.5 && iy > 0.5,
          overlapAreaPx,
        };
      }
    }

    return out;
  }

  function hasDirectTextContent(el) {
    for (let c = el.firstChild; c; c = c.nextSibling) {
      if (c.nodeType === 3 && c.nodeValue && c.nodeValue.trim().length > 0) return true;
    }
    return false;
  }

  function auditUx(options = {}) {
    const snap = snapshot({
      scope: options.scope,
      preferTopLayer: options.preferTopLayer,
      includeLayoutAudit: true,
      maxElements: 350,
    });
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const issues = [...snap.layoutIssues];

    const bodyBg = getEffectiveBackground(document.body || document.documentElement);
    const bodyLum = relativeLuminance(bodyBg.rgb);
    const detectedTheme = bodyLum < 0.35 ? 'dark' : 'light';

    // 1. Horizontal overflow check
    const docEl = document.documentElement;
    let horizontalOverflow = docEl.scrollWidth > vw + 2;
    if (horizontalOverflow) {
      issues.push({
        type: 'horizontal_overflow',
        severity: 'error',
        target: 'document',
        detail: 'Document scrollWidth (' + docEl.scrollWidth + 'px) exceeds viewport width (' + vw + 'px)',
        suggestion: 'Check wide elements or missing max-width / overflow-x constraints at ' + vw + 'px viewport.',
      });
    }

    // 2. Clipped overlays check
    const overlays = document.querySelectorAll(TOP_LAYER_SELECTOR);
    for (let i = 0; i < overlays.length; i++) {
      const ov = overlays[i];
      if (!isElementVisible(ov)) continue;
      const r = ov.getBoundingClientRect();
      if (r.left < -2 || r.top < -2 || r.right > vw + 2 || r.bottom > vh + 2) {
        issues.push({
          type: 'clipped_overlay',
          severity: 'error',
          target: getImplicitRole(ov) + (getAccessibleName(ov) ? ' "' + getAccessibleName(ov) + '"' : ''),
          detail: 'Overlay extends beyond viewport bounds (' + Math.round(r.left) + ',' + Math.round(r.top) + ' -> ' + Math.round(r.right) + ',' + Math.round(r.bottom) + ' vs ' + vw + 'x' + vh + ')',
          bbox: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) },
          suggestion: 'Constrain overlay max-width/max-height or adjust popper collision padding.',
        });
      }
    }

    // 3. Single-pass DOM audit for contrast, typography, truncation, heading hierarchy, empty media
    const fontFamiliesSet = new Set();
    const fontSizeCounts = new Map();
    const headingHierarchy = [];
    const headingIssues = [];
    let lowContrastCount = 0;
    let truncatedCount = snap.layoutIssues.filter((i) => i.type === 'truncated').length;
    const seenTruncatedEls = new Set();
    for (const item of snap.elements) {
      if (item.states.truncated) {
        const e = refMap.get(item.ref);
        if (e) seenTruncatedEls.add(e);
      }
    }

    let root = document.body;
    if (options.scope === 'top-layer') root = detectActiveTopLayerElement() || document.body;
    else if (options.scope) root = document.querySelector(options.scope) || document.body;
    else if (options.preferTopLayer) root = detectActiveTopLayerElement() || document.body;

    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    let node = walker.nextNode();
    let inspectedNodes = 0;
    while (node && inspectedNodes < 1200) {
      const tag = node.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'SVG') {
        node = walker.nextNode();
        continue;
      }
      if (node.hidden || node.getAttribute('aria-hidden') === 'true' || node.hasAttribute('inert')) {
        node = walker.nextNode();
        continue;
      }
      const cs = window.getComputedStyle(node);
      if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity || '1') < 0.05) {
        node = walker.nextNode();
        continue;
      }
      inspectedNodes++;

      // Headings
      if (/^H[1-6]$/.test(tag) || node.getAttribute('role') === 'heading') {
        const lvl = /^H([1-6])$/.test(tag) ? Number(tag[1]) : Number(node.getAttribute('aria-level') || 2);
        const txt = fastText(node, 80);
        if (txt) headingHierarchy.push({ level: lvl, text: txt });
      }

      // Empty SVG inside button
      if (tag === 'BUTTON' || node.getAttribute('role') === 'button') {
        const svgs = node.querySelectorAll('svg');
        for (let s = 0; s < svgs.length; s++) {
          const sr = svgs[s].getBoundingClientRect();
          if ((sr.width === 0 || sr.height === 0) && !fastText(node, 20)) {
            issues.push({
              type: 'empty_media',
              severity: 'warning',
              ref: elToRef.get(node),
              target: 'button "' + getAccessibleName(node) + '"',
              detail: 'Button contains zero-sized SVG icon (' + Math.round(sr.width) + 'x' + Math.round(sr.height) + ')',
            });
          }
        }
      }

      const hasText = hasDirectTextContent(node) || tag === 'BUTTON' || tag === 'A' || tag === 'LABEL';
      if (hasText) {
        const primaryFont = (cs.fontFamily || '').split(',')[0].replace(/["']/g, '').trim();
        if (primaryFont) fontFamiliesSet.add(primaryFont);
        fontSizeCounts.set(cs.fontSize, (fontSizeCounts.get(cs.fontSize) || 0) + 1);

        const rect = node.getBoundingClientRect();
        if (rect.width >= 4 && rect.height >= 4) {
          // Truncation check on non-button text elements (headings, labels, cells, clipped spans)
          if (
            !seenTruncatedEls.has(node) &&
            (cs.overflowX === 'hidden' || cs.overflowX === 'clip' || cs.textOverflow === 'ellipsis') &&
            node.scrollWidth > node.clientWidth + 3 &&
            (/^H[1-6]$/.test(tag) || tag === 'LABEL' || tag === 'SPAN' || tag === 'P' || tag === 'DIV' || tag === 'TD' || tag === 'TH')
          ) {
            seenTruncatedEls.add(node);
            truncatedCount++;
            issues.push({
              type: 'truncated',
              severity: 'warning',
              ref: elToRef.get(node),
              target: tag.toLowerCase() + ' "' + fastText(node, 40) + '"',
              detail: 'Text overflows width (' + node.scrollWidth + 'px > ' + node.clientWidth + 'px)',
              bbox: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
            });
          }

          // Contrast check (skip disabled controls & huge containers)
          const isDisabled = Boolean(node.disabled || node.getAttribute('aria-disabled') === 'true' || (node.closest && node.closest('[disabled],[aria-disabled="true"]')));
          if (!isDisabled && lowContrastCount < 25) {
            const txt = fastText(node, 50);
            if (txt) {
              const cRes = computeContrastForElement(node, cs);
              if (cRes && !cRes.aa) {
                lowContrastCount++;
                const reqRatio = cRes.isLargeText ? 3.0 : 4.5;
                issues.push({
                  type: 'low_contrast',
                  severity: cRes.ratio < 3.0 ? 'error' : 'warning',
                  ref: elToRef.get(node),
                  target: (elToRef.get(node) ? '' : tag.toLowerCase() + ' ') + '"' + truncateStr(txt, 40) + '"',
                  detail: 'Contrast ' + cRes.ratio + ':1 < WCAG AA ' + reqRatio + ':1 (fg=' + cRes.foreground + ', bg=' + cRes.background + ')',
                  bbox: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
                  suggestion: 'Increase text/background contrast to at least ' + reqRatio + ':1.',
                });
              }
            }
          }
        }
      }

      node = walker.nextNode();
    }

    // Heading hierarchy validation
    const h1Count = headingHierarchy.filter((h) => h.level === 1).length;
    if (headingHierarchy.length > 0 && h1Count === 0) {
      headingIssues.push('No <h1> heading found on page');
    } else if (h1Count > 1) {
      headingIssues.push('Multiple <h1> headings found (' + h1Count + ')');
    }
    for (let i = 1; i < headingHierarchy.length; i++) {
      if (headingHierarchy[i].level - headingHierarchy[i - 1].level > 1) {
        headingIssues.push(
          'Skipped heading level: h' + headingHierarchy[i - 1].level + ' -> h' + headingHierarchy[i].level + ' ("' + headingHierarchy[i].text + '")'
        );
      }
    }

    // 4. Hit target size check + 5. Pairwise overlap check + 6. Sibling row alignment check
    let smallTargetCount = 0;
    let overlapCount = 0;
    let misalignedCount = 0;

    const HIT_ROLES = new Set(['button', 'link', 'tab', 'checkbox', 'radio', 'switch', 'menuitem']);
    const visibleInteractiveBoxes = [];
    const parentGroups = new Map();

    for (let i = 0; i < snap.elements.length; i++) {
      const item = snap.elements[i];
      const el = refMap.get(item.ref);
      if (!el || !item.states.inViewport) continue;
      const b = item.bbox;
      if (b.width <= 0 || b.height <= 0) continue;

      if (!item.states.disabled && HIT_ROLES.has(item.role) && (b.width < 24 || b.height < 24)) {
        smallTargetCount++;
        issues.push({
          type: 'small_target',
          severity: 'warning',
          ref: item.ref,
          target: item.role + (item.name ? ' "' + item.name + '"' : ''),
          detail: 'Interactive target is ' + b.width + 'x' + b.height + 'px (recommended >= 24x24px)',
          bbox: b,
          suggestion: 'Increase padding or min-width/min-height to at least 24x24px.',
        });
      }

      const cs = window.getComputedStyle(el);
      visibleInteractiveBoxes.push({ item, el, b, pos: cs.position });

      const parent = el.parentElement;
      if (parent && parent !== document.body) {
        let arr = parentGroups.get(parent);
        if (!arr) {
          arr = [];
          parentGroups.set(parent, arr);
        }
        arr.push({ item, b });
      }
    }

    // Pairwise overlap among visible interactive elements
    for (let i = 0; i < visibleInteractiveBoxes.length; i++) {
      const a = visibleInteractiveBoxes[i];
      for (let j = i + 1; j < visibleInteractiveBoxes.length; j++) {
        const c = visibleInteractiveBoxes[j];
        if (a.el.contains(c.el) || c.el.contains(a.el)) continue;
        // Skip floating fixed/absolute overlays vs static flow unless same position class
        const aFloat = a.pos === 'fixed' || a.pos === 'sticky';
        const cFloat = c.pos === 'fixed' || c.pos === 'sticky';
        if (aFloat !== cFloat) continue;

        const ox = Math.min(a.b.x + a.b.width, c.b.x + c.b.width) - Math.max(a.b.x, c.b.x);
        const oy = Math.min(a.b.y + a.b.height, c.b.y + c.b.height) - Math.max(a.b.y, c.b.y);
        if (ox >= 4 && oy >= 4) {
          const area = ox * oy;
          const minArea = Math.min(a.b.width * a.b.height, c.b.width * c.b.height);
          if (minArea > 0 && area / minArea >= 0.15) {
            overlapCount++;
            issues.push({
              type: 'overlap',
              severity: 'error',
              ref: a.item.ref,
              target: a.item.ref + ' & ' + c.item.ref,
              detail: a.item.role + ' "' + a.item.name + '" overlaps ' + c.item.role + ' "' + c.item.name + '" by ' + Math.round(ox) + 'x' + Math.round(oy) + 'px',
              bbox: a.b,
              suggestion: 'Adjust spacing, flex/grid wrapping, or z-index/positioning.',
            });
          }
        }
      }
    }

    // Sibling row alignment check in horizontal flex/grid containers
    for (const [parent, items] of parentGroups.entries()) {
      if (items.length < 2) continue;
      const pcs = window.getComputedStyle(parent);
      const isRowFlex = pcs.display.includes('flex') && (pcs.flexDirection === 'row' || pcs.flexDirection === 'row-reverse');
      const isGrid = pcs.display.includes('grid');
      if (!isRowFlex && !isGrid) continue;

      // Group items on approximately the same row band (within 14px of first item's centerY)
      const sorted = [...items].sort((x, y) => (x.b.y + x.b.height / 2) - (y.b.y + y.b.height / 2));
      const rowBand = [sorted[0]];
      const baseCy = sorted[0].b.y + sorted[0].b.height / 2;
      for (let k = 1; k < sorted.length; k++) {
        const cy = sorted[k].b.y + sorted[k].b.height / 2;
        if (Math.abs(cy - baseCy) <= 14) {
          rowBand.push(sorted[k]);
        }
      }
      if (rowBand.length < 2) continue;

      const cys = rowBand.map((r) => r.b.y + r.b.height / 2).sort((x, y) => x - y);
      const medianCy = cys[Math.floor(cys.length / 2)];
      for (const r of rowBand) {
        const cy = r.b.y + r.b.height / 2;
        const delta = Math.round((cy - medianCy) * 10) / 10;
        if (Math.abs(delta) >= 2 && Math.abs(delta) <= 14) {
          misalignedCount++;
          issues.push({
            type: 'misaligned',
            severity: 'warning',
            ref: r.item.ref,
            target: r.item.role + (r.item.name ? ' "' + r.item.name + '"' : ''),
            detail: 'Vertical center offset by ' + (delta > 0 ? '+' : '') + delta + 'px from sibling row median',
            bbox: r.b,
            suggestion: 'Apply align-items: center on the parent container or remove asymmetric vertical margin.',
          });
        }
      }
    }

    const issueCounts = {};
    let penalty = 0;
    const catPenalty = {};
    for (const iss of issues) {
      issueCounts[iss.type] = (issueCounts[iss.type] || 0) + 1;
      const w = iss.severity === 'error' ? 8 : iss.severity === 'info' ? 1 : 3;
      const curCat = catPenalty[iss.type] || 0;
      if (curCat < 24) {
        const add = Math.min(w, 24 - curCat);
        catPenalty[iss.type] = curCat + add;
        penalty += add;
      }
    }
    if (headingIssues.length > 0) penalty += Math.min(headingIssues.length * 2, 6);
    const score = Math.max(0, Math.min(100, 100 - penalty));

    const unlabeledInteractive = snap.elements.filter((e) => !e.name || e.name.trim().length === 0).length;

    return {
      auditedAt: Date.now(),
      viewport: { width: vw, height: vh, devicePixelRatio: window.devicePixelRatio || 1 },
      detectedTheme,
      score,
      issueCounts,
      issues: issues.slice(0, 60),
      typography: {
        fontFamilies: [...fontFamiliesSet].slice(0, 10),
        fontSizes: [...fontSizeCounts.entries()]
          .map(([size, count]) => ({ size, count }))
          .sort((a, b) => b.count - a.count)
          .slice(0, 10),
        headingHierarchy: headingHierarchy.slice(0, 20),
        headingIssues,
      },
      summary: {
        totalInteractive: snap.stats.totalInteractive,
        unlabeledInteractive,
        lowContrastCount,
        overlapCount,
        truncatedCount,
        smallTargetCount,
        misalignedCount,
        horizontalOverflow,
      },
    };
  }

  function exportStorageState() {
    const ls = {};
    const ss = {};
    try {
      for (let i = 0; i < window.localStorage.length; i++) {
        const k = window.localStorage.key(i);
        if (k !== null) ls[k] = String(window.localStorage.getItem(k) ?? '');
      }
    } catch {}
    try {
      for (let i = 0; i < window.sessionStorage.length; i++) {
        const k = window.sessionStorage.key(i);
        if (k !== null) ss[k] = String(window.sessionStorage.getItem(k) ?? '');
      }
    } catch {}
    return {
      origin: window.location.origin,
      url: window.location.href,
      localStorage: ls,
      sessionStorage: ss,
    };
  }

  function importStorageState(data) {
    if (!data || typeof data !== 'object') return { ok: false, count: 0 };
    let count = 0;
    try {
      if (data.localStorage && typeof data.localStorage === 'object') {
        for (const k of Object.keys(data.localStorage)) {
          window.localStorage.setItem(k, String(data.localStorage[k]));
          count++;
        }
      }
    } catch {}
    try {
      if (data.sessionStorage && typeof data.sessionStorage === 'object') {
        for (const k of Object.keys(data.sessionStorage)) {
          window.sessionStorage.setItem(k, String(data.sessionStorage[k]));
          count++;
        }
      }
    } catch {}
    return { ok: true, count };
  }

  function checkResilienceHealth() {
    const snap = snapshot({ includeLayoutAudit: false, maxElements: 200 });
    const bodyText = document.body ? fastText(document.body, 500) : '';
    const visibleTextLength = bodyText.trim().length;
    const interactiveCount = snap.stats.visibleInteractive;
    let loadingIndicators = 0;
    try {
      const busyEls = document.querySelectorAll(
        '[aria-busy="true"], [role="progressbar"], .spinner, .loading, [data-loading="true"], [data-testid*="loading"], [data-testid*="spinner"]'
      );
      for (let i = 0; i < busyEls.length; i++) {
        if (isElementVisible(busyEls[i])) loadingIndicators++;
      }
    } catch {}
    const hasLoadingText = /loading|加载中|please wait|正在加载/i.test(bodyText) && visibleTextLength < 80;
    const whiteScreen = visibleTextLength < 5 && interactiveCount === 0;
    return {
      whiteScreen,
      visibleTextLength,
      interactiveCount,
      pendingRequests: pendingIpcCount,
      loadingActive: loadingIndicators > 0 || hasLoadingText,
      loadingIndicators,
    };
  }

  function focusBodyStart() {
    try {
      if (document.activeElement && document.activeElement !== document.body && typeof document.activeElement.blur === 'function') {
        document.activeElement.blur();
      }
      if (document.body) {
        if (!document.body.hasAttribute('tabindex')) {
          document.body.setAttribute('data-pushme-tmp-tabindex', '1');
          document.body.setAttribute('tabindex', '-1');
        }
        document.body.focus({ preventScroll: true });
      }
    } catch {}
  }

  function cleanupBodyStart() {
    try {
      if (document.body && document.body.hasAttribute('data-pushme-tmp-tabindex')) {
        document.body.removeAttribute('data-pushme-tmp-tabindex');
        document.body.removeAttribute('tabindex');
      }
    } catch {}
  }

  function getActiveFocusInfo() {
    const el = document.activeElement;
    if (!el || el === document.body || el === document.documentElement) {
      return { isBody: true, key: 'BODY' };
    }
    const cs = window.getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    const role = getImplicitRole(el);
    const name = getAccessibleName(el);
    const ref = elToRef.get(el);
    const css = buildCssHint(el);
    const outlineWidth = parseFloat(cs.outlineWidth || '0') || 0;
    const hasOutline = cs.outlineStyle !== 'none' && outlineWidth > 0;
    const hasBoxShadow = Boolean(cs.boxShadow && cs.boxShadow !== 'none');
    return {
      isBody: false,
      key: (ref || css || el.tagName) + '::' + role + '::' + name,
      ref,
      tag: el.tagName.toLowerCase(),
      role: role === 'generic' ? el.tagName.toLowerCase() : role,
      name,
      css,
      bbox: {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      },
      hasFocusVisual: hasOutline || hasBoxShadow,
      visual: {
        outline: cs.outline,
        outlineWidth: cs.outlineWidth,
        outlineStyle: cs.outlineStyle,
        boxShadow: cs.boxShadow,
        borderColor: cs.borderColor,
        backgroundColor: cs.backgroundColor,
        color: cs.color,
      },
    };
  }

  function auditKeyboardReachability() {
    const issues = [];
    try {
      const INTERACTIVE_TAGS = new Set(['A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'SUMMARY']);
      for (let i = 0; i < lastSnapshotElements.length && issues.length < 15; i++) {
        const item = lastSnapshotElements[i];
        const el = refMap.get(item.ref);
        if (!el || item.states.disabled || !item.states.inViewport) continue;
        const tabIndexAttr = el.getAttribute('tabindex');
        const isNativeFocusable =
          (INTERACTIVE_TAGS.has(el.tagName) && (el.tagName !== 'A' || el.hasAttribute('href'))) ||
          el.isContentEditable;
        const isUnreachable =
          tabIndexAttr === '-1' ||
          (!isNativeFocusable && (tabIndexAttr === null || Number(tabIndexAttr) < 0));
        if (isUnreachable) {
          issues.push({
            type: 'keyboard_unreachable',
            severity: 'error',
            ref: item.ref,
            target: item.role + (item.name ? ' "' + item.name + '"' : ''),
            detail: 'Interactive <' + el.tagName.toLowerCase() + '> is not keyboard-focusable (tabIndex=' + el.tabIndex + ')',
            bbox: item.bbox,
            suggestion: 'Use native <button>/<a> or add tabindex="0" with keyboard Enter/Space handlers.',
          });
        }
      }
    } catch {}
    return issues;
  }

  function auditReducedMotion() {
    const issues = [];
    const seen = new Set();
    try {
      if (typeof document.getAnimations === 'function') {
        const anims = document.getAnimations();
        for (let i = 0; i < anims.length && issues.length < 15; i++) {
          const anim = anims[i];
          if (anim.playState !== 'running') continue;
          const target = anim.effect && anim.effect.target;
          if (!target || seen.has(target) || !isElementVisible(target)) continue;
          const timing = anim.effect.getTiming ? anim.effect.getTiming() : {};
          const dur = typeof timing.duration === 'number' ? timing.duration : 0;
          const iters = timing.iterations;
          if (dur > 10 || iters === Infinity) {
            seen.add(target);
            const rect = target.getBoundingClientRect();
            issues.push({
              type: 'reduced_motion_violation',
              severity: 'warning',
              ref: elToRef.get(target),
              target: getImplicitRole(target) + (getAccessibleName(target) ? ' "' + getAccessibleName(target) + '"' : '') + ' (' + target.tagName.toLowerCase() + ')',
              detail: 'Running animation continues under prefers-reduced-motion: reduce (duration=' + dur + 'ms)',
              bbox: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
              suggestion: 'Wrap animations in @media (prefers-reduced-motion: reduce) { animation: none; transition: none; }.',
            });
          }
        }
      }
      const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_ELEMENT);
      let node = walker.nextNode();
      let count = 0;
      while (node && count < 400 && issues.length < 15) {
        count++;
        if (!seen.has(node) && isElementVisible(node)) {
          const cs = window.getComputedStyle(node);
          const animName = cs.animationName || 'none';
          const animDur = parseFloat(cs.animationDuration || '0') || 0;
          if (animName !== 'none' && animDur > 0.05) {
            seen.add(node);
            const rect = node.getBoundingClientRect();
            issues.push({
              type: 'reduced_motion_violation',
              severity: 'warning',
              ref: elToRef.get(node),
              target: node.tagName.toLowerCase() + (buildCssHint(node) ? ' ' + buildCssHint(node) : ''),
              detail: 'CSS animation "' + animName + '" (' + cs.animationDuration + ') remains active under prefers-reduced-motion: reduce',
              bbox: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
              suggestion: 'Disable or shorten animation under @media (prefers-reduced-motion: reduce).',
            });
          }
        }
        node = walker.nextNode();
      }
    } catch {}
    return issues;
  }

  function auditHighContrast() {
    const issues = [];
    try {
      for (let i = 0; i < lastSnapshotElements.length && issues.length < 15; i++) {
        const item = lastSnapshotElements[i];
        const el = refMap.get(item.ref);
        if (!el || item.states.disabled || !item.states.inViewport) continue;
        const cs = window.getComputedStyle(el);
        const cRes = computeContrastForElement(el, cs);
        if (cRes && cRes.ratio < 4.5 && !cRes.isLargeText) {
          issues.push({
            type: 'high_contrast_failure',
            severity: 'warning',
            ref: item.ref,
            target: item.role + (item.name ? ' "' + item.name + '"' : ''),
            detail: 'Under high-contrast/forced-colors mode, contrast is ' + cRes.ratio + ':1 (< 4.5:1)',
            bbox: item.bbox,
            suggestion: 'Ensure explicit system/high-contrast colors or borders for interactive controls.',
          });
        }
      }
    } catch {}
    return issues;
  }

  window.__PUSHME__ = {
    version: ${JSON.stringify(PROBE_VERSION)},
    ensureIpcHook,
    setIpcMocks,
    addIpcMock,
    clearIpcMocks,
    listIpcMocks,
    snapshot,
    prepareForInteraction,
    prepareAndGetIpc,
    resolveElementDomNode,
    getEditorContent,
    setEditorContent,
    clearInput,
    setSelectOption,
    selectCustomOption,
    focusElement,
    scrollTarget,
    queryElements,
    fastCheckText,
    getRoute,
    checkCondition,
    waitForIdle,
    postActionCapture,
    waitForConditionAsync,
    scrollUntilVisibleAsync,
    getIpcTraces,
    getLastIpcId,
    dispatchDomMouse,
    dispatchDomDragAndDrop,
    insertDomText,
    dispatchDomKey,
    captureVisualSnapshot,
    inspectElement,
    auditUx,
    exportStorageState,
    importStorageState,
    getPerformanceSnapshot,
    resetPerformanceMetrics,
    checkResilienceHealth,
    focusBodyStart,
    cleanupBodyStart,
    getActiveFocusInfo,
    auditKeyboardReachability,
    auditReducedMotion,
    auditHighContrast,
    dispatchCanvasSemanticAction,
    sampleCanvasCursorAndTooltip,
    registerProbedCanvasHotspots,
    activateCanvasFallback,
  };
})();`;
