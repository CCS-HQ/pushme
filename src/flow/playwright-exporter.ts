import fs from 'node:fs/promises';
import path from 'node:path';
import type { FlowDefinition, FlowStep, SemanticLocator } from '../types.js';

function quoteTs(value: string): string {
  return JSON.stringify(value);
}

function buildPlaywrightLocator(locator?: SemanticLocator): string {
  if (!locator) return 'page.locator("body")';

  let expr: string;
  if (locator.testId) {
    expr = `page.getByTestId(${quoteTs(locator.testId)})`;
  } else if (locator.role && locator.name) {
    expr = `page.getByRole(${quoteTs(locator.role)} as never, { name: ${quoteTs(locator.name)} })`;
  } else if (locator.role) {
    expr = `page.getByRole(${quoteTs(locator.role)} as never)`;
  } else if (locator.name) {
    expr = `page.getByText(${quoteTs(locator.name)})`;
  } else if (locator.css) {
    expr = `page.locator(${quoteTs(locator.css)})`;
  } else {
    expr = 'page.locator("body")';
  }

  if (typeof locator.index === 'number' && locator.index > 0) {
    expr = `${expr}.nth(${locator.index})`;
  }
  return expr;
}

function buildKeyCombo(key: string, modifiers?: FlowStep['modifiers']): string {
  if (!modifiers || modifiers.length === 0) return key;
  return [...modifiers, key].join('+');
}

