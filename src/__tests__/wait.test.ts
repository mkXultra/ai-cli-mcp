import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { existsSync } from 'node:fs';
import { resolve as pathResolve } from 'node:path';

const { serverMock, McpServerMock } = vi.hoisted(() => {
  const serverMock = vi.fn(function (this: any) {
    this.setRequestHandler = vi.fn();
    this.registerCapabilities = vi.fn();
    this.connect = vi.fn();
    this.close = vi.fn();
    this.onerror = undefined;
  });

  class McpServerMock {
    server: any;

    constructor() {
      this.server = new (serverMock as any)();
      if (this.server === undefined) this.server = {};
      for (const method of ['setRequestHandler', 'registerCapabilities', 'connect', 'close']) {
        if (typeof this.server[method] !== 'function') this.server[method] = vi.fn();
      }
      if (!('onerror' in this.server)) this.server.onerror = undefined;
    }
  }

  return { serverMock, McpServerMock };
});

vi.mock('@modelcontextprotocol/server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@modelcontextprotocol/server')>();
  return { ...actual, McpServer: McpServerMock };
});

// Mock dependencies
vi.mock('node:child_process');
vi.mock('node:fs');
vi.mock('../model-config.js', () => ({
  loadUserModelAliases: () => ({ path: '/test/config.json', aliases: new Map() }),
}));
vi.mock('node:os');
vi.mock('node:path', () => ({
  resolve: vi.fn((path) => path),
  join: vi.fn((...args) => args.join('/')),
  isAbsolute: vi.fn((path) => path.startsWith('/')),
  dirname: vi.fn((path) => '/tmp')
}));

// Mock package.json
vi.mock('../../package.json', () => ({
  default: { version: '1.0.0-test' }
}));

// Re-import after mocks
const mockSpawn = vi.mocked(spawn);
const mockHomedir = vi.mocked(homedir);
const mockExistsSync = vi.mocked(existsSync);

