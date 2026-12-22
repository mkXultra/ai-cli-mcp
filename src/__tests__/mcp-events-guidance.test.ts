import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { Client as LegacyClient } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport as LegacyStdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const SERVER_PATH = resolve('dist/bin/ai-cli-mcp.js');

const FAKE_CLI_SOURCE = `#!/usr/bin/env node
const args = process.argv.slice(2);
let prompt = '';
for (let index = 0; index < args.length; index += 1) {
  if (args[index] === '-p' || args[index] === '--prompt') {
    prompt = args[index + 1] || '';
    index += 1;
  }
}
process.stdout.write('guidance output: ' + prompt + '\\n');
`;

// Any tool description other than `run` (and the docs) must stay free of
// subscription guidance.
const GUIDANCE_PATTERN = /job\.finished|MCP Events|subscribe/i;
// Results must never carry subscription hints or event fields.
const RESULT_HINT_PATTERN = /job\.finished|MCP Events|subscribe|subscription|eventId/i;

interface FakeCli {
  dir: string;
  path: string;
}

function createFakeCli(): FakeCli {
  const dir = mkdtempSync(join(tmpdir(), 'ai-cli-events-guidance-'));
  const unixPath = join(dir, 'fake-claude');
  const scriptPath = join(dir, 'fake-claude.cjs');
  writeFileSync(scriptPath, FAKE_CLI_SOURCE);
  if (process.platform === 'win32') {
    writeFileSync(join(dir, 'fake-claude.cmd'), `@ECHO off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`);
    return { dir, path: join(dir, 'fake-claude.cmd') };
  }
  writeFileSync(unixPath, FAKE_CLI_SOURCE);
  chmodSync(unixPath, 0o755);
  return { dir, path: unixPath };
}

