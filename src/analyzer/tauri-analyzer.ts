import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  AppMap,
  FrontendInvokeEdge,
  FrontendRouteInfo,
  I18nEntry,
  NavigationNode,
  TauriCommandInfo,
} from '../types.js';

const IGNORED_DIRS = new Set([
  'node_modules',
  'dist',
  'build',
  'target',
  '.git',
  '.next',
  '.svelte-kit',
  '.pushme',
  'coverage',
  'out',
]);

async function walkFiles(dir: string, exts: Set<string>, out: string[] = [], depth = 0): Promise<string[]> {
  if (depth > 8) return out;
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      await walkFiles(path.join(dir, entry.name), exts, out, depth + 1);
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (exts.has(ext)) {
        out.push(path.join(dir, entry.name));
      }
    }
  }
  return out;
}

function lineNumberAt(content: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) {
    if (content.charCodeAt(i) === 10) line++;
  }
  return line;
}

function parseRustCommands(content: string, relFile: string): TauriCommandInfo[] {
  const results: TauriCommandInfo[] = [];
  const re =
    /#\[\s*(?:tauri::)?command(?:\([^)]*\))?\s*\](?:\s*#\[[^\]]*\])*\s*(?:pub(?:\([^)]*\))?\s+)?(async\s+)?fn\s+([a-zA-Z0-9_]+)\s*(?:<[^>]*>)?\s*\(([^)]*)\)(?:\s*->\s*([^\{;]+))?/gms;

  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) {
    results.push({
      name: m[2],
      file: relFile,
      line: lineNumberAt(content, m.index),
      isAsync: Boolean(m[1]),
      params: m[3].replace(/\s+/g, ' ').trim().slice(0, 160),
      returnType: m[4]?.replace(/\s+/g, ' ').trim().slice(0, 100),
    });
  }
  return results;
}

