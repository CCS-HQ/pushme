import fs from 'node:fs/promises';
import path from 'node:path';
import type { AppMap, ProjectCommandInfo } from '../types.js';
import {
  buildLineIndex,
  formatAppMapMarkdown,
  lineNumberAt,
  mapConcurrent,
  pathExists,
  readPackageJson,
  saveAppMapIfRequested,
  scanFrontendProject,
  walkFilesGrouped,
} from './common.js';

export async function isElectronProject(absRoot: string): Promise<boolean> {
  const pkg = await readPackageJson(absRoot);
  if (pkg) {
    const deps = (pkg.dependencies ?? {}) as Record<string, unknown>;
    const devDeps = (pkg.devDependencies ?? {}) as Record<string, unknown>;
    const optDeps = (pkg.optionalDependencies ?? {}) as Record<string, unknown>;
    if (deps.electron || devDeps.electron || optDeps.electron) {
      return true;
    }
  }
  for (const cfg of [
    'forge.config.js',
    'forge.config.ts',
    'forge.config.cjs',
    'electron-builder.yml',
    'electron-builder.yaml',
    'electron-builder.json',
    'electron.vite.config.ts',
    'electron.vite.config.js',
  ]) {
    if (await pathExists(path.join(absRoot, cfg))) return true;
  }
  return false;
}

function parseElectronMainFile(
  content: string,
  relFile: string
): {
  commands: ProjectCommandInfo[];
  windows: AppMap['windows'];
} {
  const commands: ProjectCommandInfo[] = [];
  const windows: AppMap['windows'] = [];
  const lineStarts = buildLineIndex(content);

  const ipcRe = /\bipcMain\.(handle|on|once)\s*\(\s*["'`]([a-zA-Z0-9_.:/-]+)["'`]/g;
  let m: RegExpExecArray | null;
  while ((m = ipcRe.exec(content)) !== null) {
    commands.push({
      name: m[2],
      kind: 'electron',
      file: relFile,
      line: lineNumberAt(lineStarts, m.index),
      isAsync: m[1] === 'handle',
    });
  }

  const winRe = /\bnew\s+BrowserWindow\s*\(\s*\{([\s\S]{0,600}?)\}\s*\)/g;
  let wm: RegExpExecArray | null;
  while ((wm = winRe.exec(content)) !== null) {
    const body = wm[1];
    const widthMatch = /\bwidth\s*:\s*(\d+)/.exec(body);
    const heightMatch = /\bheight\s*:\s*(\d+)/.exec(body);
    const titleMatch = /\btitle\s*:\s*["'`]([^"'`]+)["'`]/.exec(body);
    windows.push({
      label: windows.length === 0 ? 'main' : `window-${windows.length + 1}`,
      title: titleMatch?.[1],
      width: widthMatch ? Number(widthMatch[1]) : undefined,
      height: heightMatch ? Number(heightMatch[1]) : undefined,
    });
  }

  return { commands, windows };
}

export async function analyzeElectronProject(
  projectRoot: string,
  options: { saveToFile?: boolean; detail?: 'compact' | 'full' } = {}
): Promise<{ appMap: AppMap; markdownSummary: string; savedPath?: string }> {
  const absRoot = path.resolve(projectRoot);
  const pkg = await readPackageJson(absRoot);
  const appName = typeof pkg?.productName === 'string'
    ? pkg.productName
    : typeof pkg?.name === 'string'
    ? pkg.name
    : undefined;

  const [mainGrouped, fe] = await Promise.all([
    walkFilesGrouped(absRoot, new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs', '.mts', '.cts'])),
    scanFrontendProject(absRoot),
  ]);

  const allScripts = [
    ...(mainGrouped.get('.ts') ?? []),
    ...(mainGrouped.get('.js') ?? []),
    ...(mainGrouped.get('.mjs') ?? []),
    ...(mainGrouped.get('.cjs') ?? []),
    ...(mainGrouped.get('.mts') ?? []),
    ...(mainGrouped.get('.cts') ?? []),
  ];

  const mainResults = await mapConcurrent(allScripts, 32, async (file) => {
    const content = await fs.readFile(file, 'utf8').catch(() => '');
    if (!content.includes('ipcMain') && !content.includes('BrowserWindow')) {
      return null;
    }
    const rel = path.relative(absRoot, file).replace(/\\/g, '/');
    return parseElectronMainFile(content, rel);
  });

  const commands: ProjectCommandInfo[] = [];
  const windows: AppMap['windows'] = [];
  for (const res of mainResults) {
    if (!res) continue;
    commands.push(...res.commands);
    windows.push(...res.windows);
  }

  const appMap: AppMap = {
    projectRoot: absRoot,
    scannedAt: new Date().toISOString(),
    appName,
    projectType: 'electron',
    framework: 'electron',
    windows,
    commands,
    routes: fe.routes,
    pagesAndComponents: fe.pagesAndComponents,
    invokeEdges: fe.invokeEdges,
    testIds: fe.testIds,
    i18nLocales: fe.i18nLocales,
    i18nEntries: fe.i18nEntries,
    i18nAliases: fe.i18nAliases,
    navigationGraph: fe.navigationGraph,
  };

  const savedPath = await saveAppMapIfRequested(absRoot, appMap, options.saveToFile);
  const markdownSummary = formatAppMapMarkdown(appMap, { detail: options.detail ?? 'compact' });
  return { appMap, markdownSummary, savedPath };
}
