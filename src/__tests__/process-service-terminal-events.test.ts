import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { spawnCli } from '../spawn-cli.js';
import { terminateProcessTree } from '../process-termination.js';
import { ProcessService, type TerminalJobEvent } from '../process-service.js';

vi.mock('../spawn-cli.js', () => ({ spawnCli: vi.fn() }));
vi.mock('../process-termination.js', () => ({ terminateProcessTree: vi.fn() }));

const cliPaths = {
  claude: 'claude',
  codex: 'codex',
  gemini: 'gemini',
  opencode: 'opencode',
  grok: 'grok',
};

interface MockChild extends EventEmitter {
  pid: number;
  stdout: PassThrough;
  stderr: PassThrough;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  kill: ReturnType<typeof vi.fn>;
}

function createChild(pid: number): MockChild {
  return Object.assign(new EventEmitter(), {
    pid,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null,
    signalCode: null,
    kill: vi.fn(),
  });
}

function tick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function createService(
  onTerminal: (event: TerminalJobEvent) => void,
): ProcessService {
  return new ProcessService({ cliPaths, onTerminal });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function start(service: ProcessService, prompt = 'test prompt'): number {
  return service.startProcess({ model: 'sonnet', workFolder: process.cwd(), prompt }).pid;
}

describe('ProcessService terminal job events', () => {
  it('publishes one completed event after get_result can report the terminal result', async () => {
    const child = createChild(41001);
    vi.mocked(spawnCli).mockReturnValue(child as any);
    const events: TerminalJobEvent[] = [];
    let resultSeenAtPublish: any;
    let service!: ProcessService;
    service = createService((event) => {
      events.push(event);
      resultSeenAtPublish = service.getProcessResult(event.pid);
    });

    const pid = start(service);
    child.stdout.write('job output text');
    await tick();
    child.emit('close', 0);

    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({
      eventId: expect.stringMatching(/^job-[0-9a-f-]{36}$/),
      pid,
      agent: 'claude',
      status: 'completed',
    });
    expect(resultSeenAtPublish).toMatchObject({
      pid,
      status: 'completed',
      stdout: 'job output text',
    });
  });

  it('publishes failed once for a non-zero exit', async () => {
    const child = createChild(41002);
    vi.mocked(spawnCli).mockReturnValue(child as any);
    const events: TerminalJobEvent[] = [];
    const service = createService((event) => events.push(event));

    const pid = start(service, 'fail please');
    await tick();
    child.emit('close', 3);

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ pid, agent: 'claude', status: 'failed' });
    expect(service.getProcessResult(pid).status).toBe('failed');
  });

  it('publishes failed exactly once for a killed job even when close arrives afterwards', async () => {
    const child = createChild(41003);
    child.kill.mockImplementation(() => {
      setImmediate(() => child.emit('close', null, 'SIGTERM'));
      return true;
    });
    vi.mocked(spawnCli).mockReturnValue(child as any);
    const events: TerminalJobEvent[] = [];
    let terminalStatusAtPublish: string | undefined;
    let service!: ProcessService;
    service = createService((event) => {
      events.push(event);
      terminalStatusAtPublish = service.getProcessResult(event.pid).status;
    });

    const pid = start(service, 'long job');
    expect(events).toHaveLength(0);

    const killResult = await service.killProcess(pid);
    await tick();
    await tick();

    expect(killResult.status).toBe('terminated');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ pid, status: 'failed' });
    expect(terminalStatusAtPublish).toBe('failed');
    expect(service.getProcessResult(pid).status).toBe('failed');
  });

  it('stops the Windows command shell and its CLI together, then waits for pipe closure', async () => {
    const child = Object.assign(createChild(41040), { spawnfile: 'C:\\Windows\\System32\\CMD.EXE' });
    vi.mocked(spawnCli).mockReturnValue(child as any);
    vi.mocked(terminateProcessTree).mockImplementationOnce(async (_pid, options) => {
      options?.onSignalSent?.();
      child.emit('exit', 1);
      return { terminated: true };
    });
    const events: TerminalJobEvent[] = [];
    const service = createService(event => events.push(event));
    const pid = start(service);
    const platform = process.platform;
    try {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      expect(await service.killProcess(pid)).toMatchObject({ status: 'terminated' });
    } finally {
      Object.defineProperty(process, 'platform', { value: platform });
    }
    expect(terminateProcessTree).toHaveBeenCalledWith(pid, expect.objectContaining({ ownedProcessGroup: false }));
    expect(child.kill).not.toHaveBeenCalled();
    expect(events).toHaveLength(0);
    child.stdout.write('buffered output');
    child.emit('close', 1);
    expect(events).toHaveLength(1);
    expect(service.getProcessResult(pid)).toMatchObject({ status: 'failed', exitCode: 143, stdout: 'buffered output' });
  });

  it('does not publish twice when close and kill overlap', async () => {
    const child = createChild(41004);
    child.kill.mockImplementation(() => {
      // The child reports close after being signalled, exactly as a real one does.
      queueMicrotask(() => child.emit('close', null, 'SIGTERM'));
      return true;
    });
    vi.mocked(spawnCli).mockReturnValue(child as any);
    const events: TerminalJobEvent[] = [];
    const service = createService((event) => events.push(event));

    const pid = start(service);
    child.emit('close', 0);
    expect(events).toHaveLength(1);

    const killResult = await service.killProcess(pid);
    await tick();

    expect(killResult).toMatchObject({ pid, status: 'completed' });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ pid, status: 'completed' });
  });

  it('publishes one failed event when a process error is followed by close', async () => {
    const child = createChild(41005);
    vi.mocked(spawnCli).mockReturnValue(child as any);
    const events: TerminalJobEvent[] = [];
    const service = createService((event) => events.push(event));

    const pid = start(service);
    child.emit('error', new Error('pipe failure'));
    child.emit('close', 0);

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ pid, status: 'failed' });
    expect(service.getProcessResult(pid)).toMatchObject({
      status: 'failed',
      stderr: expect.stringContaining('Process error: pipe failure'),
    });
  });

  it('keeps one stable, unique event id per job across duplicate terminal signals', async () => {
    const first = createChild(41006);
    const second = createChild(41007);
    vi.mocked(spawnCli)
      .mockReturnValueOnce(first as any)
      .mockReturnValueOnce(second as any);
    const events: TerminalJobEvent[] = [];
    const service = createService((event) => events.push(event));

    const firstPid = start(service, 'first job');
    const secondPid = start(service, 'second job');
    first.emit('close', 0);
    first.emit('close', 0);
    first.emit('error', new Error('late duplicate'));
    second.emit('close', 1);
    second.emit('close', 1);

    expect(events).toHaveLength(2);
    const byPid = new Map(events.map((event) => [event.pid, event]));
    expect(byPid.get(firstPid)).toMatchObject({ status: 'completed' });
    expect(byPid.get(secondPid)).toMatchObject({ status: 'failed' });
    expect(byPid.get(firstPid)!.eventId).not.toBe(byPid.get(secondPid)!.eventId);
    expect(events[0].eventId).toBe(byPid.get(firstPid)!.eventId);
  });

  it('keeps job results intact when event delivery throws', async () => {
    const child = createChild(41008);
    vi.mocked(spawnCli).mockReturnValue(child as any);
    const delivered: TerminalJobEvent[] = [];
    const service = createService((event) => {
      delivered.push(event);
      throw new Error('delivery failed');
    });

    const pid = start(service);
    child.stdout.write('still available');
    await tick();

    expect(() => child.emit('close', 0)).not.toThrow();
    expect(service.getProcessResult(pid)).toMatchObject({
      status: 'completed',
      stdout: 'still available',
    });
    expect(delivered).toHaveLength(1);

    const next = createChild(41009);
    vi.mocked(spawnCli).mockReturnValue(next as any);
    const nextPid = start(service, 'next job');
    next.emit('close', 0);
    expect(delivered.map((event) => event.pid)).toEqual([pid, nextPid]);
  });

  it('publishes nothing while a job is running', async () => {
    const child = createChild(41010);
    vi.mocked(spawnCli).mockReturnValue(child as any);
    const events: TerminalJobEvent[] = [];
    const service = createService((event) => events.push(event));

    const pid = start(service);
    await tick();

    expect(service.getProcessResult(pid).status).toBe('running');
    expect(events).toEqual([]);
  });

  it('waits for close so a cancelled job publishes its final output and real exit code', async () => {
    const child = createChild(41020);
    // A real child keeps running while it handles SIGTERM: it can still write
    // output and reports its own exit code when it finally closes.
    child.kill.mockImplementation(() => {
      setImmediate(() => {
        child.stdout.write('final stdout after SIGTERM');
        child.stderr.write('final stderr after SIGTERM');
        setImmediate(() => child.emit('close', 7));
      });
      return true;
    });
    vi.mocked(spawnCli).mockReturnValue(child as any);
    const events: TerminalJobEvent[] = [];
    let resultAtPublish: any;
    let service!: ProcessService;
    service = createService((event) => {
      resultAtPublish = service.getProcessResult(event.pid);
      events.push(event);
    });

    const pid = start(service, 'cancel me');
    expect(await service.killProcess(pid)).toMatchObject({ status: 'terminated' });

    // The status is terminal immediately, but the event is not.
    expect(service.getProcessResult(pid).status).toBe('failed');
    expect(events).toHaveLength(0);

    await tick();
    await tick();
    await tick();

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ pid, status: 'failed' });
    expect(resultAtPublish).toMatchObject({
      pid,
      status: 'failed',
      exitCode: 7,
      stdout: 'final stdout after SIGTERM',
      stderr: expect.stringContaining('final stderr after SIGTERM'),
    });
    expect(resultAtPublish.stderr).toContain('Process terminated by user');
    expect(service.getProcessResult(pid)).toEqual(resultAtPublish);
  });

  it('publishes a tree-cancelled job once after its warning and diagnostic are complete', async () => {
    const child = createChild(41021);
    vi.mocked(spawnCli).mockReturnValue(child as any);
    let releaseTree!: () => void;
    const treeGate = new Promise<void>((resolve) => { releaseTree = resolve; });
    vi.mocked(terminateProcessTree).mockImplementation(async (_pid, options) => {
      options?.onSignalSent?.();
      child.emit('close', null, 'SIGTERM');
      await treeGate;
      return { terminated: true, warning: 'descendants may survive' };
    });
    const events: TerminalJobEvent[] = [];
    let resultAtPublish: any;
    let service!: ProcessService;
    service = createService((event) => {
      resultAtPublish = service.getProcessResult(event.pid);
      events.push(event);
    });

    const { pid } = service.startProcess({ model: 'grok-4.6', workFolder: process.cwd(), prompt: 'tree cancel' });
    const killPromise = service.killProcess(pid);
    await tick();

    // The child closed during tree termination, but the in-flight termination
    // result has not appended its diagnostics yet: no publication.
    expect(events).toHaveLength(0);

    releaseTree();
    expect(await killPromise).toMatchObject({ pid, status: 'terminated' });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ pid, status: 'failed' });
    expect(resultAtPublish).toMatchObject({ status: 'failed', exitCode: 143 });
    expect(resultAtPublish.stderr).toContain('descendants may survive');
    expect(resultAtPublish.stderr).toContain('Process terminated by user');

    await tick();
    expect(events).toHaveLength(1);
  });

  it('keeps a tree-cancelled event pending until the root closes, then publishes once', async () => {
    const child = createChild(41022);
    vi.mocked(spawnCli).mockReturnValue(child as any);
    vi.mocked(terminateProcessTree).mockImplementation(async (_pid, options) => {
      options?.onSignalSent?.();
      return { terminated: true };
    });
    const events: TerminalJobEvent[] = [];
    let resultAtPublish: any;
    let service!: ProcessService;
    service = createService((event) => {
      resultAtPublish = service.getProcessResult(event.pid);
      events.push(event);
    });

    const { pid } = service.startProcess({ model: 'grok-4.6', workFolder: process.cwd(), prompt: 'tree cancel' });
    expect(await service.killProcess(pid)).toMatchObject({ status: 'terminated' });
    expect(service.getProcessResult(pid)).toMatchObject({ status: 'failed', exitCode: 143 });
    expect(events).toHaveLength(0);

    child.stdout.write('late flushed output');
    await tick();
    child.emit('close', null, 'SIGTERM');

    expect(events).toHaveLength(1);
    expect(resultAtPublish).toMatchObject({
      status: 'failed',
      exitCode: 143,
      stdout: 'late flushed output',
    });
  });

  it('keeps a live cooperative child unannounced past the former deadline and publishes once its own close completes', async () => {
    const child = createChild(41023);
    // A real child that keeps running while it handles SIGTERM longer than the
    // former publication fallback, then writes final output and exits with its own code.
    child.kill.mockImplementation(() => {
      setTimeout(() => {
        child.stdout.write('delayed final stdout');
        child.stderr.write('delayed final stderr');
        child.emit('exit', 7, null);
        setImmediate(() => child.emit('close', 7, null));
      }, 120);
      return true;
    });
    vi.mocked(spawnCli).mockReturnValue(child as any);
    const events: TerminalJobEvent[] = [];
    let resultAtPublish: any;
    let service!: ProcessService;
    service = createService((event) => {
      resultAtPublish = service.getProcessResult(event.pid);
      events.push(event);
    });

    const pid = start(service, 'cooperative but slow');
    expect(await service.killProcess(pid)).toMatchObject({ status: 'terminated' });
    expect(service.getProcessResult(pid).status).toBe('failed');
    expect(events).toHaveLength(0);

    // Past the old time-based deadline: the child is still alive, so elapsed
    // time must not announce it.
    await delay(90);
    expect(events).toHaveLength(0);
    expect(service.getProcessResult(pid)).toMatchObject({ status: 'failed', exitCode: null });

    await delay(80);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ pid, status: 'failed' });
    expect(resultAtPublish).toMatchObject({
      status: 'failed',
      exitCode: 7,
      stdout: 'delayed final stdout',
      stderr: expect.stringContaining('delayed final stderr'),
    });
    expect(resultAtPublish.stderr).toContain('Process terminated by user');

    // A late duplicate close cannot publish again.
    child.emit('close', 7, null);
    expect(events).toHaveLength(1);
  });

  it('keeps an exited child with inherited pipes pending past the former deadline and publishes once both late markers arrive', async () => {
    const child = createChild(41027);
    child.kill.mockReturnValue(true);
    vi.mocked(spawnCli).mockReturnValue(child as any);
    const events: TerminalJobEvent[] = [];
    let resultAtPublish: any;
    let service!: ProcessService;
    service = createService((event) => {
      resultAtPublish = service.getProcessResult(event.pid);
      events.push(event);
    });

    const pid = start(service, 'inherited pipes');
    expect(await service.killProcess(pid)).toMatchObject({ status: 'terminated' });
    child.stdout.write('output before exit');
    await tick();

    // The child exits with its own code, but a descendant keeps BOTH inherited
    // stdout/stderr open, so the output is not final and `close` is withheld.
    child.exitCode = 7;
    child.emit('exit', 7, null);

    // Past the former 2 s post-exit publication deadline: an exited child whose
    // inherited pipes are still open can still receive output, so neither exit
    // nor elapsed time may announce it. The real exit code is already readable
    // by a caller that holds the pid.
    await delay(2_200);
    expect(events).toHaveLength(0);
    expect(service.getProcessResult(pid)).toMatchObject({
      status: 'failed',
      exitCode: 7,
      stdout: 'output before exit',
    });
    expect(service.getProcessResult(pid).stderr).toContain('Process terminated by user');

    // cleanup_processes retains the pending job so the announced result stays
    // retrievable when the notification finally arrives.
    expect(service.cleanupProcesses().removedPids).not.toContain(pid);
    expect(service.getProcessResult(pid)).toBeDefined();

    // The descendant finally writes both final markers and releases the pipes,
    // so the real `close` arrives.
    child.stdout.write('late inherited stdout');
    child.stderr.write('late inherited stderr');
    await tick();
    child.stdout.end();
    child.stderr.end();
    child.emit('close', 7, null);

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ pid, status: 'failed' });
    expect(resultAtPublish).toMatchObject({
      status: 'failed',
      exitCode: 7,
      stdout: 'output before exitlate inherited stdout',
    });
    expect(resultAtPublish.stderr).toContain('late inherited stderr');

    // A duplicate close cannot publish a second event.
    child.emit('close', 7, null);
    expect(events).toHaveLength(1);
  });

  it('does not announce a still-live child at shutdown and never publishes it afterwards', async () => {
    const child = createChild(41024);
    child.kill.mockReturnValue(true);
    vi.mocked(spawnCli).mockReturnValue(child as any);
    const events: TerminalJobEvent[] = [];
    const service = createService((event) => events.push(event));

    const pid = start(service, 'no close');
    expect(await service.killProcess(pid)).toMatchObject({ status: 'terminated' });
    expect(events).toHaveLength(0);

    // The connection is closing while the child is still alive: the event is
    // abandoned instead of being sent unfinished or blocking teardown.
    await service.shutdown();
    expect(events).toHaveLength(0);

    child.stdout.write('output after teardown');
    child.exitCode = 7;
    child.emit('exit', 7, null);
    child.emit('close', 7, null);
    await tick();
    await service.shutdown();
    expect(events).toHaveLength(0);
  });

  it('keeps shutdown bounded for a child that never exits and never announces it', async () => {
    const child = createChild(41029);
    child.kill.mockReturnValue(true);
    vi.mocked(spawnCli).mockReturnValue(child as any);
    const events: TerminalJobEvent[] = [];
    const service = createService((event) => events.push(event));

    const pid = start(service, 'never exits');
    const startedAt = Date.now();
    await service.shutdown();
    const elapsedMs = Date.now() - startedAt;

    // Teardown never waits for the readiness of a still-live child.
    expect(elapsedMs).toBeLessThan(1_000);
    expect(events).toHaveLength(0);
    expect(service.getProcessResult(pid)).toMatchObject({ status: 'failed', exitCode: null });

    // Late terminal callbacks after teardown stay silent.
    child.stdout.write('output after teardown');
    await tick();
    child.exitCode = 7;
    child.emit('exit', 7, null);
    child.emit('error', new Error('late pipe error'));
    child.emit('close', 7, null);
    await delay(80);
    expect(events).toHaveLength(0);
    // The final output and real exit code are still readable by anyone who
    // already holds the pid; only the abandoned notification is dropped.
    expect(service.getProcessResult(pid)).toMatchObject({
      status: 'failed',
      exitCode: 7,
      stdout: 'output after teardown',
    });
  });

  it('waits for a pending tree cancellation at shutdown without announcing it unfinished', async () => {
    const child = createChild(41030);
    vi.mocked(spawnCli).mockReturnValue(child as any);
    let releaseTree!: () => void;
    const treeGate = new Promise<void>((resolve) => { releaseTree = resolve; });
    vi.mocked(terminateProcessTree).mockImplementation(async (_pid, options) => {
      options?.onSignalSent?.();
      child.emit('close', null, 'SIGTERM');
      await treeGate;
      return { terminated: true, warning: 'descendants may survive' };
    });
    const events: TerminalJobEvent[] = [];
    let resultAtPublish: any;
    let service!: ProcessService;
    service = createService((event) => {
      resultAtPublish = service.getProcessResult(event.pid);
      events.push(event);
    });

    const { pid } = service.startProcess({ model: 'grok-4.6', workFolder: process.cwd(), prompt: 'tree shutdown' });
    const killPromise = service.killProcess(pid);
    await tick();

    let shutdownSettled = false;
    const shutdownPromise = service.shutdown().then(() => { shutdownSettled = true; });

    // The child's output is complete, but the warning and termination
    // diagnostic are still pending: teardown must neither publish the
    // unfinished result nor hang forever on its delivery.
    await delay(60);
    expect(events).toHaveLength(0);
    expect(shutdownSettled).toBe(false);

    releaseTree();
    expect(await killPromise).toMatchObject({ pid, status: 'terminated' });
    await shutdownPromise;
    expect(shutdownSettled).toBe(true);

    // Exactly one event, and only once the diagnostics are in place.
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ pid, status: 'failed' });
    expect(resultAtPublish).toMatchObject({ status: 'failed', exitCode: 143 });
    expect(resultAtPublish.stderr).toContain('descendants may survive');
    expect(resultAtPublish.stderr).toContain('Process terminated by user');

    child.emit('close', null, 'SIGTERM');
    expect(events).toHaveLength(1);
  });

  it('abandons an inherited-pipe publication at shutdown without waiting for the missing close', async () => {
    const child = createChild(41031);
    child.kill.mockReturnValue(true);
    vi.mocked(spawnCli).mockReturnValue(child as any);
    const events: TerminalJobEvent[] = [];
    const service = createService((event) => events.push(event));

    const pid = start(service, 'inherited pipes shutdown');
    expect(await service.killProcess(pid)).toMatchObject({ status: 'terminated' });

    // The child exited with its own code, but a descendant holds BOTH inherited
    // pipes open past the former deadline, so `close` has still not arrived and
    // the result is not complete.
    child.exitCode = 7;
    child.emit('exit', 7, null);
    await delay(2_200);
    expect(events).toHaveLength(0);
    expect(service.getProcessResult(pid)).toMatchObject({ status: 'failed', exitCode: 7 });

    // Teardown abandons the pending event: it neither publishes it unfinished
    // nor waits for the pipe that may never close.
    const shutdownStartedAt = Date.now();
    await service.shutdown();
    expect(Date.now() - shutdownStartedAt).toBeLessThan(1_000);
    expect(events).toHaveLength(0);

    // Late inherited output and the eventual close are silent no-ops for
    // publication, while the result stays readable for a held pid.
    child.stdout.write('late inherited stdout');
    child.stderr.write('late inherited stderr');
    await tick();
    child.stdout.end();
    child.stderr.end();
    child.emit('close', 7, null);
    await tick();
    expect(events).toHaveLength(0);
    expect(service.getProcessResult(pid)).toMatchObject({
      status: 'failed',
      exitCode: 7,
      stdout: 'late inherited stdout',
    });
    expect(service.getProcessResult(pid).stderr).toContain('late inherited stderr');
  });

  it('does not let a delivery failure during teardown change the result or block shutdown', async () => {
    const child = createChild(41032);
    vi.mocked(spawnCli).mockReturnValue(child as any);
    let releaseTree!: () => void;
    const treeGate = new Promise<void>((resolve) => { releaseTree = resolve; });
    vi.mocked(terminateProcessTree).mockImplementation(async (_pid, options) => {
      options?.onSignalSent?.();
      child.emit('close', null, 'SIGTERM');
      await treeGate;
      return { terminated: true };
    });
    let attempts = 0;
    const service = createService(() => {
      attempts += 1;
      throw new Error('wire already closed');
    });

    const { pid } = service.startProcess({ model: 'grok-4.6', workFolder: process.cwd(), prompt: 'throwing delivery' });
    const killPromise = service.killProcess(pid);
    await tick();

    // The ready result is delivered while teardown is in flight, and the
    // delivery throws as a closing wire would.
    const shutdownPromise = service.shutdown();
    releaseTree();
    await expect(shutdownPromise).resolves.toBeUndefined();
    expect(await killPromise).toMatchObject({ pid, status: 'terminated' });

    expect(attempts).toBe(1);
    expect(service.getProcessResult(pid)).toMatchObject({ status: 'failed', exitCode: 143 });
    expect(service.getProcessResult(pid).stderr).toContain('Process terminated by user');

    // Teardown is already finished; a late duplicate close cannot retry.
    child.emit('close', null, 'SIGTERM');
    expect(attempts).toBe(1);
  });

  it('never announces a job that survived teardown even when a late close finalizes it', async () => {
    const child = createChild(41033);
    vi.mocked(spawnCli).mockReturnValue(child as any);
    vi.mocked(terminateProcessTree).mockImplementation(async (_pid, options) => {
      // Signals were sent (escalation included) but the child survived them.
      options?.onSignalSent?.();
      return { terminated: false, warning: 'descendants may survive' };
    });
    const events: TerminalJobEvent[] = [];
    const service = createService((event) => events.push(event));

    const { pid } = service.startProcess({ model: 'grok-4.6', workFolder: process.cwd(), prompt: 'survives teardown' });
    // Teardown cannot finalize the owned child: it reports the failure instead
    // of asserting a finished event or waiting for one.
    await expect(service.shutdown()).rejects.toThrow(/still running/);
    expect(events).toHaveLength(0);

    // A late real close after the failed teardown stays silent too.
    child.stdout.write('output after failed teardown');
    await tick();
    child.emit('exit', null, 'SIGKILL');
    child.emit('error', new Error('late pipe error'));
    child.emit('close', null, 'SIGKILL');
    await delay(80);
    expect(events).toHaveLength(0);
    expect(service.getProcessResult(pid)).toMatchObject({
      status: 'failed',
      exitCode: 143,
      stdout: 'output after failed teardown',
    });
  });

  it('publishes an error-only job only after its child really exits', async () => {
    const child = createChild(41025);
    vi.mocked(spawnCli).mockReturnValue(child as any);
    const events: TerminalJobEvent[] = [];
    const service = createService((event) => events.push(event));

    const pid = start(service, 'spawn failure');
    child.emit('error', new Error('spawn ENOENT'));

    expect(events).toHaveLength(0);
    // An error is terminal for the status, but the live child may still write.
    await delay(180);
    expect(events).toHaveLength(0);
    expect(service.getProcessResult(pid)).toMatchObject({ status: 'failed', exitCode: null });
    expect(service.getProcessResult(pid).stderr).toContain('Process error: spawn ENOENT');

    child.stdout.write('output after error');
    await tick();
    child.emit('exit', 0, null);
    child.emit('close', 0, null);

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ pid, status: 'failed' });
    expect(service.getProcessResult(pid)).toMatchObject({
      status: 'failed',
      exitCode: 0,
      stdout: 'output after error',
    });

    // A duplicate close cannot publish a second event.
    child.emit('close', 0, null);
    expect(events).toHaveLength(1);
  });

  it('does not let an error during pending tree termination bypass its diagnostic', async () => {
    const child = createChild(41028);
    vi.mocked(spawnCli).mockReturnValue(child as any);
    let releaseTree!: () => void;
    const treeGate = new Promise<void>((resolve) => { releaseTree = resolve; });
    vi.mocked(terminateProcessTree).mockImplementation(async (_pid, options) => {
      options?.onSignalSent?.();
      child.emit('close', null, 'SIGTERM');
      await treeGate;
      return { terminated: true, warning: 'descendants may survive' };
    });
    const events: TerminalJobEvent[] = [];
    let resultAtPublish: any;
    let service!: ProcessService;
    service = createService((event) => {
      resultAtPublish = service.getProcessResult(event.pid);
      events.push(event);
    });

    const { pid } = service.startProcess({ model: 'grok-4.6', workFolder: process.cwd(), prompt: 'tree cancel' });
    const killPromise = service.killProcess(pid);
    await tick();

    // The child errors while the tree cancellation is still appending its
    // warning/diagnostic. The error must not publish early.
    child.emit('error', new Error('pipe failure'));
    await delay(120);
    expect(events).toHaveLength(0);

    releaseTree();
    expect(await killPromise).toMatchObject({ pid, status: 'terminated' });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ pid, status: 'failed' });
    expect(resultAtPublish).toMatchObject({ status: 'failed', exitCode: 143 });
    expect(resultAtPublish.stderr).toContain('Process error: pipe failure');
    expect(resultAtPublish.stderr).toContain('descendants may survive');
    expect(resultAtPublish.stderr).toContain('Process terminated by user');

    await tick();
    expect(events).toHaveLength(1);
  });

  it('lets a close that is still delivering output arrive after an error without an early event', async () => {
    const child = createChild(41026);
    vi.mocked(spawnCli).mockReturnValue(child as any);
    const events: TerminalJobEvent[] = [];
    let resultAtPublish: any;
    let service!: ProcessService;
    service = createService((event) => {
      resultAtPublish = service.getProcessResult(event.pid);
      events.push(event);
    });

    const pid = start(service, 'error then close');
    child.emit('error', new Error('pipe failure'));
    setTimeout(() => {
      child.stdout.write('output before close');
      child.emit('close', 0);
    }, 20);

    expect(events).toHaveLength(0);
    await delay(40);

    expect(events).toHaveLength(1);
    expect(resultAtPublish).toMatchObject({
      status: 'failed',
      exitCode: 0,
      stdout: 'output before close',
    });
    expect(resultAtPublish.stderr).toContain('Process error: pipe failure');
    await delay(150);
    expect(events).toHaveLength(1);
  });
});
