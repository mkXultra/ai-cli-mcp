import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { EventsClientExtension } from '@modelcontextprotocol/client/ext/events';
import { Client as LegacyClient } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport as LegacyStdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { z } from 'zod';
import { ClaudeMock } from './utils/claude-mock.js';

const SERVER_PATH = resolve('dist/bin/ai-cli-mcp.js');
const EVENTS_EXTENSION = 'io.modelcontextprotocol/events';
const MODERN_PROTOCOL_VERSION = '2026-07-28';
const MODERN_META = {
  'io.modelcontextprotocol/protocolVersion': MODERN_PROTOCOL_VERSION,
  'io.modelcontextprotocol/clientInfo': { name: 'mixed-handshake-test', version: '1.0.0' },
  'io.modelcontextprotocol/clientCapabilities': {},
};

/** A CLI child that stays alive until the host tears it down. */
const LONG_RUNNING_CLI_SOURCE = `#!/usr/bin/env node
const fs = require('node:fs');
if (process.env.MIXED_TEST_CHILD_PID_FILE) {
  fs.writeFileSync(process.env.MIXED_TEST_CHILD_PID_FILE, String(process.pid));
}
process.stdout.write('long running job started\\n');
setInterval(() => {}, 1000);
`;

function createLongRunningCli(dir: string): string {
  const scriptPath = join(dir, 'fake-claude.cjs');
  writeFileSync(scriptPath, LONG_RUNNING_CLI_SOURCE);
  if (process.platform === 'win32') {
    writeFileSync(join(dir, 'fake-claude.cmd'), `@ECHO off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`);
    return join(dir, 'fake-claude.cmd');
  }
  const unixPath = join(dir, 'fake-claude');
  writeFileSync(unixPath, LONG_RUNNING_CLI_SOURCE);
  chmodSync(unixPath, 0o755);
  return unixPath;
}

async function waitForValue<T>(read: () => T | undefined, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = read();
    if (value !== undefined) return value;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('Timed out waiting for a value');
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function serverEnv(mockPath: string, extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (typeof value === 'string') env[name] = value;
  }
  env.VITEST = '';
  env.MCP_CLAUDE_DEBUG = '';
  env.CLAUDE_CLI_NAME = mockPath;
  return { ...env, ...extra };
}

interface RawStdioConnection {
  request(method: string, params: unknown, timeoutMs?: number): Promise<any>;
  notify(method: string, params?: unknown): void;
  /** Writes an unterminated inbound message larger than the transport's read-buffer bound. */
  overflowInput(bytes: number): Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  readonly alive: boolean;
  readonly stderr: string;
  endInput(): Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  stop(): Promise<void>;
}

/**
 * Line-delimited JSON-RPC over a real stdio server process. The SDK clients
 * cannot express "modern discover, then legacy initialize on the same
 * connection", so the regression drives the wire directly.
 */
