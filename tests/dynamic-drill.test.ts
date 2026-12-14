import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';
import { analyzePageDrillDown } from '../src/ai/drill-analyzer.js';
import { exploreApp } from '../src/ai/explorer.js';
import type { LlmClient } from '../src/ai/llm-client.js';
import { extractLogicalPageInfo } from '../src/live/page-tracker.js';
import { createPushmeMcpServer } from '../src/mcp/server.js';
import { formatSemanticSnapshot } from '../src/probe/snapshot-formatter.js';
import type { RawUiSnapshot, SemanticElement, SemanticTreeNode } from '../src/types.js';

function el(
  ref: string,
  role: string,
  name: string,
  y = 100,
  states: Partial<SemanticElement['states']> = {}
): SemanticElement {
  return {
    ref,
    role,
    tag: role === 'link' ? 'a' : 'button',
    name,
    states: { inViewport: true, ...states },
    bbox: { x: 20, y, width: 120, height: 28 },
    locator: { role, name },
  };
}

function createNestedMockApp() {
  let route = '/home';
  let drawerOpen = false;
  let disclosureOpen = false;
  let popupOpen = false;
  const clickedHistory: string[] = [];

  const buildSnap = (): RawUiSnapshot => {
    const elements: SemanticElement[] = [];
    const navChildren: SemanticTreeNode[] = [
      {
        kind: 'interactive',
        role: 'button',
        ref: '@e1',
        name: 'Home',
        ...(route === '/home' ? { flags: ['current=page'] } : {}),
      },
      {
        kind: 'interactive',
        role: 'button',
        ref: '@e2',
        name: 'Settings',
        ...(route.startsWith('/settings') ? { flags: ['current=page'] } : {}),
      },
      {
        kind: 'interactive',
        role: 'button',
        ref: '@e3',
        name: 'About',
        ...(route === '/about' ? { flags: ['current=page'] } : {}),
      },
    ];
    elements.push(
      el('@e1', 'button', 'Home', 40, route === '/home' ? { current: 'page' } : {}),
      el('@e2', 'button', 'Settings', 80, route.startsWith('/settings') ? { current: 'page' } : {}),
      el('@e3', 'button', 'About', 120, route === '/about' ? { current: 'page' } : {})
    );

    const mainChildren: SemanticTreeNode[] = [];
    const tree: SemanticTreeNode[] = [
      { kind: 'landmark', role: 'navigation', children: navChildren },
      { kind: 'landmark', role: 'main', children: mainChildren },
    ];

    if (route === '/home') {
      mainChildren.push({ kind: 'heading', role: 'heading', level: 1, text: 'Home Overview' });
      mainChildren.push({
        kind: 'interactive',
        role: 'button',
        ref: '@e10',
        name: 'More Options',
        flags: ['haspopup=menu'],
      });
      elements.push(el('@e10', 'button', 'More Options', 140, { hasPopup: 'menu' }));
      if (popupOpen) {
        mainChildren.push({ kind: 'interactive', role: 'menuitem', ref: '@e11', name: 'Quick Diagnostic' });
        elements.push(el('@e11', 'menuitem', 'Quick Diagnostic', 180));
      }
    } else if (route === '/about') {
      mainChildren.push({ kind: 'heading', role: 'heading', level: 1, text: 'About PushMe' });
      mainChildren.push({ kind: 'text', role: 'p', text: 'Version 2.0 static info.' });
    } else if (route === '/settings') {
      mainChildren.push({ kind: 'heading', role: 'heading', level: 1, text: 'Settings' });
      mainChildren.push({ kind: 'interactive', role: 'tab', ref: '@e20', name: 'Proxy' });
      elements.push(el('@e20', 'tab', 'Proxy', 120));
    } else if (route === '/settings/proxy') {
      mainChildren.push({ kind: 'heading', role: 'heading', level: 1, text: 'Proxy Configuration' });
      mainChildren.push({
        kind: 'interactive',
        role: 'button',
        ref: '@e21',
        name: 'Advanced Section',
        flags: [disclosureOpen ? 'expanded' : 'collapsed'],
      });
      elements.push(el('@e21', 'button', 'Advanced Section', 140, { expanded: disclosureOpen }));
      if (disclosureOpen) {
        mainChildren.push({ kind: 'interactive', role: 'link', ref: '@e22', name: 'Advanced Rules' });
        elements.push(el('@e22', 'link', 'Advanced Rules', 180));
      }
    } else if (route === '/settings/proxy/rules') {
      mainChildren.push({ kind: 'heading', role: 'heading', level: 1, text: 'Advanced Rules' });
      mainChildren.push({ kind: 'interactive', role: 'button', ref: '@e23', name: 'Edit Rule' });
      mainChildren.push({ kind: 'interactive', role: 'button', ref: '@e24', name: 'Back' });
      elements.push(el('@e23', 'button', 'Edit Rule', 140), el('@e24', 'button', 'Back', 40));
    }

    if (drawerOpen) {
      tree.push({
        kind: 'dialog',
        role: 'dialog',
        name: 'Rule Editor Drawer',
        children: [{ kind: 'interactive', role: 'button', ref: '@e30', name: 'Cancel' }],
      });
      elements.push(el('@e30', 'button', 'Cancel', 320));
    }

    return {
      capturedAt: Date.now(),
      title: 'Nested App',
      url: `http://127.0.0.1:3000${route}`,
      route,
      viewport: { width: 1200, height: 800 },
      ...(drawerOpen ? { activeTopLayer: { role: 'dialog', name: 'Rule Editor Drawer' } } : {}),
      tree,
      elements,
      scrollables: [],
      layoutIssues: [],
      stats: { totalInteractive: elements.length, visibleInteractive: elements.length, totalNodes: 20 },
    };
  };

  const mockSession = {
    loadedAppMap: null,
    setRecording: () => {},
    emitLiveCursor: () => {},
    getDiagnostics: async () => ({ ipcTraces: [], consoleLogs: [], layoutIssues: [] }),
    captureSnapshot: async () => {
      const raw = buildSnap();
      return { raw, formatted: formatSemanticSnapshot(raw) };
    },
    act: async (req: { action: string; locator?: { name?: string }; key?: string }) => {
      const name = req.locator?.name;
      if (name) clickedHistory.push(name);

      let addedElements: string[] = [];
      let changedElements: string[] = [];
      let newDialogs: string[] = [];

      if (req.action === 'press_key' && req.key === 'Escape') {
        drawerOpen = false;
      } else if (name === 'Cancel') {
        drawerOpen = false;
      } else if (name === 'Home') {
        route = '/home';
      } else if (name === 'About') {
        route = '/about';
      } else if (name === 'Settings') {
        route = '/settings';
      } else if (name === 'Proxy') {
        route = '/settings/proxy';
      } else if (name === 'Advanced Section') {
        disclosureOpen = true;
        addedElements = ['@e22 link "Advanced Rules"'];
        changedElements = ['@e21 button "Advanced Section" (expanded=true)'];
      } else if (name === 'Advanced Rules') {
        route = '/settings/proxy/rules';
      } else if (name === 'Edit Rule') {
        drawerOpen = true;
        newDialogs = ['Rule Editor Drawer'];
      } else if (name === 'Back') {
        route = '/settings/proxy';
      } else if (name === 'More Options') {
        popupOpen = true;
        addedElements = ['@e11 menuitem "Quick Diagnostic"'];
      }

      const raw = buildSnap();
      return {
        ok: true,
        snapshot: raw,
        newIpc: [],
        newErrors: [],
        diff: {
          addedElements,
          removedElements: [],
          changedElements,
          newAlerts: [],
          newDialogs,
          closedDialogs: [],
          hasChanges: true,
        },
      };
    },
  };

  return { mockSession, clickedHistory };
}