function renderStepLines(step: FlowStep, index: number): string[] {
  const lines: string[] = [];
  const label = step.name ? `${index + 1}. ${step.name}` : `${index + 1}. ${step.action}`;
  lines.push(`  // Step ${label}`);

  if (step.surface === 'native' || step.action === 'switch_surface') {
    lines.push(
      `  // TODO(pushme-desktop): Native OS surface step (${step.action}) requires desktop driver; skipped in browser-only Playwright export.`
    );
    return lines;
  }

  const loc = buildPlaywrightLocator(step.locator);

  switch (step.action) {
    case 'click':
      lines.push(`  await ${loc}.click();`);
      break;
    case 'dblclick':
      lines.push(`  await ${loc}.dblclick();`);
      break;
    case 'right_click':
      lines.push(`  await ${loc}.click({ button: 'right' });`);
      break;
    case 'hover':
      lines.push(`  await ${loc}.hover();`);
      break;
    case 'focus':
      lines.push(`  await ${loc}.focus();`);
      break;
    case 'clear':
      lines.push(`  await ${loc}.clear();`);
      break;
    case 'fill':
      lines.push(`  await ${loc}.fill(${quoteTs(step.value ?? '')});`);
      break;
    case 'type':
      lines.push(`  await ${loc}.pressSequentially(${quoteTs(step.value ?? '')});`);
      break;
    case 'press_key': {
      const combo = buildKeyCombo(step.key ?? 'Enter', step.modifiers);
      if (step.locator) {
        lines.push(`  await ${loc}.press(${quoteTs(combo)});`);
      } else {
        lines.push(`  await page.keyboard.press(${quoteTs(combo)});`);
      }
      break;
    }
    case 'select_option':
      lines.push(`  await ${loc}.selectOption(${quoteTs(step.value ?? '')});`);
      break;
    case 'check':
      lines.push(`  await ${loc}.check();`);
      break;
    case 'uncheck':
      lines.push(`  await ${loc}.uncheck();`);
      break;
    case 'scroll': {
      const amt = step.amount ?? 400;
      const dx = step.direction === 'left' ? -amt : step.direction === 'right' ? amt : 0;
      const dy = step.direction === 'up' ? -amt : step.direction === 'down' || !step.direction ? amt : 0;
      if (step.locator) {
        lines.push(`  await ${loc}.evaluate((el) => el.scrollBy(${dx}, ${dy}));`);
      } else {
        lines.push(`  await page.mouse.wheel(${dx}, ${dy});`);
      }
      break;
    }
    case 'drag_and_drop':
      if (step.targetLocator) {
        lines.push(`  await ${loc}.dragTo(${buildPlaywrightLocator(step.targetLocator)});`);
      } else {
        lines.push(
          `  // TODO(pushme-drag): drag_and_drop with offset (${step.offsetX ?? 0}, ${step.offsetY ?? 0}); verify target coordinates.`
        );
      }
      break;
    case 'scroll_until_visible':
      lines.push(`  await ${buildPlaywrightLocator(step.targetLocator ?? step.locator)}.scrollIntoViewIfNeeded();`);
      break;
    case 'editor_set':
      lines.push(`  await ${loc}.click();`);
      lines.push(`  await page.keyboard.press('Control+a');`);
      lines.push(`  await page.keyboard.insertText(${quoteTs(step.value ?? '')});`);
      break;
    case 'navigate':
      lines.push(`  await page.goto(${quoteTs(step.url ?? '/')});`);
      break;
    case 'go_back':
      lines.push('  await page.goBack();');
      break;
    case 'go_forward':
      lines.push('  await page.goForward();');
      break;
    case 'reload':
      lines.push('  await page.reload();');
      break;
    case 'upload_file':
      lines.push(
        `  await ${step.locator ? loc : `page.locator('input[type="file"]').first()`}.setInputFiles(${JSON.stringify(step.files ?? [])});`
      );
      break;
    case 'click_point':
      lines.push(`  await page.mouse.click(${step.x ?? 0}, ${step.y ?? 0});`);
      break;
    case 'drag_point':
      lines.push(`  await page.mouse.move(${step.x ?? 0}, ${step.y ?? 0});`);
      lines.push('  await page.mouse.down();');
      lines.push(`  await page.mouse.move(${step.toX ?? 0}, ${step.toY ?? 0}, { steps: 8 });`);
      lines.push('  await page.mouse.up();');
      break;
    case 'mock_ipc': {
      const cmd = step.mock?.command ?? step.command ?? '';
      const transport = step.mock?.transport ?? 'auto';
      if (transport === 'fetch' || cmd.startsWith('/') || /^(GET|POST|PUT|PATCH|DELETE)\s+/i.test(cmd)) {
        const cleanPath = cmd.replace(/^(GET|POST|PUT|PATCH|DELETE)\s+/i, '').trim() || '**/*';
        const glob = cleanPath.startsWith('http') ? cleanPath : `**${cleanPath.startsWith('/') ? '' : '/'}${cleanPath}`;
        const status = step.mock?.statusCode ?? (step.mock?.error ? 500 : 200);
        const body = JSON.stringify(
          step.mock?.error ? { error: step.mock.error } : step.mock?.response ?? null
        );
        lines.push(`  await page.route(${quoteTs(glob)}, async (route) => {`);
        lines.push(`    await route.fulfill({ status: ${status}, contentType: 'application/json', body: ${quoteTs(body)} });`);
        lines.push('  });');
      } else {
        lines.push(
          `  // TODO(pushme-ipc): Tauri/Electron IPC mock "${cmd}" has no direct Playwright browser equivalent.`
        );
      }
      break;
    }
    case 'clear_ipc_mocks':
      lines.push('  await page.unrouteAll({ behavior: "ignoreErrors" });');
      break;
    case 'save_seed':
      lines.push(`  await page.context().storageState({ path: ${quoteTs(step.seedPath ?? './pushme-seed.json')} });`);
      break;
    case 'load_seed':
      lines.push(
        `  // Seed "${step.seedPath ?? './pushme-seed.json'}" — configure test.use({ storageState: ... }) for full context reload.`
      );
      break;
    case 'fault_inject':
      if (step.networkProfile === 'offline') {
        lines.push('  await page.context().setOffline(true);');
      } else if (step.networkProfile === 'online') {
        lines.push('  await page.context().setOffline(false);');
      } else {
        lines.push(
          `  // TODO(pushme-chaos): Fault injection "${step.mock?.fault ?? step.networkProfile ?? 'custom'}" exported from PushMe.`
        );
      }
      break;
    case 'wait':
      if (step.expected) {
        lines.push(`  await expect(page.getByText(${quoteTs(step.expected)})).toBeVisible({ timeout: ${step.timeoutMs ?? 8000} });`);
      } else if (step.locator) {
        lines.push(`  await expect(${loc}).toBeVisible({ timeout: ${step.timeoutMs ?? 8000} });`);
      } else {
        lines.push(`  await page.waitForTimeout(${step.settleMs ?? 500});`);
      }
      break;
    case 'assert_text':
      lines.push(`  await expect(page.locator('body')).toContainText(${quoteTs(step.expected ?? step.value ?? '')});`);
      break;
    case 'assert_no_text':
      lines.push(`  await expect(page.locator('body')).not.toContainText(${quoteTs(step.expected ?? step.value ?? '')});`);
      break;
    case 'assert_route':
      lines.push(
        `  await expect(page).toHaveURL(new RegExp(${quoteTs(
          (step.expected ?? step.value ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        )}));`
      );
      break;
    case 'assert_element':
      lines.push(`  await expect(${loc}).toBeVisible();`);
      if (step.expectedState?.disabled === true) lines.push(`  await expect(${loc}).toBeDisabled();`);
      if (step.expectedState?.disabled === false) lines.push(`  await expect(${loc}).toBeEnabled();`);
      if (step.expectedState?.checked !== undefined) {
        lines.push(`  await expect(${loc}).${step.expectedState.checked ? 'toBeChecked' : 'not.toBeChecked'}();`);
      }
      if (step.expectedState?.value !== undefined) {
        lines.push(`  await expect(${loc}).toHaveValue(${quoteTs(step.expectedState.value)});`);
      }
      break;
    case 'set_viewport':
      if (step.viewport?.width && step.viewport?.height) {
        lines.push(
          `  await page.setViewportSize({ width: ${step.viewport.width}, height: ${step.viewport.height} });`
        );
      }
      if (step.viewport?.colorScheme || step.viewport?.reducedMotion) {
        lines.push(
          `  await page.emulateMedia({${
            step.viewport.colorScheme ? ` colorScheme: ${quoteTs(step.viewport.colorScheme)},` : ''
          }${step.viewport.reducedMotion ? ` reducedMotion: ${quoteTs(step.viewport.reducedMotion)},` : ''} });`
        );
      }
      break;
    case 'assert_style':
      if (step.expectedStyle) {
        for (const [prop, val] of Object.entries(step.expectedStyle)) {
          lines.push(`  await expect(${loc}).toHaveCSS(${quoteTs(prop)}, ${quoteTs(val)});`);
        }
      }
      break;
    case 'goal':
      lines.push(`  // TODO(pushme-goal): Expand natural-language goal "${step.goal ?? step.expected ?? ''}" via \`pushme run\` first.`);
      break;
    case 'assert_ipc':
    case 'assert_no_errors':
    case 'assert_no_layout_issues':
    case 'assert_contrast':
    case 'assert_ux':
    case 'assert_resilience':
    case 'assert_a11y':
      lines.push(
        `  // PushMe runtime/UX assertion (${step.action}): run via \`pushme run\` or PushMe audit gate for full diagnostics.`
      );
      break;
  }

  return lines;
}

