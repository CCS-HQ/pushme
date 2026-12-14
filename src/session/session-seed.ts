import fs from 'node:fs/promises';
import path from 'node:path';
import { snapshotSandboxDir } from '../sandbox/sandbox-manager.js';
import type { SessionManager } from './session-manager.js';
import type {
  SessionSeedBundle,
  SessionSeedCookie,
  SessionSeedOriginStorage,
} from '../types.js';

export async function readSessionSeedFile(seedPath: string): Promise<SessionSeedBundle> {
  const abs = path.resolve(seedPath);
  const raw = await fs.readFile(abs, 'utf8');
  const parsed = JSON.parse(raw) as SessionSeedBundle;
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.cookies) || !Array.isArray(parsed.origins)) {
    throw new Error(`Invalid session seed file: ${abs}`);
  }
  return parsed;
}

export async function captureSessionSeed(
  session: SessionManager,
  outputPath: string,
  options: {
    name?: string;
    includeSessionStorage?: boolean;
    includeSandboxSnapshot?: boolean;
  } = {}
): Promise<{ bundle: SessionSeedBundle; savedPath: string }> {
  if (session.status.activeSurfaceKind !== 'web' || !session.isConnected) {
    throw new Error('captureSessionSeed requires an active connected Web/Electron/Tauri session.');
  }

  const absOut = path.resolve(outputPath);
  const transport = session.getTransport();
  let cookies: SessionSeedCookie[] = [];
  if (transport?.getCookies) {
    cookies = await transport.getCookies().catch(() => []);
  }

  const storageState = await session.evalProbePublic<{
    origin: string;
    url: string;
    localStorage: Record<string, string>;
    sessionStorage: Record<string, string>;
  }>('window.__PUSHME__.exportStorageState()', false);

  const includeSession = options.includeSessionStorage ?? true;
  const origins: SessionSeedOriginStorage[] = [];
  if (storageState?.origin && storageState.origin !== 'null') {
    origins.push({
      origin: storageState.origin,
      localStorage: storageState.localStorage ?? {},
      ...(includeSession ? { sessionStorage: storageState.sessionStorage ?? {} } : {}),
    });
  }

  let sandboxSnapshotDir: string | undefined;
  const sandboxRoot = session.getSandboxRoot();
  if ((options.includeSandboxSnapshot ?? Boolean(sandboxRoot)) && sandboxRoot) {
    const snapDir = `${absOut.replace(/\.json$/i, '')}.sandbox`;
    sandboxSnapshotDir = await snapshotSandboxDir(sandboxRoot, snapDir);
  }

  const route = await session.getRoute().catch(() => undefined);
  const bundle: SessionSeedBundle = {
    version: 1,
    ...(options.name ? { name: options.name } : {}),
    savedAt: new Date().toISOString(),
    ...(storageState?.url ? { url: storageState.url } : {}),
    ...(route ? { route } : {}),
    cookies,
    origins,
    ...(sandboxSnapshotDir ? { sandboxSnapshotDir } : {}),
  };

  await fs.mkdir(path.dirname(absOut), { recursive: true });
  await fs.writeFile(absOut, JSON.stringify(bundle, null, 2), 'utf8');
  return { bundle, savedPath: absOut };
}

export async function applySessionSeed(
  session: SessionManager,
  seedPath: string,
  options: {
    reloadAfter?: boolean;
    navigateToSavedUrl?: boolean;
  } = {}
): Promise<{
  bundle: SessionSeedBundle;
  appliedCookies: number;
  appliedOrigins: number;
  reloaded: boolean;
}> {
  if (session.status.activeSurfaceKind !== 'web' || !session.isConnected) {
    throw new Error('applySessionSeed requires an active connected Web/Electron/Tauri session.');
  }

  const bundle = await readSessionSeedFile(seedPath);
  const transport = session.getTransport();

  let appliedCookies = 0;
  if (bundle.cookies.length > 0 && transport?.setCookies) {
    await transport.setCookies(bundle.cookies);
    appliedCookies = bundle.cookies.length;
  }

  let appliedOrigins = 0;
  if (bundle.origins.length > 0) {
    // Register init script so storage is available immediately on future navigations/reloads
    const initScript = `(() => {
      try {
        const entries = ${JSON.stringify(bundle.origins)};
        const match = entries.find((e) => e.origin === window.location.origin);
        if (!match) return;
        if (match.localStorage) {
          for (const [k, v] of Object.entries(match.localStorage)) {
            window.localStorage.setItem(k, String(v));
          }
        }
        if (match.sessionStorage) {
          for (const [k, v] of Object.entries(match.sessionStorage)) {
            window.sessionStorage.setItem(k, String(v));
          }
        }
      } catch {}
    })();`;
    if (transport) {
      await transport.addInitScript(initScript).catch(() => {});
    }

    const curOrigin = await session
      .evalProbePublic<string>('window.location.origin', false)
      .catch(() => '');
    const match = bundle.origins.find((o) => o.origin === curOrigin) ?? bundle.origins[0];
    if (match && (!curOrigin || curOrigin === 'null' || curOrigin === match.origin)) {
      await session
        .evalProbePublic(`window.__PUSHME__.importStorageState(${JSON.stringify(match)})`, false)
        .catch(() => null);
      appliedOrigins = 1;
    }
  }

  let reloaded = false;
  const wasRecording = session.isRecording();
  session.setRecording(false);
  try {
    if (options.navigateToSavedUrl && bundle.url && /^https?:\/\//i.test(bundle.url)) {
      await session.act({ action: 'navigate', url: bundle.url, settleMs: 250 });
      reloaded = true;
    } else if (options.reloadAfter && (appliedCookies > 0 || appliedOrigins > 0)) {
      await session.act({ action: 'reload', settleMs: 250 });
      reloaded = true;
    }
  } finally {
    session.setRecording(wasRecording);
  }

  return {
    bundle,
    appliedCookies,
    appliedOrigins,
    reloaded,
  };
}
