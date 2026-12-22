import {
  McpServer,
  ProtocolError,
  ProtocolErrorCode,
  type CallToolResult,
  type ListToolsResult,
  type Server,
} from '@modelcontextprotocol/server';
import { serveStdio, type StdioServerHandle } from '@modelcontextprotocol/server/stdio';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { debugLog, getCliDoctorStatus, type CliBinaryStatus } from '../cli-utils.js';
import { getModelParameterDescription, getSupportedModelsDescription } from '../model-catalog.js';
import { getDiscoveredModelsPayload } from '../model-discovery.js';
import { validatePeekPids, validatePeekTimeSec } from '../peek.js';
import { ProcessService } from '../process-service.js';
import { createConnectionLifecycle, type ConnectionLifecycle } from './connection-lifecycle.js';
import { createJobEventPublisher, type JobEventPublisher } from './events.js';

const require = createRequire(import.meta.url);
const SERVER_VERSION = (require('../../package.json') as { version: string }).version;

// Track if this is the first tool use for version printing
let isFirstToolUse = true;

// Capture server startup time when the module loads
const serverStartupTime = new Date().toISOString();

// Ensure spawnAsync is defined correctly *before* the class
export async function spawnAsync(command: string, args: string[], options?: { timeout?: number, cwd?: string }): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    debugLog(`[Spawn] Running command: ${command} ${args.join(' ')}`);
    const process = spawn(command, args, {
      shell: false,
      timeout: options?.timeout,
      cwd: options?.cwd,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let stdout = '';
    let stderr = '';

    process.stdout.on('data', (data) => { stdout += data.toString(); });
    process.stderr.on('data', (data) => {
      stderr += data.toString();
      debugLog(`[Spawn Stderr Chunk] ${data.toString()}`);
    });

    process.on('error', (error: NodeJS.ErrnoException) => {
      debugLog(`[Spawn Error Event] Full error object:`, error);
      let errorMessage = `Spawn error: ${error.message}`;
      if (error.path) {
        errorMessage += ` | Path: ${error.path}`;
      }
      if (error.syscall) {
        errorMessage += ` | Syscall: ${error.syscall}`;
      }
      errorMessage += `\nStderr: ${stderr.trim()}`;
      reject(new Error(errorMessage));
    });

    process.on('close', (code) => {
      debugLog(`[Spawn Close] Exit code: ${code}`);
      debugLog(`[Spawn Stderr Full] ${stderr.trim()}`);
      debugLog(`[Spawn Stdout Full] ${stdout.trim()}`);
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        reject(new Error(`Command failed with exit code ${code}\nStderr: ${stderr.trim()}\nStdout: ${stdout.trim()}`));
      }
    });
  });
}

export class ClaudeCodeServer {
  private stdioHandle?: StdioServerHandle;
  private claudeCliPath: string;
  private codexCliPath: string;
  private geminiCliPath: string;
  private opencodeCliPath: string;
  private grokCliPath: string;
  private piCliPath: string;
  private processService: ProcessService;
  private jobEvents: JobEventPublisher;
  private readonly shutdownSignals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
  private signalHandler?: () => Promise<void>;
  /**
   * Owns the connection's teardown. Bound to the physical close of the stdio
   * transport, which is the only edge that means "the wire is gone"; a
   * protocol product (including a discarded discovery probe) closing is not.
   */
  private readonly connectionLifecycle: ConnectionLifecycle;

