#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { exploreApp } from './ai/explorer.js';
import { analyzeProject } from './analyzer/index.js';
import { formatAuditMarkdown, runAppAudit } from './audit/app-auditor.js';
import { compareAuditReports, formatBaselineDiffMarkdown } from './audit/baseline-diff.js';
import { formatDoctorReport, runDoctor } from './doctor/doctor.js';
import { parseFlowYaml, replayFlow, type ReplayReport } from './flow/flow-engine.js';
import { LiveHubClient } from './live/live-client.js';
import { PushmeLiveServer } from './live/live-server.js';
import { createPushmeMcpServer } from './mcp/server.js';
import { disposeOsUiaWorker } from './os/windows-uia.js';
import { renderAuditHtml, renderFlowSuiteHtml, writeHtmlReport } from './report/html-report.js';
import { SessionManager } from './session/session-manager.js';
import { PUSHME_VERSION } from './version.js';
import type { AppAuditReport, AuditBaselineDiff, SandboxConfig, TargetKind } from './types.js';

function parseFlags(argv: string[]): { positional: string[]; flags: Map<string, string[]> } {
  const positional: string[] = [];
  const flags = new Map<string, string[]>();

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      if (eq !== -1) {
        const k = token.slice(2, eq);
        const v = token.slice(eq + 1);
        flags.set(k, [...(flags.get(k) ?? []), v]);
      } else {
        const k = token.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags.set(k, [...(flags.get(k) ?? []), next]);
          i++;
        } else {
          flags.set(k, [...(flags.get(k) ?? []), 'true']);
        }
      }
    } else {
      positional.push(token);
    }
  }
  return { positional, flags };
}

function getFlag(flags: Map<string, string[]>, name: string): string | undefined {
  const vals = flags.get(name);
  return vals && vals.length > 0 ? vals[vals.length - 1] : undefined;
}

interface LiveSessionHandle {
  server: PushmeLiveServer | null;
  keepOpen: boolean;
  exportIfConfigured: () => Promise<void>;
  close: () => Promise<void>;
}

function isDisabledFlag(raw: string | undefined): boolean {
  if (!raw) return false;
  const v = raw.trim().toLowerCase();
  return v === 'false' || v === '0' || v === 'off' || v === 'no' || v === 'none';
}

async function probePushmeLiveHealth(port: number): Promise<{ ok: boolean; ingestUrl?: string } | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(500),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { ok?: boolean; ingestUrl?: string };
    if (data?.ok && data.ingestUrl) {
      return { ok: true, ingestUrl: data.ingestUrl };
    }
    return null;
  } catch {
    return null;
  }
}

