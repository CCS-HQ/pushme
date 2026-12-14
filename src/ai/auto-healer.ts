import { formatAppMapMarkdown } from '../analyzer/index.js';
import type { SessionManager } from '../session/session-manager.js';
import type {
  ActionRequest,
  AppMap,
  FlowStep,
  HealReviewEntry,
  HealRiskCategory,
  HealRiskLevel,
  RawUiSnapshot,
  SemanticElement,
  SemanticLocator,
} from '../types.js';
import { createAutoLlmClient, type LlmClient } from './llm-client.js';

export interface HealAttemptResult {
  healed: boolean;
  layer?: 'local-i18n' | 'local-fuzzy' | 'local-scroll' | 'llm';
  reason?: string;
  healedLocator?: SemanticLocator;
  healedRef?: string;
  preActions?: ActionRequest[];
  risk?: HealRiskLevel;
  riskCategory?: HealRiskCategory;
  confidence?: number;
  riskRationale?: string;
  originalLocator?: SemanticLocator;
}

const POLARITY_OPPOSITE_PAIRS: Array<[string[], string[]]> = [
  [
    ['save', 'confirm', 'apply', 'submit', 'ok', 'yes', 'accept', '保存', '确认', '应用', '提交', '确定', '同意'],
    ['cancel', 'discard', 'abort', 'close', 'back', 'decline', '取消', '放弃', '中止', '关闭', '返回', '拒绝'],
  ],
  [
    ['create', 'add', 'new', 'enable', 'start', 'open', 'approve', 'publish', '创建', '新建', '添加', '新增', '启用', '开启', '打开', '通过', '发布'],
    ['delete', 'remove', 'destroy', 'disable', 'stop', 'reject', 'reset', 'wipe', 'clear', '删除', '移除', '销毁', '禁用', '停用', '停止', '拒绝', '重置', '清空'],
  ],
  [
    ['login', 'signin', 'sign in', 'connect', '登录', '登入', '连接'],
    ['logout', 'signout', 'sign out', 'disconnect', 'exit', 'quit', '退出', '注销', '登出', '断开'],
  ],
];

function containsPolarityTerm(text: string, terms: string[]): string | null {
  const lower = text.toLowerCase();
  const tokens = new Set(normalizeTokens(lower));
  for (const term of terms) {
    if (/^[a-z0-9\s]+$/i.test(term)) {
      if (term.includes(' ')) {
        if (lower.includes(term)) return term;
      } else if (tokens.has(term)) {
        return term;
      }
    } else if (lower.includes(term)) {
      return term;
    }
  }
  return null;
}

function detectSemanticPolarityFlip(originalName: string, healedName: string): string | null {
  if (!originalName.trim() || !healedName.trim()) return null;
  for (const [sideA, sideB] of POLARITY_OPPOSITE_PAIRS) {
    const a1 = containsPolarityTerm(originalName, sideA);
    const b2 = containsPolarityTerm(healedName, sideB);
    if (a1 && b2) return `"${a1}" -> "${b2}"`;
    const b1 = containsPolarityTerm(originalName, sideB);
    const a2 = containsPolarityTerm(healedName, sideA);
    if (b1 && a2) return `"${b1}" -> "${a2}"`;
  }
  return null;
}

