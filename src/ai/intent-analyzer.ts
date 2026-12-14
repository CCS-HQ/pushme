import path from 'node:path';
import { formatAppMapMarkdown } from '../analyzer/index.js';
import { extractLogicalPageInfo } from '../live/page-tracker.js';
import type {
  AppMap,
  ElementRelevanceScore,
  IntentDrillPolicy,
  IntentPlanResult,
  IntentProfile,
  IntentVerificationNeed,
  RawUiSnapshot,
  SemanticElement,
  TestIntentMode,
} from '../types.js';
import { createAutoLlmClient, type LlmClient } from './llm-client.js';

const FULL_SMOKE_RE =
  /全面|全量|整站|全应用|所有页面|全流程|烟雾|smoke\s*test|full\s*(test|audit|explore|crawl|regression)|every\s*page|all\s*modules/i;

const CHANGE_IMPACT_RE =
  /刚刚?改|本次修改|这次改动|git\s*diff|changed\s*files?|pr\s*改动|回归.*改/i;

const UX_AUDIT_RE =
  /ux|ui\/ux|排版|对比度|wcag|遮挡|截断|样式|布局|响应|contrast|alignment|overflow|layout\s*audit|visual\s*check/i;

const UX_MODE_WITH_CHECK_RE =
  /ux|ui\/ux|排版|对比度|wcag|遮挡|截断|样式|布局|响应|contrast|alignment|overflow|layout\s*audit|visual\s*check|((?:检查|审计|体检|排查|测试|verify|check|audit|test).*(?:深色|暗色模式|dark\s*mode))|(?:(?:深色|暗色模式|dark\s*mode).*(?:检查|审计|体检|排版|对比度|布局|audit|check))/i;

const FEATURE_WORKFLOW_RE =
  /流程|往返|round-?trip|submit|提交|表单|form|测试.*功能|验证.*功能|回归|feature|workflow|e2e|端到端/i;

const TARGETED_ACTION_RE =
  /点击|点一下|打开|输入|填写|填入|键入|切换|修改|保存|导出|导入|创建|新建|设置成|改为|选择|勾选|取消勾选|click|fill|type|open|toggle|set|change|submit|navigate|go\s+to|select|check|uncheck|press/i;

const BROAD_VERIFY_RE =
  /测试|验证|检查|探索|遍历|审计|audit|explore|crawl|regression|smoke|verify\s+all/i;

const DESTRUCTIVE_INTENT_RE =
  /允许删除|测试删除|删除|清除|重置|卸载|销毁|清空|allow\s+destructive|delete|remove|reset|uninstall|destroy|wipe/i;

const ELEMENT_DESTRUCTIVE_RE =
  /删除|清除|重置|卸载|退出|关闭窗口|注销|销毁|清空|格式化|delete|remove|reset|uninstall|quit|exit|logout|sign out|close window|destroy|wipe/i;

const EN_STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'in', 'on', 'at', 'to', 'for', 'of', 'with',
  'from', 'by', 'into', 'onto', 'about', 'as', 'is', 'are', 'was', 'be', 'been',
  'test', 'testing', 'verify', 'verifying', 'check', 'checking', 'page', 'pages',
  'view', 'views', 'app', 'application', 'only', 'just', 'that', 'this', 'these',
  'those', 'please', 'help', 'me', 'run', 'execute', 'make', 'sure', 'whether',
  'work', 'works', 'working', 'correctly', 'properly', 'no', 'not', 'dont', "don't",
  'extra', 'redundant', 'unnecessary', 'action', 'actions', 'step', 'steps', 'ui',
]);

const ZH_FILLER_RE =
  /^(请|帮我|麻烦|只|仅|测试|验证|检查|一下|功能|页面|界面|模块|不要|多余|操作|使用|进行|需要|然后|是否|正常|可以|能否|确认|看看|跑一下|测一下)+|(一下|功能|页面|界面|模块|是否正常|正常吗|吗|呢|吧)+$/g;