async function setupLiveForSession(
  session: SessionManager,
  flags: Map<string, string[]>,
  options: { defaultEnabled?: boolean } = {}
): Promise<LiveSessionHandle> {
  const agentId = getFlag(flags, 'agent-id') ?? process.env.PUSHME_AGENT_ID;
  const agentLabel = getFlag(flags, 'agent-label') ?? process.env.PUSHME_AGENT_LABEL;
  if (agentId || agentLabel) {
    session.configureLive({ agentId, agentLabel });
  }

  const keepOpen = getFlag(flags, 'live-keep-open') === 'true';
  const exportPath = getFlag(flags, 'live-export');
  const liveHubUrl = getFlag(flags, 'live-hub') ?? process.env.PUSHME_LIVE_HUB;
  const liveCliFlag = getFlag(flags, 'live');
  const liveEnvPort = process.env.PUSHME_LIVE_PORT;
  const liveEnvToggle = process.env.PUSHME_LIVE;
  const liveRaw = liveCliFlag ?? liveEnvPort ?? liveEnvToggle;

  const explicitlyDisabled =
    isDisabledFlag(liveCliFlag) ||
    (!liveCliFlag && (isDisabledFlag(liveEnvPort) || isDisabledFlag(liveEnvToggle)));

  let hubClient: LiveHubClient | null = null;
  let detachHub: (() => void) | null = null;
  if (liveHubUrl && !isDisabledFlag(liveHubUrl)) {
    hubClient = new LiveHubClient(liveHubUrl, { agentId, agentLabel });
    const connected = await hubClient.connect();
    if (connected) {
      ({ detach: detachHub } = hubClient.attachSession(session));
      console.error(`[pushme-live] Connected to Swarm Hub at ${hubClient.wsUrl}`);
    } else {
      await hubClient.close().catch(() => {});
      hubClient = null;
    }
  }

  const liveEnabled =
    !explicitlyDisabled &&
    (Boolean(liveRaw && liveRaw !== 'false') || (Boolean(options.defaultEnabled) && !hubClient));

  if (!liveEnabled && !exportPath) {
    return {
      server: null,
      keepOpen: false,
      exportIfConfigured: async () => {},
      close: async () => {
        detachHub?.();
        await hubClient?.close().catch(() => {});
      },
    };
  }

  const parsedPort = !liveRaw || liveRaw === 'true' ? 19888 : Number(liveRaw);
  const preferredPort = Number.isFinite(parsedPort) && parsedPort >= 0 ? parsedPort : 19888;

  let activeServer: PushmeLiveServer | null = null;
  let detachServer: (() => void) | null = null;
  let failoverTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  let exported = false;

  const exportIfConfigured = async () => {
    if (exported || !exportPath || !activeServer) return;
    exported = true;
    const saved = await activeServer.exportReplayToFile(exportPath);
    console.error(`[pushme-live] Zero-screenshot replay HTML written to: ${saved}`);
  };

  const cleanupHubClient = async () => {
    detachHub?.();
    detachHub = null;
    if (hubClient) {
      const old = hubClient;
      hubClient = null;
      await old.close().catch(() => {});
    }
  };

  const scheduleFailover = () => {
    if (disposed || failoverTimer) return;
    void cleanupHubClient();
    const delayMs = 150 + Math.floor(Math.random() * 120);
    failoverTimer = setTimeout(() => {
      failoverTimer = null;
      if (disposed) return;
      void attemptBindOrJoin(true).catch((err) => {
        console.error(
          `[pushme-live] Failover live viewer restart failed: ${
            err instanceof Error ? err.message : err
          }`
        );
      });
    }, delayMs);
    failoverTimer.unref();
  };

  const attemptBindOrJoin = async (isFailover = false): Promise<void> => {
    if (disposed) return;
    const candidate = new PushmeLiveServer({
      port: preferredPort,
      agentId,
      agentLabel,
    });
    try {
      const started = await candidate.start();
      if (disposed) {
        await candidate.close().catch(() => {});
        return;
      }
      await cleanupHubClient();
      activeServer = candidate;
      ({ detach: detachServer } = activeServer.attachSession(session));
      console.error(
        `[pushme-live] ${
          isFailover ? 'Hub disconnected; promoted to Swarm Hub leader at' : 'Zero-screenshot live viewer ready at'
        } ${started.url}`
      );
      return;
    } catch (err) {
      await candidate.close().catch(() => {});
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'EADDRINUSE' && options.defaultEnabled && preferredPort > 0) {
        const health = await probePushmeLiveHealth(preferredPort);
        if (disposed) return;
        if (health?.ingestUrl) {
          const joinedHub = new LiveHubClient(health.ingestUrl, {
            agentId,
            agentLabel,
            onDisconnect: scheduleFailover,
          });
          if (await joinedHub.connect()) {
            if (disposed) {
              await joinedHub.close().catch(() => {});
              return;
            }
            hubClient = joinedHub;
            ({ detach: detachHub } = joinedHub.attachSession(session));
            console.error(
              `[pushme-live] Attached MCP session to existing Swarm Hub at http://127.0.0.1:${preferredPort}`
            );
            return;
          }
          await joinedHub.close().catch(() => {});
        }
        const fallbackServer = new PushmeLiveServer({ port: 0, agentId, agentLabel });
        const fallback = await fallbackServer.start();
        if (disposed) {
          await fallbackServer.close().catch(() => {});
          return;
        }
        activeServer = fallbackServer;
        ({ detach: detachServer } = activeServer.attachSession(session));
        console.error(
          `[pushme-live] Port ${preferredPort} busy; zero-screenshot live viewer ready at ${fallback.url}`
        );
        return;
      }
      if (options.defaultEnabled) {
        console.error(
          `[pushme-live] Failed to start live viewer on port ${preferredPort}: ${
            err instanceof Error ? err.message : err
          }`
        );
        return;
      }
      throw err;
    }
  };

  if (liveEnabled) {
    await attemptBindOrJoin(false);
  } else if (exportPath) {
    activeServer = new PushmeLiveServer({ port: preferredPort, agentId, agentLabel });
    ({ detach: detachServer } = activeServer.attachSession(session));
  }

  return {
    server: liveEnabled ? activeServer : null,
    keepOpen: liveEnabled && keepOpen && Boolean(activeServer),
    exportIfConfigured,
    close: async () => {
      disposed = true;
      if (failoverTimer) {
        clearTimeout(failoverTimer);
        failoverTimer = null;
      }
      await exportIfConfigured().catch(() => {});
      detachServer?.();
      detachServer = null;
      if (activeServer) {
        const srv = activeServer;
        activeServer = null;
        await srv.close().catch(() => {});
      }
      await cleanupHubClient();
    },
  };
}