function serverEnv(cliPath: string): Record<string, string> {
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

function expectNoSubscriptionHints(result: any): void {
  const serialized = JSON.stringify(result);
  expect(serialized).not.toMatch(RESULT_HINT_PATTERN);
}

describe('MCP Events client guidance', () => {
  let fakeCli: FakeCli;
  let env: Record<string, string>;
  const openClients: Array<{ close(): Promise<void> }> = [];

  beforeAll(() => {
    fakeCli = createFakeCli();
    env = serverEnv(fakeCli.path);
  });

  afterEach(async () => {
    while (openClients.length > 0) {
      await openClients.pop()!.close().catch(() => undefined);
    }
  });

  afterAll(() => {
    rmSync(fakeCli.dir, { recursive: true, force: true });
  });

  async function connectModern() {
    const client = new Client(
      { name: 'events-guidance-test', version: '1.0.0' },
      { versionNegotiation: { mode: 'auto' } }
    );
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [SERVER_PATH],
      env,
      stderr: 'ignore',
    });
    await client.connect(transport);
    openClients.push(client);
    return client;
  }

  async function connectLegacy() {
    const client = new LegacyClient({ name: 'events-guidance-legacy-test', version: '1.0.0' });
    const transport = new LegacyStdioClientTransport({
      command: process.execPath,
      args: [SERVER_PATH],
      env,
      stderr: 'ignore',
    });
    await client.connect(transport);
    openClients.push(client);
    return client;
  }

  // A v2 client that supports Events but pins the legacy handshake: capable
  // client, connection without the Events extension.
  async function connectCapableLegacyConnection() {
    const client = new Client(
      { name: 'events-guidance-legacy-connection', version: '1.0.0' },
      { versionNegotiation: { mode: 'legacy' } }
    );
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [SERVER_PATH],
      env,
      stderr: 'ignore',
    });
    await client.connect(transport);
    openClients.push(client);
    return client;
  }

  it('guides clients conditionally and keeps tool results free of subscription fields', async () => {
    const client = await connectModern();
    const { tools } = await client.listTools();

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

    const runTool = tools.find(tool => tool.name === 'run')!;
    const description = runTool.description ?? '';

    // Conditional wording, in the requested order and with the requested actions.
    expect(description).toMatch(/If MCP Events are available on this connection/);
    expect(description).toMatch(/the client supports them/);
    expect(description).toMatch(/this server connection advertises the io\.modelcontextprotocol\/events extension/);
    expect(description).toMatch(/subscribe once to job\.finished with empty arguments before the first run/);
    expect(description).toMatch(/reuse that subscription for later runs/);
    expect(description).toMatch(/call get_result\(pid\) when a notification arrives/);
    // The fallback covers every case where Events is unavailable on the
    // current connection, not only clients that lack support entirely.
    expect(description).toMatch(/Otherwise, including when a capable client's current connection does not offer Events, use the wait tool instead/);
    expect(description).not.toMatch(/must subscribe|always subscribe|subscribe automatically/i);

    // Guidance is near the beginning: before the model catalogue and the
    // prompt input section, and within the opening block of the description.
    const guidanceIndex = description.indexOf('MCP Events');
    expect(guidanceIndex).toBeGreaterThan(-1);
    expect(guidanceIndex).toBeLessThan(600);
    expect(guidanceIndex).toBeLessThan(description.indexOf('**Supported models**'));
    expect(guidanceIndex).toBeLessThan(description.indexOf('**Prompt input**'));
    expect(guidanceIndex).toBeLessThan(description.indexOf('**Prompt tips**'));

    // The run input schema is untouched.
    expect(runTool.inputSchema.type).toBe('object');
    expect(runTool.inputSchema.required).toEqual(['workFolder']);
    expect(Object.keys(runTool.inputSchema.properties ?? {}).sort()).toEqual([
      'model',
      'prompt',
      'prompt_file',
      'reasoning_effort',
      'session_id',
      'workFolder',
    ]);

    // No other tool gained subscription guidance.
    for (const tool of tools) {
      if (tool.name === 'run') continue;
      expect(tool.description ?? '').not.toMatch(GUIDANCE_PATTERN);
    }
    // Existing fallback tools keep returning their documented shapes.
    const runResult = await client.callTool({
      name: 'run',
      arguments: { prompt: 'guidance-run', workFolder: process.cwd() },
    });
    expectNoSubscriptionHints(runResult);
    const started = parseToolJson(runResult);
    // `run` response schema is unchanged.
    expect(Object.keys(started).sort()).toEqual(['agent', 'message', 'pid', 'status']);
    expect(started).toMatchObject({ agent: 'claude', status: 'started' });

    const waited = parseToolJson(await client.callTool({
      name: 'wait',
      arguments: { pids: [started.pid], timeout: 0 },
    }));
    expect(waited[0]).toMatchObject({ pid: started.pid, status: 'completed' });
    expect(waited[0].stdout).toContain('guidance output');

    const getResult = await client.callTool({ name: 'get_result', arguments: { pid: started.pid } });
    expectNoSubscriptionHints(getResult);
    const result = parseToolJson(getResult);
    expect(result).toMatchObject({ pid: started.pid, status: 'completed' });
    expect(result.stdout).toContain('guidance output');

    const peekResult = await client.callTool({
      name: 'peek',
      arguments: { pids: [started.pid], peek_time_sec: 1 },
    });
    expectNoSubscriptionHints(peekResult);
    const peeked = parseToolJson(peekResult);
    expect(peeked.processes[0]).toMatchObject({ pid: started.pid, status: 'completed' });

    // Cleanup keeps its existing shape too.
    const cleanup = await client.callTool({ name: 'cleanup_processes', arguments: {} });
    expectNoSubscriptionHints(cleanup);
  }, 30000);

  it('serves the same conditional guidance and clean results to a legacy client', async () => {
    const client = await connectLegacy();
    const { tools } = await client.listTools();
    const runTool = tools.find(tool => tool.name === 'run')!;
    expect(runTool.description).toMatch(/If MCP Events are available on this connection/);
    expect(runTool.description).toMatch(/Otherwise/);
    expect(runTool.description).toMatch(/current connection does not offer Events/);
    expect(runTool.description).toMatch(/use the wait tool instead/);

    const runResult = await client.callTool({
      name: 'run',
      arguments: { prompt: 'guidance-legacy', workFolder: process.cwd() },
    });
    expectNoSubscriptionHints(runResult);
    const started = parseToolJson(runResult);
    expect(Object.keys(started).sort()).toEqual(['agent', 'message', 'pid', 'status']);

    const waited = parseToolJson(await client.callTool({
      name: 'wait',
      arguments: { pids: [started.pid], timeout: 0 },
    }));
    expect(waited[0]).toMatchObject({ pid: started.pid, status: 'completed' });

    expect(client.getServerCapabilities()?.extensions).toBeUndefined();

    await client.callTool({ name: 'cleanup_processes', arguments: {} });
  }, 30000);

  it('guides a capable v2 client whose negotiated connection lacks Events', async () => {
    const client = await connectCapableLegacyConnection();
    const { tools } = await client.listTools();
    const description = tools.find(tool => tool.name === 'run')!.description ?? '';

    // Same conditional guidance: the fallback depends on this connection, not
    // on whether the client could support Events at all.
    expect(description).toMatch(/If MCP Events are available on this connection/);
    expect(description).toMatch(/Otherwise/);
    expect(description).toMatch(/current connection does not offer Events/);
    expect(description).toMatch(/use the wait tool instead/);
    expect(client.getServerCapabilities()?.extensions).toBeUndefined();

    // Fallback tools and schemas are unchanged on this connection.
    const runResult = await client.callTool({
      name: 'run',
      arguments: { prompt: 'guidance-capable-legacy', workFolder: process.cwd() },
    });
    expectNoSubscriptionHints(runResult);
    const started = parseToolJson(runResult);
    expect(Object.keys(started).sort()).toEqual(['agent', 'message', 'pid', 'status']);

    const waited = parseToolJson(await client.callTool({
      name: 'wait',
      arguments: { pids: [started.pid], timeout: 0 },
    }));
    expect(waited[0]).toMatchObject({ pid: started.pid, status: 'completed' });

    const result = parseToolJson(await client.callTool({
      name: 'get_result',
      arguments: { pid: started.pid },
    }));
    expect(result).toMatchObject({ pid: started.pid, status: 'completed' });

    await client.callTool({ name: 'cleanup_processes', arguments: {} });
  }, 30000);
});