export function classifyHealRisk(params: {
  step: FlowStep;
  layer: 'local-i18n' | 'local-fuzzy' | 'local-scroll' | 'llm';
  score?: number;
  originalLocator?: SemanticLocator;
  healedLocator?: SemanticLocator;
  preActions?: ActionRequest[];
}): {
  risk: HealRiskLevel;
  category: HealRiskCategory;
  confidence: number;
  riskRationale: string;
} {
  const origName = params.originalLocator?.name ?? params.step.name ?? '';
  const healedName = params.healedLocator?.name ?? '';
  const origRole = params.originalLocator?.role?.toLowerCase();
  const healedRole = params.healedLocator?.role?.toLowerCase();
  const score = params.score ?? (params.layer === 'local-i18n' ? 0.98 : 0.7);

  const flip = detectSemanticPolarityFlip(origName, healedName);
  if (flip) {
    return {
      risk: 'high_risk',
      category: 'semantic_drift',
      confidence: 0.2,
      riskRationale: `Semantic polarity flip detected (${flip}); may alter business intent or trigger destructive action.`,
    };
  }

  if (origRole && healedRole && origRole !== healedRole) {
    if (!rolesCompatible(origRole, healedRole)) {
      return {
        risk: 'high_risk',
        category: 'role_change',
        confidence: Math.min(0.45, score),
        riskRationale: `Control role changed incompatibly (${origRole} -> ${healedRole}).`,
      };
    }
  }

  if (params.step.action === 'assert_element') {
    if (params.layer === 'local-i18n' && (!origRole || !healedRole || rolesCompatible(origRole, healedRole))) {
      return {
        risk: 'safe',
        category: 'i18n_alias',
        confidence: 0.96,
        riskRationale: 'Assertion target matched verified bidirectional i18n locale alias.',
      };
    }
    if (params.layer === 'local-scroll' && score >= 0.88) {
      return {
        risk: 'safe',
        category: 'scroll_reveal',
        confidence: score,
        riskRationale: 'Assertion target was offscreen and matched after scrolling.',
      };
    }
    return {
      risk: 'high_risk',
      category: 'assertion_failure',
      confidence: Math.round(score * 100) / 100,
      riskRationale:
        'Healing an assertion locator (assert_element) via fuzzy/LLM matching can mask a real regression; human review required.',
    };
  }

  if (params.layer === 'local-i18n') {
    return {
      risk: 'safe',
      category: 'i18n_alias',
      confidence: 0.98,
      riskRationale: 'Matched verified i18n locale dictionary alias with compatible role.',
    };
  }

  if (params.layer === 'local-scroll') {
    if (score >= 0.78) {
      return {
        risk: 'safe',
        category: 'scroll_reveal',
        confidence: Math.round(score * 100) / 100,
        riskRationale: 'Element became visible after scrolling and matched original semantics.',
      };
    }
    return {
      risk: 'high_risk',
      category: 'semantic_drift',
      confidence: Math.round(score * 100) / 100,
      riskRationale: `Low-confidence scroll-reveal match (score=${score.toFixed(2)}).`,
    };
  }

  if (params.layer === 'local-fuzzy') {
    const sameRole = !origRole || !healedRole || origRole === healedRole;
    if (score >= 0.78 && sameRole) {
      const sameName =
        origName.trim().toLowerCase() === healedName.trim().toLowerCase() && Boolean(origName.trim());
      return {
        risk: 'safe',
        category: sameName ? 'dom_structure' : 'copy_tweak',
        confidence: Math.round(score * 100) / 100,
        riskRationale: sameName
          ? `DOM/testId/CSS locator shifted while label "${healedName}" remained identical.`
          : `Minor copy tweak with high semantic similarity (score=${score.toFixed(2)}).`,
      };
    }
    return {
      risk: 'high_risk',
      category: origRole && healedRole && origRole !== healedRole ? 'role_change' : 'semantic_drift',
      confidence: Math.round(score * 100) / 100,
      riskRationale: `Fuzzy locator match below safe threshold or role shifted (score=${score.toFixed(2)}).`,
    };
  }

  const sameRole = !origRole || !healedRole || origRole === healedRole;
  const noPre = !params.preActions || params.preActions.length === 0;
  const tokOverlap = stringSimilarity(origName, healedName);
  if (sameRole && noPre && tokOverlap >= 0.75) {
    return {
      risk: 'safe',
      category: 'copy_tweak',
      confidence: 0.78,
      riskRationale: `LLM retargeted with same role and high label overlap (${tokOverlap.toFixed(2)}).`,
    };
  }
  return {
    risk: 'high_risk',
    category: 'llm_retarget',
    confidence: 0.6,
    riskRationale: 'LLM retargeted element with altered structure, role, or pre-actions; review before committing.',
  };
}