  constructor() {
    const doctorStatus = getCliDoctorStatus();
    this.claudeCliPath = this.resolveDoctorCliPath(doctorStatus.claude);
    this.codexCliPath = this.resolveDoctorCliPath(doctorStatus.codex);
    this.geminiCliPath = this.resolveDoctorCliPath(doctorStatus.gemini);
    this.grokCliPath = this.resolveDoctorCliPath(doctorStatus.grok);
    console.error(`[Setup] Using Grok CLI command/path: ${this.grokCliPath}`);
    this.piCliPath = this.resolveDoctorCliPath(doctorStatus.pi);
    console.error(`[Setup] Using Pi CLI command/path: ${this.piCliPath}`);
    this.opencodeCliPath = this.resolveDoctorCliPath(doctorStatus.opencode);
    console.error(`[Setup] Using Claude CLI command/path: ${this.claudeCliPath}`);
    console.error(`[Setup] Using Codex CLI command/path: ${this.codexCliPath}`);
    console.error(`[Setup] Using Antigravity CLI command/path: ${this.geminiCliPath}`);
    console.error(`[Setup] Using OpenCode CLI command/path: ${this.opencodeCliPath}`);
    this.jobEvents = createJobEventPublisher();
    this.processService = new ProcessService({
      cliPaths: {
        claude: this.claudeCliPath,
        codex: this.codexCliPath,
        gemini: this.geminiCliPath,
        opencode: this.opencodeCliPath,
        grok: this.grokCliPath,
        pi: this.piCliPath,
      },
      // Terminal jobs publish on this server's Events extension only, after
      // `get_result` can already report the same terminal status.
      onTerminal: (event) => this.jobEvents.publish(event),
    });

    this.connectionLifecycle = createConnectionLifecycle({
      shutdown: () => this.shutdownConnection(),
      onError: (error) => console.error('[Shutdown]', error),
    });

    this.signalHandler = async () => {
      try {
        await this.cleanup();
        process.exit(0);
      } catch (error) {
        console.error('[Shutdown]', error);
        process.exit(1);
      }
    };
    for (const signal of this.shutdownSignals) process.on(signal, this.signalHandler);
  }

  /**
   * Builds one protocol server product for exactly one `serveStdio` factory
   * invocation.
   *
   * The stdio entry may call the factory for a disposable modern discovery
   * probe, answer `server/discover` from it and then close it before pinning a
   * fresh product for the connection's actual era. A product therefore owns
   * only its own `McpServer`/`Server`: closing it (probe discard included)
   * must never tear down the shared stdio wire or the long-lived job service.
   *
   * Connection-scoped state deliberately stays on this instance and is only
   * released by {@linkcode cleanup}, which the physical stdio transport close
   * (EOF, stdout failure or an internal SDK close such as a read-buffer
   * overflow) and the shutdown signals trigger.
   */
  private createProtocolServer(): McpServer {
    // Events are an McpServer option; the low-level Server does not install
    // extensions. The tools stay on the low-level handlers below so their
    // hand-written JSON Schema and JSON-RPC error behaviour are unchanged.
    const mcpServer = new McpServer(
      {
        name: 'ai_cli_mcp',
        version: SERVER_VERSION,
      },
      {
        extensions: [this.jobEvents.extension],
      }
    );
    const server = mcpServer.server;
    server.registerCapabilities({ tools: {} });

    this.setupToolHandlers(server);

    server.onerror = (error) => console.error('[Error]', error);
    // No `onclose` cleanup here on purpose: the entry closes a discarded probe
    // instance, and that close is not a connection shutdown. The job service
    // and the stdio handle belong to the connection, not to one product.
    return mcpServer;
  }

  private resolveDoctorCliPath(status: CliBinaryStatus): string {
    return status.resolvedPath || status.configuredCommand;
  }

  private getCliConfigurationError(): string | null {
    const doctorStatus = getCliDoctorStatus();
    for (const name of ['claude', 'codex', 'gemini', 'opencode', 'grok', 'pi'] as const) {
      if (doctorStatus[name].error) {
        return doctorStatus[name].error;
      }
    }
    return null;
  }