const BILINGUAL_SYNONYMS: string[][] = [
  ['settings', 'setting', 'preferences', 'config', 'configuration', '设置', '配置', '偏好'],
  ['proxy', '代理', '代理设置'],
  ['theme', 'appearance', 'dark', 'light', '主题', '外观', '深色', '暗色', '浅色'],
  ['language', 'locale', 'i18n', '语言'],
  ['login', 'signin', 'sign in', 'log in', '登录', '登入'],
  ['save', 'apply', 'confirm', 'submit', '保存', '应用', '确认', '提交'],
  ['add', 'new', 'create', '新建', '添加', '创建', '新增'],
  ['edit', 'modify', 'update', '编辑', '修改', '更新'],
  ['export', '导出'],
  ['import', '导入'],
  ['plugin', 'plugins', 'extension', 'extensions', '插件', '扩展'],
  ['session', 'sessions', '会话'],
  ['history', '历史', '历史记录'],
  ['about', '关于'],
  ['home', 'dashboard', 'overview', '首页', '主页', '概览'],
  ['search', 'find', 'filter', '搜索', '查找', '筛选'],
  ['auth', 'account', 'profile', 'user', '账号', '账户', '认证', '用户'],
  ['network', 'http', 'api', '网络'],
  ['modal', 'dialog', 'drawer', 'popup', '弹窗', '对话框', '抽屉'],
  ['mcp', 'mcp server', 'mcp服务'],
  ['skill', 'skills', '技能'],
  ['provider', 'providers', '供应商', '服务商'],
  ['prompt', 'prompts', '提示词'],
];

const SYNONYM_LOOKUP = new Map<string, string[]>();
for (const group of BILINGUAL_SYNONYMS) {
  const normalized = group.map((g) => g.toLowerCase());
  for (const term of normalized) {
    const existing = SYNONYM_LOOKUP.get(term) ?? [];
    for (const peer of normalized) {
      if (peer !== term && !existing.includes(peer)) {
        existing.push(peer);
      }
    }
    SYNONYM_LOOKUP.set(term, existing);
  }
}

export function classifyIntentMode(intent: string, changedFiles?: string[]): TestIntentMode {
  const trimmed = intent.trim();
  if (FULL_SMOKE_RE.test(trimmed)) {
    return 'full_smoke';
  }
  if ((changedFiles && changedFiles.length > 0) || CHANGE_IMPACT_RE.test(trimmed)) {
    return 'change_impact';
  }
  if (UX_MODE_WITH_CHECK_RE.test(trimmed) && !FEATURE_WORKFLOW_RE.test(trimmed)) {
    return 'ux_audit';
  }
  if (
    TARGETED_ACTION_RE.test(trimmed) &&
    !BROAD_VERIFY_RE.test(trimmed) &&
    !FEATURE_WORKFLOW_RE.test(trimmed)
  ) {
    return 'targeted_action';
  }
  if (
    TARGETED_ACTION_RE.test(trimmed) &&
    trimmed.length <= 48 &&
    !/测试|验证|检查|test|verify|check/i.test(trimmed)
  ) {
    return 'targeted_action';
  }
  return 'feature_verify';
}

export function extractExcludePatterns(intent: string): string[] {
  const patterns: string[] = [];
  const seen = new Set<string>();
  const addPattern = (raw: string) => {
    const cleaned = raw
      .trim()
      .replace(/^["'「『`]+|["'」』`]+$/g, '')
      .replace(/(?:等|页面|模块|按钮|操作|多余操作).*$/, '')
      .trim();
    if (!cleaned || cleaned.length < 2) return;
    if (/^(多余|额外|无关|其他|unnecessary|extra|redundant)/i.test(cleaned)) return;
    const key = cleaned.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      patterns.push(cleaned);
    }
  };

  const re =
    /(?:不要(?:点|去|测|点击|打开|执行)?|别(?:点|去|测|点击)|跳过|排除|不测|skip|without|except|avoid)\s+([^,，。.;；\n]+)/gi;
  for (const m of intent.matchAll(re)) {
    const seg = m[1];
    for (const part of seg.split(/[、/]|和|与|or|and/i)) {
      addPattern(part);
    }
  }
  return patterns;
}

export function extractIntentKeywords(intent: string): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  const add = (tok: string) => {
    const clean = tok.trim();
    if (!clean) return;
    const lower = clean.toLowerCase();
    if (seen.has(lower)) return;
    seen.add(lower);
    result.push(clean);
  };

  // 1. Quoted phrases have highest precision
  for (const m of intent.matchAll(/["'「『`]([^"'」』`]+)["'」』`]/g)) {
    add(m[1]);
  }

  // Remove excluded clauses before mining positive keywords
  const positiveText = intent.replace(
    /(?:不要(?:点|去|测|点击|打开|执行)?|别(?:点|去|测|点击)|跳过|排除|不测|skip|without|except|avoid)\s+[^,，。.;；\n]+/gi,
    ' '
  );

  // 2. English / alphanumeric tokens
  for (const m of positiveText.matchAll(/[A-Za-z][A-Za-z0-9_-]{1,}/g)) {
    const word = m[0];
    const lower = word.toLowerCase();
    if (EN_STOPWORDS.has(lower)) continue;
    add(word);
  }

  // 3. Chinese segments
  const zhChunks = positiveText.split(
    /[\s,，。.;；:：!！?？()（）\[\]{}"'「」『』`/\\|]+|(?:的|里|中|下|上|并|和|与|或|到|成|为|把|将|对|在|从|然后|并且)/
  );
  for (const chunk of zhChunks) {
    if (!/[\u4e00-\u9fff]/.test(chunk)) continue;
    let cleaned = chunk.replace(ZH_FILLER_RE, '').trim();
    cleaned = cleaned.replace(
      /^(?:点击|点一下|打开|进入|去|切换|修改|设置为|设置成|填写|输入|选择|启用|关闭|开启)/,
      ''
    );
    cleaned = cleaned.replace(/(?:按钮|开关|输入框|菜单|标签|弹窗|对话框)$/, '').trim();
    if (cleaned.length >= 2) {
      add(cleaned);
      // Also extract known 2-char bilingual terms contained inside a compound Chinese phrase
      for (const term of SYNONYM_LOOKUP.keys()) {
        if (/[\u4e00-\u9fff]/.test(term) && term.length >= 2 && cleaned.includes(term) && cleaned !== term) {
          add(term);
        }
      }
    }
  }

  return result;
}

function tokenizeFilePath(filePath: string): string[] {
  const norm = filePath.replace(/\\/g, '/');
  const parsed = path.posix.parse(norm);
  const dirs = parsed.dir
    .split('/')
    .filter((d) => d && !['src', 'pages', 'components', 'views', 'app', 'routes', 'lib', 'utils'].includes(d.toLowerCase()));
  const rawNames = [...dirs, parsed.name].filter(
    (s) => s && !['index', 'page', 'layout', 'mod', 'main'].includes(s.toLowerCase())
  );

  const tokens: string[] = [];
  const seen = new Set<string>();
  const add = (t: string) => {
    const clean = t.trim().toLowerCase();
    if (clean.length < 2 || seen.has(clean)) return;
    seen.add(clean);
    tokens.push(clean);
  };

  for (const raw of rawNames) {
    add(raw);
    const splitCamel = raw.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[-_.]+/g, ' ');
    for (const part of splitCamel.split(/\s+/)) {
      if (!['tsx', 'ts', 'jsx', 'js', 'vue', 'svelte', 'rs', 'component', 'panel', 'modal', 'dialog'].includes(part.toLowerCase())) {
        add(part);
      }
    }
  }
  return tokens;
}