function parseFrontendFile(
  content: string,
  relFile: string
): {
  routes: FrontendRouteInfo[];
  testIds: string[];
  invokes: FrontendInvokeEdge[];
  tKeys: string[];
  stateViews: string[];
  isModalFile: boolean;
  isViewFile: boolean;
} {
  const routes: FrontendRouteInfo[] = [];
  const testIds = new Set<string>();
  const invokes: FrontendInvokeEdge[] = [];
  const tKeys = new Set<string>();
  const stateViews = new Set<string>();

  const routePatterns = [
    /<Route\b[^>]*\bpath\s*=\s*["'`]([^"'`]+)["'`][^>]*(?:\belement\s*=\s*\{?\s*<([A-Za-z0-9_]+))?/g,
    /\bpath\s*:\s*["'`](\/[^"'`\s]*)["'`]/g,
  ];
  const seenRoutes = new Set<string>();
  for (const re of routePatterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(content)) !== null) {
      const routePath = m[1];
      if (!routePath || seenRoutes.has(routePath)) continue;
      seenRoutes.add(routePath);
      routes.push({
        path: routePath,
        file: relFile,
        component: m[2],
      });
    }
  }

  const testIdRe = /\bdata-test-?id\s*=\s*["'`]([^"'`]+)["'`]/g;
  let tm: RegExpExecArray | null;
  while ((tm = testIdRe.exec(content)) !== null) {
    testIds.add(tm[1]);
  }

  const invokeRe = /\binvoke(?:<[^>]*>)?\s*\(\s*["'`]([a-zA-Z0-9_:-]+)["'`]/g;
  let im: RegExpExecArray | null;
  while ((im = invokeRe.exec(content)) !== null) {
    invokes.push({
      command: im[1],
      file: relFile,
      line: lineNumberAt(content, im.index),
    });
  }

  const tCallRe = /\bt\(\s*["'`]([a-zA-Z0-9_.-]+)["'`]/g;
  let km: RegExpExecArray | null;
  while ((km = tCallRe.exec(content)) !== null) {
    tKeys.add(km[1]);
  }

  // Detect state/tab navigation switches (e.g. setActiveView("mcp"), setTab("general"), onNavigate("settings"))
  const viewSwitchRe = /\b(?:setActiveView|setCurrentView|setActiveTab|onNavigate|navigateTo|setView)\s*\(\s*["'`]([a-zA-Z0-9_-]{2,40})["'`]/g;
  let vm: RegExpExecArray | null;
  while ((vm = viewSwitchRe.exec(content)) !== null) {
    stateViews.add(vm[1]);
  }

  const isModalFile =
    /(Dialog|Modal|Drawer|Sheet)\b/.test(path.basename(relFile)) ||
    /role=["']dialog["']|<DialogContent\b|<AlertDialogContent\b/.test(content);

  const isViewFile =
    /(pages?|views?|routes?|panel|page|sidebar)/i.test(relFile) ||
    routes.length > 0 ||
    stateViews.size > 0;

  return {
    routes,
    testIds: [...testIds],
    invokes,
    tKeys: [...tKeys],
    stateViews: [...stateViews],
    isModalFile,
    isViewFile,
  };
}

function flattenJsonTranslations(
  obj: unknown,
  prefix = '',
  out: Record<string, string> = {}
): Record<string, string> {
  if (!obj || typeof obj !== 'object') return out;
  if (Array.isArray(obj)) return out;
  for (const [k, v] of Object.entries(obj)) {
    const fullKey = prefix ? `${prefix}.${k}` : k;
    if (typeof v === 'string') {
      const clean = v.replace(/\s+/g, ' ').trim();
      if (clean.length > 0 && clean.length <= 80 && !clean.includes('{{')) {
        out[fullKey] = clean;
      }
    } else if (v && typeof v === 'object') {
      flattenJsonTranslations(v, fullKey, out);
    }
  }
  return out;
}

async function scanI18nLocales(feRoot: string): Promise<{
  i18nLocales: string[];
  i18nEntries: I18nEntry[];
  i18nAliases: Record<string, string[]>;
}> {
  const jsonFiles = await walkFiles(feRoot, new Set(['.json']));
  const localeFiles = jsonFiles.filter((f) =>
    /(?:^|[\\/])(locales?|i18n|lang)(?:[\\/]|$)/i.test(f) &&
    !/package\.json|tsconfig/i.test(f)
  );

  if (localeFiles.length === 0) {
    return { i18nLocales: [], i18nEntries: [], i18nAliases: {} };
  }

  const byLocale = new Map<string, Record<string, string>>();
  const allKeys = new Set<string>();

  for (const file of localeFiles) {
    const locale = path.basename(file, '.json');
    try {
      const raw = await fs.readFile(file, 'utf8');
      const parsed = JSON.parse(raw);
      const flat = flattenJsonTranslations(parsed);
      if (Object.keys(flat).length === 0) continue;
      byLocale.set(locale, flat);
      for (const k of Object.keys(flat)) allKeys.add(k);
    } catch {
      // Ignore malformed JSON locale file
    }
  }

  const i18nLocales = [...byLocale.keys()].sort();
  const i18nEntries: I18nEntry[] = [];
  const aliasSets = new Map<string, Set<string>>();

  for (const key of allKeys) {
    const translations: Record<string, string> = {};
    const distinctValues = new Set<string>();

    for (const loc of i18nLocales) {
      const val = byLocale.get(loc)?.[key];
      if (val) {
        translations[loc] = val;
        distinctValues.add(val);
      }
    }

    if (Object.keys(translations).length > 0) {
      i18nEntries.push({ key, translations });
    }

    if (distinctValues.size >= 2) {
      const vals = [...distinctValues];
      for (const source of vals) {
        const sLower = source.toLowerCase();
        let set = aliasSets.get(sLower);
        if (!set) {
          set = new Set();
          aliasSets.set(sLower, set);
        }
        for (const sibling of vals) {
          if (sibling.toLowerCase() !== sLower) {
            set.add(sibling);
          }
        }
      }
    }
  }

  const i18nAliases: Record<string, string[]> = {};
  for (const [k, set] of aliasSets.entries()) {
    i18nAliases[k] = [...set].slice(0, 12);
  }

  return {
    i18nLocales,
    i18nEntries: i18nEntries.slice(0, 500),
    i18nAliases,
  };
}

export async function analyzeTauriProject(
  projectRoot: string,
  options: { saveToFile?: boolean } = {}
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

  let tauriVersion: AppMap['tauriVersion'] = 'unknown';
  let appName: string | undefined;
  const windows: AppMap['windows'] = [];

  if (tauriConf) {
    if (typeof tauriConf.productName === 'string') appName = tauriConf.productName;
    const pkg = tauriConf.package as { productName?: string } | undefined;
    if (!appName && pkg?.productName) appName = pkg.productName;

    const appSection = tauriConf.app as { windows?: Array<Record<string, unknown>> } | undefined;
    const tauriSection = tauriConf.tauri as { windows?: Array<Record<string, unknown>> } | undefined;

    if (appSection?.windows) {
      tauriVersion = 'v2';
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
      tauriVersion = 'v1';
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

  const rustFiles = await walkFiles(tauriDir, new Set(['.rs']));
  const rustCommands: TauriCommandInfo[] = [];
  for (const file of rustFiles) {
    const content = await fs.readFile(file, 'utf8').catch(() => '');
    const rel = path.relative(absRoot, file).replace(/\\/g, '/');
    rustCommands.push(...parseRustCommands(content, rel));
  }

  const feRoot = await fs
    .stat(path.join(absRoot, 'src'))
    .then(() => path.join(absRoot, 'src'))
    .catch(() => absRoot);

  const i18nData = await scanI18nLocales(feRoot);
  const feFiles = await walkFiles(feRoot, new Set(['.ts', '.tsx', '.js', '.jsx', '.vue', '.svelte']));

  const routes: FrontendRouteInfo[] = [];
  const allTestIds: Array<{ id: string; file: string }> = [];
  const invokeEdges: FrontendInvokeEdge[] = [];
  const pagesAndComponents: AppMap['pagesAndComponents'] = [];
  const navigationGraph: NavigationNode[] = [];
  const seenNavIds = new Set<string>();

  for (const file of feFiles) {
    const content = await fs.readFile(file, 'utf8').catch(() => '');
    const rel = path.relative(absRoot, file).replace(/\\/g, '/');
    const parsed = parseFrontendFile(content, rel);

    routes.push(...parsed.routes);
    for (const id of parsed.testIds) {
      allTestIds.push({ id, file: rel });
    }
    invokeEdges.push(...parsed.invokes);

    const invokedCommands = [...new Set(parsed.invokes.map((e) => e.command))];

    if (parsed.testIds.length > 0 || invokedCommands.length > 0 || parsed.isViewFile) {
      pagesAndComponents.push({
        file: rel,
        testIds: parsed.testIds,
        invokedCommands,
      });
    }

    for (const r of parsed.routes) {
      const id = `route:${r.path}`;
      if (!seenNavIds.has(id)) {
        seenNavIds.add(id);
        navigationGraph.push({
          id,
          label: r.component ?? r.path,
          kind: 'route',
          file: rel,
          invokedCommands,
          triggers: parsed.testIds,
        });
      }
    }

    for (const sv of parsed.stateViews) {
      const id = `state:${sv}`;
      if (!seenNavIds.has(id)) {
        seenNavIds.add(id);
        navigationGraph.push({
          id,
          label: sv,
          kind: 'view',
          file: rel,
          invokedCommands,
          triggers: parsed.tKeys.slice(0, 6),
        });
      }
    }

    if (parsed.isModalFile) {
      const base = path.basename(rel, path.extname(rel));
      const id = `modal:${base}`;
      if (!seenNavIds.has(id)) {
        seenNavIds.add(id);
        navigationGraph.push({
          id,
          label: base,
          kind: 'modal',
          file: rel,
          invokedCommands,
          triggers: [...parsed.testIds, ...parsed.tKeys.slice(0, 4)],
        });
      }
    } else if (parsed.isViewFile && parsed.routes.length === 0 && invokedCommands.length > 0) {
      const base = path.basename(rel, path.extname(rel));
      const id = `view:${base}`;
      if (!seenNavIds.has(id)) {
        seenNavIds.add(id);
        navigationGraph.push({
          id,
          label: base,
          kind: 'view',
          file: rel,
          invokedCommands,
          triggers: [...parsed.testIds, ...parsed.tKeys.slice(0, 4)],
        });
      }
    }
  }

  const appMap: AppMap = {
    projectRoot: absRoot,
    scannedAt: new Date().toISOString(),
    appName,
    tauriVersion,
    windows,
    rustCommands,
    routes,
    pagesAndComponents,
    invokeEdges,
    testIds: allTestIds,
    i18nLocales: i18nData.i18nLocales,
    i18nEntries: i18nData.i18nEntries,
    i18nAliases: i18nData.i18nAliases,
    navigationGraph,
  };

  let savedPath: string | undefined;
  if (options.saveToFile) {
    const outDir = path.join(absRoot, '.pushme');
    await fs.mkdir(outDir, { recursive: true });
    savedPath = path.join(outDir, 'app-map.json');
    await fs.writeFile(savedPath, JSON.stringify(appMap, null, 2), 'utf8');
  }

  const markdownSummary = formatAppMapMarkdown(appMap);
  return { appMap, markdownSummary, savedPath };
}

export function formatAppMapMarkdown(map: AppMap): string {
  const lines: string[] = [];
  lines.push(`# Tauri App Map: ${map.appName ?? path.basename(map.projectRoot)} (${map.tauriVersion})`);
  lines.push(`Root: \`${map.projectRoot}\``);

  lines.push(`\n## Windows (${map.windows.length})`);
  if (map.windows.length === 0) {
    lines.push('- (none found in tauri.conf.json)');
  } else {
    for (const w of map.windows) {
      lines.push(
        `- **${w.label}**${w.title ? ` "${w.title}"` : ''}${w.width && w.height ? ` (${w.width}x${w.height})` : ''}${w.url ? ` -> ${w.url}` : ''}`
      );
    }
  }

  lines.push(`\n## Frontend Routes (${map.routes.length})`);
  if (map.routes.length === 0) {
    lines.push('- (no static routes detected; app uses state/tab navigation — see Navigation Graph below)');
  } else {
    for (const r of map.routes.slice(0, 40)) {
      lines.push(`- \`${r.path}\`${r.component ? ` -> ${r.component}` : ''} (${r.file})`);
    }
  }

  lines.push(`\n## UI Navigation & Modal Graph (${map.navigationGraph.length})`);
  if (map.navigationGraph.length === 0) {
    lines.push('- (none detected)');
  } else {
    for (const n of map.navigationGraph.slice(0, 45)) {
      const cmds = n.invokedCommands.length > 0 ? ` | IPC: ${n.invokedCommands.slice(0, 5).join(', ')}` : '';
      lines.push(`- [${n.kind}] **${n.label ?? n.id}** (\`${n.file}\`)${cmds}`);
    }
  }

  lines.push(`\n## i18n Locales & Bidirectional Aliases`);
  if (map.i18nLocales.length === 0) {
    lines.push('- (no locale JSON files detected)');
  } else {
    lines.push(`- Locales (${map.i18nLocales.length}): ${map.i18nLocales.join(', ')}`);
    lines.push(`- Keys indexed: ${map.i18nEntries.length} | Bidirectional phrase aliases: ${Object.keys(map.i18nAliases).length}`);
  }

  lines.push(`\n## Rust Tauri Commands (${map.rustCommands.length})`);
  if (map.rustCommands.length === 0) {
    lines.push('- (no #[tauri::command] found)');
  } else {
    for (const c of map.rustCommands.slice(0, 50)) {
      lines.push(`- \`${c.name}(${c.params})\` (${c.file}:${c.line})`);
    }
  }

  lines.push(`\n## UI -> Rust IPC Map (${map.invokeEdges.length} call sites)`);
  const byFile = new Map<string, Set<string>>();
  for (const edge of map.invokeEdges) {
    const s = byFile.get(edge.file) ?? new Set<string>();
    s.add(edge.command);
    byFile.set(edge.file, s);
  }
  if (byFile.size === 0) {
    lines.push('- (no invoke() calls found)');
  } else {
    for (const [file, cmds] of [...byFile.entries()].slice(0, 35)) {
      lines.push(`- \`${file}\` -> ${[...cmds].map((c) => `\`${c}\``).join(', ')}`);
    }
  }

  lines.push(`\n## Known data-testid Anchors (${map.testIds.length})`);
  if (map.testIds.length === 0) {
    lines.push('- (none found; AI will use ARIA role + accessible name + i18n aliases)');
  } else {
    for (const t of map.testIds.slice(0, 50)) {
      lines.push(`- \`${t.id}\` (${t.file})`);
    }
  }

  return lines.join('\n');
}
