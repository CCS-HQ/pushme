/**
 * Self-contained browser probe injected into WebView2 (CDP) or cross-platform Tauri Bridge.
 * Zero external dependencies, zero screenshots — extracts compact semantic UI trees,
 * layout/occlusion geometry diagnostics, Tauri v1/v2 IPC traces & mocks, and editor/scroll helpers.
 */
export const PROBE_VERSION = '0.2.0';

export const PROBE_SCRIPT = `(() => {
  if (window.__PUSHME__ && window.__PUSHME__.version === ${JSON.stringify(PROBE_VERSION)}) {
    window.__PUSHME__.ensureIpcHook();
    return;
  }

  const MAX_IPC_TRACES = 150;
  const ipcTraces = [];
  const ipcMocks = [];
  let ipcSeq = 1;
  let refMap = new Map();
  let lastSnapshotElements = [];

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

  function matchMockRule(cmd, parsedArgs) {
    for (let i = 0; i < ipcMocks.length; i++) {
      const m = ipcMocks[i];
      if (m.command !== cmd) continue;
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
      if (m.once) ipcMocks.splice(i, 1);
      return m;
    }
    return null;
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

  function hookInvokeOnObject(holder, propName) {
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
        argsPreview: safePreview(args[1], 140),
        status: 'pending',
        timestamp: Date.now(),
      };
      ipcTraces.push(entry);
      if (ipcTraces.length > MAX_IPC_TRACES) ipcTraces.shift();

      const mock = matchMockRule(cmd, args[1]);
      if (mock) {
        entry.mocked = true;
        return new Promise((resolve, reject) => {
          const finish = () => {
            entry.durationMs = Math.round(performance.now() - start);
            if (mock.error) {
              entry.status = 'error';
              entry.error = truncateStr(mock.error, 200);
              reject(new Error(mock.error));
            } else {
              entry.status = 'ok';
              resolve(mock.response !== undefined ? mock.response : null);
            }
          };
          if (mock.delayMs && mock.delayMs > 0) setTimeout(finish, mock.delayMs);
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
              return val;
            },
            (err) => {
              entry.status = 'error';
              entry.durationMs = Math.round(performance.now() - start);
              entry.error = truncateStr(err && err.message ? err.message : String(err), 200);
              throw err;
            }
          );
        }
        entry.status = 'ok';
        entry.durationMs = Math.round(performance.now() - start);
        return res;
      } catch (err) {
        entry.status = 'error';
        entry.durationMs = Math.round(performance.now() - start);
        entry.error = truncateStr(err && err.message ? err.message : String(err), 200);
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

  function hookTauriV2FetchIpc() {
    if (typeof window.fetch !== 'function' || window.fetch.__pushmeHooked) return;
    const origFetch = window.fetch.bind(window);
    const wrappedFetch = function (input, init) {
      let urlStr = '';
      try {
        urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : (input && input.url) || '';
      } catch {}

      const ipcMatch = urlStr.match(/^https?:\\/\\/ipc\\.localhost\\/([^?#]+)/i);
      if (!ipcMatch) {
        return origFetch(input, init);
      }

      const cmd = decodeURIComponent(ipcMatch[1]);
      const id = ipcSeq++;
      const start = performance.now();
      let parsedArgs = undefined;
      try {
        if (init && typeof init.body === 'string') parsedArgs = JSON.parse(init.body);
      } catch {}

      const entry = {
        id,
        cmd,
        ...(parsedArgs !== undefined ? { argsPreview: safePreview(parsedArgs, 140) } : {}),
        status: 'pending',
        timestamp: Date.now(),
      };
      ipcTraces.push(entry);
      if (ipcTraces.length > MAX_IPC_TRACES) ipcTraces.shift();

      const mock = matchMockRule(cmd, parsedArgs);
      if (mock) {
        entry.mocked = true;
        return new Promise((resolve) => {
          const respond = () => {
            entry.durationMs = Math.round(performance.now() - start);
            const isErr = Boolean(mock.error);
            entry.status = isErr ? 'error' : 'ok';
            if (isErr) entry.error = truncateStr(mock.error, 200);
            const payload = JSON.stringify(isErr ? mock.error : mock.response !== undefined ? mock.response : null);
            const headers = new Headers({
              'Content-Type': 'application/json',
              'Tauri-Response': isErr ? 'error' : 'ok',
            });
            resolve(new Response(payload, { status: isErr ? 400 : 200, headers }));
          };
          if (mock.delayMs && mock.delayMs > 0) setTimeout(respond, mock.delayMs);
          else respond();
        });
      }

      return origFetch(input, init).then(
        (res) => {
          entry.durationMs = Math.round(performance.now() - start);
          const tauriErr = res.headers && res.headers.get && res.headers.get('Tauri-Response');
          if (!res.ok || tauriErr === 'error') {
            entry.status = 'error';
            try {
              res.clone().text().then((txt) => {
                entry.error = truncateStr(txt, 200);
              }).catch(() => {});
            } catch {}
          } else {
            entry.status = 'ok';
          }
          return res;
        },
        (err) => {
          entry.status = 'error';
          entry.durationMs = Math.round(performance.now() - start);
          entry.error = truncateStr(err && err.message ? err.message : String(err), 200);
          throw err;
        }
      );
    };
    wrappedFetch.__pushmeHooked = true;
    try {
      window.fetch = wrappedFetch;
    } catch {}
  }

  function ensureIpcHook() {
    const hookedInternals = hookInvokeOnObject(window.__TAURI_INTERNALS__, 'invoke');
    hookInvokeOnObject(window.__TAURI__ && window.__TAURI__.core, 'invoke');
    hookInvokeOnObject(window.__TAURI__, 'invoke');
    if (!hookedInternals) {
      hookTauriV2FetchIpc();
    }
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
    try {
      return Boolean(el.querySelector(INTERACTIVE_DESCENDANT_SELECTOR));
    } catch {
      return false;
    }
  }

  function isElementVisible(el, style) {
    if (!el || el.nodeType !== 1) return false;
    if (el.hidden || el.getAttribute('aria-hidden') === 'true' || el.hasAttribute('inert')) return false;
    if (typeof el.closest === 'function' && el.closest('[inert]')) return false;
    const cs = style || window.getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') {
      return false;
    }
    if (parseFloat(cs.opacity) === 0 && !isInteractiveElement(el, cs)) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0.5 && rect.height <= 0.5) {
      if (cs.display === 'contents') return true;
      return false;
    }
    let anc = el.parentElement;
    for (let i = 0; i < 6 && anc && anc !== document.body; i++) {
      const acs = window.getComputedStyle(anc);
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

  function isInteractiveElement(el, style) {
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

    const rect = el.getBoundingClientRect();
    const isLargeContainer = rect.width > 560 && rect.height > 260;
    if (isLargeContainer || hasInteractiveDescendant(el)) {
      return false;
    }

    const tabIdx = el.getAttribute('tabindex');
    if (tabIdx !== null && tabIdx !== '-1') {
      return Boolean(getAccessibleName(el));
    }
    if (typeof el.onclick === 'function' || el.hasAttribute('onclick')) {
      return Boolean(getAccessibleName(el));
    }
    const cs = style || window.getComputedStyle(el);
    if (cs.cursor === 'pointer') {
      if (rect.width > 0 && rect.height > 0 && rect.width < 520 && rect.height < 140) {
        if (el.innerText || el.getAttribute('aria-label') || el.getAttribute('title')) {
          return true;
        }
      }
    }
    return false;
  }

  function getAccessibleName(el) {
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const parts = labelledBy.split(/\\s+/).map((id) => {
        const ref = document.getElementById(id);
        return ref ? ref.innerText : '';
      }).filter(Boolean);
      if (parts.length > 0) return truncateStr(parts.join(' '), 120);
    }

    const ariaLabel = el.getAttribute('aria-label');
    if (ariaLabel) return truncateStr(ariaLabel, 120);

    if (el.id && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT')) {
      try {
        const label = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
        if (label && label.innerText) return truncateStr(label.innerText, 120);
      } catch {}
    }
    const wrappingLabel = el.closest && el.closest('label');
    if (wrappingLabel && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT')) {
      const clone = wrappingLabel.cloneNode(true);
      clone.querySelectorAll && clone.querySelectorAll('input, select, textarea').forEach((n) => n.remove());
      const lblText = truncateStr(clone.textContent || '', 120);
      if (lblText) return lblText;
    }

    if (el.tagName === 'INPUT') {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      if ((type === 'button' || type === 'submit' || type === 'reset') && el.value) {
        return truncateStr(el.value, 120);
      }
      if (el.placeholder) return truncateStr(el.placeholder, 120);
      if (el.name) return truncateStr(el.name, 80);
    }

    if (el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') {
      if (el.placeholder) return truncateStr(el.placeholder, 120);
      if (el.name) return truncateStr(el.name, 80);
    }

    const title = el.getAttribute('title');
    const alt = el.getAttribute('alt');
    const text = truncateStr(el.innerText || el.textContent || '', 120);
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
    if (el.tagName === 'INPUT') {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      if (type === 'password') {
        return el.value ? '•'.repeat(Math.min(el.value.length, 8)) : '';
      }
      if (type === 'checkbox' || type === 'radio' || type === 'button' || type === 'submit') {
        return undefined;
      }
      return truncateStr(el.value ?? '', 120);
    }
    if (el.tagName === 'TEXTAREA') {
      return truncateStr(el.value ?? '', 120);
    }
    if (el.tagName === 'SELECT') {
      const opt = el.options && el.options[el.selectedIndex];
      return opt ? truncateStr(opt.text || opt.value, 100) : truncateStr(el.value ?? '', 100);
    }
    if (el.getAttribute('contenteditable') === 'true') {
      return truncateStr(el.innerText ?? '', 120);
    }
    return undefined;
  }

  function checkOcclusion(el, rect) {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const cx = Math.min(Math.max(rect.left + rect.width / 2, 1), vw - 1);
    const cy = Math.min(Math.max(rect.top + rect.height / 2, 1), vh - 1);

    if (rect.right <= 0 || rect.bottom <= 0 || rect.left >= vw || rect.top >= vh) {
      return { inViewport: false, occludedBy: undefined };
    }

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
      try {
        if (document.querySelectorAll('#' + CSS.escape(el.id)).length === 1) {
          return '#' + CSS.escape(el.id);
        }
      } catch {}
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
    for (const node of el.childNodes) {
      if (node.nodeType === 3) {
        text += node.nodeValue || '';
      }
    }
    return truncateStr(text, 140);
  }

  function detectActiveTopLayerElement() {
    const candidates = Array.from(
      document.querySelectorAll('[role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog[open], [cmdk-dialog], [role="menu"][data-state="open"]')
    ).filter((el) => isElementVisible(el));
    if (candidates.length === 0) return null;
    return candidates[candidates.length - 1];
  }

  function snapshot(options = {}) {
    ensureIpcHook();
    const maxElements = options.maxElements || 250;
    const includeLayoutAudit = options.includeLayoutAudit !== false;

    const topLayerEl = detectActiveTopLayerElement();
    const activeTopLayer = topLayerEl
      ? {
          role: getImplicitRole(topLayerEl) === 'generic' ? 'dialog' : getImplicitRole(topLayerEl),
          ...(getAccessibleName(topLayerEl) ? { name: truncateStr(getAccessibleName(topLayerEl), 80) } : {}),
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
    const elements = [];
    const scrollables = [];
    const layoutIssues = [];
    const roleNameCounter = new Map();
    let totalNodes = 0;
    let activeElementRef = undefined;
    const activeEl = document.activeElement;

    function registerInteractive(el, cs) {
      if (elements.length >= maxElements) return null;
      const role = getImplicitRole(el);
      const effectiveRole = role === 'generic' ? 'button' : role;
      const name = getAccessibleName(el);
      const ref = '@e' + (elements.length + 1);
      const rect = el.getBoundingClientRect();
      const occ = checkOcclusion(el, rect);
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
        inViewport: occ.inViewport,
        ...(disabled ? { disabled: true } : {}),
        ...(checked !== undefined ? { checked } : {}),
        ...(selected !== undefined ? { selected } : {}),
        ...(expanded !== undefined ? { expanded } : {}),
        ...(pressed !== undefined ? { pressed } : {}),
        ...(el.readOnly ? { readonly: true } : {}),
        ...(el.required || el.getAttribute('aria-required') === 'true' ? { required: true } : {}),
        ...(invalid ? { invalid: true } : {}),
        ...(focused ? { focused: true } : {}),
        ...(current ? { current } : {}),
        ...(occ.occludedBy ? { occludedBy: occ.occludedBy } : {}),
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
      elements.push(item);

      if (includeLayoutAudit) {
        if (occ.occludedBy && !disabled) {
          layoutIssues.push({
            type: 'occluded',
            ref,
            target: effectiveRole + (name ? ' "' + name + '"' : ''),
            detail: 'Covered by ' + occ.occludedBy,
          });
        }
        if (truncated) {
          layoutIssues.push({
            type: 'truncated',
            ref,
            target: effectiveRole + (name ? ' "' + name + '"' : ''),
            detail: 'Text overflows width (' + el.scrollWidth + 'px > ' + el.clientWidth + 'px)',
          });
        }
        if (focused && !occ.inViewport) {
          layoutIssues.push({
            type: 'offscreen_focused',
            ref,
            target: effectiveRole + (name ? ' "' + name + '"' : ''),
            detail: 'Focused element is outside viewport',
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

    function walk(el, depth) {
      if (!el || el.nodeType !== 1 || depth > 40) return [];
      const tag = el.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'META' || tag === 'LINK' || tag === 'SVG') {
        return [];
      }

      const cs = window.getComputedStyle(el);
      if (!isElementVisible(el, cs)) return [];
      totalNodes++;

      if (includeLayoutAudit && tag === 'IMG' && el.complete && el.naturalWidth === 0) {
        layoutIssues.push({
          type: 'broken_image',
          target: 'img' + (el.alt ? ' "' + truncateStr(el.alt, 50) + '"' : ''),
          detail: 'src=' + truncateStr(el.getAttribute('src') || '(empty)', 100),
        });
      }

      if (
        (cs.overflowY === 'auto' || cs.overflowY === 'scroll' || cs.overflowX === 'auto' || cs.overflowX === 'scroll') &&
        (el.scrollHeight > el.clientHeight + 20 || el.scrollWidth > el.clientWidth + 20) &&
        scrollables.length < 10
      ) {
        scrollables.push({
          label: el.getAttribute('aria-label') || getTestId(el) || getImplicitRole(el) + '(' + tag.toLowerCase() + ')',
          scrollTop: Math.round(el.scrollTop),
          maxScrollTop: Math.round(el.scrollHeight - el.clientHeight),
          scrollLeft: Math.round(el.scrollLeft),
          maxScrollLeft: Math.round(el.scrollWidth - el.clientWidth),
        });
      }

      const role = getImplicitRole(el);

      if (isInteractiveElement(el, cs)) {
        const item = registerInteractive(el, cs);
        if (!item) return [];
        const flags = buildFlags(item);
        const keepChildren = !NATIVE_INTERACTIVE_TAGS.has(tag) && hasInteractiveDescendant(el);
        let nestedChildren = [];
        if (keepChildren) {
          const childElements = el.shadowRoot ? Array.from(el.shadowRoot.children) : Array.from(el.children);
          for (const child of childElements) {
            const res = walk(child, depth + 1);
            if (res.length > 0) nestedChildren.push(...res);
          }
        }
        return [{
          kind: 'interactive',
          role: item.role,
          ref: item.ref,
          ...(item.name ? { name: item.name } : {}),
          ...(item.value !== undefined ? { value: item.value } : {}),
          ...(item.placeholder && item.placeholder !== item.name ? { placeholder: item.placeholder } : {}),
          ...(item.testId ? { testId: item.testId } : {}),
          ...(flags.length > 0 ? { flags } : {}),
          ...(nestedChildren.length > 0 ? { children: nestedChildren } : {}),
        }];
      }

      const childElements = el.shadowRoot ? Array.from(el.shadowRoot.children) : Array.from(el.children);
      let childNodes = [];
      for (const child of childElements) {
        const res = walk(child, depth + 1);
        if (res.length > 0) childNodes.push(...res);
      }

      if (DIALOG_ROLES.has(role) || el.getAttribute('aria-modal') === 'true') {
        const name = el.getAttribute('aria-label') || getAccessibleName(el);
        const ownText = childNodes.length === 0 ? truncateStr(el.innerText || '', 160) : '';
        return [{
          kind: 'dialog',
          role: role === 'generic' ? 'dialog' : role,
          ...(name ? { name: truncateStr(name, 80) } : {}),
          ...(ownText ? { text: ownText } : {}),
          ...(childNodes.length > 0 ? { children: childNodes } : {}),
        }];
      }

      if (ALERT_ROLES.has(role) || el.getAttribute('aria-live') === 'assertive') {
        const text = truncateStr(el.innerText || '', 160);
        if (!text && childNodes.length === 0) return [];
        return [{
          kind: 'alert',
          role: role === 'generic' ? 'alert' : role,
          ...(childNodes.length === 0 ? { text } : { children: childNodes }),
        }];
      }

      if (role === 'heading') {
        const text = truncateStr(el.innerText || '', 120);
        if (!text && childNodes.length === 0) return [];
        const level = /^H([1-6])$/.test(tag) ? Number(tag[1]) : Number(el.getAttribute('aria-level') || 2);
        return [{
          kind: 'heading',
          role: 'heading',
          level,
          ...(text ? { text } : {}),
          ...(childNodes.length > 0 ? { children: childNodes } : {}),
        }];
      }

      if (role === 'table' || role === 'grid') {
        const name = el.getAttribute('aria-label') || (el.querySelector('caption') && truncateStr(el.querySelector('caption').innerText, 80)) || undefined;
        return [{
          kind: 'table',
          role,
          ...(name ? { name } : {}),
          children: childNodes,
        }];
      }
      if (role === 'row') {
        const cellTexts = [];
        for (const c of el.children) {
          if (!c.querySelector('button, a[href], input, select, textarea, [role="switch"], [role="checkbox"]')) {
            const t = truncateStr(c.innerText || '', 60);
            if (t) cellTexts.push(t);
          }
        }
        if (cellTexts.length === 0 && childNodes.length === 0) return [];
        return [{
          kind: 'row',
          role: 'row',
          ...(cellTexts.length > 0 ? { text: cellTexts.join(' | ') } : {}),
          ...(childNodes.length > 0 ? { children: childNodes } : {}),
        }];
      }

      if (LANDMARK_ROLES.has(role)) {
        if (childNodes.length === 0) {
          const fallbackText = truncateStr(el.innerText || '', 120);
          if (!fallbackText) return [];
          return [{
            kind: 'landmark',
            role,
            ...(el.getAttribute('aria-label') ? { name: truncateStr(el.getAttribute('aria-label'), 80) } : {}),
            text: fallbackText,
          }];
        }
        return [{
          kind: 'landmark',
          role,
          ...(el.getAttribute('aria-label') ? { name: truncateStr(el.getAttribute('aria-label'), 80) } : {}),
          children: childNodes,
        }];
      }

      const ownText = getDirectOwnText(el);
      if (ownText && childNodes.length === 0) {
        return [{
          kind: 'text',
          role: tag.toLowerCase(),
          text: ownText,
        }];
      }
      if (ownText && childNodes.length > 0) {
        return [{ kind: 'text', role: tag.toLowerCase(), text: ownText }, ...childNodes];
      }

      return childNodes;
    }

    const tree = walk(rootEl, 0);

    const docEl = document.scrollingElement || document.documentElement;
    if (docEl && docEl.scrollHeight > window.innerHeight + 20) {
      scrollables.unshift({
        label: 'page',
        scrollTop: Math.round(docEl.scrollTop),
        maxScrollTop: Math.round(docEl.scrollHeight - window.innerHeight),
        scrollLeft: Math.round(docEl.scrollLeft),
        maxScrollLeft: Math.round(Math.max(0, docEl.scrollWidth - window.innerWidth)),
      });
    }

    lastSnapshotElements = elements;

    const route = (window.location.pathname || '/') + (window.location.hash || '') + (window.location.search || '');
    return {
      capturedAt: Date.now(),
      title: document.title || '',
      url: window.location.href,
      route,
      viewport: { width: window.innerWidth, height: window.innerHeight },
      ...(activeElementRef ? { activeElementRef } : {}),
      ...(activeTopLayer ? { activeTopLayer } : {}),
      tree,
      elements,
      scrollables,
      layoutIssues: layoutIssues.slice(0, 30),
      stats: {
        totalInteractive: elements.length,
        visibleInteractive: elements.filter((e) => e.states.inViewport).length,
        totalNodes,
      },
    };
  }

  function collectAllInteractive() {
    const all = [];
    function scan(root) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      let node = walker.nextNode();
      while (node) {
        const cs = window.getComputedStyle(node);
        if (isElementVisible(node, cs) && isInteractiveElement(node, cs)) {
          all.push(node);
        }
        if (node.shadowRoot) scan(node.shadowRoot);
        node = walker.nextNode();
      }
    }
    if (document.body) scan(document.body);
    return all;
  }

  function findByRefOrLocator(target) {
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
        return { el, resolvedRef: undefined };
      }
    }

    if (loc.role || loc.name || (Array.isArray(loc.nameAliases) && loc.nameAliases.length > 0)) {
      const candidates = collectAllInteractive();
      const targetRole = loc.role ? loc.role.toLowerCase() : null;
      const nameCandidates = [];
      if (loc.name) nameCandidates.push(loc.name.trim().toLowerCase());
      if (Array.isArray(loc.nameAliases)) {
        for (const a of loc.nameAliases) {
          const al = String(a).trim().toLowerCase();
          if (al && !nameCandidates.includes(al)) nameCandidates.push(al);
        }
      }

      for (const candidateName of (nameCandidates.length > 0 ? nameCandidates : [null])) {
        const exact = candidates.filter((el) => {
          const r = getImplicitRole(el);
          const effRole = r === 'generic' ? 'button' : r;
          if (targetRole && effRole !== targetRole) return false;
          if (candidateName) {
            const n = getAccessibleName(el).toLowerCase();
            return n === candidateName;
          }
          return true;
        });
        if (exact.length > 0) {
          return { el: exact[loc.index || 0] || exact[0], resolvedRef: undefined };
        }
      }

      for (const candidateName of nameCandidates) {
        const fuzzy = candidates.filter((el) => {
          const r = getImplicitRole(el);
          const effRole = r === 'generic' ? 'button' : r;
          if (targetRole && effRole !== targetRole) return false;
          const n = getAccessibleName(el).toLowerCase();
          return n.includes(candidateName);
        });
        if (fuzzy.length > 0) {
          return { el: fuzzy[loc.index || 0] || fuzzy[0], resolvedRef: undefined };
        }
      }
    }

    if (loc.css) {
      try {
        const matches = Array.from(document.querySelectorAll(loc.css)).filter((el) => isElementVisible(el));
        if (matches.length > 0) {
          return { el: matches[loc.index || 0] || matches[0], resolvedRef: undefined };
        }
      } catch {}
    }

    return null;
  }

  function prepareForInteraction(target) {
    const found = findByRefOrLocator(target);
    if (!found) {
      return { found: false };
    }
    const { el, resolvedRef } = found;
    try {
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    } catch {}

    const rect = el.getBoundingClientRect();
    const occ = checkOcclusion(el, rect);
    const role = getImplicitRole(el);
    const effectiveRole = role === 'generic' ? 'button' : role;
    const name = getAccessibleName(el);
    const testId = getTestId(el);

    return {
      found: true,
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
      occludedBy: occ.occludedBy,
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
      return { ok: true, kind: 'codemirror', content: lines.length > 0 ? lines.join('\\n') : (ed.contentEl.innerText || '') };
    }
    if (ed.kind === 'monaco') {
      const lines = Array.from(ed.root.querySelectorAll('.view-line')).map((l) => l.textContent || '');
      return { ok: true, kind: 'monaco', content: lines.join('\\n') };
    }
    if (ed.kind === 'textarea') {
      return { ok: true, kind: 'textarea', content: ed.contentEl.value || '' };
    }
    return { ok: true, kind: 'contenteditable', content: ed.contentEl.innerText || '' };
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
      ed.contentEl.innerText = text;
      ed.contentEl.dispatchEvent(new Event('input', { bubbles: true }));
      return { ok: true, kind: 'contenteditable', method: 'innerText' };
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
      return { ok: false, error: 'Element is not a <select> element (use click for custom dropdowns)' };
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

  function focusElement(target) {
    const found = findByRefOrLocator(target);
    if (!found) return { ok: false, error: 'Element not found' };
    found.el.focus();
    return { ok: true };
  }

  function findPrimaryScrollable() {
    const all = Array.from(document.querySelectorAll('*'));
    let best = null;
    let bestScore = 0;
    for (const el of all) {
      const cs = window.getComputedStyle(el);
      if (cs.overflowY === 'auto' || cs.overflowY === 'scroll') {
        const diff = el.scrollHeight - el.clientHeight;
        if (diff > 20 && diff > bestScore) {
          bestScore = diff;
          best = el;
        }
      }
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

  function queryElements(query = {}) {
    const snap = snapshot({ includeLayoutAudit: false });
    const textLower = query.text ? query.text.trim().toLowerCase() : null;
    const roleLower = query.role ? query.role.trim().toLowerCase() : null;
    const limit = query.limit || 25;

    let matches = snap.elements.filter((el) => {
      if (query.testId && el.testId !== query.testId) return false;
      if (roleLower && el.role.toLowerCase() !== roleLower) return false;
      if (textLower) {
        const hay = (el.name + ' ' + (el.value || '') + ' ' + (el.placeholder || '')).toLowerCase();
        if (!hay.includes(textLower)) return false;
      }
      return true;
    });

    if (query.css) {
      try {
        const cssSet = new Set(Array.from(document.querySelectorAll(query.css)));
        matches = matches.filter((el) => cssSet.has(refMap.get(el.ref)));
      } catch {
        return { error: 'Invalid CSS selector: ' + query.css, matches: [] };
      }
    }

    return { total: matches.length, matches: matches.slice(0, limit) };
  }

  function checkCondition(cond) {
    const route = (window.location.pathname || '/') + (window.location.hash || '') + (window.location.search || '');
    if (cond.type === 'route_change') {
      if (cond.expected) return route.includes(cond.expected);
      return route !== cond.initialRoute;
    }
    if (cond.type === 'text_appear' || cond.type === 'text_disappear') {
      const bodyText = (document.body && document.body.innerText) || '';
      const present = bodyText.toLowerCase().includes(String(cond.text || '').toLowerCase());
      return cond.type === 'text_appear' ? present : !present;
    }
    if (cond.type === 'element_visible' || cond.type === 'element_hidden') {
      const found = findByRefOrLocator({ ref: cond.ref, locator: cond.locator });
      const visible = Boolean(found && isElementVisible(found.el));
      return cond.type === 'element_visible' ? visible : !visible;
    }
    if (cond.type === 'ipc_call') {
      const sinceId = cond.sinceIpcId || 0;
      return ipcTraces.some((t) => t.id > sinceId && (!cond.command || t.cmd === cond.command) && t.status !== 'pending');
    }
    return false;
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

  window.__PUSHME__ = {
    version: ${JSON.stringify(PROBE_VERSION)},
    ensureIpcHook,
    setIpcMocks,
    addIpcMock,
    clearIpcMocks,
    listIpcMocks,
    snapshot,
    prepareForInteraction,
    getEditorContent,
    setEditorContent,
    clearInput,
    setSelectOption,
    focusElement,
    scrollTarget,
    queryElements,
    checkCondition,
    getIpcTraces,
    getLastIpcId,
    dispatchDomMouse,
    insertDomText,
    dispatchDomKey,
  };
})();`;