function connectRawStdio(environment: Record<string, string>): RawStdioConnection {
  const child: ChildProcessWithoutNullStreams = spawn(process.execPath, [SERVER_PATH], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: environment,
  });
  let buffer = '';
  let stderr = '';
  let nextId = 0;
  let exit: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buffer += chunk;
    let index: number;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line === '') continue;
      const message = JSON.parse(line);
      const waiter = message.id === undefined ? undefined : pending.get(message.id);
      if (!waiter) continue;
      pending.delete(message.id);
      clearTimeout(waiter.timer);
      waiter.resolve(message);
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => { stderr += chunk; });
  // A server that closes its transport on an inbound fault stops reading while
  // the oversized write is still queued, so the client side of the pipe can
  // report EPIPE after the fact. That is expected here, not a test failure.
  child.stdin.on('error', () => {});

  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit) => {
    child.once('close', (code, signal) => {
      exit = { code, signal };
      for (const waiter of pending.values()) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error(`Server exited (code ${code}, signal ${signal}) before answering. stderr: ${stderr}`));
      }
      pending.clear();
      resolveExit(exit);
    });
  });

  function request(method: string, params: unknown, timeoutMs = 10000): Promise<any> {
    const id = ++nextId;
    return new Promise((resolveRequest, rejectRequest) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        rejectRequest(new Error(`Timed out waiting for ${method} (id ${id}). stderr: ${stderr}`));
      }, timeoutMs);
      pending.set(id, { resolve: resolveRequest, reject: rejectRequest, timer });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  return {
    request,
    notify(method, params) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
    },
    get alive() {
      return exit === null;
    },
    get stderr() {
      return stderr;
    },
    async overflowInput(bytes) {
      // No trailing newline and no valid JSON: the transport's read buffer must
      // grow past its bound before a complete message can be parsed.
      child.stdin.write(
        `{"jsonrpc":"2.0","method":"notifications/oversized","params":"${"x".repeat(bytes)}"`
      );
      return exited;
    },
    async endInput() {
      child.stdin.end();
      return exited;
    },
    async stop() {
      if (exit === null) {
        child.stdin.end();
        await Promise.race([exited, new Promise((r) => setTimeout(r, 2000))]);
      }
      if (exit === null) {
        child.kill('SIGKILL');
        await Promise.race([exited, new Promise((r) => setTimeout(r, 2000))]);
      }
    },
  };
}

