import { terminateProcessTree } from './process-termination.js';
import { randomUUID } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import { constants as osConstants } from 'node:os';
import { win32 } from 'node:path';
import { debugLog } from './cli-utils.js';
import { buildCliCommand, type BuildCliCommandOptions } from './cli-builder.js';
import { parseGrokOutput, parseClaudeOutput, parseCodexOutput, parseAntigravityOutput, parseOpenCodeOutput, parsePiOutput, PeekEventExtractor } from './parsers.js';
import {
  appendPeekEvents,
  buildNotFoundPeekProcess,
  observedDurationSec,
  validatePeekPids,
  validatePeekTimeSec,
  type PeekProcessResult,
  type PeekResponse,
} from './peek.js';
import { buildProcessResult } from './process-result.js';
import { spawnCli } from './spawn-cli.js';

export type AgentType = 'claude' | 'codex' | 'gemini' | 'opencode' | 'grok' | 'pi';
export type ProcessStatus = 'running' | 'completed' | 'failed';

/** Status a job reports once it is terminal, as `get_result` reports it. */
export type TerminalJobStatus = Exclude<ProcessStatus, 'running'>;

/**
 * One terminal job, ready for publication as a `job.finished` event.
 *
 * `eventId` is assigned once when the job starts, so every observer of the
 * same job sees the same id. The notification deliberately carries no output,
 * prompt, or other metadata: subscribers call `get_result` for details.
 */
export interface TerminalJobEvent {
  eventId: string;
  pid: number;
  agent: AgentType;
  status: TerminalJobStatus;
}

interface TrackedProcess {
  pid: number;
  process: ChildProcess;
  prompt: string;
  workFolder: string;
  model?: string;
  toolType: AgentType;
  startTime: string;
  stdout: string;
  stderr: string;
  status: ProcessStatus;
  exitCode?: number;
  cancellationStarted?: boolean;
  /** Stable per-job identity carried by the terminal event. */
  eventId: string;
  /**
   * Set once when the terminal status is chosen. Later close/error/kill
   * callbacks may still complete the result, but never change the status.
   */
  statusFinalized: boolean;
  /**
   * `close` was observed, so stdout/stderr are complete and the child's real
   * exit is recorded. This is the only output-readiness condition: publication
   * waits for it.
   */
  closeObserved: boolean;
  /**
   * A tree cancellation is still running and will append its warning and
   * termination diagnostic. Publication waits until it settles.
   */
  cancellationPending: boolean;
  /** The terminal event was handed to the publisher (or abandoned as disabled). */
  published: boolean;
  /** Teardown finished without a ready result: never announce this job. */
  publicationAbandoned: boolean;
}

interface KillProcessResult {
  pid: number;
  status: string;
  message: string;
}

function needsTreeTermination(entry: TrackedProcess): boolean {
  // cross-spawn runs Windows .cmd and .bat shims through cmd.exe. Killing
  // just that shell leaves the CLI alive with our stdout/stderr pipes open.
  return entry.toolType === 'grok' || entry.toolType === 'gemini' || entry.toolType === 'pi'
    || (process.platform === 'win32' && /^cmd(?:\.exe)?$/i.test(win32.basename(entry.process.spawnfile ?? '')));
}

export interface ProcessListItem {
  pid: number;
  agent: AgentType;
  status: ProcessStatus;
}

export interface StartProcessResult {
  pid: number;
  status: 'started';
  agent: AgentType;
  message: string;
}

interface ProcessServiceOptions {
  cliPaths: BuildCliCommandOptions['cliPaths'];
  /**
   * Called exactly once per job, after the terminal status, final output and
   * exit code are readable through `getProcessResult`. A throwing callback is
   * logged and ignored: publishing an event must never change a job result.
   */
  onTerminal?: (event: TerminalJobEvent) => void;
}

function parseAgentOutput(agent: AgentType, stdout: string, stderr: string): any {
  if (agent === 'codex') {
    return parseCodexOutput(`${stdout || ''}\n${stderr || ''}`);
  }

  if (!stdout) {
    return null;
  }

  if (agent === 'grok') {
    return parseGrokOutput(stdout);
  }
  if (agent === 'pi') {
    return parsePiOutput(stdout);
  }
  if (agent === 'claude') {
    return parseClaudeOutput(stdout);
  }
  if (agent === 'gemini') {
    return parseAntigravityOutput(stdout);
  }
  if (agent === 'opencode') {
    return parseOpenCodeOutput(stdout);
  }

  return null;
}