export function buildStepHealUnifiedDiff(
  stepIndex: number,
  originalLocator: SemanticLocator | undefined,
  healedLocator: SemanticLocator | undefined,
  stepName?: string
): string {
  const header = `@@ step #${stepIndex}${stepName ? ` (${stepName})` : ''} @@`;
  const origJson = JSON.stringify(originalLocator ?? {}, null, 2).split('\n');
  const healJson = JSON.stringify(healedLocator ?? {}, null, 2).split('\n');
  return [
    header,
    ...origJson.map((l) => `- ${l}`),
    ...healJson.map((l) => `+ ${l}`),
  ].join('\n');
}

export function formatHealReviewMarkdown(reviews: HealReviewEntry[]): string {
  if (reviews.length === 0) return '(no self-healing occurred)';
  const safeCount = reviews.filter((r) => r.risk === 'safe').length;
  const highRiskCount = reviews.filter((r) => r.risk === 'high_risk').length;
  const lines: string[] = [
    `### Heal-as-Diff Review (${reviews.length} heal(s): ${safeCount} safe, ${highRiskCount} high-risk)`,
  ];
  for (const r of reviews) {
    const tag = r.risk === 'high_risk' ? '[HIGH-RISK]' : '[SAFE]';
    const status = r.applied ? 'applied' : 'BLOCKED (review required)';
    lines.push(
      `- ${tag} Step #${r.stepIndex} \`${r.action}\` (${r.stepName}) — \`${r.category}\` via \`${r.layer}\` (conf=${r.confidence.toFixed(2)}, ${status}): ${r.riskRationale}`
    );
    lines.push('```diff');
    lines.push(r.unifiedDiff);
    lines.push('```');
  }
  return lines.join('\n');
}

