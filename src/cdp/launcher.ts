import { spawn, execFile, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createSandbox, type SandboxHandle } from '../sandbox/sandbox-manager.js';
import type { CdpTarget, SandboxConfig, TargetKind } from '../types.js';

export interface LaunchOptions {
  /** Target platform/runtime kind (default: 'auto') */
  targetKind?: TargetKind;
  /** Target URL for Web/SPA mode (used when targetKind resolves to 'web') */
  url?: string;
  /** Run Web browser in headless mode (default: true for 'web') */
  headless?: boolean;
  /** Explicit Chromium/Edge/Chrome binary path for Web mode */
  browserPath?: string;
  /** Path to Tauri/Electron desktop .exe (or Chromium binary) */
  exePath?: string;
  /** Optional shell command to start app (e.g., "pnpm tauri dev" or "npx electron .") */
  command?: string;
  /** Arguments passed to exePath */
  args?: string[];
  /** Working directory */
  cwd?: string;
  /** Extra environment variables */
  env?: Record<string, string>;
  /** Test data sandbox configuration (user dir isolation, seeded fixtures, host backup/restore) */
  sandbox?: SandboxConfig;
  /** Explicit CDP port; if omitted, an available localhost port is chosen automatically */
  cdpPort?: number;
  /**
   * Isolate WebView2 / Browser / Electron user data directory (default: true).
   * CRITICAL on Windows: WebView2/Chromium ignores --remote-debugging-port if another process
   * is already using the same user data folder.
   */
  isolateProfile?: boolean;
  /** Custom user data directory path (overrides temp isolated profile) */
  userDataDir?: string;
  /** Max time to wait for CDP endpoint & first page target */
  startupTimeoutMs?: number;
  /** Optional URL substring filter for initial CDP target matching */
  urlIncludes?: string;
}

export interface LaunchedAppHandle {
  targetKind: 'tauri' | 'electron' | 'web';
  pid: number;
  cdpPort: number;
  host: string;
  targets: CdpTarget[];
  process: ChildProcess;
  tempProfileDir?: string;
  sandboxRoot?: string;
  getLogs: () => { stdout: string[]; stderr: string[] };
  terminate: () => Promise<void>;
}

const MAX_LOG_LINES = 200;

const CHROMIUM_CANDIDATES: Record<string, string[]> = {
  win32: [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    ...(process.env.LOCALAPPDATA
      ? [
          path.join(process.env.LOCALAPPDATA, 'Google\\Chrome\\Application\\chrome.exe'),
          path.join(process.env.LOCALAPPDATA, 'Microsoft\\Edge\\Application\\msedge.exe'),
        ]
      : []),
  ],
  darwin: [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ],
  linux: [
    'google-chrome',
    'google-chrome-stable',
    'chromium',
    'chromium-browser',
    'microsoft-edge',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/microsoft-edge',
  ],
};

async function isExecutableAccessible(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function resolveFromPath(binName: string): Promise<string | null> {
  const pathEnv = process.env.PATH ?? '';
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, binName);
    if (await isExecutableAccessible(candidate)) {
      return candidate;
    }
  }
  return null;
}

export async function findChromiumBinary(preferredPath?: string): Promise<string> {
  const explicit = [
    preferredPath,
    process.env.PUSHME_BROWSER_PATH,
    process.env.CHROME_PATH,
  ].filter((p): p is string => Boolean(p && p.trim().length > 0));

  for (const candidate of explicit) {
    if (path.isAbsolute(candidate) || candidate.includes('/') || candidate.includes('\\')) {
      if (await isExecutableAccessible(candidate)) return path.resolve(candidate);
    } else {
      const resolved = await resolveFromPath(candidate);
      if (resolved) return resolved;
    }
  }

  const candidates = CHROMIUM_CANDIDATES[process.platform] ?? CHROMIUM_CANDIDATES.linux;
  for (const candidate of candidates) {
    if (path.isAbsolute(candidate)) {
      if (await isExecutableAccessible(candidate)) return candidate;
    } else {
      const resolved = await resolveFromPath(candidate);
      if (resolved) return resolved;
    }
  }

  throw new Error(
    'No Chrome, Edge, or Chromium binary found for Web mode. Install Edge/Chrome or set PUSHME_BROWSER_PATH / --browser-path <path>.'
  );
}

