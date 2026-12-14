import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';
import {
  analyzeTestIntent,
  classifyIntentMode,
  evaluateEarlyStop,
  expandKeywordsWithAppMap,
  extractExcludePatterns,
  extractIntentKeywords,
  formatIntentPlanMarkdown,
  scoreElementAgainstIntent,
} from '../src/ai/intent-analyzer.js';
import type { LlmClient } from '../src/ai/llm-client.js';
import type { SurfaceDriver } from '../src/drivers/types.js';
import { createPushmeMcpServer } from '../src/mcp/server.js';
import { SessionManager } from '../src/session/session-manager.js';
import type { AppMap, RawUiSnapshot, SemanticElement } from '../src/types.js';

function makeElement(
  ref: string,
  role: string,
  name: string,
  extra: Partial<SemanticElement> = {}
): SemanticElement {
  return {
    ref,
    role,
    tag: role === 'textbox' ? 'input' : 'button',
    name,
    states: { inViewport: true, ...(extra.states ?? {}) },
    bbox: { x: 10, y: 10, width: 120, height: 32 },
    locator: { role, name },
    ...extra,
  };
}

function makeSnapshot(elements: SemanticElement[]): RawUiSnapshot {
  return {
    capturedAt: Date.now(),
    title: 'Test App',
    url: 'http://127.0.0.1:3000/',
    route: '/home',
    viewport: { width: 1280, height: 800 },
    tree: [
      {
        kind: 'landmark',
        role: 'main',
        children: elements.map((e) => ({
          kind: 'interactive' as const,
          role: e.role,
          ref: e.ref,
          name: e.name,
        })),
      },
    ],
    elements,
    scrollables: [],
    layoutIssues: [],
    stats: {
      totalInteractive: elements.length,
      visibleInteractive: elements.length,
      totalNodes: elements.length + 1,
    },
  };
}

const SAMPLE_APP_MAP: AppMap = {
  projectRoot: '/tmp/sample-app',
  scannedAt: '2026-12-12T00:00:00Z',
  projectType: 'web',
  windows: [{ label: 'main', title: 'Sample App' }],
  commands: [],
  routes: [
    { path: '/settings/proxy', file: 'src/pages/ProxySettings.tsx', component: 'ProxySettings' },
    { path: '/sessions', file: 'src/pages/SessionsPage.tsx', component: 'SessionsPage' },
  ],
  pagesAndComponents: [
    {
      file: 'src/pages/ProxySettings.tsx',
      testIds: ['proxy-port-input', 'save-proxy-btn'],
      invokedCommands: ['save_proxy_config'],
    },
  ],
  invokeEdges: [],
  testIds: [{ id: 'proxy-port-input', file: 'src/pages/ProxySettings.tsx' }],
  i18nLocales: ['en', 'zh'],
  i18nEntries: [],
  i18nAliases: {
    settings: ['Settings', '设置'],
    设置: ['Settings', '设置'],
    proxy: ['Proxy', '代理'],
    代理: ['Proxy', '代理'],
  },
  navigationGraph: [
    {
      id: 'nav-proxy',
      label: 'Proxy Settings',
      kind: 'route',
      file: 'src/pages/ProxySettings.tsx',
      invokedCommands: ['save_proxy_config'],
      triggers: [],
    },
  ],
};

