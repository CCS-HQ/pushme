import { spawn, execFile, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createSandbox, type SandboxHandle } from '../sandbox/sandbox-manager.js';
import type { CdpTarget, SandboxConfig } from '../types.js';

export interface LaunchOptions {
  /** Path to Tauri desktop .exe (or Edge/Chromium binary for testing) */
  exePath?: string;
  /** Optional shell command to start app (e.g., "pnpm tauri dev") */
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
   * Isolate WebView2 user data directory (default: true).
   * CRITICAL on Windows: WebView2 ignores --remote-debugging-port if another process
   * is already using the same user data folder.
   */
  isolateProfile?: boolean;
  /** Custom user data directory path (overrides temp isolated profile) */
  userDataDir?: string;
  /** Max time to wait for CDP endpoint & first WebView window */
  startupTimeoutMs?: number;
  /** Optional URL substring filter for initial CDP target matching */
  urlIncludes?: string;
}

export interface LaunchedAppHandle {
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

export async function listCdpTargets(port: number, host = '127.0.0.1'): Promise<CdpTarget[]> {
  const url = `http://${host}:${port}/json/list`;
  const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
  if (!res.ok) {
    throw new Error(`Failed to fetch CDP targets from ${url}: HTTP ${res.status}`);
  }
  const targets = (await res.json()) as CdpTarget[];
  return targets.filter((t) => {
    if (t.type !== 'page') return false;
    if (t.url.startsWith('devtools://') || t.url.startsWith('edge://devtools')) return false;
    return Boolean(t.webSocketDebuggerUrl);
  });
}

export async function waitForCdpTargets(
  port: number,
  options: {
    host?: string;
    timeoutMs?: number;
    urlIncludes?: string;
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
      const matched = options.urlIncludes
        ? targets.filter((t) => t.url.includes(options.urlIncludes!))
        : targets;

      if (matched.length > 0) {
        return matched;
      }
      lastError = 'CDP endpoint is up, waiting for a WebView page target';
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }

    await new Promise((r) => setTimeout(r, delayMs));
    delayMs = Math.min(150, Math.round(delayMs * 1.5));
  }

  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for WebView2 CDP on ${host}:${port}. Last status: ${lastError}`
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

export async function launchTauriApp(options: LaunchOptions): Promise<LaunchedAppHandle> {
  if (!options.exePath && !options.command) {
    throw new Error('Either exePath or command must be provided to launch the Tauri app.');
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
    tempProfileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pushme-wv2-'));
    userDataDir = tempProfileDir;
  }

  const baseEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === 'string') baseEnv[k] = v;
  }
  if (sandboxHandle) {
    Object.assign(baseEnv, sandboxHandle.envOverrides);
  }
  if (options.env) {
    Object.assign(baseEnv, options.env);
  }
  if (process.platform === 'darwin' && baseEnv.PUSHME_SILENT === undefined) {
    baseEnv.PUSHME_SILENT = '1';
  }

  const existingWvArgs = baseEnv.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS?.trim();
  const cdpFlag = `--remote-debugging-port=${cdpPort}`;
  baseEnv.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = existingWvArgs
    ? `${existingWvArgs} ${cdpFlag}`
    : cdpFlag;

  if (userDataDir) {
    baseEnv.WEBVIEW2_USER_DATA_FOLDER = userDataDir;
  }

  const cwd = options.cwd ?? (options.exePath ? path.dirname(options.exePath) : process.cwd());

  let child: ChildProcess;
  if (options.exePath) {
    child = spawn(options.exePath, options.args ?? [], {
      cwd,
      env: baseEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: false,
    });
  } else {
    child = spawn(options.command!, {
      cwd,
      env: baseEnv,
      shell: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: false,
    });
  }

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
    if (tempProfileDir || sandboxHandle) {
      // Wait briefly for WebView2 / Rust file handles to release on Windows
      await new Promise((r) => setTimeout(r, 300));
    }
    if (tempProfileDir) {
      await fs.rm(tempProfileDir, { recursive: true, force: true }).catch(() => {});
    }
    if (sandboxHandle) {
      await sandboxHandle.restore();
    }
  };

  let targets: CdpTarget[] = [];
  try {
    targets = await waitForCdpTargets(cdpPort, {
      host,
      timeoutMs: options.startupTimeoutMs ?? 25_000,
      urlIncludes: options.urlIncludes,
      shouldAbort: () => {
        if (spawnError) {
          return `Failed to spawn app process: ${spawnError.message}`;
        }
        if (exitedCode !== null) {
          const tail = [...stderr.slice(-12), ...stdout.slice(-10)].join('\n');
          return `App process exited early with code ${exitedCode} before WebView2 CDP became ready.${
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
    pid: child.pid ?? -1,
    cdpPort,
    host,
    targets,
    process: child,
    tempProfileDir,
    sandboxRoot: sandboxHandle?.rootDir,
    getLogs: () => ({ stdout: [...stdout], stderr: [...stderr] }),
    terminate,
  };
}
