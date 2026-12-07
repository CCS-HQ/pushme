import fs from 'node:fs/promises';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';
import { parseFlowYaml } from '../src/flow/flow-engine.js';
import { createPushmeMcpServer } from '../src/mcp/server.js';
import { PUSHME_VERSION } from '../src/version.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

function extractSection(content: string, startHeading: string, endHeading: string): string {
  const start = content.indexOf(startHeading);
  if (start === -1) {
    throw new Error(`Heading not found: ${startHeading}`);
  }
  const end = content.indexOf(endHeading, start + startHeading.length);
  if (end === -1) {
    throw new Error(`End heading not found: ${endHeading}`);
  }
  return content.slice(start, end);
}

function extractMcpTableTools(section: string): string[] {
  const tools = new Set<string>();
  for (const line of section.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('|')) continue;
    const cols = trimmed.split('|').map((c) => c.trim());
    // Markdown row: | Category | Tools | Description | -> ['', col1, col2, col3, '']
    if (cols.length < 4) continue;
    const toolsCol = cols[2];
    if (!toolsCol || toolsCol === ':---' || /^[-:]+$/.test(toolsCol)) continue;
    for (const match of toolsCol.matchAll(/`([a-z][a-z0-9_]+)`/g)) {
      tools.add(match[1]);
    }
  }
  return [...tools].sort();
}

function extractPushmeCliFlagsFromMarkdown(markdown: string): string[] {
  const found = new Set<string>();
  const codeBlockRegex = /```[^\n]*\n([\s\S]*?)```/g;

  for (const blockMatch of markdown.matchAll(codeBlockRegex)) {
    const rawLines = blockMatch[1].split(/\r?\n/);
    const joinedLines: string[] = [];
    let buffer = '';

    for (const rawLine of rawLines) {
      const line = rawLine.trim();
      if (!line) {
        if (buffer) {
          joinedLines.push(buffer);
          buffer = '';
        }
        continue;
      }
      const continues = /(?:\\|`)$/.test(line);
      const cleaned = line.replace(/(?:\\|`)$/, '').trim();
      buffer = buffer ? `${buffer} ${cleaned}` : cleaned;
      if (!continues) {
        joinedLines.push(buffer);
        buffer = '';
      }
    }
    if (buffer) joinedLines.push(buffer);

    for (const line of joinedLines) {
      // Ignore comments and lines that are not invoking pushme CLI
      if (line.startsWith('#')) continue;
      const cmdMatch = /(?:^|[;&|]\s*)(?:node\s+\S*dist\/cli\.js|pushme)(?=\s|$)(.*)$/.exec(
        line
      );
      if (!cmdMatch) continue;

      let tail = cmdMatch[1];
      // Strip quoted values (e.g. --command "pnpm tauri dev") and comments
      tail = tail.replace(/"[^"]*"|'[^']*'/g, ' ');
      tail = tail.split(/\s+#/)[0];
      // Stop before standalone `--` separator
      tail = tail.split(/\s+--(?:\s|$)/)[0];

      for (const flagMatch of tail.matchAll(/(?:^|\s)--([a-z][a-z0-9-]*)(?=\s|=|$)/g)) {
        found.add(flagMatch[1]);
      }
    }
  }

  return [...found].sort();
}