async function waitForInterrupt(url: string): Promise<void> {
  console.error(`[pushme-live] Keeping live viewer open at ${url} (press Ctrl+C to exit)...`);
  await new Promise<void>((resolve) => {
    const done = () => resolve();
    process.once('SIGINT', done);
    process.once('SIGTERM', done);
  });
}

async function waitForHydration(session: SessionManager, timeoutMs = 25_000): Promise<void> {
  await session
    .waitFor({
      type: 'element_visible',
      locator: { css: 'button, a[href], input:not([type="hidden"]), [role="button"], [role="tab"]' },
      timeoutMs,
    })
    .catch(() => null);
}

function parseAppTypeFlag(raw: string | undefined): TargetKind | undefined {
  if (!raw) return undefined;
  if (
    raw === 'auto' ||
    raw === 'tauri' ||
    raw === 'electron' ||
    raw === 'web' ||
    raw === 'cdp' ||
    raw === 'native'
  ) {
    return raw;
  }
  throw new Error(`Invalid --app-type "${raw}". Expected auto, web, electron, tauri, cdp, or native.`);
}

async function openTargetSession(session: SessionManager, flags: Map<string, string[]>): Promise<boolean> {
  const appType = parseAppTypeFlag(getFlag(flags, 'app-type'));
  const analyzeKind =
    appType === 'tauri' || appType === 'electron' || appType === 'web' || appType === 'auto'
      ? appType
      : undefined;

  const projectRoot = getFlag(flags, 'project');
  if (projectRoot) {
    await session.analyzeAndLoadContext(projectRoot, analyzeKind);
  }

  const bridgeUrl = getFlag(flags, 'bridge');
  if (bridgeUrl) {
    await session.connectBridge({
      url: bridgeUrl === 'true' ? 'ws://127.0.0.1:19876' : bridgeUrl,
      windowLabel: getFlag(flags, 'window'),
      timeoutMs: Number(getFlag(flags, 'timeout') ?? 15000),
    });
    return false;
  }

  const url = getFlag(flags, 'url');
  const exePath = getFlag(flags, 'exe');
  const command = getFlag(flags, 'command');
  const cwd = getFlag(flags, 'cwd');
  const portStr = getFlag(flags, 'port');
  const urlIncludes = getFlag(flags, 'url-includes');
  const windowTitle = getFlag(flags, 'window-title');
  const pidStr = getFlag(flags, 'pid');
  const browserPath = getFlag(flags, 'browser-path');
  const headlessRaw = getFlag(flags, 'headless');
  const headless = headlessRaw === 'false' ? false : true;
  const timeoutMs = Number(getFlag(flags, 'timeout') ?? 120000);
  const isolate = getFlag(flags, 'no-isolate') !== 'true';

  const useSandbox = getFlag(flags, 'sandbox') === 'true';
  const backupPaths = flags.get('backup') ?? [];
  const sandboxEnvDirs: Record<string, string> = {};
  for (const pair of flags.get('sandbox-env') ?? []) {
    const idx = pair.indexOf('=');
    if (idx > 0) {
      sandboxEnvDirs[pair.slice(0, idx)] = pair.slice(idx + 1);
    }
  }
  const hasSandboxEnvDirs = Object.keys(sandboxEnvDirs).length > 0;
  const sandbox: SandboxConfig | undefined =
    useSandbox || backupPaths.length > 0 || hasSandboxEnvDirs
      ? {
          isolateUserDirs: useSandbox,
          sandboxEnvDirs: hasSandboxEnvDirs ? sandboxEnvDirs : undefined,
          backupPaths: backupPaths.length > 0 ? backupPaths : undefined,
        }
      : undefined;

  if (exePath || command || url) {
    await session.launch({
      targetKind: appType ?? (url && !exePath && !command ? 'web' : 'auto'),
      url,
      headless,
      browserPath,
      exePath,
      command,
      cwd,
      sandbox,
      urlIncludes,
      titleIncludes: windowTitle,
      startupTimeoutMs: timeoutMs,
      isolateProfile: isolate,
    });
    if (session.status.activeSurfaceKind === 'web') {
      await waitForHydration(session);
    }
    return true;
  }

  if (portStr) {
    await session.connect({
      port: Number(portStr),
      urlIncludes,
      timeoutMs,
    });
    return false;
  }

  if (appType === 'native' || windowTitle || pidStr) {
    await session.connectNative({
      titleIncludes: windowTitle,
      pid: pidStr ? Number(pidStr) : undefined,
      timeoutMs,
    });
    return false;
  }

  throw new Error(
    'Specify --url <http://...>, --exe <path>, --command "<cmd>" [--cwd <dir>], --port <cdpPort>, --bridge <ws://127.0.0.1:19876>, or --app-type native --window-title <title>.'
  );
}

