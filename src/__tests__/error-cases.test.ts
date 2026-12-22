import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { EventEmitter } from 'node:events';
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
  isAbsolute: vi.fn((path) => path.startsWith('/'))
}));

const mockExistsSync = vi.mocked(existsSync);
const mockSpawn = vi.mocked(spawn);
const mockHomedir = vi.mocked(homedir);

describe('Error Handling Tests', () => {
  let consoleErrorSpy: any;
  let originalEnv: any;
  let errorHandler: any = null;
  const originalPlatform = process.platform;

  function setupServerMock() {
    errorHandler = null;
    serverMock.mockImplementation(function(this: any) {
      this.setRequestHandler = vi.fn();
      this.connect = vi.fn();
      this.close = vi.fn();
      Object.defineProperty(this, 'onerror', {
        get() { return errorHandler; },
        set(handler) { errorHandler = handler; },
        enumerable: true,
        configurable: true
      });
      return this;
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    originalEnv = { ...process.env };
    process.env = { ...originalEnv };
    Object.defineProperty(process, 'platform', { value: 'linux' });
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
    process.env = originalEnv;
    Object.defineProperty(process, 'platform', { value: originalPlatform });
  });

  describe('CallToolRequest Error Cases', () => {
    it('should throw error for unknown tool name', async () => {
      mockHomedir.mockReturnValue('/home/user');
      mockExistsSync.mockReturnValue(true);
      
      // Set up Server mock before importing the module
      setupServerMock();
      
      const module = await import('../server.js');
      // @ts-ignore
      const { ClaudeCodeServer } = module;
      
      const server = new ClaudeCodeServer();
      const mockServerInstance = (server as any).createProtocolServer().server;
      
      const callToolCall = mockServerInstance.setRequestHandler.mock.calls.find(
        (call: any[]) => call[0] === 'tools/call'
      );
      
      const handler = callToolCall[1];
      
      await expect(
        handler({
          params: {
            name: 'unknown_tool',
            arguments: {}
          }
        })
      ).rejects.toThrow('Tool unknown_tool not found');
    });

    it('should handle timeout errors', async () => {
      mockHomedir.mockReturnValue('/home/user');
      mockExistsSync.mockReturnValue(true);
      setupServerMock();
      
      const module = await import('../server.js');
      // @ts-ignore
      const { ClaudeCodeServer } = module;
      
      const server = new ClaudeCodeServer();
      const mockServerInstance = (server as any).createProtocolServer().server;
      
      // Find the callTool handler
      let callToolHandler: any;
      for (const call of mockServerInstance.setRequestHandler.mock.calls) {
        if (call[0] === 'tools/call') {
          callToolHandler = call[1];
          break;
        }
      }
      
      // Mock spawn to return process without PID
      mockSpawn.mockImplementation(() => {
        const mockProcess = new EventEmitter() as any;
        mockProcess.stdout = new EventEmitter();
        mockProcess.stderr = new EventEmitter();
        
        mockProcess.stdout.on = vi.fn();
        mockProcess.stderr.on = vi.fn();
        mockProcess.pid = undefined; // No PID to simulate process start failure
        
        return mockProcess;
      });
      
      // Call handler
      await expect(callToolHandler({
        params: {
          name: 'run',
          arguments: {
            prompt: 'test',
            workFolder: '/tmp'
          }
        }
      })).rejects.toThrow('Failed to start claude CLI process');
    });

    it('should handle invalid argument types', async () => {
      mockHomedir.mockReturnValue('/home/user');
      mockExistsSync.mockReturnValue(true);
      setupServerMock();
      const module = await import('../server.js');
      // @ts-ignore
      const { ClaudeCodeServer } = module;
      
      const server = new ClaudeCodeServer();
      const mockServerInstance = (server as any).createProtocolServer().server;
      
      const callToolCall = mockServerInstance.setRequestHandler.mock.calls.find(
        (call: any[]) => call[0] === 'tools/call'
      );
      
      const handler = callToolCall[1];
      
      await expect(
        handler({
          params: {
            name: 'run',
            arguments: 'invalid-should-be-object'
          }
        })
      ).rejects.toThrow();
    });

    it('should include CLI error details in error message', async () => {
      mockHomedir.mockReturnValue('/home/user');
      mockExistsSync.mockReturnValue(true);
      setupServerMock();
      
      const module = await import('../server.js');
      // @ts-ignore
      const { ClaudeCodeServer } = module;
      
      const server = new ClaudeCodeServer();
      const mockServerInstance = (server as any).createProtocolServer().server;
      
      const callToolCall = mockServerInstance.setRequestHandler.mock.calls.find(
        (call: any[]) => call[0] === 'tools/call'
      );
      
      const handler = callToolCall[1];
      
      // Create a simple mock process
      mockSpawn.mockImplementation(() => {
        const mockProcess = Object.create(EventEmitter.prototype);
        EventEmitter.call(mockProcess);
        mockProcess.stdout = Object.create(EventEmitter.prototype);
        EventEmitter.call(mockProcess.stdout);
        mockProcess.stderr = Object.create(EventEmitter.prototype);
        EventEmitter.call(mockProcess.stderr);
        
        mockProcess.stdout.on = vi.fn((event, callback) => {
          if (event === 'data') {
            // Send some stdout data
            process.nextTick(() => callback('stdout content'));
          }
        });
        
        mockProcess.stderr.on = vi.fn((event, callback) => {
          if (event === 'data') {
            // Send some stderr data
            process.nextTick(() => callback('stderr content'));
          }
        });
        
        // Emit error/close event after data is sent
        setTimeout(() => {
          mockProcess.emit('close', 1);
        }, 1);
        
        return mockProcess;
      });
      
      await expect(
        handler({
          params: {
            name: 'run',
            arguments: {
              prompt: 'test',
              workFolder: '/tmp'
            }
          }
        })
      ).rejects.toThrow();
    });
  });

  describe('Process Spawn Error Cases', () => {
    it('should handle spawn ENOENT error', async () => {
      const module = await import('../server.js');
      // @ts-ignore
      const { spawnAsync } = module;
      
      const mockProcess = new EventEmitter() as any;
      mockProcess.stdout = new EventEmitter();
      mockProcess.stderr = new EventEmitter();
      mockProcess.stdout.on = vi.fn();
      mockProcess.stderr.on = vi.fn();
      
      mockSpawn.mockReturnValue(mockProcess);
      
      const promise = spawnAsync('nonexistent-command', []);
      
      // Simulate ENOENT error
      setTimeout(() => {
        const error: any = new Error('spawn ENOENT');
        error.code = 'ENOENT';
        error.path = 'nonexistent-command';
        error.syscall = 'spawn';
        mockProcess.emit('error', error);
      }, 10);
      
      await expect(promise).rejects.toThrow('Spawn error');
      await expect(promise).rejects.toThrow('nonexistent-command');
    });

    it('should handle generic spawn errors', async () => {
      const module = await import('../server.js');
      // @ts-ignore
      const { spawnAsync } = module;
      
      const mockProcess = new EventEmitter() as any;
      mockProcess.stdout = new EventEmitter();
      mockProcess.stderr = new EventEmitter();
      mockProcess.stdout.on = vi.fn();
      mockProcess.stderr.on = vi.fn();
      
      mockSpawn.mockReturnValue(mockProcess);
      
      const promise = spawnAsync('test', []);
      
      // Simulate generic error
      setTimeout(() => {
        mockProcess.emit('error', new Error('Generic spawn error'));
      }, 10);
      
      await expect(promise).rejects.toThrow('Generic spawn error');
    });

    it('should accumulate stderr output before error', async () => {
      const module = await import('../server.js');
      // @ts-ignore
      const { spawnAsync } = module;
      
      const mockProcess = new EventEmitter() as any;
      mockProcess.stdout = new EventEmitter();
      mockProcess.stderr = new EventEmitter();
      let stderrHandler: any;
      
      mockProcess.stdout.on = vi.fn();
      mockProcess.stderr.on = vi.fn((event, handler) => {
        if (event === 'data') stderrHandler = handler;
      });
      
      mockSpawn.mockReturnValue(mockProcess);
      
      const promise = spawnAsync('test', []);
      
      // Simulate stderr data then error
      setTimeout(() => {
        stderrHandler('error line 1\n');
        stderrHandler('error line 2\n');
        mockProcess.emit('error', new Error('Command failed'));
      }, 10);
      
      await expect(promise).rejects.toThrow('error line 1\nerror line 2');
    });
  });

  describe('Server Initialization Errors', () => {
    it('should handle CLI path not found gracefully', async () => {
      // Mock no CLI found anywhere
      mockHomedir.mockReturnValue('/home/user');
      mockExistsSync.mockReturnValue(false);
      const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      setupServerMock();
      
      const module = await import('../server.js');
      // @ts-ignore
      const { ClaudeCodeServer } = module;
      
      const server = new ClaudeCodeServer();
      
      expect(server).toBeDefined();
      expect(consoleWarnSpy).not.toHaveBeenCalled();
      
      consoleWarnSpy.mockRestore();
    });

    it('should report server connection errors without rejecting startup', async () => {
      mockHomedir.mockReturnValue('/home/user');
      mockExistsSync.mockReturnValue(true);
      setupServerMock();
      const module = await import('../server.js');
      // @ts-ignore
      const { ClaudeCodeServer } = module;

      const server = new ClaudeCodeServer();

      // serveStdio owns the stdio transport; out-of-band failures are reported
      // through its onerror callback rather than rejecting run().
      await expect(server.run()).resolves.toBeUndefined();
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        'AI CLI MCP server running on stdio'
      );
    });
  });
});