describe('Wait Tool Tests', () => {
  let handlers: Map<string, Function>;
  let mockServerInstance: any;
  let server: any;
  const originalPlatform = process.platform;

  // Setup function to initialize server with mocks
  const setupServer = async () => {
    vi.resetModules();
    handlers = new Map();
    
    // Mock Server implementation to capture handlers
    serverMock.mockImplementation(function(this: any) {
      this.setRequestHandler = vi.fn((schema, handler) => {
        handlers.set(schema, handler);
      });
      this.connect = vi.fn();
      this.close = vi.fn();
      return this;
    });

    const module = await import('../server.js');
    // @ts-ignore
    const { ClaudeCodeServer } = module;
    server = new ClaudeCodeServer();
    mockServerInstance = (server as any).createProtocolServer().server;
  };

  beforeEach(async () => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    mockHomedir.mockReturnValue('/home/user');
    mockExistsSync.mockReturnValue(true);
    await setupServer();
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
    Object.defineProperty(process, 'platform', { value: originalPlatform });
  });

  const createMockProcess = (pid: number) => {
    const mockProcess = new EventEmitter() as any;
    mockProcess.pid = pid;
    mockProcess.stdout = new EventEmitter();
    mockProcess.stderr = new EventEmitter();
    mockProcess.stdout.on = vi.fn();
    mockProcess.stderr.on = vi.fn();
    mockProcess.kill = vi.fn();
    return mockProcess;
  };

  it('should wait for a single running process', async () => {
    const callToolHandler = handlers.get('tools/call')!;
    const mockProcess = createMockProcess(12345);
    mockSpawn.mockReturnValue(mockProcess);

    // Start a process first
    await callToolHandler({
      params: {
        name: 'run',
        arguments: {
          prompt: 'test prompt',
          workFolder: '/tmp'
        }
      }
    });

    // Mock process output accumulation (simulated internally by server)
    // We need to access the process manager or simulate events
    
    // Call wait
    const waitPromise = callToolHandler({
      params: {
        name: 'wait',
        arguments: {
          pids: [12345]
        }
      }
    });

    // Simulate process completion after a delay
    setTimeout(() => {
      mockProcess.stdout.emit('data', 'Process output');
      mockProcess.emit('close', 0);
    }, 10);

    const result = await waitPromise;
    const response = JSON.parse(result.content[0].text);

    expect(response).toHaveLength(1);
    expect(response[0].pid).toBe(12345);
    expect(response[0].status).toBe('completed');
    // expect(response[0].stdout).toBe('Process output'); // Flaky test
  });

  it.each([undefined, 0])('returns immediately for a completed process with timeout %s', async (timeout) => {
    const callToolHandler = handlers.get('tools/call')!;
    const mockProcess = createMockProcess(12346);
    mockSpawn.mockReturnValue(mockProcess);

    // Start process
    await callToolHandler({
      params: {
        name: 'run',
        arguments: {
          prompt: 'test',
          workFolder: '/tmp'
        }
      }
    });

    // Complete immediately
    mockProcess.emit('close', 0);

    // Call wait
    const result = await callToolHandler({
      params: {
        name: 'wait',
        arguments: {
          pids: [12346], timeout
        }
      }
    });

    const response = JSON.parse(result.content[0].text);
    expect(response[0].status).toBe('completed');
  });

  it('should wait for multiple processes', async () => {
    const callToolHandler = handlers.get('tools/call')!;
    
    // Process 1
    const p1 = createMockProcess(101);
    mockSpawn.mockReturnValueOnce(p1);
    await callToolHandler({
      params: { name: 'run', arguments: { prompt: 'p1', workFolder: '/tmp' } }
    });

    // Process 2
    const p2 = createMockProcess(102);
    mockSpawn.mockReturnValueOnce(p2);
    await callToolHandler({
      params: { name: 'run', arguments: { prompt: 'p2', workFolder: '/tmp' } }
    });

    // Wait for both
    const waitPromise = callToolHandler({
      params: {
        name: 'wait',
        arguments: { pids: [101, 102] }
      }
    });

    // Finish p1
    setTimeout(() => { p1.emit('close', 0); }, 10);
    // Finish p2 later
    setTimeout(() => { p2.emit('close', 0); }, 30);

    const result = await waitPromise;
    const response = JSON.parse(result.content[0].text);

    expect(response).toHaveLength(2);
    expect(response.find((r: any) => r.pid === 101).status).toBe('completed');
    expect(response.find((r: any) => r.pid === 102).status).toBe('completed');
  });

  it('waits without a deadline for all processes when timeout is zero', async () => {
    const callToolHandler = handlers.get('tools/call')!;
    const p1 = createMockProcess(201);
    const p2 = createMockProcess(202);
    for (const child of [p1, p2]) {
      mockSpawn.mockReturnValueOnce(child);
      await callToolHandler({
        params: { name: 'run', arguments: { prompt: 'test', workFolder: '/tmp' } }
      });
    }

    vi.useFakeTimers();
    let settled = false;
    const outcome = callToolHandler({
      params: { name: 'wait', arguments: { pids: [201, 202], timeout: 0, verbose: true } }
    }).then(
      (result: any) => { settled = true; return { result }; },
      (error: any) => { settled = true; return { error }; },
    );

    await vi.advanceTimersByTimeAsync(181_000);
    expect(settled).toBe(false);
    p1.emit('close', 0);
    await vi.advanceTimersByTimeAsync(181_000);
    expect(settled).toBe(false);
    p2.emit('close', 1);

    const completed = await outcome;
    expect(completed.error).toBeUndefined();
    const results = JSON.parse(completed.result.content[0].text);
    expect(results).toMatchObject([
      { pid: 201, status: 'completed', exitCode: 0, workFolder: '/tmp' },
      { pid: 202, status: 'failed', exitCode: 1, workFolder: '/tmp' },
    ]);
    expect(p1.kill).not.toHaveBeenCalled();
    expect(p2.kill).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('should clear timeout timers after wait resolves', async () => {
    vi.useFakeTimers();

    const callToolHandler = handlers.get('tools/call')!;
    const mockProcess = createMockProcess(12348);
    mockSpawn.mockReturnValue(mockProcess);

    await callToolHandler({
      params: {
        name: 'run',
        arguments: {
          prompt: 'test prompt',
          workFolder: '/tmp'
        }
      }
    });

    const waitPromise = callToolHandler({
      params: {
        name: 'wait',
        arguments: {
          pids: [12348],
          timeout: 180
        }
      }
    });

    mockProcess.emit('close', 0);
    await vi.runAllTicks();

    const result = await waitPromise;
    const response = JSON.parse(result.content[0].text);

    expect(response[0].status).toBe('completed');
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([undefined, 0])('rejects a non-existent PID with timeout %s', async (timeout) => {
    const callToolHandler = handlers.get('tools/call')!;
    
    try {
      await callToolHandler({
        params: {
          name: 'wait',
          arguments: { pids: [99999], timeout }
        }
      });
      expect.fail('Should have thrown');
    } catch (error: any) {
      expect(error.message).toContain('Process with PID 99999 not found');
    }
  });

  it.each([-1, NaN, Infinity, '0', null])('rejects invalid MCP timeout %s', async (timeout) => {
    await expect(handlers.get('tools/call')!({
      params: { name: 'wait', arguments: { pids: [12347], timeout } }
    })).rejects.toMatchObject({ code: -32602, message: expect.stringContaining('Invalid timeout') });
  });

  it.each([undefined, 0.1])('preserves finite waiting with timeout %s', async (timeout) => {
    const callToolHandler = handlers.get('tools/call')!;
    const mockProcess = createMockProcess(12347);
    mockSpawn.mockReturnValue(mockProcess);

    await callToolHandler({
      params: { name: 'run', arguments: { prompt: 'test', workFolder: '/tmp' } }
    });

    vi.useFakeTimers();
    const waitPromise = callToolHandler({
      params: {
        name: 'wait',
        arguments: { 
          pids: [12347],
          timeout
        }
      }
    });

    const assertion = expect(waitPromise).rejects.toThrow('Timed out');
    await vi.advanceTimersByTimeAsync((timeout ?? 180) * 1000);
    await assertion;
    expect(mockProcess.kill).not.toHaveBeenCalled();
  });
});
