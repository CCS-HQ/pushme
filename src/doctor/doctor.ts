import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { findChromiumBinary } from '../cdp/launcher.js';
import { checkMacosAccessibilityTrust } from '../drivers/macos-native-driver.js';
import { getForegroundWindowHandle, listOsWindows } from '../os/windows-uia.js';
import { PUSHME_VERSION } from '../version.js';

export type DoctorStatus = 'ok' | 'warn' | 'fail';

export interface DoctorCheckItem {
  id: string;
  label: string;
  status: DoctorStatus;
  detail: string;
  remediation?: string;
  latencyMs?: number;
}

export interface DoctorReport {
  version: string;
  platform: NodeJS.Platform;
  checkedAt: string;
  healthy: boolean;
  checks: DoctorCheckItem[];
}

function execCommand(cmd: string, args: string[], timeoutMs = 4000): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        stdout: String(stdout ?? '').trim(),
        stderr: String(stderr ?? '').trim(),
      });
    });
  });
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

export async function runDoctor(options: { includeNativeProbe?: boolean } = {}): Promise<DoctorReport> {
  // 1. Node.js runtime (sync)
  const major = Number(process.versions.node.split('.')[0] ?? 0);
  const nodeCheck: DoctorCheckItem = {
    id: 'node',
    label: 'Node.js Runtime',
    status: major >= 18 ? 'ok' : 'fail',
    detail: `v${process.versions.node} (${process.arch})`,
    ...(major < 18 ? { remediation: 'Upgrade to Node.js >= 18.0.0.' } : {}),
  };

  // Run browser detection, native driver check, cargo check, and mobile tool check concurrently
  const chromiumPromise = (async (): Promise<DoctorCheckItem> => {
    const tChrome = performance.now();
    const browser = await findChromiumBinary();
    return {
      id: 'chromium',
      label: 'Web / CDP Browser',
      status: browser ? 'ok' : 'warn',
      detail: browser ?? 'No Chrome / Edge / Chromium binary auto-detected',
      latencyMs: Math.round(performance.now() - tChrome),
      ...(browser
        ? {}
        : {
            remediation:
              'Install Chrome, Microsoft Edge, or Chromium, or pass --browser-path <path> at runtime.',
          }),
    };
  })();

  const nativePromise = (async (): Promise<DoctorCheckItem> => {
    if (process.platform === 'win32') {
      if (options.includeNativeProbe === false) {
        return {
          id: 'native',
          label: 'Windows UIA Driver',
          status: 'ok',
          detail: 'Probe skipped (includeNativeProbe=false)',
        };
      }
      const tUia = performance.now();
      try {
        const wins = await listOsWindows({});
        const fg = await getForegroundWindowHandle();
        return {
          id: 'native',
          label: 'Windows UIA Driver',
          status: 'ok',
          detail: `MTA worker responsive (${wins.length} top-level windows, fg=${fg || 'none'})`,
          latencyMs: Math.round(performance.now() - tUia),
        };
      } catch (err) {
        return {
          id: 'native',
          label: 'Windows UIA Driver',
          status: 'fail',
          detail: err instanceof Error ? err.message : String(err),
          latencyMs: Math.round(performance.now() - tUia),
          remediation: 'Ensure Windows PowerShell and UIAutomationClient assemblies are available.',
        };
      }
    }

    if (process.platform === 'darwin') {
      const tMac = performance.now();
      const envBin = process.env.PUSHME_MACOS_AX_BIN?.trim();
      const pkgRoot = path.resolve(import.meta.dirname, '../../crates/pushme-macos-ax');
      const releaseBin = path.join(pkgRoot, '.build', 'release', 'pushme-macos-ax');
      const debugBin = path.join(pkgRoot, '.build', 'debug', 'pushme-macos-ax');
      const [hasEnv, hasRelease, hasDebug, swiftRes] = await Promise.all([
        envBin ? fileExists(envBin) : Promise.resolve(false),
        fileExists(releaseBin),
        fileExists(debugBin),
        execCommand('swift', ['--version']),
      ]);

      if (options.includeNativeProbe !== false && (hasEnv || hasRelease || hasDebug)) {
        try {
          const trust = await checkMacosAccessibilityTrust();
          return {
            id: 'native',
            label: 'macOS AXUIElement Driver',
            status: trust.trusted ? 'ok' : 'warn',
            detail: trust.trusted
              ? `Helper binary ready & Accessibility trusted`
              : `Helper binary ready, Accessibility permission NOT granted`,
            latencyMs: Math.round(performance.now() - tMac),
            ...(trust.trusted ? {} : { remediation: trust.guidance }),
          };
        } catch (err) {
          return {
            id: 'native',
            label: 'macOS AXUIElement Driver',
            status: 'warn',
            detail: err instanceof Error ? err.message : String(err),
            latencyMs: Math.round(performance.now() - tMac),
            remediation:
              'Build crates/pushme-macos-ax with `swift build -c release` and grant Accessibility permission.',
          };
        }
      }
      return {
        id: 'native',
        label: 'macOS AXUIElement Driver',
        status: swiftRes.ok ? 'warn' : 'fail',
        detail: swiftRes.ok
          ? `Swift available (${swiftRes.stdout.split('\n')[0]}), helper not yet prebuilt`
          : 'Swift toolchain and pushme-macos-ax binary not found',
        latencyMs: Math.round(performance.now() - tMac),
        remediation: swiftRes.ok
          ? 'Run `swift build -c release --package-path crates/pushme-macos-ax` and grant Accessibility access.'
          : 'Install Xcode Command Line Tools (`xcode-select --install`).',
      };
    }

    return {
      id: 'native',
      label: 'Native Desktop Driver',
      status: 'warn',
      detail: `Platform "${process.platform}" supports Web / Electron CDP and Tauri Bridge`,
    };
  })();

  const cargoPromise = (async (): Promise<DoctorCheckItem> => {
    const cargoRes = await execCommand('cargo', ['--version']);
    return {
      id: 'cargo',
      label: 'Rust / Cargo (Bridge feature)',
      status: cargoRes.ok ? 'ok' : 'warn',
      detail: cargoRes.ok
        ? cargoRes.stdout
        : 'cargo not in PATH (optional; needed only for Rust Tauri projects)',
      ...(cargoRes.ok
        ? {}
        : { remediation: 'Install Rust via rustup if testing Tauri apps with tauri-plugin-pushme.' }),
    };
  })();

  const mobilePromise = (async (): Promise<DoctorCheckItem> => {
    const [adbRes, simRes] = await Promise.all([
      execCommand('adb', ['version']),
      process.platform === 'darwin'
        ? execCommand('xcrun', ['simctl', 'help'])
        : Promise.resolve(null),
    ]);
    const mobileParts: string[] = [
      adbRes.ok ? `adb ready (${adbRes.stdout.split('\n')[0]})` : 'adb not found',
    ];
    if (simRes) {
      mobileParts.push(simRes.ok ? 'xcrun simctl ready' : 'xcrun simctl not found');
    }
    return {
      id: 'mobile',
      label: 'Mobile Simulator Tooling (M3 preview)',
      status: adbRes.ok || simRes?.ok ? 'ok' : 'warn',
      detail: mobileParts.join(' | '),
      ...(adbRes.ok || simRes?.ok
        ? {}
        : {
            remediation:
              'Optional until M3: install Android platform-tools (adb) or Xcode simulators.',
          }),
    };
  })();

  const [chromiumCheck, nativeCheck, cargoCheck, mobileCheck] = await Promise.all([
    chromiumPromise,
    nativePromise,
    cargoPromise,
    mobilePromise,
  ]);
  const checks: DoctorCheckItem[] = [
    nodeCheck,
    chromiumCheck,
    nativeCheck,
    cargoCheck,
    mobileCheck,
  ];

  const healthy = checks.every((c) => c.status !== 'fail');
  return {
    version: PUSHME_VERSION,
    platform: process.platform,
    checkedAt: new Date().toISOString(),
    healthy,
    checks,
  };
}

export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = [
    `PushMe Doctor v${report.version} (${report.platform}) — ${
      report.healthy ? 'READY' : 'ISSUES FOUND'
    }`,
  ];
  for (const item of report.checks) {
    const tag = item.status === 'ok' ? '[OK]' : item.status === 'warn' ? '[WARN]' : '[FAIL]';
    const timing = item.latencyMs !== undefined ? ` (${item.latencyMs}ms)` : '';
    lines.push(`  ${tag} ${item.label}: ${item.detail}${timing}`);
    if (item.remediation) {
      lines.push(`       -> Fix: ${item.remediation}`);
    }
  }
  return lines.join('\n');
}