async function collectFlowFiles(targetPath: string): Promise<string[]> {
  const abs = path.resolve(targetPath);
  const stat = await fs.stat(abs);
  if (stat.isFile()) return [abs];
  const entries = await fs.readdir(abs, { withFileTypes: true });
  return entries
    .filter((e) => e.isFile() && /\.(ya?ml)$/i.test(e.name) && !/\.(healed|lock)\.ya?ml$/i.test(e.name))
    .map((e) => path.join(abs, e.name))
    .sort();
}

async function runMcpMode(argv: string[] = []): Promise<void> {
  const { flags } = parseFlags(argv);
  const { server, session } = createPushmeMcpServer();
  const live = await setupLiveForSession(session, flags, { defaultEnabled: true });
  const transport = new StdioServerTransport();

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await live.close().catch(() => {});
    await session.close(true).catch(() => {});
    await server.close().catch(() => {});
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
  process.stdin.on('close', () => void shutdown());

  await server.connect(transport);
  console.error('[pushme-tauri-mcp] Ready on stdio (zero-screenshot CDP + Cross-Platform Bridge + UIA)');
}

async function runAnalyzeMode(argv: string[]): Promise<void> {
  const { positional, flags } = parseFlags(argv);
  const root = positional[0] ?? process.cwd();
  const save = getFlag(flags, 'save') === 'true';
  const outPath = getFlag(flags, 'out');
  const appTypeRaw = parseAppTypeFlag(getFlag(flags, 'app-type'));
  const appType =
    appTypeRaw === 'tauri' || appTypeRaw === 'electron' || appTypeRaw === 'web' || appTypeRaw === 'auto'
      ? appTypeRaw
      : undefined;
  const res = await analyzeProject(root, { saveToFile: save, appType });
  if (outPath) {
    const abs = path.resolve(outPath);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, JSON.stringify(res.appMap, null, 2), 'utf8');
    console.error(`Saved JSON App Map to ${abs}`);
  }
  console.log(res.markdownSummary);
}

