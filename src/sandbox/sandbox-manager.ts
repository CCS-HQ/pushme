import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { SandboxConfig } from '../types.js';

interface BackupRecord {
  hostPath: string;
  backupPath?: string;
  existed: boolean;
}

export interface SandboxHandle {
  rootDir?: string;
  envOverrides: Record<string, string>;
  restore: () => Promise<void>;
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function removeWithRetry(targetPath: string, retries = 3): Promise<void> {
  for (let i = 0; i < retries; i++) {
    try {
      await fs.rm(targetPath, { recursive: true, force: true });
      return;
    } catch {
      if (i < retries - 1) {
        await new Promise((r) => setTimeout(r, 250));
      }
    }
  }
}

export async function createSandbox(config: SandboxConfig = {}): Promise<SandboxHandle> {
  const needsTempRoot =
    Boolean(config.isolateUserDirs) ||
    Boolean(config.sandboxEnvDirs && Object.keys(config.sandboxEnvDirs).length > 0) ||
    Boolean(config.seedPaths && Object.keys(config.seedPaths).length > 0);

  let rootDir: string | undefined;
  let backupRoot: string | undefined;
  const envOverrides: Record<string, string> = {};
  const backups: BackupRecord[] = [];

  if (needsTempRoot) {
    rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pushme-sandbox-'));

    if (config.isolateUserDirs) {
      const homeDir = path.join(rootDir, 'home');
      const appDataDir = path.join(rootDir, 'appdata');
      const localAppDataDir = path.join(rootDir, 'localappdata');
      await Promise.all([
        fs.mkdir(homeDir, { recursive: true }),
        fs.mkdir(appDataDir, { recursive: true }),
        fs.mkdir(localAppDataDir, { recursive: true }),
      ]);
      envOverrides.HOME = homeDir;
      if (!config.preserveUserProfile) {
        envOverrides.USERPROFILE = homeDir;
      }
      envOverrides.APPDATA = appDataDir;
      envOverrides.LOCALAPPDATA = localAppDataDir;
      envOverrides.XDG_CONFIG_HOME = appDataDir;
      envOverrides.XDG_DATA_HOME = localAppDataDir;
    }

    if (config.sandboxEnvDirs) {
      for (const [envKey, relSubdir] of Object.entries(config.sandboxEnvDirs)) {
        const resolved = path.isAbsolute(relSubdir) ? relSubdir : path.join(rootDir, relSubdir);
        await fs.mkdir(resolved, { recursive: true });
        envOverrides[envKey] = resolved;
      }
    }

    if (config.seedPaths) {
      for (const [srcPath, relDest] of Object.entries(config.seedPaths)) {
        const dest = path.isAbsolute(relDest) ? relDest : path.join(rootDir, relDest);
        await fs.mkdir(path.dirname(dest), { recursive: true });
        await fs.cp(path.resolve(srcPath), dest, { recursive: true, force: true });
      }
    }
  }

  if (config.backupPaths && config.backupPaths.length > 0) {
    backupRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'pushme-backup-'));
    for (let i = 0; i < config.backupPaths.length; i++) {
      const hostPath = path.resolve(config.backupPaths[i]);
      const existed = await pathExists(hostPath);
      if (existed) {
        const backupPath = path.join(backupRoot, `item_${i}_${path.basename(hostPath)}`);
        await fs.cp(hostPath, backupPath, { recursive: true, force: true });
        backups.push({ hostPath, backupPath, existed: true });
      } else {
        backups.push({ hostPath, existed: false });
      }
    }
  }

  let restored = false;
  const restore = async () => {
    if (restored) return;
    restored = true;

    for (const rec of backups) {
      try {
        await removeWithRetry(rec.hostPath);
        if (rec.existed && rec.backupPath) {
          await fs.mkdir(path.dirname(rec.hostPath), { recursive: true });
          await fs.cp(rec.backupPath, rec.hostPath, { recursive: true, force: true });
        }
      } catch {
        // Best effort restore
      }
    }

    if (backupRoot) {
      await removeWithRetry(backupRoot);
    }
    if (rootDir) {
      await removeWithRetry(rootDir);
    }
  };

  return { rootDir, envOverrides, restore };
}