  private setupToolHandlers(server: Server): void {
    server.setRequestHandler('tools/list', async () => ({
      tools: [
        {
          name: 'run',
          description: `AI Agent Runner: Starts a Claude, Codex, Antigravity (Gemini), OpenCode, Grok, or Pi CLI process in the background and returns a PID immediately. Use list_processes and get_result to monitor progress.

**Completion notifications (conditional)**: If MCP Events are available on this connection (the client supports them and this server connection advertises the io.modelcontextprotocol/events extension with a job.finished event), subscribe once to job.finished with empty arguments before the first run, reuse that subscription for later runs, and call get_result(pid) when a notification arrives. Otherwise, including when a capable client's current connection does not offer Events, use the wait tool instead.

• File ops: Create, read, (fuzzy) edit, move, copy, delete, list files, analyze/ocr images, file content analysis
• Code: Generate / analyse / refactor / fix
• Git: Stage ▸ commit ▸ push ▸ tag (any workflow)
• Terminal: Run any CLI cmd or open URLs
• Web search + summarise content on-the-fly
• Multi-step workflows & GitHub integration

**IMPORTANT**: This tool now returns immediately with a PID. Use other tools to check status and get results.

**Supported models**:
${getSupportedModelsDescription()}

**Prompt input**: You must provide EITHER prompt (string) OR prompt_file (file path), but not both.

**Prompt tips**
1. Be concise, explicit & step-by-step for complex tasks.
2. Check process status with list_processes
3. Get results with get_result using the returned PID
4. Kill long-running processes with kill_process if needed

        `,
          inputSchema: {
            type: 'object',
            properties: {
              prompt: {
                type: 'string',
                description: 'The detailed natural language prompt for the agent to execute. Either this or prompt_file is required.',
              },
              prompt_file: {
                type: 'string',
                description: 'Path to a file containing the prompt. Either this or prompt is required. Must be an absolute path or relative to workFolder.',
              },
              workFolder: {
                type: 'string',
                description: 'The working directory for the agent execution. Must be an absolute path.',
              },
              model: {
                type: 'string',
                description: getModelParameterDescription(),
              },
              reasoning_effort: {
                type: 'string',
                description: 'Reasoning control for Claude, Codex, Antigravity (Gemini), Grok, and Pi. Claude uses --effort with "low", "medium", "high", "xhigh", "max". Codex uses model_reasoning_effort; all Codex models accept "low", "medium", "high", and "xhigh". GPT-6.3 Astra also supports "max", "ultra", and "persistent". GPT-6.2 Astra/Sol and GPT-6.1 Terra also support "max" and "ultra". GPT-6 Astra, GPT-6.1 Sol, GPT-6 Sol, and GPT-5.6 Sol/Terra also support "max" and "ultra", while GPT-6 Luna and GPT-5.6 Luna support "max". The built-in sol and astra aliases leave effort unset so Codex uses its default. Grok: grok-4.6=low/medium/high/xhigh; grok-4.5, grok (configured default), and other grok-* models=low/medium/high. Pi uses --thinking with off/minimal/low/medium/high/xhigh/max. Omitted effort uses the CLI default. Antigravity uses --effort low/medium/high (Gemini 4 Neon and Hydrogen also support xhigh); it must match any effort suffix in the model name. OpenCode does not support reasoning_effort in this integration.',
              },
              session_id: {
                type: 'string',
                description: 'Optional session ID to resume a previous session. Supported for Claude, Codex, Gemini, OpenCode, Grok, and Pi. Antigravity resumes its conversation_id via --conversation; old Gemini CLI sessions cannot be resumed. Grok resumes via --resume, preserving the session ID. OpenCode and Pi resume in place via --session and may also be combined with explicit model selection.',
              },
            },
            required: ['workFolder'],
          },
        },
        {
          name: 'list_processes',
          description: 'List all running and completed AI agent processes. Returns a simple list with PID, agent type, and status for each process.',
          inputSchema: {
            type: 'object',
            properties: {},
          },
        },
        {
          name: 'get_result',
          description: 'Get the current output and status of an AI agent process by PID. Defaults to a compact result shape; set verbose to true for full metadata and detailed parsed output.',
          inputSchema: {
            type: 'object',
            properties: {
              pid: {
                type: 'number',
                description: 'The process ID returned by run tool.',
              },
              verbose: {
                type: 'boolean',
                description: 'Optional: If true, returns the full result shape including metadata fields and detailed parsed output such as tool usage history. Defaults to false.',
              }
            },
            required: ['pid'],
          },
        },
        {
          name: 'wait',
          description: 'Wait for multiple AI agent processes to complete and return their results. Defaults to compact result items; set verbose to true for full metadata and detailed parsed output.',
          inputSchema: {
            type: 'object',
            properties: {
              pids: {
                type: 'array',
                items: { type: 'number' },
                description: 'List of process IDs to wait for (returned by the run tool).',
              },
              timeout: {
                type: 'number',
                minimum: 0,
                description: 'Optional: Maximum time to wait in seconds. Defaults to 180 (3 minutes). Set to 0 to wait without a timeout.',
              },
              verbose: {
                type: 'boolean',
                description: 'Optional: If true, each result item uses the full result shape including metadata fields and detailed parsed output. Defaults to false.',
              },
            },
            required: ['pids'],
          },
        },
        {
          name: 'peek',
          description: 'One-shot short observation window for running child agents. Returns only natural-language message events, and optionally normalized tool_call events, observed during this call; not a history API, not gapless streaming, and not stdout/stderr tailing. Message extraction is supported for Codex, Claude, Grok (whole assistant messages), OpenCode, Gemini, and Pi text deltas. Tool calls exclude raw tool output.',
          inputSchema: {
            type: 'object',
            properties: {
              pids: {
                type: 'array',
                items: { type: 'number' },
                description: 'Process IDs returned by run. Duplicates are deduplicated server-side, preserving first occurrence order. Unknown PIDs are returned per process as not_found.',
              },
              peek_time_sec: {
                type: 'number',
                description: 'Optional positive integer observation window in seconds. Defaults to 10; maximum is 60.',
              },
              include_tool_calls: {
                type: 'boolean',
                description: 'Optional: include normalized tool_call events without raw tool output. Defaults to false.',
              },
            },
            required: ['pids'],
          },
        },
        {
          name: 'kill_process',
          description: 'Terminate a running AI agent process by PID.',
          inputSchema: {
            type: 'object',
            properties: {
              pid: {
                type: 'number',
                description: 'The process ID to terminate.',
              },
            },
            required: ['pid'],
          },
        },
        {
          name: 'cleanup_processes',
          description: 'Remove all completed and failed processes from the process list to free up memory.',
          inputSchema: {
            type: 'object',
            properties: {},
          },
        },
        {
          name: 'doctor',
          description: 'Check supported AI CLI binary availability and path resolution, including Grok (GROK_CLI_NAME override) and Pi (PI_CLI_NAME override). Does not verify login state or terms acceptance.',
          inputSchema: {
            type: 'object',
            properties: {},
          },
        },
        {
          name: 'models',
          description: 'List supported model names, aliases, and reasoning effort levels. Queries Pi and OpenCode for current models and returns names ready for run. Discovery uses a 5-second timeout per CLI and a 60-second process-local cache; failures are reported per backend without hiding other models. Lists reflect the server working directory and CLI configuration, not a guarantee of model access.',
          inputSchema: {
            type: 'object',
            properties: {},
          },
        }
      ],
    } as ListToolsResult));

    server.setRequestHandler('tools/call', async (args): Promise<CallToolResult> => {
      debugLog('[Debug] Handling CallToolRequest:', args);

      const toolName = args.params.name;
      const toolArguments = args.params.arguments || {};

      switch (toolName) {
        case 'run':
          return this.handleRun(toolArguments);
        case 'list_processes':
          return this.handleListProcesses();
        case 'get_result':
          return this.handleGetResult(toolArguments);
        case 'wait':
          return this.handleWait(toolArguments);
        case 'peek':
          return this.handlePeek(toolArguments);
        case 'kill_process':
          return this.handleKillProcess(toolArguments);
        case 'cleanup_processes':
          return this.handleCleanupProcesses();
        case 'doctor':
          return this.handleDoctor();
        case 'models':
          return this.handleModels();
        default:
          throw new ProtocolError(ProtocolErrorCode.MethodNotFound, `Tool ${toolName} not found`);
      }
    });
  }