export function expandKeywordsWithAppMap(
  keywords: string[],
  changedFiles: string[] = [],
  appMap?: AppMap | null
): { expandedKeywords: string[]; targetModules: string[] } {
  const expanded: string[] = [];
  const expandedSeen = new Set<string>();
  const modules: string[] = [];
  const moduleSeen = new Set<string>();

  const addExpanded = (phrase: string) => {
    const trimmed = phrase.trim();
    if (!trimmed) return;
    const lower = trimmed.toLowerCase();
    if (expandedSeen.has(lower)) return;
    expandedSeen.add(lower);
    expanded.push(trimmed);
  };

  const addModule = (mod: string) => {
    const trimmed = mod.trim();
    if (!trimmed) return;
    const lower = trimmed.toLowerCase();
    if (moduleSeen.has(lower)) return;
    moduleSeen.add(lower);
    modules.push(trimmed);
  };

  const seedKeywords = [...keywords];
  for (const file of changedFiles) {
    for (const tok of tokenizeFilePath(file)) {
      seedKeywords.push(tok);
    }
  }

  for (const kw of seedKeywords) {
    addExpanded(kw);
    const lower = kw.toLowerCase();

    const syns = SYNONYM_LOOKUP.get(lower);
    if (syns) {
      for (const s of syns) addExpanded(s);
    }

    if (appMap?.i18nAliases) {
      const direct = appMap.i18nAliases[lower];
      if (direct) {
        for (const a of direct) addExpanded(a);
      }
      for (const [key, aliases] of Object.entries(appMap.i18nAliases)) {
        if (key === lower || aliases.some((a) => a.toLowerCase() === lower)) {
          addExpanded(key);
          for (const a of aliases) addExpanded(a);
        }
      }
    }
  }

  if (appMap) {
    const normChanged = changedFiles.map((f) => f.replace(/\\/g, '/').toLowerCase());
    const matchStrings = expanded.map((e) => e.toLowerCase());

    for (const route of appMap.routes) {
      const rFile = route.file.replace(/\\/g, '/').toLowerCase();
      const rPath = route.path.toLowerCase();
      const rComp = (route.component ?? '').toLowerCase();
      const hitByFile = normChanged.some((cf) => rFile.endsWith(cf) || cf.endsWith(rFile) || rFile.includes(cf));
      const hitByKw = matchStrings.some(
        (kw) => rPath.includes(kw) || rComp.includes(kw) || rFile.includes(kw)
      );
      if (hitByFile || hitByKw) {
        addModule(route.component || route.path);
        addExpanded(route.path);
        if (route.component) addExpanded(route.component);
      }
    }

    for (const nav of appMap.navigationGraph) {
      const nFile = nav.file.replace(/\\/g, '/').toLowerCase();
      const nLabel = (nav.label ?? nav.id).toLowerCase();
      const hitByFile = normChanged.some((cf) => nFile.endsWith(cf) || cf.endsWith(nFile) || nFile.includes(cf));
      const hitByKw = matchStrings.some((kw) => nLabel.includes(kw) || nFile.includes(kw));
      if (hitByFile || hitByKw) {
        addModule(nav.label || nav.id);
        if (nav.label) addExpanded(nav.label);
      }
    }

    for (const comp of appMap.pagesAndComponents) {
      const cFile = comp.file.replace(/\\/g, '/').toLowerCase();
      const hitByFile = normChanged.some((cf) => cFile.endsWith(cf) || cf.endsWith(cFile) || cFile.includes(cf));
      if (hitByFile) {
        const base = path.posix.parse(cFile).name;
        addModule(base);
        addExpanded(base);
        for (const tid of comp.testIds) addExpanded(tid);
      }
    }
  }

  return { expandedKeywords: expanded, targetModules: modules };
}