function normalizeTokens(str: string): string[] {
  return str
    .toLowerCase()
    .replace(/[_-]+/g, ' ')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

function bigrams(str: string): Set<string> {
  const clean = str.toLowerCase().replace(/\s+/g, '');
  const set = new Set<string>();
  if (clean.length <= 2) {
    if (clean) set.add(clean);
    return set;
  }
  for (let i = 0; i < clean.length - 1; i++) {
    set.add(clean.slice(i, i + 2));
  }
  return set;
}

function stringSimilarity(a: string, b: string): number {
  const al = a.trim().toLowerCase();
  const bl = b.trim().toLowerCase();
  if (!al || !bl) return 0;
  if (al === bl) return 1;
  if (al.includes(bl) || bl.includes(al)) {
    const ratio = Math.min(al.length, bl.length) / Math.max(al.length, bl.length);
    return 0.65 + 0.3 * ratio;
  }

  const ta = new Set(normalizeTokens(al));
  const tb = new Set(normalizeTokens(bl));
  let interTok = 0;
  for (const t of ta) if (tb.has(t)) interTok++;
  const unionTok = ta.size + tb.size - interTok;
  const tokScore = unionTok > 0 ? interTok / unionTok : 0;

  const ba = bigrams(al);
  const bb = bigrams(bl);
  let interBg = 0;
  for (const g of ba) if (bb.has(g)) interBg++;
  const unionBg = ba.size + bb.size - interBg;
  const bgScore = unionBg > 0 ? interBg / unionBg : 0;

  return Math.max(tokScore, bgScore);
}

function rolesCompatible(expectedRole: string | undefined, actualRole: string): boolean {
  if (!expectedRole) return true;
  const e = expectedRole.toLowerCase();
  const a = actualRole.toLowerCase();
  if (e === a) return true;
  const textInputs = new Set(['textbox', 'searchbox', 'spinbutton']);
  if (textInputs.has(e) && textInputs.has(a)) return true;
  const clickables = new Set(['button', 'link', 'tab', 'menuitem']);
  if (clickables.has(e) && clickables.has(a)) return true;
  const toggles = new Set(['switch', 'checkbox', 'radio']);
  if (toggles.has(e) && toggles.has(a)) return true;
  return false;
}

export function findLocalSemanticCandidate(
  locator: SemanticLocator | undefined,
  stepName: string | undefined,
  snapshot: RawUiSnapshot,
  appMap?: AppMap | null
): {
  element: SemanticElement;
  layer: 'local-i18n' | 'local-fuzzy';
  reason: string;
  score: number;
} | null {
  const targetName = locator?.name?.trim();
  const targetTestId = locator?.testId?.trim();
  const fallbackHint = stepName
    ?.replace(/^(click|fill|type|select_option|check|uncheck|hover)\s+(button|textbox|link|switch|checkbox|combobox)?\s*/i, '')
    .replace(/^["']|["']$/g, '')
    .trim();

  // 1. i18n bidirectional alias lookup
  if (targetName && appMap?.i18nAliases) {
    const aliases = appMap.i18nAliases[targetName.toLowerCase()];
    if (aliases && aliases.length > 0) {
      const aliasSet = new Set(aliases.map((a) => a.toLowerCase()));
      for (const el of snapshot.elements) {
        if (!rolesCompatible(locator?.role, el.role)) continue;
        if (el.name && aliasSet.has(el.name.trim().toLowerCase())) {
          return {
            element: el,
            layer: 'local-i18n',
            reason: `Matched i18n alias "${el.name}" for "${targetName}"`,
            score: 0.98,
          };
        }
      }
    }
  }

  // 2. Semantic role + testId + name fuzzy scoring
  const candidates: Array<{ el: SemanticElement; score: number }> = [];
  const queryStrings = [targetName, fallbackHint].filter((s): s is string => Boolean(s && s.length > 0));

  for (const el of snapshot.elements) {
    if (el.states.disabled) continue;
    let score = 0;

    if (targetTestId && el.testId) {
      const tidSim = stringSimilarity(targetTestId, el.testId);
      score = Math.max(score, tidSim * 0.95);
    }

    if (queryStrings.length > 0 && el.name) {
      for (const q of queryStrings) {
        const sim = stringSimilarity(q, el.name);
        score = Math.max(score, sim);
      }
    }

    if (locator?.role) {
      if (el.role.toLowerCase() === locator.role.toLowerCase()) {
        score += 0.08;
      } else if (!rolesCompatible(locator.role, el.role)) {
        score -= 0.25;
      }
    }

    if (score >= 0.62) {
      candidates.push({ el, score });
    }
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.score - a.score);

  const top = candidates[0];
  const second = candidates[1];
  // Require clear margin over runner-up if top score isn't near-exact
  if (second && top.score < 0.85 && top.score - second.score < 0.08) {
    return null;
  }

  return {
    element: top.el,
    layer: 'local-fuzzy',
    reason: `Fuzzy matched ${top.el.role} "${top.el.name}" (score=${top.score.toFixed(2)})`,
    score: top.score,
  };
}

export class AutoHealer {
  private llm: LlmClient | null;

  constructor(llm: LlmClient | null = createAutoLlmClient()) {
    this.llm = llm;
  }

  async attemptHeal(
    session: SessionManager,
    failedStep: FlowStep,
    currentSnapshotText: string,
    rawSnapshot: RawUiSnapshot
  ): Promise<HealAttemptResult> {
    const appMap = session.loadedAppMap;

    // Layer 1a: Local i18n + fuzzy semantic matching (zero tokens)
    const localHit = findLocalSemanticCandidate(
      failedStep.locator,
      failedStep.name,
      rawSnapshot,
      appMap
    );
    if (localHit) {
      const riskInfo = classifyHealRisk({
        step: failedStep,
        layer: localHit.layer,
        score: localHit.score,
        originalLocator: failedStep.locator,
        healedLocator: localHit.element.locator,
      });
      session.emitLiveCursor({
        role: 'healer',
        ref: localHit.element.ref,
        bbox: localHit.element.bbox,
        label: `heal (${localHit.layer}/${riskInfo.risk})`,
        detail: localHit.reason,
        status: riskInfo.risk === 'high_risk' ? 'error' : 'ok',
      });
      return {
        healed: true,
        layer: localHit.layer,
        reason: localHit.reason,
        healedRef: localHit.element.ref,
        healedLocator: localHit.element.locator,
        originalLocator: failedStep.locator,
        risk: riskInfo.risk,
        riskCategory: riskInfo.category,
        confidence: riskInfo.confidence,
        riskRationale: riskInfo.riskRationale,
      };
    }

    // Layer 1b: Scroll-reveal check for offscreen / virtualized items
    if (rawSnapshot.scrollables.length > 0 && failedStep.locator?.name) {
      for (let s = 0; s < 2; s++) {
        await session.act({ action: 'scroll', direction: 'down', amount: 360, settleMs: 120 }).catch(() => null);
        const afterScroll = await session.captureSnapshot({ includeLayoutAudit: false });
        const hitAfterScroll = findLocalSemanticCandidate(
          failedStep.locator,
          failedStep.name,
          afterScroll.raw,
          appMap
        );
        if (hitAfterScroll) {
          const riskInfo = classifyHealRisk({
            step: failedStep,
            layer: 'local-scroll',
            score: hitAfterScroll.score,
            originalLocator: failedStep.locator,
            healedLocator: hitAfterScroll.element.locator,
          });
          session.emitLiveCursor({
            role: 'healer',
            ref: hitAfterScroll.element.ref,
            bbox: hitAfterScroll.element.bbox,
            label: `heal (local-scroll/${riskInfo.risk})`,
            detail: hitAfterScroll.reason,
            status: riskInfo.risk === 'high_risk' ? 'error' : 'ok',
          });
          return {
            healed: true,
            layer: 'local-scroll',
            reason: `Scrolled down and ${hitAfterScroll.reason}`,
            healedRef: hitAfterScroll.element.ref,
            healedLocator: hitAfterScroll.element.locator,
            originalLocator: failedStep.locator,
            risk: riskInfo.risk,
            riskCategory: riskInfo.category,
            confidence: riskInfo.confidence,
            riskRationale: riskInfo.riskRationale,
          };
        }
      }
    }

    // Layer 2: Built-in LLM semantic healing when an LLM key is configured
    if (!this.llm) {
      return { healed: false };
    }

    try {
      const appContext = appMap ? formatAppMapMarkdown(appMap).slice(0, 2500) : '(no static app map)';
      const sys = [
        'You are a Tauri desktop UI test auto-healing agent.',
        'A workflow step failed to locate its target element.',
        'Analyze the failed step, the current zero-screenshot semantic UI tree, and the app context.',
        'Return JSON: {"found": boolean, "healedRef"?: "@eN", "preActions"?: [{"action":"click"|"press_key", "ref"?: "@eN", "key"?: "Escape"}], "reason": string}.',
        'Only set found=true when you are confident which @eN element fulfills the step intent.',
      ].join(' ');

      const user = [
        `Failed step: ${JSON.stringify(failedStep)}`,
        '',
        'Current Semantic UI Tree:',
        currentSnapshotText.slice(0, 6000),
        '',
        'App Context:',
        appContext,
      ].join('\n');

      const resp = await this.llm.completeJson<{
        found?: boolean;
        healedRef?: string;
        preActions?: ActionRequest[];
        reason?: string;
      }>(sys, user);

      if (!resp.found || !resp.healedRef) {
        return { healed: false, reason: resp.reason };
      }

      const matchedEl = rawSnapshot.elements.find((e) => e.ref === resp.healedRef);
      const riskInfo = classifyHealRisk({
        step: failedStep,
        layer: 'llm',
        originalLocator: failedStep.locator,
        healedLocator: matchedEl?.locator,
        preActions: resp.preActions,
      });
      if (matchedEl) {
        session.emitLiveCursor({
          role: 'healer',
          ref: matchedEl.ref,
          bbox: matchedEl.bbox,
          label: `heal (llm/${riskInfo.risk})`,
          detail: resp.reason || `LLM selected ${resp.healedRef}`,
          status: riskInfo.risk === 'high_risk' ? 'error' : 'ok',
        });
      }
      return {
        healed: true,
        layer: 'llm',
        reason: resp.reason || `LLM (${this.llm.model}) selected ${resp.healedRef}`,
        healedRef: resp.healedRef,
        healedLocator: matchedEl?.locator,
        preActions: resp.preActions,
        originalLocator: failedStep.locator,
        risk: riskInfo.risk,
        riskCategory: riskInfo.category,
        confidence: riskInfo.confidence,
        riskRationale: riskInfo.riskRationale,
      };
    } catch {
      return { healed: false };
    }
  }
}