export class ProcessService {
  private readonly processManager = new Map<number, TrackedProcess>();
  // The root can close before detached descendants finish terminating.
  private readonly cancellations = new Map<number, Promise<KillProcessResult>>();
  private readonly cliPaths: BuildCliCommandOptions['cliPaths'];
  private readonly onTerminal?: (event: TerminalJobEvent) => void;
  private shuttingDown = false;

  constructor(options: ProcessServiceOptions) {
    this.cliPaths = options.cliPaths;
    this.onTerminal = options.onTerminal;
  }

  startProcess(options: Omit<BuildCliCommandOptions, 'cliPaths'>): StartProcessResult {
    if (this.shuttingDown) throw new Error('Process service is shutting down');
    const cmd = buildCliCommand({
      ...options,
      cliPaths: this.cliPaths,
    });

    const { cliPath, args: processArgs, cwd: effectiveCwd, agent, prompt } = cmd;
    let childProcess: ChildProcess;
    try {
      childProcess = spawnCli(cliPath, processArgs, {
        cwd: effectiveCwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: (agent === 'grok' || agent === 'gemini' || agent === 'pi') && process.platform !== 'win32',
      });
    } catch {
      throw new Error(`Failed to start ${agent} CLI process`);
    }

    let processEntry: TrackedProcess | undefined;
    childProcess.on('error', (error) => {
      if (processEntry) {
        processEntry.stderr += `\nProcess error: ${error.message}`;
        // A process error is terminal for this job, but it is not proof that
        // the result is complete: a live child (or inherited pipes) can still
        // write final output and report a real exit. Finalize the status now
        // and let the shared readiness gate decide when to announce it.
        this.selectTerminalStatus(processEntry, 'failed');
      }
    });

    const pid = childProcess.pid;
    if (!pid) {
      throw new Error(`Failed to start ${agent} CLI process`);
    }

    processEntry = {
      pid,
      process: childProcess,
      prompt,
      workFolder: effectiveCwd,
      model: options.model,
      toolType: agent,
      startTime: new Date().toISOString(),
      stdout: '',
      stderr: '',
      status: 'running',
      eventId: `job-${randomUUID()}`,
      statusFinalized: false,
      closeObserved: false,
      cancellationPending: false,
      published: false,
      publicationAbandoned: false,
    };

    this.processManager.set(pid, processEntry);
    const entry = processEntry;

    // Decode once at the pipe boundary; collection and peek share complete characters.
    childProcess.stdout?.setEncoding?.('utf8');
    childProcess.stderr?.setEncoding?.('utf8');
    // Keep collecting into the tracked entry even if `cleanup_processes`
    // removed it from the list while a terminal publication was pending.
    childProcess.stdout?.on('data', (data) => {
      entry.stdout += data.toString();
    });

    childProcess.stderr?.on('data', (data) => {
      entry.stderr += data.toString();
    });

    childProcess.on('exit', (code, signal) => {
      // Record the real exit as soon as it is known so `get_result` can report
      // it while inherited pipes still keep `close` from arriving. This is
      // deliberately not readiness: a descendant holding the inherited
      // stdout/stderr open can still append output, so publication waits for
      // the real `close` and never for elapsed time.
      this.recordExitCode(entry, code, signal);
    });

    childProcess.on('close', (code, signal) => {
      entry.closeObserved = true;
      this.recordExitCode(entry, code, signal);
      if (!entry.statusFinalized) {
        const status: TerminalJobStatus = !entry.cancellationStarted && code === 0 ? 'completed' : 'failed';
        this.selectTerminalStatus(entry, status);
      }
      this.maybePublish(entry);
    });

    return {
      pid,
      status: 'started',
      agent,
      message: `${agent} process started successfully`,
    };
  }

  listProcesses(): ProcessListItem[] {
    const processes: ProcessListItem[] = [];

    for (const [pid, process] of this.processManager.entries()) {
      processes.push({
        pid,
        agent: process.toolType,
        status: process.status,
      });
    }

    return processes;
  }

  getProcessResult(pid: number, verbose = false): any {
    const process = this.processManager.get(pid);
    if (!process) {
      throw new Error(`Process with PID ${pid} not found`);
    }

    const agentOutput = parseAgentOutput(process.toolType, process.stdout, process.stderr);

    return buildProcessResult({
      pid,
      agent: process.toolType,
      status: process.status,
      exitCode: process.exitCode,
      startTime: process.startTime,
      workFolder: process.workFolder,
      prompt: process.prompt,
      model: process.model,
      stdout: process.stdout,
      stderr: process.stderr,
    }, agentOutput, verbose);
  }

