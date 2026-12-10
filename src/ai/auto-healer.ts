import { formatAppMapMarkdown } from '../analyzer/index.js';
import type { SessionManager } from '../session/session-manager.js';
import type {
  ActionRequest,
  AppMap,
  FlowStep,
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
      session.emitLiveCursor({
        role: 'healer',
        ref: localHit.element.ref,
        bbox: localHit.element.bbox,
        label: `heal (${localHit.layer})`,
        detail: localHit.reason,
        status: 'ok',
      });
      return {
        healed: true,
        layer: localHit.layer,
        reason: localHit.reason,
        healedRef: localHit.element.ref,
        healedLocator: localHit.element.locator,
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
          session.emitLiveCursor({
            role: 'healer',
            ref: hitAfterScroll.element.ref,
            bbox: hitAfterScroll.element.bbox,
            label: 'heal (local-scroll)',
            detail: hitAfterScroll.reason,
            status: 'ok',
          });
          return {
            healed: true,
            layer: 'local-scroll',
            reason: `Scrolled down and ${hitAfterScroll.reason}`,
            healedRef: hitAfterScroll.element.ref,
            healedLocator: hitAfterScroll.element.locator,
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
      if (matchedEl) {
        session.emitLiveCursor({
          role: 'healer',
          ref: matchedEl.ref,
          bbox: matchedEl.bbox,
          label: 'heal (llm)',
          detail: resp.reason || `LLM selected ${resp.healedRef}`,
          status: 'ok',
        });
      }
      return {
        healed: true,
        layer: 'llm',
        reason: resp.reason || `LLM (${this.llm.model}) selected ${resp.healedRef}`,
        healedRef: resp.healedRef,
        healedLocator: matchedEl?.locator,
        preActions: resp.preActions,
      };
    } catch {
      return { healed: false };
    }
  }
}