describe('dynamic AI-driven drill-down (Phase 2)', () => {
  it('dynamically drills 4+ levels deep (Settings -> Proxy -> Disclosure -> Advanced Rules -> Rule Editor Drawer) while stopping on static views', async () => {
    const { mockSession } = createNestedMockApp();

    const report = await exploreApp(mockSession as never, {
      depthMode: 'auto',
      maxDepthBudget: 8,
      maxViews: 20,
      settleMs: 10,
      llm: null,
    });

    const paths = report.discoveredViews.map((v) => v.path);
    expect(report.coverage?.maxDepthReached).toBeGreaterThanOrEqual(3);
    expect(paths.some((p) => p?.includes('Rule Editor Drawer'))).toBe(true);
    expect(paths.some((p) => p?.includes('Advanced Rules'))).toBe(true);

    // Static About view should produce a heuristic decision with shouldDrillDown=false
    const aboutDecision = report.drillDecisions?.find((d) => d.pageTitle.includes('About'));
    expect(aboutDecision).toBeDefined();
    expect(aboutDecision?.shouldDrillDown).toBe(false);
  });

  it('clusters isomorphic table buttons and numbered item links to 1 representative each', async () => {
    let clickedNames: string[] = [];
    let currentDetail = '';

    const buildSnap = (): RawUiSnapshot => {
      const rows: SemanticTreeNode[] = [];
      const elements: SemanticElement[] = [
        el('@e1', 'button', 'Projects', 40, { current: 'page' }),
      ];

      for (let i = 1; i <= 20; i++) {
        const editRef = `@e${10 + i}`;
        const linkRef = `@e${40 + i}`;
        rows.push({
          kind: 'row',
          role: 'row',
          children: [
            { kind: 'interactive', role: 'link', ref: linkRef, name: `Item ${i}` },
            { kind: 'interactive', role: 'button', ref: editRef, name: '编辑' },
          ],
        });
        elements.push(el(linkRef, 'link', `Item ${i}`, 80 + i * 20));
        elements.push(el(editRef, 'button', '编辑', 80 + i * 20));
      }

      const tree: SemanticTreeNode[] = [
        {
          kind: 'landmark',
          role: 'navigation',
          children: [{ kind: 'interactive', role: 'button', ref: '@e1', name: 'Projects', flags: ['current=page'] }],
        },
        {
          kind: 'landmark',
          role: 'main',
          children: [
            { kind: 'heading', role: 'heading', level: 1, text: currentDetail || 'Projects List' },
            { kind: 'table', role: 'table', children: rows },
          ],
        },
      ];

      return {
        capturedAt: Date.now(),
        title: 'Projects',
        url: currentDetail ? `http://127.0.0.1:3000/item/${currentDetail}` : 'http://127.0.0.1:3000/projects',
        route: currentDetail ? `/item/${currentDetail}` : '/projects',
        viewport: { width: 1200, height: 800 },
        tree,
        elements,
        scrollables: [],
        layoutIssues: [],
        stats: { totalInteractive: elements.length, visibleInteractive: elements.length, totalNodes: 50 },
      };
    };

    const mockSession = {
      loadedAppMap: null,
      setRecording: () => {},
      emitLiveCursor: () => {},
      getDiagnostics: async () => ({ ipcTraces: [], consoleLogs: [], layoutIssues: [] }),
      captureSnapshot: async () => {
        const raw = buildSnap();
        return { raw, formatted: formatSemanticSnapshot(raw) };
      },
      act: async (req: { action: string; locator?: { name?: string } }) => {
        const name = req.locator?.name ?? '';
        clickedNames.push(name);
        if (name === '编辑' || name.startsWith('Item ')) {
          currentDetail = name;
        }
        const raw = buildSnap();
        return {
          ok: true,
          snapshot: raw,
          newIpc: [],
          newErrors: [],
          diff: { addedElements: [], removedElements: [], changedElements: [], newAlerts: [], newDialogs: [], closedDialogs: [], hasChanges: true },
        };
      },
    };

    const report = await exploreApp(mockSession as never, {
      depthMode: 'auto',
      maxViews: 30,
      settleMs: 10,
      llm: null,
    });

    expect(clickedNames.filter((n) => n === '编辑').length).toBeLessThanOrEqual(1);
    expect(clickedNames.filter((n) => n.startsWith('Item ')).length).toBeLessThanOrEqual(1);
    const hasClusterSkip = report.drillDecisions?.some((d) =>
      d.skippedTargets.some((s) => s.reason.startsWith('isomorphic_cluster'))
    );
    expect(hasClusterSkip).toBe(true);
  });

  it('discovers and drills disclosure (aria-expanded=false) and popup (aria-haspopup) elements', async () => {
    const { mockSession, clickedHistory } = createNestedMockApp();

    const report = await exploreApp(mockSession as never, {
      depthMode: 'auto',
      maxDepthBudget: 6,
      maxViews: 20,
      settleMs: 10,
      llm: null,
    });

    expect(clickedHistory).toContain('More Options');
    expect(clickedHistory).toContain('Advanced Section');
    expect(report.discoveredViews.some((v) => v.name === 'More Options')).toBe(true);
    expect(report.discoveredViews.some((v) => v.name === 'Advanced Section')).toBe(true);
  });

  it('prunes unrelated modules by intent, avoids clicking them, and stops early', async () => {
    const { mockSession, clickedHistory } = createNestedMockApp();

    const report = await exploreApp(mockSession as never, {
      intent: '验证代理设置中的高级规则功能，跳过 About',
      depthMode: 'auto',
      maxDepthBudget: 8,
      settleMs: 10,
      llm: null,
    });

    expect(clickedHistory).not.toContain('About');
    expect(report.prunedByIntent?.some((p) => p.name === 'Home')).toBe(true);
    expect(report.stopReason).toBeTruthy();
    expect(report.intentSummary).toContain('feature_verify');
  });

  it('supports frontier_only mode returning ranked candidates with zero clicks executed', async () => {
    const { mockSession, clickedHistory } = createNestedMockApp();

    const report = await exploreApp(mockSession as never, {
      mode: 'frontier_only',
      intent: '检查设置模块',
      llm: null,
    });

    expect(clickedHistory).toHaveLength(0);
    expect(report.stopReason).toBe('frontier_only');
    expect(report.frontier?.length).toBeGreaterThan(0);
    expect(report.discoveredViews).toHaveLength(1);
  });

  it('uses LLM drill decision when configured and falls back cleanly on LLM error', async () => {
    const { mockSession } = createNestedMockApp();
    const snap = (await mockSession.captureSnapshot()).raw;
    const info = extractLogicalPageInfo(snap);

    const mockLlmOk: LlmClient = {
      provider: 'openai',
      model: 'mock-drill-llm',
      async completeJson<T>() {
        return {
          shouldDrillDown: true,
          rationale: 'LLM prioritized Settings only',
          selectedRefs: ['@e2'],
          skipped: [{ ref: '@e3', reason: 'static about page' }],
        } as T;
      },
    };

    const llmRes = await analyzePageDrillDown({
      snapshot: snap,
      pageInfo: info,
      depth: 0,
      maxDepthBudget: 8,
      breadcrumb: [info.title],
      landingNavNorms: new Set(['home', 'settings', 'about']),
      visitedPageKeys: new Set([info.pageKey]),
      visitedNavNorms: new Set(['home']),
      allowDestructive: false,
      includeDialogs: true,
      maxPerGroup: 6,
      llm: mockLlmOk,
    });

    expect(llmRes.decision.source).toBe('llm');
    expect(llmRes.decision.selectedTargets.map((t) => t.ref)).toEqual(['@e2']);
    expect(llmRes.decision.skippedTargets.some((s) => s.ref === '@e3')).toBe(true);

    const mockLlmErr: LlmClient = {
      provider: 'openai',
      model: 'mock-drill-llm',
      async completeJson() {
        throw new Error('LLM timeout');
      },
    };
    const fallbackRes = await analyzePageDrillDown({
      snapshot: snap,
      pageInfo: info,
      depth: 0,
      maxDepthBudget: 8,
      breadcrumb: [info.title],
      landingNavNorms: new Set(['home', 'settings', 'about']),
      visitedPageKeys: new Set([info.pageKey]),
      visitedNavNorms: new Set(['home']),
      allowDestructive: false,
      includeDialogs: true,
      maxPerGroup: 6,
      llm: mockLlmErr,
    });
    expect(fallbackRes.decision.source).toBe('heuristic');
    expect(fallbackRes.decision.selectedTargets.length).toBeGreaterThan(0);
  });

  it('exposes depthMode, maxDepthBudget, intent, and mode on app_explore MCP tool (28 tools total)', async () => {
    const { server, session } = createPushmeMcpServer();
    const client = new Client({ name: 'drill-schema-client', version: '0.1.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    try {
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      const { tools } = await client.listTools();
      expect(tools).toHaveLength(28);

      const appExplore = tools.find((t) => t.name === 'app_explore');
      expect(appExplore).toBeDefined();
      const props = (appExplore?.inputSchema as { properties?: Record<string, unknown> })?.properties ?? {};
      expect(Object.keys(props)).toEqual(
        expect.arrayContaining(['depthMode', 'maxDepthBudget', 'intent', 'changedFiles', 'mode'])
      );
    } finally {
      await client.close().catch(() => {});
      await server.close().catch(() => {});
      await session.close(false).catch(() => {});
    }
  });

  it('dismisses Radix-style popup menus via outside click_point when Escape is ignored so remaining navs are still explored', async () => {
    let menuOpen = false;
    let currentNav = 'Alpha';
    const clicked: string[] = [];

    const buildSnap = (): RawUiSnapshot => {
      if (menuOpen) {
        // Radix sets aria-hidden="true" on background #root, leaving only 3 menuitem elements (activeTopLayer unset)
        const menuEls = [
          el('@e1', 'menuitem', 'Action A', 60),
          el('@e2', 'menuitem', 'Action B', 95),
          el('@e3', 'menuitem', 'Action C', 130),
        ];
        return {
          capturedAt: Date.now(),
          title: 'Radix App',
          url: 'http://127.0.0.1:3000/',
          route: '/',
          viewport: { width: 1000, height: 700 },
          tree: [
            {
              kind: 'landmark',
              role: 'menu',
              children: menuEls.map((m) => ({
                kind: 'interactive' as const,
                role: 'menuitem',
                ref: m.ref,
                name: m.name,
              })),
            },
          ],
          elements: menuEls,
          scrollables: [],
          layoutIssues: [],
          stats: { totalInteractive: 3, visibleInteractive: 3, totalNodes: 4 },
        };
      }

      const elements: SemanticElement[] = [
        el('@e1', 'button', 'Alpha', 40, currentNav === 'Alpha' ? { current: 'page' } : {}),
        el('@e2', 'button', 'Beta', 80, currentNav === 'Beta' ? { current: 'page' } : {}),
        el('@e3', 'button', 'Alpha Menu', 120, { hasPopup: 'menu' }),
      ];
      for (let i = 1; i <= 14; i++) {
        elements.push(el(`@e${10 + i}`, 'button', `Row ${i}`, 150 + i * 25));
      }

      return {
        capturedAt: Date.now(),
        title: 'Radix App',
        url: `http://127.0.0.1:3000/${currentNav.toLowerCase()}`,
        route: `/${currentNav.toLowerCase()}`,
        viewport: { width: 1000, height: 700 },
        tree: [
          {
            kind: 'landmark',
            role: 'navigation',
            children: [
              { kind: 'interactive', role: 'button', ref: '@e1', name: 'Alpha', ...(currentNav === 'Alpha' ? { flags: ['current=page'] } : {}) },
              { kind: 'interactive', role: 'button', ref: '@e2', name: 'Beta', ...(currentNav === 'Beta' ? { flags: ['current=page'] } : {}) },
            ],
          },
          {
            kind: 'landmark',
            role: 'main',
            children: [
              { kind: 'heading', role: 'heading', level: 1, text: currentNav },
              { kind: 'interactive', role: 'button', ref: '@e3', name: 'Alpha Menu', flags: ['haspopup=menu'] },
            ],
          },
        ],
        elements,
        scrollables: [],
        layoutIssues: [],
        stats: { totalInteractive: elements.length, visibleInteractive: elements.length, totalNodes: 20 },
      };
    };

    const mockSession = {
      loadedAppMap: null,
      setRecording: () => {},
      emitLiveCursor: () => {},
      getDiagnostics: async () => ({ ipcTraces: [], consoleLogs: [], layoutIssues: [] }),
      captureSnapshot: async () => {
        const raw = buildSnap();
        return { raw, formatted: formatSemanticSnapshot(raw) };
      },
      act: async (req: { action: string; locator?: { name?: string }; key?: string; x?: number; y?: number }) => {
        if (req.locator?.name) clicked.push(req.locator.name);
        let addedElements: string[] = [];
        if (req.locator?.name === 'Alpha Menu') {
          menuOpen = true;
          addedElements = ['@e1 menuitem "Action A"'];
        } else if (req.action === 'click_point' && req.x === 4 && req.y === 4) {
          menuOpen = false;
        } else if (req.locator?.name === 'Beta') {
          currentNav = 'Beta';
        } else if (req.locator?.name === 'Alpha') {
          currentNav = 'Alpha';
        }
        const raw = buildSnap();
        return {
          ok: true,
          snapshot: raw,
          newIpc: [],
          newErrors: [],
          diff: { addedElements, removedElements: [], changedElements: [], newAlerts: [], newDialogs: [], closedDialogs: [], hasChanges: true },
        };
      },
    };

    const report = await exploreApp(mockSession as never, {
      depthMode: 'auto',
      maxViews: 15,
      settleMs: 10,
      llm: null,
    });

    expect(clicked).toContain('Alpha Menu');
    expect(clicked).toContain('Beta');
    expect(report.discoveredViews.some((v) => v.name === 'Beta')).toBe(true);
  });
});
