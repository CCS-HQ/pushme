import path from 'node:path';
import type { AppMap, ProjectType } from '../types.js';
import { formatAppMapMarkdown, pathExists, readPackageJson } from './common.js';
import { analyzeElectronProject, isElectronProject } from './electron-analyzer.js';
import { analyzeTauriProject, isTauriProject } from './tauri-analyzer.js';
import { analyzeWebProject } from './web-analyzer.js';

export { formatAppMapMarkdown };

export async function detectProjectType(projectRoot: string): Promise<ProjectType> {
  const absRoot = path.resolve(projectRoot);
  if (await isTauriProject(absRoot)) return 'tauri';
  if (await isElectronProject(absRoot)) return 'electron';

  if (
    (await readPackageJson(absRoot)) !== null ||
    (await pathExists(path.join(absRoot, 'index.html'))) ||
    (await pathExists(path.join(absRoot, 'apps')))
  ) {
    return 'web';
  }
  return 'unknown';
}

export async function analyzeProject(
  projectRoot: string,
  options: { saveToFile?: boolean; appType?: 'auto' | 'tauri' | 'electron' | 'web'; detail?: 'compact' | 'full' } = {}
): Promise<{ appMap: AppMap; markdownSummary: string; savedPath?: string }> {
  const absRoot = path.resolve(projectRoot);
  const kind =
    options.appType && options.appType !== 'auto'
      ? options.appType
      : await detectProjectType(absRoot);

  if (kind === 'tauri') {
    return await analyzeTauriProject(absRoot, options);
  }
  if (kind === 'electron') {
    return await analyzeElectronProject(absRoot, options);
  }
  return await analyzeWebProject(absRoot, options);
}