export async function findFreePort(host = '127.0.0.1'): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, host, () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close(() => reject(new Error('Failed to resolve ephemeral port')));
        return;
      }
      const { port } = addr;
      server.close(() => resolve(port));
    });
  });
}

export function filterAndSortCdpTargets(targets: CdpTarget[]): CdpTarget[] {
  const filtered = targets.filter((t) => {
    if (t.type !== 'page') return false;
    if (!t.webSocketDebuggerUrl) return false;
    const url = t.url ?? '';
    if (
      url.startsWith('devtools://') ||
      url.startsWith('edge://devtools') ||
      url.startsWith('chrome-devtools://') ||
      url.startsWith('chrome-extension://') ||
      url.startsWith('chrome://')
    ) {
      return false;
    }
    if (/^DevTools\b/i.test(t.title ?? '')) return false;
    return true;
  });

  // Prefer real loaded pages over initial about:blank tabs
  return filtered.sort((a, b) => {
    const aBlank = /^about:blank(?:[?#].*)?$/i.test(a.url ?? '');
    const bBlank = /^about:blank(?:[?#].*)?$/i.test(b.url ?? '');
    if (aBlank === bBlank) return 0;
    return aBlank ? 1 : -1;
  });
}

export async function listCdpTargets(port: number, host = '127.0.0.1'): Promise<CdpTarget[]> {
  const url = `http://${host}:${port}/json/list`;
  const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
  if (!res.ok) {
    throw new Error(`Failed to fetch CDP targets from ${url}: HTTP ${res.status}`);
  }
  const targets = (await res.json()) as CdpTarget[];
  return filterAndSortCdpTargets(targets);
}

export async function waitForCdpTargets(
  port: number,
  options: {
    host?: string;
    timeoutMs?: number;
    urlIncludes?: string;
    requireNonBlank?: boolean;
    shouldAbort?: () => string | null;
  } = {}
): Promise<CdpTarget[]> {
  const host = options.host ?? '127.0.0.1';
  const timeoutMs = options.timeoutMs ?? 20_000;
  const deadline = Date.now() + timeoutMs;

  let lastError = 'CDP endpoint did not respond';
  let delayMs = 30;

  while (Date.now() < deadline) {
    const abortReason = options.shouldAbort?.();
    if (abortReason) {
      throw new Error(abortReason);
    }

    try {
      const targets = await listCdpTargets(port, host);
      let matched = options.urlIncludes
        ? targets.filter((t) => t.url.includes(options.urlIncludes!))
        : targets;

      if (options.requireNonBlank) {
        matched = matched.filter((t) => !/^about:blank(?:[?#].*)?$/i.test(t.url ?? ''));
      }

      if (matched.length > 0) {
        return matched;
      }
      lastError = 'CDP endpoint is up, waiting for a page target';
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }

    await new Promise((r) => setTimeout(r, delayMs));
    delayMs = Math.min(150, Math.round(delayMs * 1.5));
  }

  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for CDP on ${host}:${port}. Last status: ${lastError}`
  );
}

function killProcessTree(pid: number): Promise<void> {
  if (process.platform === 'win32') {
    return new Promise((resolve) => {
      execFile('taskkill', ['/pid', String(pid), '/t', '/f'], () => resolve());
    });
  }
  return new Promise((resolve) => {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // already exited
      }
    }
    resolve();
  });
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

export async function resolveTargetKind(
  options: LaunchOptions
): Promise<'tauri' | 'electron' | 'web' | 'cdp'> {
  if (options.targetKind === 'native') {
    throw new Error('Native targets use SurfaceDriver rather than CDP resolveTargetKind.');
  }
  if (options.targetKind && options.targetKind !== 'auto') {
    return options.targetKind;
  }
  if (options.url && !options.exePath && !options.command) {
    return 'web';
  }
  if (options.exePath || options.command) {
    const baseDir = options.cwd ?? (options.exePath ? path.dirname(options.exePath) : process.cwd());
    if (
      (await pathExists(path.join(baseDir, 'src-tauri', 'tauri.conf.json'))) ||
      (await pathExists(path.join(baseDir, 'tauri.conf.json')))
    ) {
      return 'tauri';
    }
    if (/\belectron\b/i.test(options.exePath ?? '') || /\belectron\b/i.test(options.command ?? '')) {
      return 'electron';
    }
    try {
      const pkgRaw = await fs.readFile(path.join(baseDir, 'package.json'), 'utf8');
      const pkg = JSON.parse(pkgRaw) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      if (pkg.dependencies?.electron || pkg.devDependencies?.electron) {
        return 'electron';
      }
    } catch {
      // ignore missing/invalid package.json
    }
    return 'tauri';
  }
  if (options.cdpPort) {
    return 'cdp';
  }
  return 'tauri';
}

function buildBaseEnv(
  sandboxHandle: SandboxHandle | undefined,
  extraEnv: Record<string, string> | undefined
): Record<string, string> {
  const baseEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === 'string') baseEnv[k] = v;
  }
  if (sandboxHandle) {
    Object.assign(baseEnv, sandboxHandle.envOverrides);
  }
  if (extraEnv) {
    Object.assign(baseEnv, extraEnv);
  }
  if (process.platform === 'darwin' && baseEnv.PUSHME_SILENT === undefined) {
    baseEnv.PUSHME_SILENT = '1';
  }
  return baseEnv;
}

async function spawnAndMonitorApp(params: {
  targetKind: 'tauri' | 'electron' | 'web';
  host: string;
  cdpPort: number;
  spawnExe?: string;
  spawnArgs?: string[];
  spawnCommand?: string;
  cwd: string;
  env: Record<string, string>;
  tempProfileDir?: string;
  sandboxHandle?: SandboxHandle;
  startupTimeoutMs?: number;
  urlIncludes?: string;
  requireNonBlank?: boolean;
  windowsHide?: boolean;
}): Promise<LaunchedAppHandle> {
  const detached = process.platform !== 'win32';
  const child = params.spawnExe
    ? spawn(params.spawnExe, params.spawnArgs ?? [], {
        cwd: params.cwd,
        env: params.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: params.windowsHide ?? false,
        detached,
      })
    : spawn(params.spawnCommand!, {
        cwd: params.cwd,
        env: params.env,
        shell: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: params.windowsHide ?? false,
        detached,
      });

  const stdout: string[] = [];
  const stderr: string[] = [];
  let exitedCode: number | null = null;
  let spawnError: Error | null = null;

  const pushLog = (buf: string[], chunk: Buffer) => {
    const lines = chunk.toString('utf8').split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      buf.push(line);
      if (buf.length > MAX_LOG_LINES) buf.shift();
    }
  };

  child.stdout?.on('data', (chunk: Buffer) => pushLog(stdout, chunk));
  child.stderr?.on('data', (chunk: Buffer) => pushLog(stderr, chunk));
  child.once('error', (err) => {
    spawnError = err;
  });
  child.once('exit', (code) => {
    exitedCode = code ?? 0;
  });

  const terminate = async () => {
    if (child.pid && exitedCode === null) {
      await killProcessTree(child.pid);
    }
    if (params.tempProfileDir || params.sandboxHandle) {
      // Wait briefly for browser/WebView file handles to release on Windows
      await new Promise((r) => setTimeout(r, 300));
    }
    if (params.tempProfileDir) {
      await fs.rm(params.tempProfileDir, { recursive: true, force: true }).catch(() => {});
    }
    if (params.sandboxHandle) {
      await params.sandboxHandle.restore();
    }
  };

  let targets: CdpTarget[] = [];
  try {
    targets = await waitForCdpTargets(params.cdpPort, {
      host: params.host,
      timeoutMs: params.startupTimeoutMs ?? 25_000,
      urlIncludes: params.urlIncludes,
      requireNonBlank: params.requireNonBlank,
      shouldAbort: () => {
        if (spawnError) {
          return `Failed to spawn ${params.targetKind} process: ${spawnError.message}`;
        }
        if (exitedCode !== null) {
          const tail = [...stderr.slice(-12), ...stdout.slice(-10)].join('\n');
          return `Process exited early with code ${exitedCode} before ${params.targetKind} CDP became ready.${
            tail ? `\nProcess output:\n${tail}` : ''
          }`;
        }
        return null;
      },
    });
  } catch (err) {
    const tail = [...stderr.slice(-15), ...stdout.slice(-15)].join('\n');
    await terminate();
    if (err instanceof Error && tail && !err.message.includes('Process output:')) {
      throw new Error(`${err.message}\nProcess output:\n${tail}`);
    }
    throw err;
  }

  return {
    targetKind: params.targetKind,
    pid: child.pid ?? -1,
    cdpPort: params.cdpPort,
    host: params.host,
    targets,
    process: child,
    tempProfileDir: params.tempProfileDir,
    sandboxRoot: params.sandboxHandle?.rootDir,
    getLogs: () => ({ stdout: [...stdout], stderr: [...stderr] }),
    terminate,
  };
}

export async function launchWebTarget(options: LaunchOptions): Promise<LaunchedAppHandle> {
  if (!options.url) {
    throw new Error('Web mode requires "url" (e.g. http://localhost:3000).');
  }

  const host = '127.0.0.1';
  const cdpPort = options.cdpPort ?? (await findFreePort(host));
  const isolateProfile = options.isolateProfile ?? true;
  const headless = options.headless !== false;

  const browserExe = await findChromiumBinary(options.browserPath ?? options.exePath);

  let sandboxHandle: SandboxHandle | undefined;
  if (options.sandbox) {
    sandboxHandle = await createSandbox(options.sandbox);
  }

  let tempProfileDir: string | undefined;
  let userDataDir = options.userDataDir;
  if (!userDataDir && isolateProfile) {
    tempProfileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pushme-browser-'));
    userDataDir = tempProfileDir;
  }

  const baseEnv = buildBaseEnv(sandboxHandle, options.env);
  const browserArgs = [
    ...(headless ? ['--headless=new'] : []),
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--window-size=1280,800',
    `--remote-debugging-port=${cdpPort}`,
    ...(userDataDir ? [`--user-data-dir=${userDataDir}`] : []),
    ...(options.args ?? []),
    options.url,
  ];

  const isHttpTarget = /^https?:\/\//i.test(options.url);
  return await spawnAndMonitorApp({
    targetKind: 'web',
    host,
    cdpPort,
    spawnExe: browserExe,
    spawnArgs: browserArgs,
    cwd: options.cwd ?? process.cwd(),
    env: baseEnv,
    tempProfileDir,
    sandboxHandle,
    startupTimeoutMs: options.startupTimeoutMs ?? 20_000,
    urlIncludes: options.urlIncludes,
    requireNonBlank: isHttpTarget,
    windowsHide: headless,
  });
}

export async function launchElectronApp(options: LaunchOptions): Promise<LaunchedAppHandle> {
  if (!options.exePath && !options.command) {
    throw new Error('Either exePath or command must be provided to launch the Electron app.');
  }

  const host = '127.0.0.1';
  const cdpPort = options.cdpPort ?? (await findFreePort(host));
  const isolateProfile = options.isolateProfile ?? true;

  let sandboxHandle: SandboxHandle | undefined;
  if (options.sandbox) {
    sandboxHandle = await createSandbox(options.sandbox);
  }

  let tempProfileDir: string | undefined;
  let userDataDir = options.userDataDir;
  if (!userDataDir && isolateProfile) {
    tempProfileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pushme-electron-'));
    userDataDir = tempProfileDir;
  }

  const baseEnv = buildBaseEnv(sandboxHandle, options.env);
  baseEnv.PUSHME_CDP_PORT = String(cdpPort);
  if (userDataDir) {
    baseEnv.ELECTRON_USER_DATA_DIR = userDataDir;
  }

  const cwd = options.cwd ?? (options.exePath ? path.dirname(options.exePath) : process.cwd());

  if (options.exePath) {
    const args = [...(options.args ?? [])];
    if (!args.some((a) => a.startsWith('--remote-debugging-port'))) {
      args.push(`--remote-debugging-port=${cdpPort}`);
    }
    if (userDataDir && !args.some((a) => a.startsWith('--user-data-dir'))) {
      args.push(`--user-data-dir=${userDataDir}`);
    }
    return await spawnAndMonitorApp({
      targetKind: 'electron',
      host,
      cdpPort,
      spawnExe: options.exePath,
      spawnArgs: args,
      cwd,
      env: baseEnv,
      tempProfileDir,
      sandboxHandle,
      startupTimeoutMs: options.startupTimeoutMs ?? 25_000,
      urlIncludes: options.urlIncludes,
    });
  }

  let cmd = options.command!.trim();
  const cdpFlag = `--remote-debugging-port=${cdpPort}`;
  const profileFlag = userDataDir ? `--user-data-dir="${userDataDir}"` : '';
  const hasCdpFlag = cmd.includes('--remote-debugging-port');

  if (!hasCdpFlag) {
    const isPkgScript = /^(?:pnpm|npm|yarn|bun)\s+/i.test(cmd);
    if (isPkgScript) {
      const separator = /\s+--\s+/.test(cmd) ? ' ' : ' -- ';
      cmd = `${cmd}${separator}${cdpFlag}${profileFlag ? ` ${profileFlag}` : ''}`;
    } else {
      cmd = `${cmd} ${cdpFlag}${profileFlag ? ` ${profileFlag}` : ''}`;
    }
  }

  return await spawnAndMonitorApp({
    targetKind: 'electron',
    host,
    cdpPort,
    spawnCommand: cmd,
    cwd,
    env: baseEnv,
    tempProfileDir,
    sandboxHandle,
    startupTimeoutMs: options.startupTimeoutMs ?? 25_000,
    urlIncludes: options.urlIncludes,
  });
}

export async function launchTauriApp(options: LaunchOptions): Promise<LaunchedAppHandle> {
  if (!options.exePath && !options.command) {
    throw new Error('Either exePath or command must be provided to launch the Tauri app.');
  }

  const host = '127.0.0.1';
  const cdpPort = options.cdpPort ?? (await findFreePort(host));
  const isolateProfile = options.isolateProfile ?? true;

  let sandboxHandle: SandboxHandle | undefined;
  if (options.sandbox) {
    const effectiveSandbox: SandboxConfig =
      process.platform === 'win32'
        ? {
            ...options.sandbox,
            preserveUserProfile: options.sandbox.preserveUserProfile ?? true,
          }
        : options.sandbox;
    sandboxHandle = await createSandbox(effectiveSandbox);
  }

  let tempProfileDir: string | undefined;
  let userDataDir = options.userDataDir;

  if (!userDataDir && isolateProfile) {
    tempProfileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pushme-wv2-'));
    userDataDir = tempProfileDir;
  }

  const baseEnv = buildBaseEnv(sandboxHandle, options.env);
  const existingWvArgs = baseEnv.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS?.trim();
  const cdpFlag = `--remote-debugging-port=${cdpPort}`;
  baseEnv.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = existingWvArgs
    ? `${existingWvArgs} ${cdpFlag}`
    : cdpFlag;

  if (userDataDir) {
    baseEnv.WEBVIEW2_USER_DATA_FOLDER = userDataDir;
  }

  const cwd = options.cwd ?? (options.exePath ? path.dirname(options.exePath) : process.cwd());

  return await spawnAndMonitorApp({
    targetKind: 'tauri',
    host,
    cdpPort,
    spawnExe: options.exePath,
    spawnArgs: options.args ?? [],
    spawnCommand: options.command,
    cwd,
    env: baseEnv,
    tempProfileDir,
    sandboxHandle,
    startupTimeoutMs: options.startupTimeoutMs ?? 25_000,
    urlIncludes: options.urlIncludes,
  });
}

export async function launchTarget(options: LaunchOptions): Promise<LaunchedAppHandle> {
  const kind = await resolveTargetKind(options);
  if (kind === 'web') {
    return await launchWebTarget(options);
  }
  if (kind === 'electron') {
    return await launchElectronApp(options);
  }
  if (kind === 'cdp') {
    if (options.url && !options.exePath && !options.command) {
      return await launchWebTarget(options);
    }
    if (options.exePath || options.command) {
      return await launchElectronApp(options);
    }
    throw new Error('Target kind "cdp" requires either url (to launch browser) or exePath/command.');
  }
  return await launchTauriApp(options);
}