async function runFlowsMode(argv: string[]): Promise<void> {
  const { positional, flags } = parseFlags(argv);
  const target = positional[0];
  if (!target) {
    throw new Error(
      'Usage: pushme run <flow.yaml|dir> [--command "pnpm dev" --cwd <dir> | --exe <path> | --port 9222 | --bridge ws://127.0.0.1:19876] [--sandbox] [--backup <path>] [--project <dir>] [--report out.html]'
    );
  }

  const flowFiles = await collectFlowFiles(target);
  if (flowFiles.length === 0) {
    throw new Error(`No .yaml/.yml flow files found at ${target}`);
  }

  const variables: Record<string, string> = {};
  for (const pair of flags.get('var') ?? []) {
    const idx = pair.indexOf('=');
    if (idx > 0) variables[pair.slice(0, idx)] = pair.slice(idx + 1);
  }

  const reportHtml = getFlag(flags, 'report');
  const reportJson = getFlag(flags, 'json');
  const captureSnapshots = Boolean(reportHtml) || getFlag(flags, 'snapshots') === 'true';

  const session = new SessionManager();
  const live = await setupLiveForSession(session, flags);
  let launchedByUs = false;
  const reports: ReplayReport[] = [];

  try {
    launchedByUs = await openTargetSession(session, flags);

    for (const file of flowFiles) {
      const yaml = await fs.readFile(file, 'utf8');
      const flow = parseFlowYaml(yaml);
      console.log(`\n▶ Running flow "${flow.name}" (${path.basename(file)})...`);
      const rep = await replayFlow(session, flow, {
        stopOnFailure: getFlag(flags, 'continue-on-error') !== 'true',
        variables,
        captureStepSnapshots: captureSnapshots,
        sourceFilePath: file,
      });
      reports.push(rep);
      console.log(
        `  ${rep.passed ? 'PASS' : 'FAIL'} (${rep.completedSteps}/${rep.totalSteps} steps, healed=${rep.healedStepsCount}, ${rep.durationMs}ms)`
      );
      if (rep.healedYamlPath) console.log(`  Auto-healed YAML written to: ${rep.healedYamlPath}`);
      if (rep.lockedYamlPath) console.log(`  Goal-locked YAML written to: ${rep.lockedYamlPath}`);
      for (const o of rep.outcomes) {
        console.log(
          `    ${o.ok ? '✓' : '✗'} #${o.stepIndex} [${o.action}] ${o.name} (${o.durationMs}ms)${
            o.healed ? ' [AUTO-HEALED]' : ''
          }${o.error ? ` -> ${o.error}` : ''}`
        );
      }
    }

    if (reportHtml) {
      const saved = await writeHtmlReport(reportHtml, renderFlowSuiteHtml(reports));
      console.log(`\nHTML Trace Report written to: ${saved}`);
    }
    if (reportJson) {
      const abs = path.resolve(reportJson);
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, JSON.stringify(reports, null, 2), 'utf8');
      console.log(`JSON Report written to: ${abs}`);
    }
    await live.exportIfConfigured();
    if (live.keepOpen && live.server) {
      await waitForInterrupt(live.server.url);
    }
  } finally {
    await live.close().catch(() => {});
    await session.close(launchedByUs).catch(() => {});
  }

  const anyFailed = reports.some((r) => !r.passed);
  process.exit(anyFailed ? 1 : 0);
}

async function runAuditMode(argv: string[]): Promise<void> {
  const { flags } = parseFlags(argv);
  const viewsRaw = getFlag(flags, 'views') ?? '';
  const views = viewsRaw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const targetName =
    getFlag(flags, 'name') ??
    getFlag(flags, 'url') ??
    getFlag(flags, 'cwd') ??
    getFlag(flags, 'exe') ??
    'Target App';
  const settleMs = Number(getFlag(flags, 'settle-ms') ?? 900);
  const htmlPath = getFlag(flags, 'html');
  const mdPath = getFlag(flags, 'md');
  const jsonPath = getFlag(flags, 'json');
  const baselinePath = getFlag(flags, 'baseline');
  const failOnRegression = getFlag(flags, 'fail-on-regression') === 'true';
  const maxIpcIncreasePct = getFlag(flags, 'max-ipc-increase-pct');
  const allowNewBursts = getFlag(flags, 'allow-new-bursts') === 'true';

  const session = new SessionManager();
  const live = await setupLiveForSession(session, flags);
  let launchedByUs = false;
  let gateFailed = false;

  try {
    launchedByUs = await openTargetSession(session, flags);
    const report = await runAppAudit(session, { targetName, views, settleMs });

    let baselineDiff: AuditBaselineDiff | undefined;
    if (baselinePath) {
      const baseRaw = await fs.readFile(path.resolve(baselinePath), 'utf8');
      const baseReport = JSON.parse(baseRaw) as AppAuditReport;
      baselineDiff = compareAuditReports(baseReport, report, {
        maxStartupIpcIncreasePct: maxIpcIncreasePct ? Number(maxIpcIncreasePct) : 15,
        failOnNewDuplicateBursts: !allowNewBursts,
      });
      if (failOnRegression && !baselineDiff.gatePassed) {
        gateFailed = true;
      }
    }

    let md = formatAuditMarkdown(report);
    if (baselineDiff) {
      md = `${formatBaselineDiffMarkdown(baselineDiff)}\n\n---\n\n${md}`;
    }

    if (mdPath) {
      const abs = path.resolve(mdPath);
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, md, 'utf8');
      console.error(`Markdown audit report written to: ${abs}`);
    }
    if (htmlPath) {
      const abs = await writeHtmlReport(htmlPath, renderAuditHtml(report, baselineDiff));
      console.error(`HTML audit report written to: ${abs}`);
    }
    if (jsonPath) {
      const abs = path.resolve(jsonPath);
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(
        abs,
        JSON.stringify(baselineDiff ? { report, baselineDiff } : report, null, 2),
        'utf8'
      );
      console.error(`JSON audit report written to: ${abs}`);
    }

    console.log(md);
    await live.exportIfConfigured();
    if (live.keepOpen && live.server) {
      await waitForInterrupt(live.server.url);
    }
  } finally {
    await live.close().catch(() => {});
    await session.close(launchedByUs).catch(() => {});
  }

  if (gateFailed) {
    process.exit(1);
  }
}