export function buildDefaultDrillPolicy(mode: TestIntentMode, intent: string): IntentDrillPolicy {
  const allowDestructive = DESTRUCTIVE_INTENT_RE.test(intent);
  switch (mode) {
    case 'targeted_action':
      return {
        depthMode: 'auto',
        maxDepthBudget: 4,
        maxViewsBudget: 4,
        relevanceThreshold: 0.55,
        includeDialogs: true,
        allowDestructive,
        auditUx: false,
        exploreNeeded: false,
      };
    case 'feature_verify':
      return {
        depthMode: 'auto',
        maxDepthBudget: 6,
        maxViewsBudget: 10,
        relevanceThreshold: 0.45,
        includeDialogs: true,
        allowDestructive,
        auditUx: false,
        exploreNeeded: true,
      };
    case 'change_impact':
      return {
        depthMode: 'auto',
        maxDepthBudget: 6,
        maxViewsBudget: 12,
        relevanceThreshold: 0.4,
        includeDialogs: true,
        allowDestructive,
        auditUx: true,
        exploreNeeded: true,
      };
    case 'ux_audit':
      return {
        depthMode: 'auto',
        maxDepthBudget: 4,
        maxViewsBudget: 8,
        relevanceThreshold: 0.4,
        includeDialogs: false,
        allowDestructive: false,
        auditUx: true,
        exploreNeeded: true,
      };
    case 'full_smoke':
      return {
        depthMode: 'auto',
        maxDepthBudget: 8,
        maxViewsBudget: 30,
        relevanceThreshold: 0.0,
        includeDialogs: true,
        allowDestructive,
        auditUx: true,
        exploreNeeded: true,
      };
  }
}

function buildRequiredVerifications(mode: TestIntentMode, intent: string): IntentVerificationNeed[] {
  const needs = new Set<IntentVerificationNeed>(['no_console_errors']);
  if (mode === 'targeted_action') {
    needs.add('state_change');
    if (/保存|提交|save|submit|create|update|请求|api|ipc/i.test(intent)) {
      needs.add('ipc_ok');
    }
  } else if (mode === 'feature_verify') {
    needs.add('state_change');
    needs.add('ipc_ok');
    if (/表单|保存|提交|创建|新增|编辑|form|save|submit|create|round-?trip/i.test(intent)) {
      needs.add('form_roundtrip');
    }
  } else if (mode === 'change_impact') {
    needs.add('state_change');
    needs.add('ipc_ok');
    needs.add('layout_check');
  } else if (mode === 'ux_audit') {
    needs.add('layout_check');
    needs.add('ux_audit');
  } else if (mode === 'full_smoke') {
    needs.add('state_change');
    needs.add('ipc_ok');
    needs.add('layout_check');
    needs.add('ux_audit');
  }
  return [...needs];
}