  async waitForProcesses(pids: number[], timeoutSeconds = 180, verbose = false): Promise<any[]> {
    for (const pid of pids) {
      if (!this.processManager.has(pid)) {
        throw new Error(`Process with PID ${pid} not found`);
      }
    }

    const waitPromises = pids.map((pid) => {
      const processEntry = this.processManager.get(pid)!;

      if (processEntry.status !== 'running') {
        return Promise.resolve();
      }

      return new Promise<void>((resolve) => {
        processEntry.process.once('close', () => {
          resolve();
        });
      });
    });

    const allFinished = Promise.all(waitPromises);
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

    try {
      if (timeoutSeconds === 0) {
        await allFinished;
      } else {
        const timeoutPromise = new Promise<void>((_, reject) => {
          timeoutHandle = setTimeout(() => {
            reject(new Error(`Timed out after ${timeoutSeconds} seconds waiting for processes`));
          }, timeoutSeconds * 1000);
          timeoutHandle.unref?.();
        });
        await Promise.race([allFinished, timeoutPromise]);
      }
      return pids.map((pid) => this.getProcessResult(pid, verbose));
    } finally {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }
    }
  }

  async peekProcesses(pids: number[], peekTimeSec = 10, includeToolCalls = false): Promise<PeekResponse> {
    const targetPids = validatePeekPids(pids);
    const targetPeekTimeSec = validatePeekTimeSec(peekTimeSec);
    const processes: PeekProcessResult[] = [];
    const observers: Array<{
      entry: TrackedProcess;
      result: PeekProcessResult;
      stdoutExtractor: PeekEventExtractor;
      stderrExtractor: PeekEventExtractor;
      onStdout: (data: Buffer | string) => void;
      onStderr: (data: Buffer | string) => void;
    }> = [];

    for (const pid of targetPids) {
      const entry = this.processManager.get(pid);
      if (!entry) {
        processes.push(buildNotFoundPeekProcess(pid));
        continue;
      }

      const result: PeekProcessResult = {
        pid,
        agent: entry.toolType,
        status: entry.status,
        events: [],
        truncated: false,
        error: null,
      };
      processes.push(result);

      const stdoutExtractor = new PeekEventExtractor(entry.toolType, { includeToolCalls, source: 'stdout' });
      const stderrExtractor = new PeekEventExtractor(entry.toolType, { includeToolCalls, source: 'stderr' });
      const onStdout = (data: Buffer | string) => {
        appendPeekEvents(result, stdoutExtractor.push(data.toString(), new Date().toISOString()));
      };
      const onStderr = (data: Buffer | string) => {
        appendPeekEvents(result, stderrExtractor.push(data.toString(), new Date().toISOString()));
      };

      if (entry.status === 'running') {
        entry.process.stdout?.on('data', onStdout);
        entry.process.stderr?.on('data', onStderr);
      }

      observers.push({ entry, result, stdoutExtractor, stderrExtractor, onStdout, onStderr });
    }

    const startedAt = new Date();
    const startedAtMs = Date.now();
    const runningObservers = observers.filter((observer) => observer.entry.status === 'running');
    const terminalPromise = Promise.all(runningObservers.map((observer) => this.waitForProcessTerminal(observer.entry)));
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<void>((resolve) => {
      timeoutHandle = setTimeout(resolve, targetPeekTimeSec * 1000);
      timeoutHandle.unref?.();
    });

    try {
      await Promise.race([terminalPromise, timeoutPromise]);
    } finally {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }

      const flushTs = new Date().toISOString();
      for (const observer of observers) {
        observer.entry.process.stdout?.off('data', observer.onStdout);
        observer.entry.process.stderr?.off('data', observer.onStderr);
        const terminal = observer.entry.status !== 'running';
        appendPeekEvents(observer.result, observer.stdoutExtractor.flush(flushTs, { terminal }));
        appendPeekEvents(observer.result, observer.stderrExtractor.flush(flushTs, { terminal }));
        observer.result.status = observer.entry.status;
      }
    }

    return {
      peek_started_at: startedAt.toISOString(),
      observed_duration_sec: observedDurationSec(startedAtMs),
      processes,
    };
  }

  /**
   * Chooses the terminal status exactly once. Whichever terminal callback runs
   * first (close, error, or kill) decides `get_result`'s status; later
   * callbacks may still complete the result but cannot change it. Status
   * selection is deliberately separate from event publication so a kill can
   * report `failed` immediately while the event waits for final output.
   */
  private selectTerminalStatus(entry: TrackedProcess, status: TerminalJobStatus): boolean {
    if (entry.statusFinalized) return false;
    entry.statusFinalized = true;
    entry.status = status;
    this.maybePublish(entry);
    return true;
  }

  /**
   * Records the exit code a real child reported. A requested tree cancellation
   * keeps its established 143 mapping; otherwise the child's own code wins,
   * and a signal-only close maps to 128 + signal number.
   */
  private recordExitCode(entry: TrackedProcess, code: number | null, signal: NodeJS.Signals | null): void {
    if (entry.cancellationStarted) {
      entry.exitCode = 143;
      return;
    }
    if (code !== null) {
      entry.exitCode = code;
      return;
    }
    if (signal) {
      const signalNumber = (osConstants.signals as Record<string, number>)[signal];
      if (typeof signalNumber === 'number') entry.exitCode = 128 + signalNumber;
    }
  }

  /**
   * Publishes the terminal event once, and only when the result it announces is
   * ready: the status is final, no tree cancellation is still appending its
   * diagnostic, and the output is complete. Only an observed `close` proves the
   * output is complete, so an event whose pipes are still open stays pending
   * asynchronously and is never announced by elapsed time. Waiting here never
   * blocks a tool call: every caller is an already-asynchronous callback.
   */
  private maybePublish(entry: TrackedProcess): void {
    if (entry.published || entry.publicationAbandoned) return;
    if (!entry.statusFinalized || entry.cancellationPending) return;
    if (!this.onTerminal) {
      // No subscriber exists, so there is nothing to wait for or deliver.
      entry.published = true;
      return;
    }
    this.publishTerminalEvent(entry);
  }

  /**
   * Output readiness is separate from terminal status: a real `close` proves
   * stdout/stderr are complete. Nothing else may stand in for it, so a child
   * that exited while a descendant holds the inherited pipes open keeps its
   * event pending until that writer is gone.
   */
  private isResultReady(entry: TrackedProcess): boolean {
    return entry.closeObserved;
  }

  private publishTerminalEvent(entry: TrackedProcess): void {
    if (entry.published || entry.publicationAbandoned) return;
    if (!entry.statusFinalized || entry.status === 'running') return;
    if (!this.isResultReady(entry)) return;
    entry.published = true;
    const onTerminal = this.onTerminal;
    if (!onTerminal) return;
    const status: TerminalJobStatus = entry.status === 'completed' ? 'completed' : 'failed';
    try {
      onTerminal({
        eventId: entry.eventId,
        pid: entry.pid,
        agent: entry.toolType,
        status,
      });
    } catch (error) {
      // Delivery must never affect the job result.
      debugLog(`[Events] Failed to publish terminal event for PID ${entry.pid}:`, error);
    }
  }

  /**
   * Publishes only the terminal events whose result is already complete at
   * teardown, and abandons every other pending publication. A job that is
   * still live, still draining inherited pipes, or still appending a tree
   * diagnostic is never announced unfinished and never waited for; the
   * connection is going away, so it will never be delivered anyway. Abandoning
   * also keeps late `close`/`error` callbacks silent after teardown.
   */
  private flushTerminalPublications(): void {
    for (const entry of this.processManager.values()) {
      if (entry.published || entry.publicationAbandoned) continue;
      if (entry.statusFinalized && !entry.cancellationPending && this.isResultReady(entry)) {
        this.publishTerminalEvent(entry);
        continue;
      }
      // Not finalized, still appending a tree diagnostic, or output not
      // complete: never send an unfinished notification during teardown, and
      // never wait for one. This includes a job whose cancellation did not
      // terminate it and a job whose descendant still holds the pipes open.
      entry.publicationAbandoned = true;
    }
  }

  private waitForProcessTerminal(processEntry: TrackedProcess): Promise<void> {
    if (processEntry.status !== 'running') {
      return Promise.resolve();
    }

    return new Promise<void>((resolve) => {
      const done = () => {
        processEntry.process.off('close', done);
        processEntry.process.off('error', done);
        resolve();
      };
      processEntry.process.once('close', done);
      processEntry.process.once('error', done);
    });
  }

  async killProcess(pid: number): Promise<KillProcessResult> {
    const pending = this.cancellations.get(pid);
    if (pending) return pending;

    const processEntry = this.processManager.get(pid);
    if (!processEntry) {
      throw new Error(`Process with PID ${pid} not found`);
    }

    if (processEntry.status !== 'running') {
      return {
        pid,
        status: processEntry.status,
        message: 'Process already terminated',
      };
    }

    if (!needsTreeTermination(processEntry)) return this.terminateTrackedProcess(processEntry);

    // Register before signaling, and share the entire tree operation with other
    // kills and shutdown even after the root's public status becomes terminal.
    const cancellation = Promise.resolve().then(() => this.terminateTrackedProcess(processEntry));
    this.cancellations.set(pid, cancellation);
    try {
      return await cancellation;
    } finally {
      this.cancellations.delete(pid);
    }
  }

  private async terminateTrackedProcess(processEntry: TrackedProcess): Promise<KillProcessResult> {
    const { pid } = processEntry;
    let warning: string | undefined;
    if (!needsTreeTermination(processEntry)) {
      processEntry.process.kill('SIGTERM');
      processEntry.stderr += '\nProcess terminated by user';
      // A requested kill is terminal as failed immediately, matching
      // `get_result`. The event still waits for close so it carries the
      // child's final output and real exit code.
      this.selectTerminalStatus(processEntry, 'failed');
      return { pid, status: 'terminated', message: 'Process terminated successfully' };
    }

    // Register the in-flight diagnostic before signalling: a close that lands
    // during tree termination must not publish a result without it.
    processEntry.cancellationPending = true;
    try {
      const termination = await terminateProcessTree(pid, {
        ownedProcessGroup: process.platform !== 'win32',
        hasExited: () => processEntry.process.exitCode !== null || processEntry.process.signalCode !== null,
        // A rejected first signal must not turn later natural success into 143.
        // Successful signals notify synchronously, before close can be delivered.
        onSignalSent: () => { processEntry.cancellationStarted = true; },
      });
      warning = termination.warning;
      if (warning) processEntry.stderr += `\n${warning}`;
      if (!termination.terminated) return { pid, status: 'running', message: `Signal sent but process is still running${warning ? `. ${warning}` : ''}` };
      if (!processEntry.cancellationStarted) {
        return { pid, status: 'terminated', message: 'Process already terminated' };
      }
      // Preserve the established tree cancellation code when the child never
      // reported its own (for example a synthetic close in a unit test).
      if (processEntry.exitCode === undefined) processEntry.exitCode = 143;
      processEntry.stderr += '\nProcess terminated by user';
      this.selectTerminalStatus(processEntry, 'failed');

      return {
        pid,
        status: 'terminated',
        message: `Process terminated successfully${warning ? `. ${warning}` : ''}`,
      };
    } finally {
      processEntry.cancellationPending = false;
      this.maybePublish(processEntry);
    }
  }

  /**
   * Stops the host's own child handles from keeping the process alive once the
   * connection is gone.
   *
   * Abandoning an unready notification releases the job result, not the host's
   * `ChildProcess` and its `stdout`/`stderr` read handles: while a descendant
   * holds the inherited pipes open those handles keep the event loop
   * referenced, so a disconnected server can outlive its connection for as
   * long as that writer lives. Teardown is the only point where the handles
   * stop being needed, so they are unreferenced here rather than destroyed:
   * already-collected output stays readable for a held pid, no signal is sent
   * to any descendant, and an observed `close` remains the only
   * output-readiness condition while the connection is open.
   */
  releaseHostHandles(): void {
    for (const entry of this.processManager.values()) {
      const child = entry.process;
      for (const stream of [child.stdout, child.stderr]) {
        const handle = stream as { unref?: () => void } | null;
        try {
          handle?.unref?.();
        } catch {
          // Releasing a host handle is best effort and never changes a result.
        }
      }
      try {
        // Also the child handle itself, which still exists for a root that has
        // not exited (a non-cooperative child keeps running, unannounced).
        child.unref?.();
      } catch {
        // As above.
      }
    }
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    const pids = new Set([
      ...this.cancellations.keys(),
      ...[...this.processManager.values()].filter((entry) => entry.status === 'running').map((entry) => entry.pid),
    ]);
    const results = await Promise.allSettled([...pids].map((pid) => this.killProcess(pid)));
    // The connection is going away: publish only terminal results that are
    // already complete, and abandon the rest instead of hanging or announcing
    // an unfinished result.
    this.flushTerminalPublications();
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason;
      if (result.value.status === 'running') throw new Error(result.value.message);
    }
  }

  cleanupProcesses(): { removed: number; removedPids: number[]; message: string } {
    const removedPids: number[] = [];

    for (const [pid, process] of this.processManager.entries()) {
      // A terminal job whose event is still waiting for output/close is kept so
      // the announced result stays retrievable when the notification arrives.
      // An abandoned notification will never arrive, so it does not pin the job.
      const publicationPending = process.statusFinalized && !process.published && !process.publicationAbandoned;
      if (process.status !== 'running' && !publicationPending && !this.cancellations.has(pid)) {
        removedPids.push(pid);
        this.processManager.delete(pid);
      }
    }

    return {
      removed: removedPids.length,
      removedPids,
      message: `Cleaned up ${removedPids.length} finished process(es)`,
    };
  }
}