async function runExploreMode(argv: string[]): Promise<void> {
  const { flags } = parseFlags(argv);
  const projectRoot = getFlag(flags, 'project') ?? getFlag(flags, 'cwd');
  const maxViews = Number(getFlag(flags, 'max-views') ?? 12);
  const settleMs = Number(getFlag(flags, 'settle-ms') ?? 700);
  const allowDestructive = getFlag(flags, 'allow-destructive') === 'true';
  const outFlow = getFlag(flags, 'out-flow');
  const jsonPath = getFlag(flags, 'json');

  const session = new SessionManager();
  const live = await setupLiveForSession(session, flags);
  let launchedByUs = false;

  try {
    launchedByUs = await openTargetSession(session, flags);
    const rep = await exploreApp(session, {
      projectRoot,
      maxViews,
      settleMs,
      allowDestructive,
    });

    if (outFlow) {
      const abs = path.resolve(outFlow);
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, rep.generatedSmokeYaml, 'utf8');
      console.error(`Generated smoke YAML written to: ${abs}`);
    }
    if (jsonPath) {
      const abs = path.resolve(jsonPath);
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, JSON.stringify(rep, null, 2), 'utf8');
      console.error(`Exploration JSON written to: ${abs}`);
    }

    console.log(`# PushMe Autonomous Exploration Report (${rep.durationMs}ms)`);
    console.log(`Discovered ${rep.discoveredViews.length} view(s):\n`);
    for (const v of rep.discoveredViews) {
      console.log(
        `- **${v.name}** | interactive=${v.interactiveCount} | layoutIssues=${v.layoutIssueCount} | headings=[${v.keyHeadings.join(', ')}] | ipcs=[${v.ipcCommands.slice(0, 6).join(', ')}]`
      );
    }
    console.log('\n## Synthesized Smoke YAML\n```yaml\n' + rep.generatedSmokeYaml.trimEnd() + '\n```');
    await live.exportIfConfigured();
    if (live.keepOpen && live.server) {
      await waitForInterrupt(live.server.url);
    }
  } finally {
    await live.close().catch(() => {});
    await session.close(launchedByUs).catch(() => {});
  }
}

async function runDoctorMode(args: string[]): Promise<void> {
  const { flags } = parseFlags(args);
  const asJson = getFlag(flags, 'json') === 'true';
  try {
    const report = await runDoctor();
    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatDoctorReport(report));
    }
    if (!report.healthy) {
      process.exitCode = 1;
    }
  } finally {
    disposeOsUiaWorker();
  }
}

async function runLiveHubMode(argv: string[]): Promise<void> {
  const { flags } = parseFlags(argv);
  const portRaw = getFlag(flags, 'port') ?? process.env.PUSHME_LIVE_PORT;
  const parsedPort = portRaw ? Number(portRaw) : 19888;
  const port = Number.isFinite(parsedPort) && parsedPort >= 0 ? parsedPort : 19888;
  const exportPath = getFlag(flags, 'export') ?? getFlag(flags, 'live-export');

  const server = new PushmeLiveServer({ port });
  const started = await server.start();
  console.log(`PushMe Swarm Live Hub running (zero-screenshot):`);
  console.log(`  Viewer URL : ${started.url}`);
  console.log(`  Ingest WS  : ${started.ingestUrl}`);
  console.log('Press Ctrl+C to stop' + (exportPath ? ` and export replay to ${exportPath}` : '') + '.');

  await new Promise<void>((resolve) => {
    const done = () => resolve();
    process.once('SIGINT', done);
    process.once('SIGTERM', done);
  });

  try {
    if (exportPath) {
      const saved = await server.exportReplayToFile(exportPath);
      console.error(`[pushme-live] Zero-screenshot replay HTML written to: ${saved}`);
    }
  } finally {
    await server.close();
  }
}