function buildStopConditions(
  mode: TestIntentMode,
  targetKeywords: string[],
  targetModules: string[]
): string[] {
  switch (mode) {
    case 'targeted_action':
      return [
        'Stop immediately once the requested UI action succeeds and state/IPC change is confirmed.',
        'Do not run app_explore or ui_ux_audit unless explicitly requested.',
      ];
    case 'feature_verify': {
      const focus = [...targetModules, ...targetKeywords].slice(0, 4).join(', ') || 'target feature';
      return [
        `Stop once target module(s) [${focus}] are verified and required assertions pass.`,
        'Skip unrelated sidebar sections and non-matching tabs.',
      ];
    }
    case 'change_impact':
      return [
        'Stop once all modules mapped from changedFiles are exercised with 0 console/IPC errors and 0 new layout regressions.',
        'Do not crawl unaffected modules.',
      ];
    case 'ux_audit':
      return [
        'Stop after running ui_ux_audit and layout checks on the target views.',
        'Avoid mutating forms or executing destructive workflows.',
      ];
    case 'full_smoke':
      return [
        'Stop when all non-noise navigation branches reach semantic saturation or maxViewsBudget is exhausted.',
      ];
  }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchesKeywordTerm(haystack: string, needle: string): boolean {
  if (!needle) return false;
  if (/^[a-z0-9_-]+$/i.test(needle) && needle.length <= 4) {
    return new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(needle)}(?:$|[^a-z0-9])`, 'i').test(haystack);
  }
  return haystack.includes(needle);
}

export function scoreElementAgainstIntent(
  el: Pick<SemanticElement, 'ref' | 'role' | 'name' | 'placeholder' | 'testId' | 'states'>,
  profile: IntentProfile
): ElementRelevanceScore {
  const label = (el.name || el.placeholder || el.testId || '').trim();
  const baseResult = (
    score: number,
    matchedKeywords: string[],
    decision: ElementRelevanceScore['decision'],
    reason: string
  ): ElementRelevanceScore => ({
    ref: el.ref,
    role: el.role,
    name: label,
    score: Number(score.toFixed(2)),
    matchedKeywords,
    decision,
    reason,
  });

  if (el.states.disabled) {
    return baseResult(0, [], 'skip', 'element is disabled');
  }

  const labelLower = label.toLowerCase();
  if (
    profile.excludePatterns.some((pat) => {
      const p = pat.toLowerCase();
      return labelLower.includes(p) || (el.testId?.toLowerCase().includes(p) ?? false);
    })
  ) {
    return baseResult(0, [], 'skip', 'excluded by intent');
  }

  if (!profile.drillPolicy.allowDestructive && label && ELEMENT_DESTRUCTIVE_RE.test(label)) {
    return baseResult(0, [], 'skip', 'destructive action blocked');
  }

  const baseKwSet = new Set(profile.targetKeywords.map((k) => k.toLowerCase()));
  const moduleSet = new Set(profile.targetModules.map((m) => m.toLowerCase()));
  const searchPool = [el.name, el.placeholder, el.testId]
    .filter((s): s is string => Boolean(s && s.trim().length > 0))
    .map((s) => s.trim().toLowerCase());

  let bestScore = 0;
  const matched: string[] = [];

  for (const kw of profile.expandedKeywords) {
    const kwLower = kw.toLowerCase();
    if (!kwLower) continue;
    const isDirect = baseKwSet.has(kwLower);
    const isModule = moduleSet.has(kwLower);

    for (const candidate of searchPool) {
      let s = 0;
      if (candidate === kwLower) {
        s = isDirect ? 1.0 : 0.9;
      } else if (matchesKeywordTerm(candidate, kwLower)) {
        s = isDirect ? 0.88 : isModule ? 0.82 : 0.74;
      } else if (candidate.length >= 2 && matchesKeywordTerm(kwLower, candidate)) {
        s = isDirect ? 0.78 : 0.66;
      }
      if (s > 0) {
        bestScore = Math.max(bestScore, s);
        if (!matched.includes(kw)) matched.push(kw);
      }
    }
  }

  if (profile.mode === 'full_smoke') {
    if (bestScore >= 0.75) {
      return baseResult(bestScore, matched, 'target', `matches priority keyword (${matched.join(', ')})`);
    }
    return baseResult(Math.max(bestScore, 0.5), matched, 'explore', 'full_smoke coverage candidate');
  }

  if (bestScore >= 0.75) {
    return baseResult(bestScore, matched, 'target', `matches intent keywords (${matched.join(', ')})`);
  }
  if (bestScore >= profile.drillPolicy.relevanceThreshold) {
    return baseResult(bestScore, matched, 'explore', `related to intent (${matched.join(', ')})`);
  }
  return baseResult(bestScore, matched, 'skip', 'unrelated to current intent');
}

export function evaluateEarlyStop(
  profile: IntentProfile,
  progress: {
    visitedTitles: string[];
    matchedTargetsHit: string[];
    totalSteps: number;
    errorsFound: number;
  }
): { shouldStop: boolean; reason?: string } {
  if (profile.mode === 'full_smoke') {
    return { shouldStop: false };
  }

  if (profile.mode === 'targeted_action') {
    if (progress.matchedTargetsHit.length >= 1) {
      return {
        shouldStop: true,
        reason: `Targeted action hit (${progress.matchedTargetsHit[0]}); stopping without extra exploration.`,
      };
    }
    return { shouldStop: false };
  }

  const visitedLower = progress.visitedTitles.map((t) => t.toLowerCase());
  const coveredModules = profile.targetModules.filter((m) =>
    visitedLower.some((v) => v.includes(m.toLowerCase()))
  );

  if (profile.targetModules.length > 0 && coveredModules.length >= profile.targetModules.length) {
    return {
      shouldStop: true,
      reason: `All target modules covered (${coveredModules.join(', ')}).`,
    };
  }

  const targetGoalCount = Math.max(1, Math.min(profile.targetKeywords.length, 3));
  if (progress.matchedTargetsHit.length >= targetGoalCount && progress.totalSteps >= 1) {
    return {
      shouldStop: true,
      reason: `Intent targets verified (${progress.matchedTargetsHit.slice(0, 3).join(', ')}).`,
    };
  }

  return { shouldStop: false };
}

function buildHeuristicProfile(
  intent: string,
  changedFiles: string[] = [],
  appMap?: AppMap | null
): IntentProfile {
  const mode = classifyIntentMode(intent, changedFiles);
  const targetKeywords = extractIntentKeywords(intent);
  const excludePatterns = extractExcludePatterns(intent);
  const { expandedKeywords, targetModules } = expandKeywordsWithAppMap(
    targetKeywords,
    changedFiles,
    appMap
  );
  const drillPolicy = buildDefaultDrillPolicy(mode, intent);
  const requiredVerifications = buildRequiredVerifications(mode, intent);
  const stopConditions = buildStopConditions(mode, targetKeywords, targetModules);

  const summaryParts = [
    `mode=${mode}`,
    targetKeywords.length > 0 ? `targets=[${targetKeywords.slice(0, 5).join(', ')}]` : null,
    targetModules.length > 0 ? `modules=[${targetModules.slice(0, 4).join(', ')}]` : null,
    excludePatterns.length > 0 ? `exclude=[${excludePatterns.join(', ')}]` : null,
  ].filter(Boolean);

  return {
    rawIntent: intent,
    mode,
    summary: summaryParts.join(' | '),
    targetKeywords,
    expandedKeywords,
    targetModules,
    changedFiles: [...changedFiles],
    excludePatterns,
    requiredVerifications,
    stopConditions,
    drillPolicy,
    source: 'heuristic',
    createdAt: Date.now(),
  };
}

function buildGuidance(profile: IntentProfile): {
  recommendedActions: string[];
  skipGuidance: string[];
} {
  const recommendedActions: string[] = [];
  const skipGuidance: string[] = [];

  switch (profile.mode) {
    case 'targeted_action':
      recommendedActions.push(
        'Use ui_act / ui_query directly on matched @eN targets (or drill 1 level only if target is inside a closed menu/tab).'
      );
      recommendedActions.push('Confirm expected state/IPC change in the action diff and finish.');
      skipGuidance.push('Skip app_explore — full-app crawling is unnecessary for single-task intents.');
      skipGuidance.push('Skip ui_ux_audit unless layout/contrast checks were requested.');
      break;
    case 'feature_verify':
      recommendedActions.push(
        profile.targetKeywords.length > 0
          ? `Focus on views/controls matching: ${profile.targetKeywords.join(', ')}.`
          : 'Focus on the requested feature entry and verify its state + IPC round-trip.'
      );
      if (profile.requiredVerifications.includes('form_roundtrip')) {
        recommendedActions.push('Perform a sandbox-safe form/toggle round-trip and assert UI + IPC result.');
      }
      skipGuidance.push('Skip unrelated navigation items whose relevance score is below threshold.');
      skipGuidance.push('Stop as soon as the target feature assertions pass.');
      break;
    case 'change_impact':
      recommendedActions.push(
        profile.targetModules.length > 0
          ? `Verify impacted module(s): ${profile.targetModules.join(', ')}.`
          : `Trace impacted UI from changed files (${profile.changedFiles.join(', ') || 'diff'}).`
      );
      recommendedActions.push('Check ui_diagnostics (0 new errors) and layout checks on touched views.');
      skipGuidance.push('Skip unchanged modules outside the changedFiles impact map.');
      break;
    case 'ux_audit':
      recommendedActions.push('Run ui_ux_audit (and ui_viewport if responsive/dark mode was mentioned) on target views.');
      skipGuidance.push('Skip form submissions, destructive actions, and unnecessary modal mutations.');
      break;
    case 'full_smoke':
      recommendedActions.push(
        `Run app_explore with dynamic depth (maxDepthBudget=${profile.drillPolicy.maxDepthBudget}, maxViewsBudget=${profile.drillPolicy.maxViewsBudget}).`
      );
      recommendedActions.push('Run ui_ux_audit on distinct core views and check ui_diagnostics at teardown.');
      break;
  }

  if (profile.excludePatterns.length > 0) {
    skipGuidance.push(`Explicitly exclude: ${profile.excludePatterns.join(', ')}.`);
  }

  return { recommendedActions, skipGuidance };
}

export async function analyzeTestIntent(input: {
  intent: string;
  changedFiles?: string[];
  appMap?: AppMap | null;
  snapshot?: RawUiSnapshot | null;
  llm?: LlmClient | null;
}): Promise<IntentPlanResult> {
  const changedFiles = input.changedFiles ?? [];
  let profile = buildHeuristicProfile(input.intent, changedFiles, input.appMap);

  const llm = input.llm !== undefined ? input.llm : createAutoLlmClient();
  if (llm) {
    try {
      const appCtx = input.appMap ? formatAppMapMarkdown(input.appMap).slice(0, 1800) : '(none)';
      const sys = [
        'You are a test intent planner for PushMe (a zero-screenshot semantic UI automation agent).',
        'Analyze the user test intent, optional changedFiles, and optional AppMap.',
        'Return compact JSON to refine the test scope and avoid redundant actions:',
        '{"mode"?: "targeted_action"|"feature_verify"|"change_impact"|"ux_audit"|"full_smoke",',
        '"summary"?: string,',
        '"targetKeywords"?: string[],',
        '"targetModules"?: string[],',
        '"excludePatterns"?: string[],',
        '"exploreNeeded"?: boolean,',
        '"auditUx"?: boolean,',
        '"maxViewsBudget"?: number,',
        '"stopConditions"?: string[]}',
      ].join(' ');
      const user = [
        `Intent: ${input.intent}`,
        changedFiles.length > 0 ? `Changed files: ${changedFiles.join(', ')}` : '',
        `Heuristic draft: ${JSON.stringify({
          mode: profile.mode,
          targetKeywords: profile.targetKeywords,
          targetModules: profile.targetModules,
          excludePatterns: profile.excludePatterns,
        })}`,
        `AppMap context:\n${appCtx}`,
      ]
        .filter(Boolean)
        .join('\n');

      const refined = await llm.completeJson<{
        mode?: TestIntentMode;
        summary?: string;
        targetKeywords?: string[];
        targetModules?: string[];
        excludePatterns?: string[];
        exploreNeeded?: boolean;
        auditUx?: boolean;
        maxViewsBudget?: number;
        stopConditions?: string[];
      }>(sys, user);

      const validModes = new Set<TestIntentMode>([
        'targeted_action',
        'feature_verify',
        'change_impact',
        'ux_audit',
        'full_smoke',
      ]);
      const nextMode = refined.mode && validModes.has(refined.mode) ? refined.mode : profile.mode;
      const nextKeywords =
        Array.isArray(refined.targetKeywords) && refined.targetKeywords.length > 0
          ? refined.targetKeywords.filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
          : profile.targetKeywords;
      const nextExclude =
        Array.isArray(refined.excludePatterns)
          ? [...new Set([...profile.excludePatterns, ...refined.excludePatterns.filter((x) => typeof x === 'string')])]
          : profile.excludePatterns;
      const expanded = expandKeywordsWithAppMap(nextKeywords, changedFiles, input.appMap);
      const mergedModules = [
        ...new Set([
          ...expanded.targetModules,
          ...(Array.isArray(refined.targetModules) ? refined.targetModules : []),
        ]),
      ];
      const basePolicy = buildDefaultDrillPolicy(nextMode, input.intent);

      profile = {
        ...profile,
        mode: nextMode,
        summary: refined.summary?.trim() || profile.summary,
        targetKeywords: nextKeywords,
        expandedKeywords: expanded.expandedKeywords,
        targetModules: mergedModules,
        excludePatterns: nextExclude,
        requiredVerifications: buildRequiredVerifications(nextMode, input.intent),
        stopConditions:
          Array.isArray(refined.stopConditions) && refined.stopConditions.length > 0
            ? refined.stopConditions
            : buildStopConditions(nextMode, nextKeywords, mergedModules),
        drillPolicy: {
          ...basePolicy,
          exploreNeeded: refined.exploreNeeded ?? basePolicy.exploreNeeded,
          auditUx: refined.auditUx ?? basePolicy.auditUx,
          maxViewsBudget:
            typeof refined.maxViewsBudget === 'number' && refined.maxViewsBudget >= 1
              ? Math.min(60, Math.round(refined.maxViewsBudget))
              : basePolicy.maxViewsBudget,
        },
        source: 'llm',
      };
    } catch {
      // Fallback cleanly to heuristic profile
    }
  }

  let currentPageAssessment: IntentPlanResult['currentPageAssessment'];
  if (input.snapshot) {
    const pageInfo = extractLogicalPageInfo(input.snapshot);
    const scored = input.snapshot.elements.map((el) => scoreElementAgainstIntent(el, profile));
    const matchedTargets = scored
      .filter((s) => s.decision === 'target' || s.decision === 'explore')
      .sort((a, b) => b.score - a.score)
      .slice(0, 15);
    const skippedElements = scored.filter((s) => s.decision === 'skip').slice(0, 20);

    const hasDirectTarget = matchedTargets.some((m) => m.decision === 'target');
    const shouldExplore =
      profile.mode === 'full_smoke'
        ? true
        : profile.mode === 'targeted_action'
        ? !hasDirectTarget && profile.drillPolicy.exploreNeeded
        : profile.drillPolicy.exploreNeeded && !hasDirectTarget;

    const rationale = hasDirectTarget
      ? `Found ${matchedTargets.filter((m) => m.decision === 'target').length} matching element(s) on current page; act directly without broad crawling.`
      : profile.mode === 'full_smoke'
      ? 'Full smoke intent requires multi-branch exploration.'
      : 'No direct target matched on the landing view; selectively follow navigation/tabs matching intent keywords.';

    currentPageAssessment = {
      pageTitle: pageInfo.title || input.snapshot.title || '(untitled)',
      route: input.snapshot.route || '/',
      matchedTargets,
      skippedElements,
      shouldExplore,
      rationale,
    };
  }

  const { recommendedActions, skipGuidance } = buildGuidance(profile);
  return {
    profile,
    recommendedActions,
    skipGuidance,
    ...(currentPageAssessment ? { currentPageAssessment } : {}),
  };
}

export function formatIntentPlanMarkdown(plan: IntentPlanResult): string {
  const { profile } = plan;
  const lines: string[] = [];
  lines.push(`## Intent Plan (${profile.mode} · ${profile.source})`);
  lines.push(`- **Intent**: ${profile.rawIntent}`);
  lines.push(
    `- **Target Keywords**: ${profile.targetKeywords.length > 0 ? profile.targetKeywords.join(', ') : '(general)'}`
  );
  if (profile.expandedKeywords.length > profile.targetKeywords.length) {
    lines.push(`- **Expanded Aliases**: ${profile.expandedKeywords.slice(0, 14).join(', ')}`);
  }
  if (profile.targetModules.length > 0) {
    lines.push(`- **Target Modules**: ${profile.targetModules.join(', ')}`);
  }
  if (profile.excludePatterns.length > 0) {
    lines.push(`- **Excluded**: ${profile.excludePatterns.join(', ')}`);
  }
  lines.push(`- **Required Verifications**: ${profile.requiredVerifications.join(', ')}`);
  lines.push(
    `- **Drill Policy**: depthMode=${profile.drillPolicy.depthMode}, maxDepthBudget=${profile.drillPolicy.maxDepthBudget}, maxViewsBudget=${profile.drillPolicy.maxViewsBudget}, exploreNeeded=${profile.drillPolicy.exploreNeeded}, auditUx=${profile.drillPolicy.auditUx}`
  );

  lines.push('\n### Recommended Actions');
  for (const a of plan.recommendedActions) {
    lines.push(`- ${a}`);
  }

  lines.push('\n### Skip / Early-Stop Rules');
  for (const s of plan.skipGuidance) {
    lines.push(`- ${s}`);
  }
  for (const sc of profile.stopConditions) {
    lines.push(`- [stop] ${sc}`);
  }

  if (plan.currentPageAssessment) {
    const a = plan.currentPageAssessment;
    lines.push(`\n### Current Page Assessment ("${a.pageTitle}" | route=${a.route})`);
    lines.push(`- **Should Explore**: ${a.shouldExplore} — ${a.rationale}`);
    if (a.matchedTargets.length > 0) {
      lines.push(`- **Relevant Elements (${a.matchedTargets.length})**:`);
      for (const m of a.matchedTargets) {
        lines.push(`  - \`${m.ref}\` ${m.role} "${m.name}" [${m.decision} score=${m.score}] — ${m.reason}`);
      }
    }
    if (a.skippedElements.length > 0) {
      lines.push(
        `- **Skipped / Irrelevant Elements (${a.skippedElements.length} shown)**: ${a.skippedElements
          .slice(0, 8)
          .map((s) => `${s.ref} "${s.name || s.role}"`)
          .join(', ')}`
      );
    }
  }

  return lines.join('\n');
}
