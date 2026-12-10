import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  AppMap,
  FrontendInvokeEdge,
  FrontendRouteInfo,
  I18nEntry,
  NavigationNode,
  ProjectCommandInfo,
} from '../types.js';

export const IGNORED_DIRS = new Set([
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
  'worktrees',
  '.turbo',
  '.cache',
  'reports',
]);

export interface HttpEndpointCall {
  method: string;
  path: string;
  file: string;
  line: number;
}

export interface ParsedFrontendFile {
  routes: FrontendRouteInfo[];
  testIds: string[];
  invokes: FrontendInvokeEdge[];
  httpEndpoints: HttpEndpointCall[];
  tKeys: string[];
  stateViews: string[];
  isModalFile: boolean;
  isViewFile: boolean;
}

export async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

export async function readPackageJson(dir: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = await fs.readFile(path.join(dir, 'package.json'), 'utf8');
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export async function walkFilesGrouped(
  dir: string,
  exts: Set<string>,
  depth = 0,
  maxDepth = 8
): Promise<Map<string, string[]>> {
  const grouped = new Map<string, string[]>();
  for (const ext of exts) grouped.set(ext, []);
  if (depth > maxDepth) return grouped;

  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return grouped;
  }

  const subPromises: Array<Promise<Map<string, string[]>>> = [];
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      subPromises.push(walkFilesGrouped(path.join(dir, entry.name), exts, depth + 1, maxDepth));
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      const bucket = grouped.get(ext);
      if (bucket) {
        bucket.push(path.join(dir, entry.name));
      }
    }
  }

  if (subPromises.length > 0) {
    const subResults = await Promise.all(subPromises);
    for (const sub of subResults) {
      for (const [ext, files] of sub.entries()) {
        if (files.length > 0) {
          grouped.get(ext)!.push(...files);
        }
      }
    }
  }
  return grouped;
}

export async function mapConcurrent<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < items.length) {
        const idx = cursor++;
        results[idx] = await fn(items[idx], idx);
      }
    })
  );
  return results;
}

export function buildLineIndex(content: string): number[] {
  const starts = [0];
  let idx = content.indexOf('\n');
  while (idx !== -1) {
    starts.push(idx + 1);
    idx = content.indexOf('\n', idx + 1);
  }
  return starts;
}

export function lineNumberAt(lineStarts: number[], index: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= index) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return hi + 1;
}

