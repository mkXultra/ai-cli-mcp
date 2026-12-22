import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { EventsClientExtension } from '@modelcontextprotocol/client/ext/events';
import { Client as LegacyClient } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport as LegacyStdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const tempDirs: string[] = [];

const expectedPackageFiles = [
  'CHANGELOG.md',
  'LICENSE',
  'README.ja.md',
  'README.md',
  'dist/app/aliases.js',
  'dist/app/cli.js',
  'dist/app/connection-lifecycle.js',
  'dist/app/events.js',
  'dist/app/mcp.js',
  'dist/bin/ai-cli-mcp.js',
  'dist/bin/ai-cli.js',
  'dist/cli-builder.js',
  'dist/cli-parse.js',
  'dist/cli-process-service.js',
  'dist/cli-utils.js',
  'dist/cli.js',
  'dist/detached-runner.cjs',
  'dist/model-catalog.js',
  'dist/model-config.js',
  'dist/model-discovery.js',
  'dist/model-selection.js',
  'dist/parsers.js',
  'dist/peek.js',
  'dist/process-result.js',
  'dist/process-termination.js',
  'dist/process-service.js',
  'dist/server.js',
  'dist/spawn-cli.js',
  'package.json',
  'server.json',
].sort();

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function npmPackArgs(packDir: string): { executable: string; args: string[] } {
  const args = ['pack', '--json', '--pack-destination', packDir];
  if (process.platform === 'win32') {
    args.unshift(
      process.env.npm_execpath || join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    );
    return { executable: process.execPath, args };
  }
  return { executable: 'npm', args };
}

function packInto(packDir: string): { tarball: string; files: string[] } {
  const { executable, args } = npmPackArgs(packDir);
  const output = execFileSync(executable, args, {
    cwd: process.cwd(),
    encoding: 'utf8',
    env: { ...process.env, HUSKY: '0', npm_config_cache: join(packDir, '.npm-cache') },
  });
  const [packed] = parsePackJson(output);
  return {
    tarball: join(packDir, packed.filename),
    files: packed.files.map((file: { path: string }) => file.path),
  };
}

function parsePackJson(output: string): any[] {
  const jsonStart = output.indexOf('[');
  if (jsonStart === -1) {
    throw new Error(`npm pack --json did not produce JSON output:\n${output}`);
  }
  return JSON.parse(output.slice(jsonStart));
}

const FAKE_CLI_SOURCE = `#!/usr/bin/env node
const args = process.argv.slice(2);
let prompt = '';
for (let index = 0; index < args.length; index += 1) {
  if (args[index] === '-p' || args[index] === '--prompt') {
    prompt = args[index + 1] || '';
    index += 1;
  }
}
process.stdout.write('packed output: ' + prompt + '\\n');
`;

function packedServerEnv(cliPath: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (typeof value === 'string') env[name] = value;
  }
  env.VITEST = '';
  env.MCP_CLAUDE_DEBUG = '';
  env.CLAUDE_CLI_NAME = cliPath;
  return env;
}