function printHelp(): void {
  console.log(`PushMe — Zero-Screenshot Semantic AI Testing & UI/UX Audit Platform (Web / Electron / Tauri / Windows UIA)

Usage:
  pushme [mcp]                                      Start MCP Server on stdio (26 tools) — live viewer on :19888 by default, --live false to disable
  pushme live [--port 19888] [--export out.html]    Start persistent Swarm Live Hub for multi-agent viewing
  pushme --version                                  Print PushMe version
  pushme doctor [--json]                            Check local Node / Chromium / Win UIA / macOS AX / Cargo / Mobile readiness
  pushme analyze <project-dir> [--out file]         Scan Web / Electron / Tauri repo (routes, commands/APIs, i18n, nav graph)
    --app-type <auto|web|electron|tauri>
  pushme explore [target opts]                      Autonomously explore app & generate smoke YAML
    --project <dir> --max-views <12> --out-flow <smoke.yaml>
  pushme run <flow.yaml|dir> [target opts]          Replay YAML flow (proactive auto-healing built-in)
    --url <http://localhost:3000> [--headless]      Launch Web/SPA target in headless Chromium/Edge
    --command "pnpm dev" --cwd <dir>                Launch via dev command (Tauri / Electron)
    --exe <path/to/app.exe>                         Launch packaged Tauri, Electron, or Native binary
    --app-type <auto|web|electron|tauri|cdp|native> Override target kind auto-detection
    --window-title <substr> --pid <pid>             Attach/match native desktop window (Win32 UIA / macOS AX)
    --browser-path <path>                           Custom Chrome/Edge/Chromium path for Web mode
    --port <9222>                                   Attach to running CDP port
    --bridge <ws://127.0.0.1:19876>                 Attach to cross-platform tauri-plugin-pushme
    --project <dir>                                 Load AppMap + i18n dictionary for proactive healing
    --sandbox --sandbox-env KEY=DIR --backup <p>  Isolate user dirs, map env subdirs & backup/restore host data
    --report <report.html> --json <report.json>     Write zero-screenshot trace reports
    --live [port] --live-hub <url>                  Stream zero-screenshot UI + Swarm Cursors to browser viewer
    --live-export <replay.html> --live-keep-open    Export interactive zero-screenshot replay or keep viewer open
    --agent-id <id> --agent-label <label>           Identify worker cursor in Swarm Live Hub
    --var KEY=VALUE                                 Pass variable for \${KEY} interpolation
  pushme audit --views "A,B,C" [target opts]        Multi-view semantic/IPC/HTTP/layout audit
    --baseline <prev.json> --fail-on-regression     Compare against baseline & enforce CI gate
    --html <audit.html> --md <audit.md> --json <audit.json>
`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const sub = args[0];

  if (!sub || sub === 'mcp') {
    await runMcpMode(sub === 'mcp' ? args.slice(1) : args);
    return;
  }
  if (sub === '--help' || sub === '-h' || sub === 'help') {
    printHelp();
    return;
  }
  if (sub === '--version' || sub === '-v' || sub === 'version') {
    console.log(PUSHME_VERSION);
    return;
  }
  if (sub === 'doctor') {
    await runDoctorMode(args.slice(1));
    return;
  }
  if (sub === 'live') {
    await runLiveHubMode(args.slice(1));
    return;
  }
  if (sub === 'analyze') {
    await runAnalyzeMode(args.slice(1));
    return;
  }
  if (sub === 'explore') {
    await runExploreMode(args.slice(1));
    return;
  }
  if (sub === 'run') {
    await runFlowsMode(args.slice(1));
    return;
  }
  if (sub === 'audit') {
    await runAuditMode(args.slice(1));
    return;
  }

  console.error(`Unknown subcommand: ${sub}`);
  printHelp();
  process.exit(2);
}

main().catch((err) => {
  console.error('[pushme] Fatal error:', err instanceof Error ? err.message : err);
  process.exit(1);
});
