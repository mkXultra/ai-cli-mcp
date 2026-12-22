import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { EventsClientExtension, type EventSubscription } from '@modelcontextprotocol/client/ext/events';

const SERVER_PATH = resolve('dist/bin/ai-cli-mcp.js');
// Windows taskkill forcibly stops the process tree. Only POSIX children can
// run the SIGTERM handlers that write more output and choose their exit code.
const itWithSigtermHandler = it.skipIf(process.platform === 'win32');

const FAKE_CLI_SOURCE = `#!/usr/bin/env node
const args = process.argv.slice(2);
let prompt = '';
for (let index = 0; index < args.length; index += 1) {
  if (args[index] === '-p' || args[index] === '--prompt') {
    prompt = args[index + 1] === '--' ? (args[index + 2] || '') : (args[index + 1] || '');
    index += 1;
  }
}
if (prompt.includes('event-delayed-cancel')) {
  // A real child with a cooperative but slow SIGTERM handler: it keeps running
  // well past the legacy publication deadline before writing final output and
  // exiting with its own code. Elapsed time alone must not announce it.
  console.log('delayed cancel started');
  const timer = setInterval(() => {}, 1000);
  process.on('SIGTERM', () => {
    clearInterval(timer);
    setTimeout(() => {
      console.log('final stdout after delayed SIGTERM');
      console.error('final stderr after delayed SIGTERM');
      process.exitCode = 7;
    }, 3500);
  });
} else if (prompt.includes('event-inherited-close') || prompt.includes('event-inherited-hold')) {
  // A real child that is killed and exits with its own code while a detached
  // descendant keeps the inherited stdout/stderr pipes open, delaying close.
  // The exit is known early; the output is not final until the last writer
  // is gone. The descendant is gated on a release file so the test controls
  // exactly when (and whether) the final markers arrive and the pipes close.
  const { spawn } = require('node:child_process');
  const holdOnly = prompt.includes('event-inherited-hold');
  console.log(holdOnly ? 'inherited hold ready' : 'inherited parent ready');
  const timer = setInterval(() => {}, 1000);
  process.on('SIGTERM', () => {
    clearInterval(timer);
    console.log(holdOnly ? 'inherited hold parent output' : 'inherited parent output');
    const grandchildSource = [
      "const fs = require('node:fs');",
      "const release = process.env.ACM_TEST_INHERITED_RELEASE;",
      'const poll = setInterval(() => {',
      '  if (!release || !fs.existsSync(release)) return;',
      '  clearInterval(poll);',
      ...(holdOnly ? [] : [
        "console.log('late inherited stdout');",
        "console.error('late inherited stderr');",
      ]),
      '  process.exit(0);',
      '}, 50);',
    ].join('\\n');
    const grandchild = spawn(
      process.execPath,
      ['-e', grandchildSource],
      { stdio: ['ignore', 'inherit', 'inherit'] }
    );
    grandchild.unref();
    process.exitCode = 7;
  });
} else if (prompt.includes('event-cancel')) {
  // A real child that keeps running while it handles SIGTERM: it writes its
  // final output and exits with its own code, so the event must wait for it.
  process.stdout.write('event cancel started\\n');
  const timer = setInterval(() => {}, 1000);
  process.on('SIGTERM', () => {
    clearInterval(timer);
    process.stdout.write('final stdout after SIGTERM\\n');
    process.stderr.write('final stderr after SIGTERM\\n');
    process.exitCode = 7;
  });
} else if (prompt.includes('event-sleep')) {
  process.stdout.write('event sleep output\\n');
  setTimeout(() => process.stdout.write('event sleep finished\\n'), 30000);
} else if (prompt.includes('event-fail')) {
  process.stderr.write('event failure output\\n');
  process.exitCode = 1;
} else {
  process.stdout.write('event success output\\n');
}
`;

interface FakeCli {
  dir: string;
  path: string;
}