export function exportFlowToPlaywright(
  flow: FlowDefinition,
  options: { baseUrl?: string; seedPath?: string } = {}
): string {
  const effectiveSeed = options.seedPath ?? flow.seedPath;
  const startUrl = options.baseUrl ?? (flow.startRoute ? flow.startRoute : '/');
  const lines: string[] = [
    `import { test, expect } from '@playwright/test';`,
    '',
  ];

  if (effectiveSeed) {
    lines.push(`test.use({ storageState: ${quoteTs(effectiveSeed)} });`);
    lines.push('');
  }

  lines.push(`test(${quoteTs(flow.name || 'PushMe Exported Flow')}, async ({ page }) => {`);
  if (flow.description) {
    lines.push(`  // ${flow.description}`);
  }
  lines.push(`  await page.goto(${quoteTs(startUrl)});`);
  lines.push('');

  for (let i = 0; i < flow.steps.length; i++) {
    lines.push(...renderStepLines(flow.steps[i], i));
  }

  lines.push('});');
  lines.push('');
  return lines.join('\n');
}

export async function exportFlowToPlaywrightFile(
  flow: FlowDefinition,
  outputPath: string,
  options: { baseUrl?: string; seedPath?: string } = {}
): Promise<{ code: string; savedPath: string }> {
  const code = exportFlowToPlaywright(flow, options);
  const abs = path.resolve(outputPath);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, code, 'utf8');
  return { code, savedPath: abs };
}