describe('repo-contracts', () => {
  it('keeps package.json, Cargo.toml, and PUSHME_VERSION synchronized and non-publishable', async () => {
    const pkgRaw = await fs.readFile(path.join(REPO_ROOT, 'package.json'), 'utf8');
    const pkg = JSON.parse(pkgRaw) as {
      version: string;
      private?: boolean;
      publishConfig?: unknown;
      files?: unknown;
    };

    const cargoRaw = await fs.readFile(
      path.join(REPO_ROOT, 'crates/tauri-plugin-pushme/Cargo.toml'),
      'utf8'
    );
    const cargoVersion = /^version\s*=\s*"([^"]+)"/m.exec(cargoRaw)?.[1];
    const cargoReadme = /^readme\s*=\s*"([^"]+)"/m.exec(cargoRaw)?.[1];

    expect(cargoVersion).toBeTruthy();
    expect(pkg.version).toBe(cargoVersion);
    expect(PUSHME_VERSION).toBe(pkg.version);
    expect(pkg.private).toBe(true);
    expect(pkg.publishConfig).toBeUndefined();
    expect(pkg.files).toBeUndefined();
    expect(cargoRaw).toMatch(/^publish\s*=\s*false\b/m);

    expect(cargoReadme).toBeTruthy();
    await expect(
      fs.access(path.join(REPO_ROOT, 'crates/tauri-plugin-pushme', cargoReadme!))
    ).resolves.toBeUndefined();
  });

  it('matches live MCP tools and count across README.md, README_ZH.md, and CLI help', async () => {
    const { server, session } = createPushmeMcpServer();
    const client = new Client({ name: 'repo-contracts-client', version: '0.1.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    let liveTools: string[] = [];
    try {
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      const { tools } = await client.listTools();
      expect(tools.length).toBeGreaterThan(0);
      for (const tool of tools) {
        expect(tool.description?.trim().length).toBeGreaterThan(0);
      }
      liveTools = tools.map((t) => t.name).sort();
    } finally {
      await client.close().catch(() => {});
      await server.close().catch(() => {});
      await session.close(false).catch(() => {});
    }

    const count = liveTools.length;
    const [readmeEn, readmeZh, cliSource] = await Promise.all([
      fs.readFile(path.join(REPO_ROOT, 'README.md'), 'utf8'),
      fs.readFile(path.join(REPO_ROOT, 'README_ZH.md'), 'utf8'),
      fs.readFile(path.join(REPO_ROOT, 'src/cli.ts'), 'utf8'),
    ]);

    expect(readmeEn).toContain(`(${count} Tools)`);
    expect(readmeEn).toContain(`MCP-${count}%20Tools`);
    const enToolsSection = extractSection(readmeEn, '### MCP Tool Reference', '### Example Prompts');
    expect(extractMcpTableTools(enToolsSection)).toEqual(liveTools);

    expect(readmeZh).toContain(`（${count} 个工具）`);
    expect(readmeZh).toContain(`（${count} Tools）`);
    expect(readmeZh).toContain(`MCP-${count}%20Tools`);
    const zhToolsSection = extractSection(readmeZh, '### MCP 工具清单', '### 自然语言指令示例');
    expect(extractMcpTableTools(zhToolsSection)).toEqual(liveTools);

    expect(cliSource).toContain(`(${count} tools)`);
  });

  it('keeps documented CLI flags in sync with src/cli.ts and validates example YAML flows', async () => {
    const [cliSource, readmeEn, readmeZh, ciDoc] = await Promise.all([
      fs.readFile(path.join(REPO_ROOT, 'src/cli.ts'), 'utf8'),
      fs.readFile(path.join(REPO_ROOT, 'README.md'), 'utf8'),
      fs.readFile(path.join(REPO_ROOT, 'README_ZH.md'), 'utf8'),
      fs.readFile(path.join(REPO_ROOT, 'docs/ci-integration.md'), 'utf8'),
    ]);

    const supportedFlags = new Set<string>(['version', 'help']);
    for (const m of cliSource.matchAll(/(?:getFlag\(\s*flags\s*,|flags\.get\()\s*'([^']+)'/g)) {
      supportedFlags.add(m[1]);
    }

    for (const [docName, docContent] of [
      ['README.md', readmeEn],
      ['README_ZH.md', readmeZh],
      ['docs/ci-integration.md', ciDoc],
    ] as const) {
      const docFlags = extractPushmeCliFlagsFromMarkdown(docContent);
      expect(docFlags.length, `${docName} should contain CLI flag examples`).toBeGreaterThan(0);
      for (const flag of docFlags) {
        expect(supportedFlags.has(flag), `${docName} references unknown CLI flag --${flag}`).toBe(
          true
        );
      }
    }

    const examplesDir = path.join(REPO_ROOT, 'examples');
    const exampleFiles = (await fs.readdir(examplesDir)).filter((f) => /\.ya?ml$/i.test(f));
    expect(exampleFiles.length).toBeGreaterThan(0);
    for (const file of exampleFiles) {
      const yaml = await fs.readFile(path.join(examplesDir, file), 'utf8');
      const flow = parseFlowYaml(yaml);
      expect(flow.name?.trim().length).toBeGreaterThan(0);
      expect(flow.steps.length).toBeGreaterThan(0);
    }
  });

  it('enforces .gitignore artifact patterns and Rust bridge README protocol constants', async () => {
    const [gitignore, bridgeReadme, libRs, protocolRs] = await Promise.all([
      fs.readFile(path.join(REPO_ROOT, '.gitignore'), 'utf8'),
      fs.readFile(path.join(REPO_ROOT, 'crates/tauri-plugin-pushme/README.md'), 'utf8'),
      fs.readFile(path.join(REPO_ROOT, 'crates/tauri-plugin-pushme/src/lib.rs'), 'utf8'),
      fs.readFile(path.join(REPO_ROOT, 'crates/tauri-plugin-pushme/src/protocol.rs'), 'utf8'),
    ]);

    for (const pattern of [
      'dist/',
      'reports/',
      '*.healed.yaml',
      '*.lock.yaml',
      'pushme-sandbox-*/',
      'pushme-wv2-*/',
      'pushme-backup-*/',
    ]) {
      expect(gitignore).toContain(pattern);
    }

    const rustSource = `${libRs}\n${protocolRs}`;
    for (const invariant of [
      '19876',
      'PUSHME_BRIDGE_PORT',
      '127.0.0.1',
      '/__pushme_eval_result',
      'plugin:pushme|__pushme_eval_result',
    ]) {
      expect(bridgeReadme).toContain(invariant);
      expect(rustSource).toContain(invariant);
    }
  });

  it('enforces local-clone-only posture without registry publishing docs or workflows', async () => {
    await expect(fs.access(path.join(REPO_ROOT, '.github/workflows/release.yml'))).rejects.toThrow();
    await expect(fs.access(path.join(REPO_ROOT, 'docs/releasing.md'))).rejects.toThrow();

    const docFiles = [
      'README.md',
      'README_ZH.md',
      'docs/ci-integration.md',
      'crates/tauri-plugin-pushme/README.md',
      'CONTRIBUTING.md',
    ];
    const forbidden = [
      'npm install -g pushme-tauri-mcp',
      'npx -y pushme-tauri-mcp',
      'crates.io',
      'pack:check',
    ];

    for (const rel of docFiles) {
      const content = await fs.readFile(path.join(REPO_ROOT, rel), 'utf8');
      for (const token of forbidden) {
        expect(content, `${rel} should not reference "${token}"`).not.toContain(token);
      }
    }
  });
});