function createFakeCli(): FakeCli {
  const dir = mkdtempSync(join(tmpdir(), 'ai-cli-events-job-'));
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

interface Occurrence {
  eventId: string;
  name: string;
  data: { pid: number; agent: string; status: string };
}

/**
 * Pull-based reader so a timed "no event" assertion cannot swallow a later
 * event from the async iterator.
 */
class EventCollector {
  private readonly queue: Occurrence[] = [];
  private readonly waiters: Array<(event: Occurrence) => void> = [];
  private stopped = false;

  constructor(private readonly subscription: EventSubscription<Occurrence['data']>) {
    void this.pump();
  }

  private async pump(): Promise<void> {
    const iterator = this.subscription[Symbol.asyncIterator]();
    try {
      while (!this.stopped) {
        const next = await iterator.next();
        if (next.done) return;
        const waiter = this.waiters.shift();
        if (waiter) waiter(next.value as Occurrence);
        else this.queue.push(next.value as Occurrence);
      }
    } catch {
      // A cancelled subscription ends the loop; the assertions above decide.
    }
  }

  next(timeoutMs = 15000): Promise<Occurrence> {
    const queued = this.queue.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise<Occurrence>((resolveEvent, rejectEvent) => {
      const timer = setTimeout(() => rejectEvent(new Error('Timed out waiting for a job.finished event')), timeoutMs);
      this.waiters.push((event) => {
        clearTimeout(timer);
        resolveEvent(event);
      });
    });
  }

  async expectNone(timeoutMs = 500): Promise<void> {
    await new Promise((resolveWait) => setTimeout(resolveWait, timeoutMs));
    if (this.queue.length > 0) {
      throw new Error(`Unexpected additional events: ${JSON.stringify(this.queue)}`);
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await this.subscription.cancel();
  }
}

describe('MCP job.finished events', () => {
  let fakeCli: FakeCli;
  let env: Record<string, string>;
  const openClients: Array<{ close(): Promise<void> }> = [];
  const openCollectors: EventCollector[] = [];

  beforeAll(() => {
    fakeCli = createFakeCli();
    env = serverEnv(fakeCli.path);
  });

  afterEach(async () => {
    while (openCollectors.length > 0) {
      await openCollectors.pop()!.stop().catch(() => undefined);
    }
    while (openClients.length > 0) {
      await openClients.pop()!.close().catch(() => undefined);
    }
  });

  afterAll(() => {
    rmSync(fakeCli.dir, { recursive: true, force: true });
  });

  async function connectModern(extraEnv: Record<string, string> = {}) {
    const events = new EventsClientExtension();
    const client = new Client(
      { name: 'job-finished-events-test', version: '1.0.0' },
      { versionNegotiation: { mode: 'auto' }, extensions: [events] }
    );
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [SERVER_PATH],
      env: { ...env, ...extraEnv },
      stderr: 'ignore',
    });
    await client.connect(transport);
    openClients.push(client);
    return { client, events };
  }

  async function subscribe(events: EventsClientExtension): Promise<EventCollector> {
    const subscription = await events.subscribe<Occurrence['data']>({
      name: 'job.finished',
      arguments: {},
    });
    expect(['push', 'poll']).toContain(subscription.deliveryMode);
    const collector = new EventCollector(subscription);
    openCollectors.push(collector);
    return collector;
  }

  async function run(client: Client, prompt: string, model?: string): Promise<any> {
    return parseToolJson(await client.callTool({
      name: 'run',
      arguments: { prompt, workFolder: process.cwd(), ...(model ? { model } : {}) },
    }));
  }

  async function waitForOutput(client: Client, pid: number, needle: string): Promise<void> {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const current = parseToolJson(await client.callTool({ name: 'get_result', arguments: { pid } }));
      if (String(current.stdout).includes(needle)) return;
      await new Promise((resolveWait) => setTimeout(resolveWait, 50));
    }
    throw new Error(`Timed out waiting for "${needle}" in PID ${pid} output`);
  }

  async function waitForExitCode(client: Client, pid: number, exitCode: number): Promise<number> {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const current = parseToolJson(await client.callTool({ name: 'get_result', arguments: { pid } }));
      if (current.exitCode === exitCode) return Date.now();
      await new Promise((resolveWait) => setTimeout(resolveWait, 50));
    }
    throw new Error(`Timed out waiting for PID ${pid} to exit with code ${exitCode}`);
  }

  it('publishes completed and failed jobs once to one empty-arguments subscription', async () => {
    const { client, events } = await connectModern();
    const collector = await subscribe(events);

    const successJob = await run(client, 'event-success please');
    const failedJob = await run(client, 'event-fail please');
    expect(successJob.status).toBe('started');
    expect(failedJob.status).toBe('started');

    const first = await collector.next();
    const second = await collector.next();
    const byPid = new Map<number, Occurrence>([[first.data.pid, first], [second.data.pid, second]]);

    expect([...byPid.keys()].sort()).toEqual([successJob.pid, failedJob.pid].sort());
    expect(byPid.get(successJob.pid)!.data).toEqual({ pid: successJob.pid, agent: 'claude', status: 'completed' });
    expect(byPid.get(failedJob.pid)!.data).toEqual({ pid: failedJob.pid, agent: 'claude', status: 'failed' });
    expect(first.eventId).not.toBe(second.eventId);
    expect(first.eventId).toMatch(/^job-/);
    expect(first.name).toBe('job.finished');

    // Only the documented small payload travels in `data`.
    expect(Object.keys(byPid.get(successJob.pid)!.data).sort()).toEqual(['agent', 'pid', 'status']);
    const serialized = JSON.stringify([first, second]);
    expect(serialized).not.toContain('event success output');
    expect(serialized).not.toContain('event failure output');
    expect(serialized).not.toContain('event-success please');
    expect(serialized).not.toContain('event-fail please');

    // The terminal result is ready by the time the event is delivered.
    const successResult = parseToolJson(await client.callTool({ name: 'get_result', arguments: { pid: successJob.pid } }));
    expect(successResult.status).toBe('completed');
    expect(successResult.stdout).toContain('event success output');
    const failedResult = parseToolJson(await client.callTool({ name: 'get_result', arguments: { pid: failedJob.pid } }));
    expect(failedResult.status).toBe('failed');
    expect(failedResult.stderr).toContain('event failure output');

    // No duplicate publication for either job.
    await collector.expectNone(600);

    // The fallback tools keep working alongside the subscription.
    const cleanup = parseToolJson(await client.callTool({ name: 'cleanup_processes', arguments: {} }));
    expect(cleanup.removed).toBe(2);
  }, 30000);

  it('publishes exactly one failed event for a cancelled job and keeps get_result consistent', async () => {
    const { client, events } = await connectModern();
    const collector = await subscribe(events);

    const job = await run(client, 'event-sleep please');
    await waitForOutput(client, job.pid, 'event sleep output');

    const killResult = parseToolJson(await client.callTool({ name: 'kill_process', arguments: { pid: job.pid } }));
    expect(killResult.status).toBe('terminated');

    const event = await collector.next();
    expect(event.data).toEqual({ pid: job.pid, agent: 'claude', status: 'failed' });

    const result = parseToolJson(await client.callTool({ name: 'get_result', arguments: { pid: job.pid } }));
    expect(result.status).toBe('failed');
    expect(result.stdout).toContain('event sleep output');
    expect(result.stderr).toContain('Process terminated by user');
    if (process.platform === 'win32') expect(result.exitCode).toBe(143);

    // The child's close must not publish a second event for the same job.
    await collector.expectNone(700);

    // wait with timeout 0 stays usable after cancellation.
    const waited = parseToolJson(await client.callTool({ name: 'wait', arguments: { pids: [job.pid], timeout: 0 } }));
    expect(waited[0]).toMatchObject({ pid: job.pid, status: 'failed' });
  }, 30000);

  itWithSigtermHandler('delivers a cancelled job only after its final output and real exit code exist', async () => {
    const { client, events } = await connectModern();
    const collector = await subscribe(events);

    const job = await run(client, 'event-cancel please');
    // Wait until the child is actually running and trapping SIGTERM.
    const startupDeadline = Date.now() + 5000;
    while (Date.now() < startupDeadline) {
      const current = parseToolJson(await client.callTool({ name: 'get_result', arguments: { pid: job.pid } }));
      if (String(current.stdout).includes('event cancel started')) break;
      await new Promise((resolveWait) => setTimeout(resolveWait, 50));
    }

    const killResult = parseToolJson(await client.callTool({ name: 'kill_process', arguments: { pid: job.pid } }));
    expect(killResult.status).toBe('terminated');

    const event = await collector.next();
    expect(event.data).toEqual({ pid: job.pid, agent: 'claude', status: 'failed' });

    // The result reachable when the notification arrives is already final.
    const result = parseToolJson(await client.callTool({ name: 'get_result', arguments: { pid: job.pid } }));
    expect(result).toMatchObject({ pid: job.pid, status: 'failed', exitCode: 7 });
    expect(result.stdout).toContain('event cancel started');
    expect(result.stdout).toContain('final stdout after SIGTERM');
    expect(result.stderr).toContain('final stderr after SIGTERM');
    expect(result.stderr).toContain('Process terminated by user');

    await collector.expectNone(700);
  }, 30000);

  itWithSigtermHandler('keeps a slow cooperative cancellation silent past the legacy deadline, then delivers result-ready output', async () => {
    const { client, events } = await connectModern();
    const collector = await subscribe(events);

    const job = await run(client, 'event-delayed-cancel please');
    const startupDeadline = Date.now() + 5000;
    while (Date.now() < startupDeadline) {
      const current = parseToolJson(await client.callTool({ name: 'get_result', arguments: { pid: job.pid } }));
      if (String(current.stdout).includes('delayed cancel started')) break;
      await new Promise((resolveWait) => setTimeout(resolveWait, 50));
    }

    const killResult = parseToolJson(await client.callTool({ name: 'kill_process', arguments: { pid: job.pid } }));
    expect(killResult.status).toBe('terminated');

    // Status is terminal immediately, while the child still handles SIGTERM.
    const immediate = parseToolJson(await client.callTool({ name: 'get_result', arguments: { pid: job.pid } }));
    expect(immediate).toMatchObject({ pid: job.pid, status: 'failed' });
    expect(immediate.stdout).toBe('delayed cancel started\n');

    // `wait` with timeout 0 reports the terminal status without waiting for the
    // still-live child's result: readiness is not status.
    const waitStartedAt = Date.now();
    const waited = parseToolJson(await client.callTool({ name: 'wait', arguments: { pids: [job.pid], timeout: 0 } }));
    expect(waited[0]).toMatchObject({ pid: job.pid, status: 'failed' });
    expect(Date.now() - waitStartedAt).toBeLessThan(1500);

    // Past the legacy two-second deadline the handler is still alive, so no
    // notification may have been sent yet.
    const noneStartedAt = Date.now();
    await collector.expectNone(2500);
    expect(Date.now() - noneStartedAt).toBeGreaterThan(2000);

    const event = await collector.next(15000);
    expect(event.data).toEqual({ pid: job.pid, agent: 'claude', status: 'failed' });

    // The result reachable when the notification arrives is already final.
    const result = parseToolJson(await client.callTool({ name: 'get_result', arguments: { pid: job.pid } }));
    expect(result).toMatchObject({ pid: job.pid, status: 'failed', exitCode: 7 });
    expect(result.stdout).toContain('final stdout after delayed SIGTERM');
    expect(result.stderr).toContain('final stderr after delayed SIGTERM');
    expect(result.stderr).toContain('Process terminated by user');

    // Exactly one event, even after the real close has been delivered.
    await collector.expectNone(1200);
  }, 40000);

  itWithSigtermHandler('holds an exited inherited-pipe job past the old deadline, then notifies once with both late markers', async () => {
    const releaseFile = join(fakeCli.dir, 'inherited-close-release');
    const { client, events } = await connectModern({ ACM_TEST_INHERITED_RELEASE: releaseFile });
    const collector = await subscribe(events);

    const job = await run(client, 'event-inherited-close please');
    await waitForOutput(client, job.pid, 'inherited parent ready');

    const killResult = parseToolJson(await client.callTool({ name: 'kill_process', arguments: { pid: job.pid } }));
    expect(killResult.status).toBe('terminated');
    // The kill is terminal immediately, while the child's inherited pipes are
    // still held open by its descendant.
    expect(parseToolJson(await client.callTool({ name: 'get_result', arguments: { pid: job.pid } })))
      .toMatchObject({ pid: job.pid, status: 'failed' });

    // The root child exits with code 7; only a detached descendant holds both
    // inherited pipes open. Recording that exit early must expose the real
    // code to `get_result` without being mistaken for output readiness.
    const exitedAt = await waitForExitCode(client, job.pid, 7);

    // Past the former two-second post-exit publication deadline neither
    // notification nor final output may exist while a writer still owns the
    // pipes.
    await collector.expectNone(2500);
    expect(Date.now() - exitedAt).toBeGreaterThan(2000);

    const held = parseToolJson(await client.callTool({ name: 'get_result', arguments: { pid: job.pid } }));
    expect(held).toMatchObject({ pid: job.pid, status: 'failed', exitCode: 7 });
    expect(held.stdout).toContain('inherited parent output');
    expect(held.stdout).not.toContain('late inherited stdout');
    expect(held.stderr).not.toContain('late inherited stderr');

    // A pending (unready) notification keeps the result retrievable.
    const cleanup = parseToolJson(await client.callTool({ name: 'cleanup_processes', arguments: {} }));
    expect(cleanup.removedPids).not.toContain(job.pid);
    expect(parseToolJson(await client.callTool({ name: 'get_result', arguments: { pid: job.pid } })))
      .toMatchObject({ pid: job.pid, status: 'failed', exitCode: 7 });

    // Release the descendant: it writes both final markers and exits, so the
    // real `close` finally proves the output is complete.
    writeFileSync(releaseFile, 'release');
    const event = await collector.next(15000);
    expect(event.data).toEqual({ pid: job.pid, agent: 'claude', status: 'failed' });

    // Exactly one event, whose announced result was already complete.
    const atDelivery = parseToolJson(await client.callTool({ name: 'get_result', arguments: { pid: job.pid } }));
    expect(atDelivery).toMatchObject({ pid: job.pid, status: 'failed', exitCode: 7 });
    expect(atDelivery.stdout).toContain('inherited parent output');
    expect(atDelivery.stdout).toContain('late inherited stdout');
    expect(atDelivery.stderr).toContain('late inherited stderr');
    expect(atDelivery.stderr).toContain('Process terminated by user');
    await collector.expectNone(800);
  }, 40000);

  itWithSigtermHandler('abandons an inherited-output notification at teardown without waiting or publishing', async () => {
    const releaseFile = join(fakeCli.dir, 'inherited-hold-release');
    const { client, events } = await connectModern({ ACM_TEST_INHERITED_RELEASE: releaseFile });
    const collector = await subscribe(events);

    const job = await run(client, 'event-inherited-hold please');
    await waitForOutput(client, job.pid, 'inherited hold ready');

    const killResult = parseToolJson(await client.callTool({ name: 'kill_process', arguments: { pid: job.pid } }));
    expect(killResult.status).toBe('terminated');

    // The root exits with code 7 while the descendant never releases the
    // inherited pipes on its own: the job can never become output-ready.
    const exitedAt = await waitForExitCode(client, job.pid, 7);
    await collector.expectNone(2500);
    expect(Date.now() - exitedAt).toBeGreaterThan(2000);

    // Teardown publishes nothing for the unready job and must not wait for
    // pipes that are still held open.
    const closeStartedAt = Date.now();
    await client.close();
    expect(Date.now() - closeStartedAt).toBeLessThan(5000);
    await collector.expectNone(700);

    // Release the descendant so no mock process outlives the test.
    writeFileSync(releaseFile, 'release');
  }, 40000);

  itWithSigtermHandler('exits the server on raw stdin EOF while an exited root keeps inherited pipes open', async () => {
    const releaseFile = join(fakeCli.dir, 'inherited-eof-release');
    const events = new EventsClientExtension();
    const client = new Client(
      { name: 'job-finished-eof-test', version: '1.0.0' },
      { versionNegotiation: { mode: 'auto' }, extensions: [events] }
    );
    // The transport is only used for the protocol handshake and the Events
    // subscription. Its spawned server process is driven directly below, so
    // the test closes *only* physical stdin instead of asking the SDK client to
    // close, which sends SIGTERM after a grace period and may escalate to
    // SIGKILL. That difference is the whole point: graceful EOF teardown is
    // what must not be kept alive by an abandoned job's inherited pipes.
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [SERVER_PATH],
      env: { ...env, ACM_TEST_INHERITED_RELEASE: releaseFile },
      stderr: 'ignore',
    });
    await client.connect(transport);
    openClients.push(client);
    const server = (transport as unknown as { _process: ChildProcessWithoutNullStreams })._process;
    server.stdin.on('error', () => {});
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit) => {
      server.once('exit', (code, signal) => resolveExit({ code, signal }));
    });

    try {
      const collector = await subscribe(events);
      const job = await run(client, 'event-inherited-hold please');
      await waitForOutput(client, job.pid, 'inherited hold ready');

      const killResult = parseToolJson(await client.callTool({ name: 'kill_process', arguments: { pid: job.pid } }));
      expect(killResult.status).toBe('terminated');

      // The root has exited with code 7 while the gated descendant holds both
      // inherited pipes open, so the job is never output-ready.
      const exitedAt = await waitForExitCode(client, job.pid, 7);
      await collector.expectNone(2500);
      expect(Date.now() - exitedAt).toBeGreaterThan(2000);

      // Raw physical EOF. No SDK close, no SIGTERM, no SIGKILL: the
      // disconnected host must release the handles it no longer needs and end
      // on its own, even though the descendant keeps the job's pipes open.
      server.stdin.end();
      const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit, rejectExit) => {
        const timer = setTimeout(
          () => rejectExit(new Error('Disconnected server stayed alive after raw stdin EOF')),
          10000,
        );
        void exited.then((value) => {
          clearTimeout(timer);
          resolveExit(value);
        });
      });
      expect(exit).toEqual({ code: 0, signal: null });

      // The abandoned notification is never published, before or after exit.
      await collector.expectNone(700);
    } finally {
      // Release the gated descendant so no mock child outlives the test, and
      // stop the server by its own recorded PID if it somehow survived.
      writeFileSync(releaseFile, 'release');
      if (server.exitCode === null && server.signalCode === null) server.kill('SIGKILL');
    }
  }, 40000);

  it('delivers a tree-cancelled job after its final output and termination diagnostic', async () => {
    const { client, events } = await connectModern({ PI_CLI_NAME: fakeCli.path });
    const collector = await subscribe(events);

    const job = await run(client, 'event-cancel please', 'pi');
    await waitForOutput(client, job.pid, 'event cancel started');

    const killResult = parseToolJson(await client.callTool({ name: 'kill_process', arguments: { pid: job.pid } }));
    expect(killResult.status).toBe('terminated');

    const event = await collector.next();
    expect(event.data).toEqual({ pid: job.pid, agent: 'pi', status: 'failed' });

    const result = parseToolJson(await client.callTool({ name: 'get_result', arguments: { pid: job.pid } }));
    expect(result).toMatchObject({ pid: job.pid, status: 'failed', exitCode: 143 });
    expect(result.stdout).toContain('event cancel started');
    if (process.platform !== 'win32') {
      expect(result.stdout).toContain('final stdout after SIGTERM');
      expect(result.stderr).toContain('final stderr after SIGTERM');
    }
    expect(result.stderr).toContain('Process terminated by user');

    await collector.expectNone(700);
  }, 30000);

  it('uses one stable event id for the same job across subscriptions', async () => {
    const { client, events } = await connectModern();
    const first = await subscribe(events);
    const second = await subscribe(events);

    const job = await run(client, 'event-success please');
    const firstEvent = await first.next();
    const secondEvent = await second.next();

    expect(firstEvent.data).toEqual({ pid: job.pid, agent: 'claude', status: 'completed' });
    expect(secondEvent.data).toEqual(firstEvent.data);
    expect(secondEvent.eventId).toBe(firstEvent.eventId);

    await first.expectNone(500);
    await second.expectNone(500);
  }, 30000);

  it('does not deliver a job event to another server connection', async () => {
    const owner = await connectModern();
    const other = await connectModern();
    const ownerCollector = await subscribe(owner.events);
    const otherCollector = await subscribe(other.events);

    const job = await run(owner.client, 'event-success please');
    const event = await ownerCollector.next();
    expect(event.data).toEqual({ pid: job.pid, agent: 'claude', status: 'completed' });

    await otherCollector.expectNone(800);

    const otherTools = await other.client.listTools();
    expect(otherTools.tools.map((tool) => tool.name)).toContain('get_result');
  }, 30000);
});