describe('intent-analyzer (Phase 1)', () => {
  it('classifies all 5 test intent modes accurately across Chinese and English inputs', () => {
    expect(classifyIntentMode('全面回归测试所有页面和所有模块')).toBe('full_smoke');
    expect(classifyIntentMode('Run a full smoke test across every page')).toBe('full_smoke');

    expect(classifyIntentMode('验证登录流程', ['src/pages/LoginPage.tsx'])).toBe('change_impact');
    expect(classifyIntentMode('回归一下刚刚改动的代理逻辑')).toBe('change_impact');

    expect(classifyIntentMode('检查设置页面的排版布局和 WCAG 对比度')).toBe('ux_audit');
    expect(classifyIntentMode('Audit contrast and layout alignment on dashboard')).toBe('ux_audit');

    expect(classifyIntentMode('点击设置按钮并切换成深色主题')).toBe('targeted_action');
    expect(classifyIntentMode('Click "Save" button')).toBe('targeted_action');

    expect(classifyIntentMode('验证代理配置保存功能是否正常')).toBe('feature_verify');
    expect(classifyIntentMode('Verify proxy configuration workflow works')).toBe('feature_verify');
  });

  it('extracts keywords, excludes, and expands aliases + changedFiles against AppMap', () => {
    const keywords = extractIntentKeywords('测试「代理」设置页面，跳过 关于 和 帮助');
    expect(keywords).toContain('代理');
    expect(keywords).toContain('设置');

    const excludes = extractExcludePatterns('测试代理设置，跳过 关于 和 帮助，不要 删除');
    expect(excludes).toEqual(expect.arrayContaining(['关于', '帮助', '删除']));

    const expanded = expandKeywordsWithAppMap(
      ['代理'],
      ['src/pages/ProxySettings.tsx'],
      SAMPLE_APP_MAP
    );
    expect(expanded.expandedKeywords.map((k) => k.toLowerCase())).toEqual(
      expect.arrayContaining(['代理', 'proxy', '设置', 'proxysettings', 'proxy-port-input', 'save-proxy-btn'])
    );
    expect(expanded.targetModules).toEqual(
      expect.arrayContaining(['ProxySettings', 'Proxy Settings'])
    );
  });

  it('scores relevant targets high and skips disabled, excluded, destructive, and unrelated controls', async () => {
    const plan = await analyzeTestIntent({
      intent: '测试代理设置功能，跳过 关于',
      appMap: SAMPLE_APP_MAP,
      llm: null,
      snapshot: makeSnapshot([
        makeElement('@e1', 'button', '代理'),
        makeElement('@e2', 'button', 'Settings'),
        makeElement('@e3', 'button', '关于'),
        makeElement('@e4', 'button', '删除配置'),
        makeElement('@e5', 'button', '禁用按钮', { states: { inViewport: true, disabled: true } }),
        makeElement('@e6', 'button', '新闻动态'),
      ]),
    });

    expect(plan.currentPageAssessment?.matchedTargets.map((m) => m.ref)).toEqual(
      expect.arrayContaining(['@e1', '@e2'])
    );
    expect(plan.currentPageAssessment?.shouldExplore).toBe(false);

    const skippedMap = new Map(
      (plan.currentPageAssessment?.skippedElements ?? []).map((s) => [s.ref, s])
    );
    expect(skippedMap.get('@e3')?.reason).toBe('excluded by intent');
    expect(skippedMap.get('@e4')?.reason).toBe('destructive action blocked');
    expect(skippedMap.get('@e5')?.reason).toBe('element is disabled');
    expect(skippedMap.get('@e6')?.reason).toBe('unrelated to current intent');

    // Short ASCII label "Pi" must NOT false-positive match expanded keyword "api" (from "网络")
    const networkPlan = await analyzeTestIntent({
      intent: '验证网络配置',
      llm: null,
    });
    const piScore = scoreElementAgainstIntent(makeElement('@e9', 'button', 'Pi'), networkPlan.profile);
    expect(piScore.decision).toBe('skip');
    expect(piScore.score).toBe(0);

    // Full smoke mode includes safe unrelated buttons as explore candidates
    const smokePlan = await analyzeTestIntent({
      intent: '全面烟雾测试所有页面',
      llm: null,
    });
    const newsScore = scoreElementAgainstIntent(
      makeElement('@e6', 'button', '新闻动态'),
      smokePlan.profile
    );
    expect(newsScore.decision).toBe('explore');
  });

  it('evaluates early-stop rules properly for focused vs full_smoke intents', async () => {
    const targeted = await analyzeTestIntent({ intent: '点击 Save', llm: null });
    expect(
      evaluateEarlyStop(targeted.profile, {
        visitedTitles: ['Home'],
        matchedTargetsHit: ['Save'],
        totalSteps: 1,
        errorsFound: 0,
      }).shouldStop
    ).toBe(true);

    const changeImpact = await analyzeTestIntent({
      intent: '回归改动',
      changedFiles: ['src/pages/ProxySettings.tsx'],
      appMap: SAMPLE_APP_MAP,
      llm: null,
    });
    expect(
      evaluateEarlyStop(changeImpact.profile, {
        visitedTitles: ['ProxySettings > General'],
        matchedTargetsHit: [],
        totalSteps: 1,
        errorsFound: 0,
      }).shouldStop
    ).toBe(false);
    expect(
      evaluateEarlyStop(changeImpact.profile, {
        visitedTitles: ['ProxySettings', 'Proxy Settings'],
        matchedTargetsHit: ['Proxy'],
        totalSteps: 2,
        errorsFound: 0,
      }).shouldStop
    ).toBe(true);

    const fullSmoke = await analyzeTestIntent({ intent: '全面烟雾测试所有页面', llm: null });
    expect(
      evaluateEarlyStop(fullSmoke.profile, {
        visitedTitles: ['Home', 'Settings'],
        matchedTargetsHit: ['Settings'],
        totalSteps: 10,
        errorsFound: 0,
      }).shouldStop
    ).toBe(false);
  });

  it('supports LLM refinement and gracefully falls back to heuristic when LLM fails', async () => {
    const mockLlmOk: LlmClient = {
      provider: 'openai',
      model: 'mock-model',
      async completeJson<T>() {
        return {
          mode: 'feature_verify',
          summary: 'Refined proxy test',
          targetKeywords: ['Proxy', 'Save'],
          targetModules: ['ProxySettings'],
          excludePatterns: ['Help'],
          exploreNeeded: true,
          auditUx: false,
          maxViewsBudget: 5,
          stopConditions: ['Stop after ProxySettings saves successfully'],
        } as T;
      },
    };

    const refinedPlan = await analyzeTestIntent({
      intent: 'test proxy',
      appMap: SAMPLE_APP_MAP,
      llm: mockLlmOk,
    });
    expect(refinedPlan.profile.source).toBe('llm');
    expect(refinedPlan.profile.summary).toBe('Refined proxy test');
    expect(refinedPlan.profile.drillPolicy.maxViewsBudget).toBe(5);
    expect(refinedPlan.profile.excludePatterns).toContain('Help');

    const mockLlmFail: LlmClient = {
      provider: 'openai',
      model: 'mock-model',
      async completeJson() {
        throw new Error('simulated network failure');
      },
    };
    const fallbackPlan = await analyzeTestIntent({
      intent: '验证代理设置功能',
      appMap: SAMPLE_APP_MAP,
      llm: mockLlmFail,
    });
    expect(fallbackPlan.profile.source).toBe('heuristic');
    expect(fallbackPlan.profile.mode).toBe('feature_verify');
    expect(formatIntentPlanMarkdown(fallbackPlan)).toContain('## Intent Plan');
  });

  it('stores activeIntent in SessionManager and emits redundant no-op warning on consecutive unchanged actions', async () => {
    const snap = makeSnapshot([makeElement('@e1', 'button', 'Ping')]);
    const mockDriver: SurfaceDriver = {
      driverKind: 'web',
      connected: true,
      capabilities: {
        cssInspect: true,
        wcagContrast: true,
        networkMock: true,
        viewportEmulation: true,
        screenshot: true,
        focusFreeActions: true,
      },
      activeSurface: { id: 'main', kind: 'web', title: 'Test App', url: 'http://127.0.0.1:3000/' },
      async snapshot() {
        return snap;
      },
      async act() {
        return { ok: true, target: 'button "Ping"', newIpc: [], snapshot: snap };
      },
      async queryElements() {
        return { total: 1, matches: snap.elements };
      },
      async inspectElement() {
        return { found: false };
      },
      async auditUx() {
        throw new Error('not used');
      },
      async screenshot() {
        throw new Error('not used');
      },
      async listSurfaces() {
        return [];
      },
      async switchSurface() {
        throw new Error('not used');
      },
      async close() {},
    };

    const session = new SessionManager();
    (session as unknown as { webDriver: SurfaceDriver }).webDriver = mockDriver;

    const plan = await analyzeTestIntent({ intent: '点击 Ping 按钮', llm: null });
    session.setActiveIntent(plan.profile);
    expect(session.status.activeIntent?.mode).toBe('targeted_action');
    expect(session.getActiveIntent()?.targetKeywords).toContain('Ping');

    const first = await session.act({ action: 'click', ref: '@e1' });
    expect(first.ok).toBe(true);
    expect(first.warning).toBeUndefined();

    const second = await session.act({ action: 'click', ref: '@e1' });
    expect(second.ok).toBe(true);
    expect(second.warning).toContain('Redundant no-op detected');

    await session.close(false);
    expect(session.status.activeIntent).toBeUndefined();
  });

  it('exposes intent_plan MCP tool and activates session intent', async () => {
    const { server, session } = createPushmeMcpServer();
    const client = new Client({ name: 'intent-test-client', version: '0.1.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    try {
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      const res = await client.callTool({
        name: 'intent_plan',
        arguments: {
          intent: '测试代理配置功能，跳过 关于',
          changedFiles: ['src/pages/ProxySettings.tsx'],
          includeCurrentSnapshot: false,
          activate: true,
        },
      });
      const text = (res.content as Array<{ type: string; text?: string }>)
        .map((c) => c.text ?? '')
        .join('\n');
      expect(res.isError).toBeFalsy();
      expect(text).toContain('Intent Plan (change_impact');
      expect(text).toContain('Skip / Early-Stop Rules');
      expect(session.getActiveIntent()?.mode).toBe('change_impact');
    } finally {
      await client.close().catch(() => {});
      await server.close().catch(() => {});
      await session.close(false).catch(() => {});
    }
  });
});