function parseToolJson(result: any): any {
  const content = result?.content;
  if (!Array.isArray(content) || typeof content[0]?.text !== 'string') {
    throw new Error(`Unexpected tool result: ${JSON.stringify(result)}`);
  }
  return JSON.parse(content[0].text);
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('npm package smoke', () => {
  it('packs only the runtime files needed by the published package', () => {
    const packDir = makeTempDir('ai-cli-pack-smoke-');
    const npmArgs = ['pack', '--json', '--pack-destination', packDir];
    const executable = process.platform === 'win32' ? process.execPath : 'npm';
    if (process.platform === 'win32') {
      npmArgs.unshift(
        process.env.npm_execpath || join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
      );
    }
    const output = execFileSync(
      executable,
      npmArgs,
      {
        cwd: process.cwd(),
        encoding: 'utf8',
        env: {
          ...process.env,
          HUSKY: '0',
          npm_config_cache: join(packDir, '.npm-cache'),
        },
      }
    );

    const [packed] = parsePackJson(output);
    const filePaths = packed.files.map((file: { path: string }) => file.path).sort();

    expect(filePaths).toEqual(expectedPackageFiles);
    expect(packed.entryCount).toBe(expectedPackageFiles.length);
    expect(filePaths.some((path: string) => path.startsWith('src/'))).toBe(false);
    expect(filePaths.some((path: string) => path.startsWith('.github/'))).toBe(false);
    expect(filePaths.some((path: string) => path.includes('__tests__'))).toBe(false);
    expect(filePaths).not.toContain('package-lock.json');
  });

  it('keeps published bin entrypoints executable through node shebangs', () => {
    expect(readFileSync('dist/bin/ai-cli.js', 'utf8').startsWith('#!/usr/bin/env node')).toBe(true);
    expect(readFileSync('dist/bin/ai-cli-mcp.js', 'utf8').startsWith('#!/usr/bin/env node')).toBe(true);
  });

  it('keeps the MCP registry manifest version aligned with the npm package', () => {
    const packageJson = JSON.parse(readFileSync('package.json', 'utf8'));
    const serverJson = JSON.parse(readFileSync('server.json', 'utf8'));

    expect(serverJson.name).toBe(packageJson.mcpName);
    expect(serverJson.description).toBe(packageJson.description);
    expect(serverJson.description.length).toBeLessThanOrEqual(100);
    expect(serverJson.version).toBe(packageJson.version);
    expect(serverJson.packages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          registryType: 'npm',
          identifier: packageJson.name,
          version: packageJson.version,
        }),
      ])
    );
  });

  it('keeps package metadata aligned with packed runtime files', () => {
    const packageJson = JSON.parse(readFileSync('package.json', 'utf8'));
    const packageLock = JSON.parse(readFileSync('package-lock.json', 'utf8'));

    expect(packageLock.version).toBe(packageJson.version);
    expect(packageLock.packages[''].version).toBe(packageJson.version);
    expect(expectedPackageFiles).toContain(packageJson.main);

    for (const binPath of Object.values(packageJson.bin)) {
      expect(expectedPackageFiles).toContain(binPath);
    }
  });

  // The packed tarball is extracted and served as-is (its declared dependencies
  // resolve through a symlink to the project install). `tar` and directory
  // symlinks are POSIX-only, so this runtime portability check runs there.
  const packedOnly = process.platform === 'win32' ? it.skip : it;

  packedOnly('serves MCP Events and legacy fallback from the packed tarball', async () => {
    const workDir = makeTempDir('ai-cli-packed-runtime-');
    const { tarball, files } = packInto(workDir);
    expect(files).toEqual(expect.arrayContaining([
      'dist/app/events.js',
      'dist/app/mcp.js',
      'dist/bin/ai-cli-mcp.js',
      'README.md',
      'README.ja.md',
    ]));

    execFileSync('tar', ['-xzf', tarball, '-C', workDir], { stdio: 'ignore' });
    const packageDir = join(workDir, 'package');
    symlinkSync(resolve('node_modules'), join(packageDir, 'node_modules'), 'dir');
    const serverPath = join(packageDir, 'dist/bin/ai-cli-mcp.js');
    const cliPath = join(workDir, 'fake-claude');
    writeFileSync(cliPath, FAKE_CLI_SOURCE);
    chmodSync(cliPath, 0o755);
    const env = packedServerEnv(cliPath);

    // The packed READMEs are the published documentation for the opt-in feature.
    expect(readFileSync(join(packageDir, 'README.md'), 'utf8')).toContain('## MCP Events (opt-in, experimental)');
    expect(readFileSync(join(packageDir, 'README.ja.md'), 'utf8')).toContain('## MCP Events（オプトイン・実験的機能）');

    const events = new EventsClientExtension();
    const modern = new Client(
      { name: 'packed-modern-test', version: '1.0.0' },
      { versionNegotiation: { mode: 'auto' }, extensions: [events] }
    );
    let legacy: LegacyClient | undefined;
    let subscription: { cancel(): Promise<void>; [Symbol.asyncIterator](): AsyncIterator<any> } | undefined;
    try {
      await modern.connect(new StdioClientTransport({
        command: process.execPath,
        args: [serverPath],
        env,
        stderr: 'ignore',
      }));

      // Real modern negotiation against the packed artifact.
      expect(modern.getProtocolEra()).toBe('modern');
      expect(modern.getServerCapabilities()?.extensions?.['io.modelcontextprotocol/events']).toBeDefined();
      expect(events.supported).toBe(true);
      const listed = await events.list();
      const jobFinished = listed.events.find(event => event.name === 'job.finished');
      expect(jobFinished?.delivery).toEqual(expect.arrayContaining(['poll', 'push']));

      const { tools } = await modern.listTools();
      expect(tools.map(tool => tool.name).sort()).toEqual([
        'cleanup_processes',
        'doctor',
        'get_result',
        'kill_process',
        'list_processes',
        'models',
        'peek',
        'run',
        'wait',
      ]);
      expect(tools.find(tool => tool.name === 'run')?.description).toContain(
        'If MCP Events are available on this connection'
      );

      const ownedSubscription = await events.subscribe({ name: 'job.finished', arguments: {} }) as any;
      subscription = ownedSubscription;
      const received: any[] = [];
      const pump = (async () => {
        for await (const event of ownedSubscription as any) received.push(event);
      })();

      const started = parseToolJson(await modern.callTool({
        name: 'run',
        arguments: { prompt: 'packed-runtime', workFolder: process.cwd() },
      }));

      const deadline = Date.now() + 20_000;
      while (received.length === 0 && Date.now() < deadline) {
        await new Promise(resolveWait => setTimeout(resolveWait, 50));
      }
      expect(received).toHaveLength(1);
      expect(received[0].name).toBe('job.finished');
      expect(received[0].eventId).toMatch(/^job-/);
      expect(received[0].data).toEqual({ pid: started.pid, agent: 'claude', status: 'completed' });

      // The terminal result is readable when the notification arrives.
      const result = parseToolJson(await modern.callTool({ name: 'get_result', arguments: { pid: started.pid } }));
      expect(result.status).toBe('completed');
      expect(result.stdout).toContain('packed output');

      await new Promise(resolveWait => setTimeout(resolveWait, 500));
      expect(received).toHaveLength(1);

      await ownedSubscription.cancel();
      await pump.catch(() => undefined);
      subscription = undefined;

      // A 2025-era client keeps the fallback tools on the same packed artifact.
      legacy = new LegacyClient({ name: 'packed-legacy-test', version: '1.0.0' });
      await legacy.connect(new LegacyStdioClientTransport({
        command: process.execPath,
        args: [serverPath],
        env,
        stderr: 'ignore',
      }));
      expect(legacy.getServerCapabilities()?.extensions).toBeUndefined();
      expect((await legacy.listTools()).tools).toHaveLength(9);
      const legacyStarted = parseToolJson(await legacy.callTool({
        name: 'run',
        arguments: { prompt: 'packed-legacy', workFolder: process.cwd() },
      }));
      const waited = parseToolJson(await legacy.callTool({
        name: 'wait',
        arguments: { pids: [legacyStarted.pid], timeout: 0 },
      }));
      expect(waited[0]).toMatchObject({ pid: legacyStarted.pid, status: 'completed' });
      expect(waited[0].stdout).toContain('packed output');
    } finally {
      if (subscription) await subscription.cancel().catch(() => undefined);
      if (legacy) await legacy.close().catch(() => undefined);
      await modern.close().catch(() => undefined);
    }
  }, 120_000);
});