export function parseFrontendFile(content: string, relFile: string): ParsedFrontendFile {
  const routes: FrontendRouteInfo[] = [];
  const testIds = new Set<string>();
  const invokes: FrontendInvokeEdge[] = [];
  const httpEndpoints: HttpEndpointCall[] = [];
  const tKeys = new Set<string>();
  const stateViews = new Set<string>();
  const lineStarts = buildLineIndex(content);

  const routePatterns = [
    /<Route\b[^>]*\bpath\s*=\s*["'`]([^"'`]+)["'`][^>]*(?:\belement\s*=\s*\{?\s*<([A-Za-z0-9_]+))?/g,
    /\bpath\s*:\s*["'`](\/[^"'`\s]*)["'`]/g,
    /\bcreateFileRoute\s*\(\s*["'`](\/[^"'`\s]*)["'`]\s*\)/g,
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

  const testIdRe = /\bdata-(?:test-?id|cy)\s*=\s*["'`]([^"'`]+)["'`]/g;
  let tm: RegExpExecArray | null;
  while ((tm = testIdRe.exec(content)) !== null) {
    testIds.add(tm[1]);
  }

  const invokeRe = /\b(?:ipcRenderer\.)?invoke(?:<[^>]*>)?\s*\(\s*["'`]([a-zA-Z0-9_.:/-]+)["'`]/g;
  let im: RegExpExecArray | null;
  while ((im = invokeRe.exec(content)) !== null) {
    invokes.push({
      command: im[1],
      file: relFile,
      line: lineNumberAt(lineStarts, im.index),
    });
  }

  const fetchRe = /\bfetch\s*\(\s*["'`](\/[^"'`\s?#]+|https?:\/\/[^"'`\s?#]+)["'`]/g;
  let fm: RegExpExecArray | null;
  while ((fm = fetchRe.exec(content)) !== null) {
    const rawUrl = fm[1];
    const cleanPath = rawUrl.startsWith('http')
      ? (() => {
          try {
            return new URL(rawUrl).pathname;
          } catch {
            return rawUrl;
          }
        })()
      : rawUrl;
    httpEndpoints.push({
      method: 'FETCH',
      path: cleanPath,
      file: relFile,
      line: lineNumberAt(lineStarts, fm.index),
    });
  }

  const axiosRe = /\baxios\.(get|post|put|patch|delete)\s*\(\s*["'`](\/[^"'`\s?#]+)["'`]/gi;
  let am: RegExpExecArray | null;
  while ((am = axiosRe.exec(content)) !== null) {
    httpEndpoints.push({
      method: am[1].toUpperCase(),
      path: am[2],
      file: relFile,
      line: lineNumberAt(lineStarts, am.index),
    });
  }

  const tCallRe = /\bt\(\s*["'`]([a-zA-Z0-9_.-]+)["'`]/g;
  let km: RegExpExecArray | null;
  while ((km = tCallRe.exec(content)) !== null) {
    tKeys.add(km[1]);
  }

  // Detect state/tab navigation switches (e.g. setActiveView("mcp"), setTab("general"), onNavigate("settings"))
  const viewSwitchRe =
    /\b(?:setActiveView|setCurrentView|setActiveTab|onNavigate|navigateTo|setView)\s*\(\s*["'`]([a-zA-Z0-9_-]{2,40})["'`]/g;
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
    httpEndpoints,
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

export async function scanI18nLocalesFromFiles(jsonFiles: string[]): Promise<{
  i18nLocales: string[];
  i18nEntries: I18nEntry[];
  i18nAliases: Record<string, string[]>;
}> {
  const localeFiles = jsonFiles.filter(
    (f) =>
      /(?:^|[\\/])(locales?|i18n|lang)(?:[\\/]|$)/i.test(f) &&
      !/package\.json|tsconfig/i.test(f)
  );

  if (localeFiles.length === 0) {
    return { i18nLocales: [], i18nEntries: [], i18nAliases: {} };
  }

  const byLocale = new Map<string, Record<string, string>>();
  const allKeys = new Set<string>();

  const localeResults = await mapConcurrent(localeFiles, 16, async (file) => {
    let locale = path.basename(file, '.json');
    // Support locales/<lang>/common.json directory layout
    const parentName = path.basename(path.dirname(file));
    if (!/^(locales?|i18n|lang)$/i.test(parentName) && /^[a-z]{2}(?:-[A-Z]{2})?$/i.test(parentName)) {
      locale = parentName;
    }
    try {
      const raw = await fs.readFile(file, 'utf8');
      const parsed = JSON.parse(raw);
      const flat = flattenJsonTranslations(parsed);
      return { locale, flat };
    } catch {
      return null;
    }
  });

  for (const item of localeResults) {
    if (!item || Object.keys(item.flat).length === 0) continue;
    const prev = byLocale.get(item.locale) ?? {};
    byLocale.set(item.locale, { ...prev, ...item.flat });
    for (const k of Object.keys(item.flat)) allKeys.add(k);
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

export async function discoverFrontendRoots(absRoot: string): Promise<string[]> {
  const candidates: string[] = [];

  for (const rel of ['src', 'app', 'pages', 'public/locales', 'locales', 'i18n']) {
    const full = path.join(absRoot, rel);
    if (await pathExists(full)) candidates.push(full);
  }

  // Monorepo support: apps/* and packages/*
  for (const groupDir of ['apps', 'packages']) {
    const groupPath = path.join(absRoot, groupDir);
    try {
      const entries = await fs.readdir(groupPath, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || IGNORED_DIRS.has(entry.name)) continue;
        const pkgDir = path.join(groupPath, entry.name);
        let foundSub = false;
        for (const sub of ['src', 'app', 'pages', 'public/locales']) {
          const full = path.join(pkgDir, sub);
          if (await pathExists(full)) {
            candidates.push(full);
            foundSub = true;
          }
        }
        if (!foundSub) {
          candidates.push(pkgDir);
        }
      }
    } catch {
      // no monorepo folder
    }
  }

  if (candidates.length === 0) {
    return [absRoot];
  }

  // Deduplicate and drop paths whose ancestor is already in the list
  const sorted = [...new Set(candidates.map((p) => path.resolve(p)))].sort(
    (a, b) => a.length - b.length
  );
  const deduped: string[] = [];
  for (const p of sorted) {
    const covered = deduped.some(
      (parent) => p === parent || p.startsWith(parent + path.sep)
    );
    if (!covered) deduped.push(p);
  }
  return deduped;
}

export async function scanFrontendProject(absRoot: string): Promise<{
  routes: FrontendRouteInfo[];
  pagesAndComponents: AppMap['pagesAndComponents'];
  invokeEdges: FrontendInvokeEdge[];
  httpEndpoints: HttpEndpointCall[];
  testIds: Array<{ id: string; file: string }>;
  i18nLocales: string[];
  i18nEntries: I18nEntry[];
  i18nAliases: Record<string, string[]>;
  navigationGraph: NavigationNode[];
}> {
  const roots = await discoverFrontendRoots(absRoot);
  const exts = new Set(['.json', '.ts', '.tsx', '.js', '.jsx', '.vue', '.svelte']);

  const groupedList = await Promise.all(roots.map((r) => walkFilesGrouped(r, exts)));
  const jsonSet = new Set<string>();
  const feSet = new Set<string>();

  for (const grouped of groupedList) {
    for (const f of grouped.get('.json') ?? []) jsonSet.add(f);
    for (const ext of ['.ts', '.tsx', '.js', '.jsx', '.vue', '.svelte']) {
      for (const f of grouped.get(ext) ?? []) feSet.add(f);
    }
  }

  const [i18nData, parsedFeBatches] = await Promise.all([
    scanI18nLocalesFromFiles([...jsonSet]),
    mapConcurrent([...feSet], 32, async (file) => {
      const content = await fs.readFile(file, 'utf8').catch(() => '');
      const rel = path.relative(absRoot, file).replace(/\\/g, '/');
      return { rel, parsed: parseFrontendFile(content, rel) };
    }),
  ]);

  const routes: FrontendRouteInfo[] = [];
  const allTestIds: Array<{ id: string; file: string }> = [];
  const invokeEdges: FrontendInvokeEdge[] = [];
  const httpEndpoints: HttpEndpointCall[] = [];
  const pagesAndComponents: AppMap['pagesAndComponents'] = [];
  const navigationGraph: NavigationNode[] = [];
  const seenNavIds = new Set<string>();

  for (const { rel, parsed } of parsedFeBatches) {
    routes.push(...parsed.routes);
    for (const id of parsed.testIds) {
      allTestIds.push({ id, file: rel });
    }
    invokeEdges.push(...parsed.invokes);
    httpEndpoints.push(...parsed.httpEndpoints);

    const invokedCommands = [...new Set(parsed.invokes.map((e) => e.command))];

    if (
      parsed.testIds.length > 0 ||
      invokedCommands.length > 0 ||
      parsed.httpEndpoints.length > 0 ||
      parsed.isViewFile
    ) {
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

  return {
    routes,
    pagesAndComponents,
    invokeEdges,
    httpEndpoints,
    testIds: allTestIds,
    i18nLocales: i18nData.i18nLocales,
    i18nEntries: i18nData.i18nEntries,
    i18nAliases: i18nData.i18nAliases,
    navigationGraph,
  };
}

export function httpEndpointsToCommands(endpoints: HttpEndpointCall[]): ProjectCommandInfo[] {
  const seen = new Set<string>();
  const out: ProjectCommandInfo[] = [];
  for (const ep of endpoints) {
    const key = `${ep.method} ${ep.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      name: key,
      kind: 'http',
      file: ep.file,
      line: ep.line,
    });
  }
  return out;
}

export async function saveAppMapIfRequested(
  absRoot: string,
  appMap: AppMap,
  saveToFile?: boolean
): Promise<string | undefined> {
  if (!saveToFile) return undefined;
  const outDir = path.join(absRoot, '.pushme');
  await fs.mkdir(outDir, { recursive: true });
  const savedPath = path.join(outDir, 'app-map.json');
  await fs.writeFile(savedPath, JSON.stringify(appMap, null, 2), 'utf8');
  return savedPath;
}

export function formatAppMapMarkdown(
  map: AppMap,
  options: { detail?: 'compact' | 'full' } = {}
): string {
  const detail = options.detail ?? 'compact';
  const isCompact = detail === 'compact';
  const lines: string[] = [];
  const kindLabel =
    map.projectType === 'tauri'
      ? `Tauri App Map`
      : map.projectType === 'electron'
      ? `Electron App Map`
      : map.projectType === 'web'
      ? `Web App Map`
      : `App Map`;
  const fw = map.framework ? ` (${map.framework})` : '';
  lines.push(`# ${kindLabel}: ${map.appName ?? path.basename(map.projectRoot)}${fw}`);
  lines.push(`Root: \`${map.projectRoot}\``);

  if (map.projectType === 'tauri' || map.projectType === 'electron' || map.windows.length > 0) {
    lines.push(`\n## Windows (${map.windows.length})`);
    if (map.windows.length === 0) {
      lines.push(
        map.projectType === 'tauri'
          ? '- (none found in tauri.conf.json)'
          : '- (none statically detected)'
      );
    } else {
      for (const w of map.windows) {
        lines.push(
          `- **${w.label}**${w.title ? ` "${w.title}"` : ''}${w.width && w.height ? ` (${w.width}x${w.height})` : ''}${w.url ? ` -> ${w.url}` : ''}`
        );
      }
    }
  }

  const routeLimit = isCompact ? 15 : 40;
  lines.push(`\n## Frontend Routes (${map.routes.length})`);
  if (map.routes.length === 0) {
    lines.push('- (no static routes detected; app uses state/tab navigation — see Navigation Graph below)');
  } else {
    for (const r of map.routes.slice(0, routeLimit)) {
      lines.push(`- \`${r.path}\`${r.component ? ` -> ${r.component}` : ''} (${r.file})`);
    }
    if (map.routes.length > routeLimit) {
      lines.push(`- ... (+${map.routes.length - routeLimit} more routes)`);
    }
  }

  const navLimit = isCompact ? 20 : 45;
  const navIpcLimit = isCompact ? 3 : 5;
  lines.push(`\n## UI Navigation & Modal Graph (${map.navigationGraph.length})`);
  if (map.navigationGraph.length === 0) {
    lines.push('- (none detected)');
  } else {
    for (const n of map.navigationGraph.slice(0, navLimit)) {
      const cmds =
        n.invokedCommands.length > 0 ? ` | IPC: ${n.invokedCommands.slice(0, navIpcLimit).join(', ')}` : '';
      lines.push(`- [${n.kind}] **${n.label ?? n.id}** (\`${n.file}\`)${cmds}`);
    }
    if (map.navigationGraph.length > navLimit) {
      lines.push(`- ... (+${map.navigationGraph.length - navLimit} more views/modals)`);
    }
  }

  lines.push(`\n## i18n Locales & Bidirectional Aliases`);
  if (map.i18nLocales.length === 0) {
    lines.push('- (no locale JSON files detected)');
  } else {
    lines.push(`- Locales (${map.i18nLocales.length}): ${map.i18nLocales.join(', ')}`);
    lines.push(
      `- Keys indexed: ${map.i18nEntries.length} | Bidirectional phrase aliases: ${Object.keys(map.i18nAliases).length}`
    );
  }

  const cmdTitle =
    map.projectType === 'tauri'
      ? 'Rust Tauri Commands'
      : map.projectType === 'electron'
      ? 'Electron IPC Channels'
      : 'HTTP API Endpoints';
  const cmdLimit = isCompact ? 20 : 50;
  lines.push(`\n## ${cmdTitle} (${map.commands.length})`);
  if (map.commands.length === 0) {
    lines.push('- (none detected)');
  } else if (isCompact) {
    const names = map.commands.slice(0, cmdLimit).map((c) => `\`${c.name}\``);
    const extra = map.commands.length > cmdLimit ? ` (+${map.commands.length - cmdLimit} more)` : '';
    lines.push(`- ${names.join(', ')}${extra}`);
  } else {
    for (const c of map.commands.slice(0, cmdLimit)) {
      lines.push(`- \`${c.name}${c.params !== undefined ? `(${c.params})` : ''}\` (${c.file}:${c.line})`);
    }
  }

  lines.push(`\n## UI -> IPC / Bridge Call Sites (${map.invokeEdges.length} call sites)`);
  const byFile = new Map<string, Set<string>>();
  for (const edge of map.invokeEdges) {
    const s = byFile.get(edge.file) ?? new Set<string>();
    s.add(edge.command);
    byFile.set(edge.file, s);
  }
  const siteFileLimit = isCompact ? 12 : 35;
  const siteCmdLimit = isCompact ? 6 : 100;
  if (byFile.size === 0) {
    lines.push('- (no invoke() calls found)');
  } else {
    const entries = [...byFile.entries()];
    for (const [file, cmds] of entries.slice(0, siteFileLimit)) {
      const cmdArr = [...cmds];
      const shown = cmdArr.slice(0, siteCmdLimit).map((c) => `\`${c}\``).join(', ');
      const extra = cmdArr.length > siteCmdLimit ? `, ... (+${cmdArr.length - siteCmdLimit})` : '';
      lines.push(`- \`${file}\` -> ${shown}${extra}`);
    }
    if (entries.length > siteFileLimit) {
      lines.push(`- ... (+${entries.length - siteFileLimit} more call-site files)`);
    }
  }

  const testIdLimit = isCompact ? 20 : 50;
  lines.push(`\n## Known data-testid Anchors (${map.testIds.length})`);
  if (map.testIds.length === 0) {
    lines.push('- (none found; AI will use ARIA role + accessible name + i18n aliases)');
  } else if (isCompact) {
    const shown = map.testIds.slice(0, testIdLimit).map((t) => `\`${t.id}\``).join(', ');
    const extra = map.testIds.length > testIdLimit ? ` (+${map.testIds.length - testIdLimit} more)` : '';
    lines.push(`- ${shown}${extra}`);
  } else {
    for (const t of map.testIds.slice(0, testIdLimit)) {
      lines.push(`- \`${t.id}\` (${t.file})`);
    }
  }

  if (isCompact) {
    lines.push(
      '\n_Compact summary (full AppMap loaded into session context for i18n/healing). Pass detail="full" or saveToFile=true for full listing._'
    );
  }

  return lines.join('\n');
}