  private async handleRun(toolArguments: any): Promise<CallToolResult> {
    if (isFirstToolUse) {
      console.error(`ai_cli_mcp v${SERVER_VERSION} started at ${serverStartupTime}`);
      isFirstToolUse = false;
    }

    const cliConfigurationError = this.getCliConfigurationError();
    if (cliConfigurationError) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, cliConfigurationError);
    }

    try {
      const result = this.processService.startProcess({
        prompt: toolArguments.prompt,
        prompt_file: toolArguments.prompt_file,
        workFolder: toolArguments.workFolder,
        model: toolArguments.model,
        session_id: toolArguments.session_id,
        reasoning_effort: toolArguments.reasoning_effort,
      });
      return {
        content: [{
          type: 'text',
          text: JSON.stringify(result, null, 2)
        }]
      };
    } catch (error: any) {
      const code = /Failed to start/.test(error.message) ? ProtocolErrorCode.InternalError : ProtocolErrorCode.InvalidParams;
      throw new ProtocolError(code, error.message);
    }
  }

  private async handleListProcesses(): Promise<CallToolResult> {
    return {
      content: [{
        type: 'text',
        text: JSON.stringify(this.processService.listProcesses(), null, 2)
      }]
    };
  }

  private async handleGetResult(toolArguments: any): Promise<CallToolResult> {
    if (!toolArguments.pid || typeof toolArguments.pid !== 'number') {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Missing or invalid required parameter: pid');
    }

    const pid = toolArguments.pid;
    const verbose = !!toolArguments.verbose;
    try {
      const response = this.processService.getProcessResult(pid, verbose);
      return {
        content: [{
          type: 'text',
          text: JSON.stringify(response, null, 2)
        }]
      };
    } catch (error: any) {
      const code = /not found/.test(error.message) ? ProtocolErrorCode.InvalidParams : ProtocolErrorCode.InternalError;
      throw new ProtocolError(code, error.message);
    }
  }

  private async handleWait(toolArguments: any): Promise<CallToolResult> {
    if (!toolArguments.pids || !Array.isArray(toolArguments.pids) || toolArguments.pids.length === 0) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Missing or invalid required parameter: pids (must be a non-empty array of numbers)');
    }
    if (toolArguments.timeout !== undefined && (
      typeof toolArguments.timeout !== 'number' || !Number.isFinite(toolArguments.timeout) || toolArguments.timeout < 0
    )) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Invalid timeout: expected a finite non-negative number (0 means no timeout)');
    }
    try {
      const results = await this.processService.waitForProcesses(
        toolArguments.pids,
        typeof toolArguments.timeout === 'number' ? toolArguments.timeout : 180,
        !!toolArguments.verbose
      );
      return {
        content: [{
          type: 'text',
          text: JSON.stringify(results, null, 2)
        }]
      };
    } catch (error: any) {
      const code = /not found/.test(error.message) ? ProtocolErrorCode.InvalidParams : ProtocolErrorCode.InternalError;
      throw new ProtocolError(code, error.message);
    }
  }

  private async handlePeek(toolArguments: any): Promise<CallToolResult> {
    let pids: number[];
    let peekTimeSec: number;
    let includeToolCalls: boolean;

    try {
      pids = validatePeekPids(toolArguments.pids);
      peekTimeSec = validatePeekTimeSec(toolArguments.peek_time_sec);
      if (toolArguments.include_tool_calls !== undefined && typeof toolArguments.include_tool_calls !== 'boolean') {
        throw new Error('include_tool_calls must be a boolean when provided');
      }
      includeToolCalls = toolArguments.include_tool_calls === true;
    } catch (error: any) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, error.message);
    }

    try {
      const response = await this.processService.peekProcesses(pids, peekTimeSec, includeToolCalls);
      return {
        content: [{
          type: 'text',
          text: JSON.stringify(response, null, 2)
        }]
      };
    } catch (error: any) {
      throw new ProtocolError(ProtocolErrorCode.InternalError, `Failed to peek processes: ${error.message}`);
    }
  }

  private async handleKillProcess(toolArguments: any): Promise<CallToolResult> {
    if (!toolArguments.pid || typeof toolArguments.pid !== 'number') {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Missing or invalid required parameter: pid');
    }

    const pid = toolArguments.pid;
    try {
      const response = await this.processService.killProcess(pid);
      return {
        content: [{
          type: 'text',
          text: JSON.stringify(response, null, 2)
        }]
      };
    } catch (error: any) {
      const code = /not found/.test(error.message) ? ProtocolErrorCode.InvalidParams : ProtocolErrorCode.InternalError;
      const message = code === ProtocolErrorCode.InternalError
        ? `Failed to terminate process: ${error.message}`
        : error.message;
      throw new ProtocolError(code, message);
    }
  }

  private async handleCleanupProcesses(): Promise<CallToolResult> {
    return {
      content: [{
        type: 'text',
        text: JSON.stringify(this.processService.cleanupProcesses(), null, 2)
      }]
    };
  }

  private async handleDoctor(): Promise<CallToolResult> {
    return {
      content: [{
        type: 'text',
        text: JSON.stringify(getCliDoctorStatus(), null, 2)
      }]
    };
  }

  private async handleModels(): Promise<CallToolResult> {
    return {
      content: [{
        type: 'text',
        text: JSON.stringify(await getDiscoveredModelsPayload(), null, 2)
      }]
    };
  }

  async run(): Promise<void> {
    // serveStdio owns the connection's era decision: a modern client opens
    // with server/discover and gets the Events capability; a 2025-era client
    // keeps the initialize handshake and the same tools without Events. Every
    // factory call gets a fresh product so a discarded probe stays disposable.
    //
    // The entry owns the connection's transport; handing it the lifecycle's
    // transport is what ties job shutdown to the physical wire close.
    this.stdioHandle = serveStdio(() => this.createProtocolServer(), {
      transport: this.connectionLifecycle.transport,
      legacy: 'serve',
      onerror: (error) => console.error('[Error]', error),
    });
    console.error('AI CLI MCP server running on stdio');
  }

  /**
   * Tears the connection down on the actual transport lifecycle, not on one
   * protocol server product. `serveStdio` closes the wire (and the pinned
   * product) when stdin reaches EOF, stdout fails, or the SDK closes the
   * transport internally; the job service is closed here because no product
   * owns it. Memoized by the lifecycle, so shutdown signals, the transport
   * close and explicit callers converge on one shutdown.
   */
  cleanup(): Promise<void> {
    return this.connectionLifecycle.shutdown();
  }

  private async shutdownConnection(): Promise<void> {
    try {
      try {
        await this.processService.shutdown();
      } finally {
        // The connection is gone: after teardown abandoned every unready
        // notification, the host's own child pipe handles must not keep this
        // disconnected process alive while a descendant still holds them open.
        // Scoped to connection teardown, so `close` stays the only
        // output-readiness condition while the connection is open.
        this.processService.releaseHostHandles();
      }
      if (this.stdioHandle) await this.stdioHandle.close();
    } finally {
      if (this.signalHandler) {
        for (const signal of this.shutdownSignals) process.removeListener(signal, this.signalHandler);
      }
    }
  }
}

export async function runMcpServer(): Promise<void> {
  const server = new ClaudeCodeServer();
  await server.run();
}
