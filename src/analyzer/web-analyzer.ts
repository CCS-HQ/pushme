import path from 'node:path';
import type { AppMap, FrontendRouteInfo } from '../types.js';
import {
  discoverFrontendRoots,
  formatAppMapMarkdown,
  httpEndpointsToCommands,
  pathExists,
  readPackageJson,
  saveAppMapIfRequested,
  scanFrontendProject,
  walkFilesGrouped,
} from './common.js';

export async function detectWebFramework(absRoot: string): Promise<string> {
  for (const cfg of ['next.config.js', 'next.config.mjs', 'next.config.ts']) {
    if (await pathExists(path.join(absRoot, cfg))) return 'nextjs';
  }
  for (const cfg of ['nuxt.config.ts', 'nuxt.config.js']) {
    if (await pathExists(path.join(absRoot, cfg))) return 'nuxt';
  }
  for (const cfg of ['svelte.config.js', 'svelte.config.ts']) {
    if (await pathExists(path.join(absRoot, cfg))) return 'sveltekit';
  }

  const pkg = await readPackageJson(absRoot);
  if (pkg) {
    const allDeps = {
      ...((pkg.dependencies ?? {}) as Record<string, unknown>),
      ...((pkg.devDependencies ?? {}) as Record<string, unknown>),
    };
    if (allDeps.next) return 'nextjs';
    if (allDeps.nuxt) return 'nuxt';
    if (allDeps['@sveltejs/kit']) return 'sveltekit';
    if (allDeps['@tanstack/react-router']) return 'tanstack-router';
    if (allDeps['react-router'] || allDeps['react-router-dom']) return 'react-router';
    if (allDeps.vue) return 'vue';
    if (allDeps.react) return 'react';
    if (allDeps.vite) return 'vite';
  }

  for (const cfg of ['vite.config.ts', 'vite.config.js', 'vite.config.mjs']) {
    if (await pathExists(path.join(absRoot, cfg))) return 'vite';
  }
  return 'web';
}

function filePathToWebRoute(relFromRouterDir: string): string {
  let clean = relFromRouterDir.replace(/\\/g, '/');
  clean = clean.replace(/\.(tsx|jsx|ts|js|vue|svelte)$/i, '');
  clean = clean.replace(/(?:^|\/)(?:page|index)$/i, '');
  // Strip Next.js route groups like (dashboard)
  const segments = clean
    .split('/')
    .filter((s) => s.length > 0 && !/^\([^)]+\)$/.test(s))
    .map((s) => (s.startsWith('$') ? `:${s.slice(1)}` : s));
  return '/' + segments.join('/');
}

async function scanFileBasedRoutes(absRoot: string): Promise<FrontendRouteInfo[]> {
  const roots = await discoverFrontendRoots(absRoot);
  const exts = new Set(['.tsx', '.jsx', '.ts', '.js', '.vue', '.svelte']);
  const routes: FrontendRouteInfo[] = [];
  const seen = new Set<string>();

  for (const root of roots) {
    const baseName = path.basename(root);
    const parentName = path.basename(path.dirname(root));
    const grouped = await walkFilesGrouped(root, exts);
    const allFiles = [...grouped.values()].flat();

    for (const file of allFiles) {
      const relRoot = path.relative(absRoot, file).replace(/\\/g, '/');
      const relInside = path.relative(root, file).replace(/\\/g, '/');
      const fileBase = path.basename(file, path.extname(file));

      let routePath: string | null = null;
      if (baseName === 'app' || relInside.startsWith('app/')) {
        if (/^page$/i.test(fileBase)) {
          const sub = relInside.startsWith('app/') ? relInside.slice(4) : relInside;
          routePath = filePathToWebRoute(sub);
        }
      } else if (baseName === 'pages' || relInside.startsWith('pages/')) {
        if (!fileBase.startsWith('_') && !relInside.includes('/api/') && !relInside.startsWith('api/')) {
          const sub = relInside.startsWith('pages/') ? relInside.slice(6) : relInside;
          routePath = filePathToWebRoute(sub);
        }
      } else if (relInside.startsWith('routes/') && !fileBase.startsWith('__')) {
        routePath = filePathToWebRoute(relInside.slice(7));
      } else if (parentName === 'src' && baseName === 'routes' && !fileBase.startsWith('__')) {
        routePath = filePathToWebRoute(relInside);
      }

      if (routePath && !seen.has(routePath)) {
        seen.add(routePath);
        routes.push({ path: routePath, file: relRoot });
      }
    }
  }

  return routes;
}

export async function analyzeWebProject(
  projectRoot: string,
  options: { saveToFile?: boolean; detail?: 'compact' | 'full' } = {}
): Promise<{ appMap: AppMap; markdownSummary: string; savedPath?: string }> {
  const absRoot = path.resolve(projectRoot);
  const [pkg, framework, fileRoutes, fe] = await Promise.all([
    readPackageJson(absRoot),
    detectWebFramework(absRoot),
    scanFileBasedRoutes(absRoot),
    scanFrontendProject(absRoot),
  ]);

  const appName = typeof pkg?.name === 'string' ? pkg.name : undefined;

  // Merge file-based routes with code-declared routes
  const mergedRoutes = [...fe.routes];
  const seenRoutePaths = new Set(mergedRoutes.map((r) => r.path));
  const mergedNav = [...fe.navigationGraph];
  const seenNav = new Set(mergedNav.map((n) => n.id));

  for (const r of fileRoutes) {
    if (!seenRoutePaths.has(r.path)) {
      seenRoutePaths.add(r.path);
      mergedRoutes.push(r);
    }
    const navId = `route:${r.path}`;
    if (!seenNav.has(navId)) {
      seenNav.add(navId);
      mergedNav.push({
        id: navId,
        label: r.path,
        kind: 'route',
        file: r.file,
        invokedCommands: [],
        triggers: [],
      });
    }
  }

  const appMap: AppMap = {
    projectRoot: absRoot,
    scannedAt: new Date().toISOString(),
    appName,
    projectType: 'web',
    framework,
    windows: [],
    commands: httpEndpointsToCommands(fe.httpEndpoints),
    routes: mergedRoutes,
    pagesAndComponents: fe.pagesAndComponents,
    invokeEdges: fe.invokeEdges,
    testIds: fe.testIds,
    i18nLocales: fe.i18nLocales,
    i18nEntries: fe.i18nEntries,
    i18nAliases: fe.i18nAliases,
    navigationGraph: mergedNav,
  };

  const savedPath = await saveAppMapIfRequested(absRoot, appMap, options.saveToFile);
  const markdownSummary = formatAppMapMarkdown(appMap, { detail: options.detail ?? 'compact' });
  return { appMap, markdownSummary, savedPath };
}
