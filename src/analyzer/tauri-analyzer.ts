import fs from 'node:fs/promises';
import path from 'node:path';
import type { AppMap, ProjectCommandInfo } from '../types.js';
import {
  buildLineIndex,
  formatAppMapMarkdown,
  lineNumberAt,
  mapConcurrent,
  pathExists,
  saveAppMapIfRequested,
  scanFrontendProject,
  walkFilesGrouped,
} from './common.js';

export { formatAppMapMarkdown };

export async function isTauriProject(absRoot: string): Promise<boolean> {
  return (
    (await pathExists(path.join(absRoot, 'src-tauri', 'tauri.conf.json'))) ||
    (await pathExists(path.join(absRoot, 'tauri.conf.json')))
  );
}

function parseRustCommands(content: string, relFile: string): ProjectCommandInfo[] {
  const results: ProjectCommandInfo[] = [];
  const lineStarts = buildLineIndex(content);
  const re =
    /#\[\s*(?:tauri::)?command(?:\([^)]*\))?\s*\](?:\s*#\[[^\]]*\])*\s*(?:pub(?:\([^)]*\))?\s+)?(async\s+)?fn\s+([a-zA-Z0-9_]+)\s*(?:<[^>]*>)?\s*\(([^)]*)\)(?:\s*->\s*([^\{;]+))?/gms;

  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) {
    results.push({
      name: m[2],
      kind: 'tauri',
      file: relFile,
      line: lineNumberAt(lineStarts, m.index),
      isAsync: Boolean(m[1]),
      params: m[3].replace(/\s+/g, ' ').trim().slice(0, 160),
      returnType: m[4]?.replace(/\s+/g, ' ').trim().slice(0, 100),
    });
  }
  return results;
}

export async function analyzeTauriProject(
  projectRoot: string,
  options: { saveToFile?: boolean; detail?: 'compact' | 'full' } = {}
): Promise<{ appMap: AppMap; markdownSummary: string; savedPath?: string }> {
  const absRoot = path.resolve(projectRoot);

  const confCandidates = [
    path.join(absRoot, 'src-tauri', 'tauri.conf.json'),
    path.join(absRoot, 'tauri.conf.json'),
  ];
  let tauriConf: Record<string, unknown> | null = null;
  let tauriDir = path.join(absRoot, 'src-tauri');

  for (const candidate of confCandidates) {
    try {
      const raw = await fs.readFile(candidate, 'utf8');
      tauriConf = JSON.parse(raw) as Record<string, unknown>;
      tauriDir = path.dirname(candidate);
      break;
    } catch {
      // try next
    }
  }

  let framework = 'tauri';
  let appName: string | undefined;
  const windows: AppMap['windows'] = [];

  if (tauriConf) {
    if (typeof tauriConf.productName === 'string') appName = tauriConf.productName;
    const pkg = tauriConf.package as { productName?: string } | undefined;
    if (!appName && pkg?.productName) appName = pkg.productName;

    const appSection = tauriConf.app as { windows?: Array<Record<string, unknown>> } | undefined;
    const tauriSection = tauriConf.tauri as { windows?: Array<Record<string, unknown>> } | undefined;

    if (appSection?.windows) {
      framework = 'tauri-v2';
      for (const w of appSection.windows) {
        windows.push({
          label: String(w.label ?? 'main'),
          title: typeof w.title === 'string' ? w.title : undefined,
          url: typeof w.url === 'string' ? w.url : undefined,
          width: typeof w.width === 'number' ? w.width : undefined,
          height: typeof w.height === 'number' ? w.height : undefined,
        });
      }
    } else if (tauriSection?.windows) {
      framework = 'tauri-v1';
      for (const w of tauriSection.windows) {
        windows.push({
          label: String(w.label ?? 'main'),
          title: typeof w.title === 'string' ? w.title : undefined,
          url: typeof w.url === 'string' ? w.url : undefined,
          width: typeof w.width === 'number' ? w.width : undefined,
          height: typeof w.height === 'number' ? w.height : undefined,
        });
      }
    }
  }

  const [rustGrouped, fe] = await Promise.all([
    walkFilesGrouped(tauriDir, new Set(['.rs'])),
    scanFrontendProject(absRoot),
  ]);

  const rustFiles = rustGrouped.get('.rs') ?? [];
  const rustCommandBatches = await mapConcurrent(rustFiles, 32, async (file) => {
    const content = await fs.readFile(file, 'utf8').catch(() => '');
    const rel = path.relative(absRoot, file).replace(/\\/g, '/');
    return parseRustCommands(content, rel);
  });

  const appMap: AppMap = {
    projectRoot: absRoot,
    scannedAt: new Date().toISOString(),
    appName,
    projectType: 'tauri',
    framework,
    windows,
    commands: rustCommandBatches.flat(),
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