describe('MCP Events stdio negotiation', () => {
  let mock: ClaudeMock;
  let env: Record<string, string>;
  const openClients: Array<{ close(): Promise<void> }> = [];
  const openRaw: RawStdioConnection[] = [];

  beforeAll(async () => {
    mock = new ClaudeMock('claudeMocked-events-negotiation');
    await mock.setup();
    env = serverEnv(mock.path);
  });

  afterEach(async () => {
    while (openRaw.length > 0) {
      await openRaw.pop()!.stop();
    }
    while (openClients.length > 0) {
      await openClients.pop()!.close();
    }
  });

  afterAll(async () => {
    await mock.cleanup();
  });

  async function connectModern() {
    const events = new EventsClientExtension();
    const client = new Client(
      { name: 'events-modern-test', version: '1.0.0' },
      { versionNegotiation: { mode: 'auto' }, extensions: [events] }
    );
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [SERVER_PATH],
      env,
      stderr: 'ignore',
    });
    await client.connect(transport);
    openClients.push(client);
    return { client, events };
  }

  async function connectLegacy() {
    const client = new LegacyClient({ name: 'events-legacy-test', version: '1.0.0' });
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

  function connectRaw(): RawStdioConnection {
    const connection = connectRawStdio(env);
    openRaw.push(connection);
    return connection;
  }

  it('answers a legacy initialize and tools/list after modern discovery on the same connection', async () => {
    const connection = connectRaw();

    const discover = await connection.request('server/discover', { _meta: MODERN_META });
    expect(discover.result.supportedVersions).toContain(MODERN_PROTOCOL_VERSION);
    expect(discover.result.capabilities.extensions?.[EVENTS_EXTENSION]).toBeDefined();
    expect(discover.result.capabilities.tools).toBeDefined();

    // The entry discards the disposable probe product here. That close must
    // not tear down the wire or the long-lived job service.
    const initialize = await connection.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'mixed-legacy', version: '1.0.0' },
    });
    expect(initialize.result.protocolVersion).toBe('2025-06-18');
    expect(initialize.result.capabilities.extensions).toBeUndefined();
    connection.notify('notifications/initialized', {});

    const listed = await connection.request('tools/list', {});
    expect(listed.result.tools.map((tool: { name: string }) => tool.name).sort()).toEqual([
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

    // The Events extension is not served on this pinned legacy connection.
    const eventsList = await connection.request('events/list', {});
    expect(eventsList.error?.code).toBe(-32601);

    // The job service outlived the discarded probe: run a real job (mock CLI)
    // and collect it through the unchanged fallback tools.
    const run = await connection.request('tools/call', {
      name: 'run',
      arguments: { prompt: 'mixed handshake job', workFolder: process.cwd() },
    });
    const job = JSON.parse(run.result.content[0].text);
    expect(job.status).toBe('started');
    expect(typeof job.pid).toBe('number');

    const waited = await connection.request('tools/call', {
      name: 'wait',
      arguments: { pids: [job.pid], timeout: 0 },
    }, 20000);
    const [result] = JSON.parse(waited.result.content[0].text);
    expect(result.status).toBe('completed');
    expect(connection.alive).toBe(true);

    // EOF is the actual connection shutdown: the server exits cleanly.
    const exit = await connection.endInput();
    expect(exit.code).toBe(0);
  }, 30000);

  it('keeps a pure legacy connection working without a prior discovery probe', async () => {
    const connection = connectRaw();

    const initialize = await connection.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'pure-legacy', version: '1.0.0' },
    });
    expect(initialize.result.protocolVersion).toBe('2025-06-18');
    expect(initialize.result.capabilities.extensions).toBeUndefined();
    connection.notify('notifications/initialized', {});

    const listed = await connection.request('tools/list', {});
    expect(listed.result.tools).toHaveLength(9);

    const wait = await connection.request('tools/call', {
      name: 'wait',
      arguments: { pids: [999999], timeout: 0 },
    });
    expect(wait.error?.code).toBe(-32602);
    expect(connection.alive).toBe(true);
  }, 30000);

  it('stops a running job when the client closes stdio (EOF)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ai-cli-eof-cleanup-'));
    const pidFile = join(dir, 'child.pid');
    const cliPath = createLongRunningCli(dir);
    let childPid: number | undefined;
    try {
      const connection = connectRawStdio(serverEnv(cliPath, { MIXED_TEST_CHILD_PID_FILE: pidFile }));
      openRaw.push(connection);

      const initialize = await connection.request('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'eof-cleanup', version: '1.0.0' },
      });
      expect(initialize.result.protocolVersion).toBe('2025-06-18');
      connection.notify('notifications/initialized', {});

      const run = await connection.request('tools/call', {
        name: 'run',
        arguments: { prompt: 'long running job', workFolder: dir },
      });
      const job = JSON.parse(run.result.content[0].text);
      expect(job.status).toBe('started');

      childPid = await waitForValue(() => {
        if (!existsSync(pidFile)) return undefined;
        const value = Number(readFileSync(pidFile, 'utf8'));
        return Number.isInteger(value) && value > 0 ? value : undefined;
      });
      expect(processAlive(childPid)).toBe(true);

      // EOF is the actual connection shutdown: the pinned product and the wire
      // are closed by the entry, and the connection-owned job service stops the
      // still-running child.
      const exit = await connection.endInput();
      expect(exit.code).toBe(0);
      await waitForValue(() => (processAlive(childPid!) ? undefined : true));
      expect(processAlive(childPid)).toBe(false);
    } finally {
      if (childPid !== undefined && processAlive(childPid)) {
        try { process.kill(childPid, 'SIGKILL'); } catch { /* already gone */ }
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);

  it('stops a running job when the SDK closes the transport internally (no EOF, no stdout error)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ai-cli-internal-close-'));
    const pidFile = join(dir, 'child.pid');
    const cliPath = createLongRunningCli(dir);
    let childPid: number | undefined;
    try {
      const connection = connectRawStdio(serverEnv(cliPath, { MIXED_TEST_CHILD_PID_FILE: pidFile }));
      openRaw.push(connection);

      const initialize = await connection.request('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'internal-close', version: '1.0.0' },
      });
      expect(initialize.result.protocolVersion).toBe('2025-06-18');
      connection.notify('notifications/initialized', {});

      const run = await connection.request('tools/call', {
        name: 'run',
        arguments: { prompt: 'long running job', workFolder: dir },
      });
      expect(JSON.parse(run.result.content[0].text).status).toBe('started');

      childPid = await waitForValue(() => {
        if (!existsSync(pidFile)) return undefined;
        const value = Number(readFileSync(pidFile, 'utf8'));
        return Number.isInteger(value) && value > 0 ? value : undefined;
      });
      expect(processAlive(childPid)).toBe(true);

      // Exceeding the transport's 10 MiB inbound read-buffer bound closes the SDK
      // transport from inside `_ondata`: stdin is neither ended nor closed and
      // stdout never errors. The job service must still shut down.
      const exit = await connection.overflowInput(12 * 1024 * 1024);
      expect(exit.code).toBe(0);
      // Evidence that the close came from the transport's inbound fault path.
      expect(connection.stderr).toContain('ReadBuffer exceeded maximum size');
      await waitForValue(() => (processAlive(childPid!) ? undefined : true));
      expect(processAlive(childPid)).toBe(false);
    } finally {
      if (childPid !== undefined && processAlive(childPid)) {
        try { process.kill(childPid, 'SIGKILL'); } catch { /* already gone */ }
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);

  it('discovers the standard Events extension on a modern 2026-07-28 connection', async () => {
    const { client, events } = await connectModern();

    expect(client.getProtocolEra()).toBe('modern');
    expect(events.supported).toBe(true);

    const capabilities = client.getServerCapabilities();
    expect(capabilities?.extensions?.[EVENTS_EXTENSION]).toBeDefined();

    const listed = await events.list();
    const jobFinished = listed.events.find(event => event.name === 'job.finished');
    expect(jobFinished).toBeDefined();
    expect(jobFinished?.delivery).toEqual(expect.arrayContaining(['poll', 'push']));
    expect(jobFinished?.inputSchema).toMatchObject({
      type: 'object',
      properties: {},
      additionalProperties: false,
    });
    expect(jobFinished?.payloadSchema).toMatchObject({
      type: 'object',
      required: ['pid', 'agent', 'status'],
      additionalProperties: false,
      properties: {
        pid: { type: 'integer' },
        agent: { type: 'string' },
        status: { type: 'string', enum: ['completed', 'failed'] },
      },
    });
    expect(Object.keys((jobFinished?.payloadSchema as { properties: object }).properties).sort()).toEqual([
      'agent',
      'pid',
      'status',
    ]);
  });

  it('accepts one empty-arguments subscription covering all jobs', async () => {
    const { events } = await connectModern();

    const subscription = await events.subscribe({ name: 'job.finished', arguments: {} });
    expect(['poll', 'push']).toContain(subscription.deliveryMode);
    await subscription.cancel();

    await expect(
      events.subscribe({ name: 'job.finished', arguments: { pid: 123 } })
    ).rejects.toMatchObject({ kind: 'invalidParams' });
  });

  it('keeps all existing tools usable for a legacy 2025-era client without Events', async () => {
    const client = await connectLegacy();

    const tools = await client.listTools();
    expect(tools.tools.map(tool => tool.name).sort()).toEqual([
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

    const listProcesses = await client.callTool({ name: 'list_processes', arguments: {} });
    expect(JSON.parse((listProcesses.content as Array<{ text: string }>)[0].text)).toEqual([]);

    const doctor = await client.callTool({ name: 'doctor', arguments: {} });
    expect(doctor.content).toHaveLength(1);

    await expect(
      client.callTool({ name: 'wait', arguments: { pids: [999999], timeout: 0 } })
    ).rejects.toMatchObject({ code: -32602 });

    expect(client.getServerCapabilities()?.extensions).toBeUndefined();

    await expect(
      client.request({ method: 'events/list', params: {} }, z.object({}).passthrough())
    ).rejects.toMatchObject({ code: -32601 });
  });

  it('does not report Events to a legacy client as an error in normal tool use', async () => {
    const client = await connectLegacy();

    const result = await client.callTool({ name: 'cleanup_processes', arguments: {} });
    expect(result.isError).not.toBe(true);
    expect(result.content).toHaveLength(1);
  });
});
