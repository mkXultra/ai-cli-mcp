import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createConnectionLifecycle, type ConnectionLifecycle } from '../app/connection-lifecycle.js';

const MODERN_PROTOCOL_VERSION = '2026-07-28';
const MODERN_META = {
  'io.modelcontextprotocol/protocolVersion': MODERN_PROTOCOL_VERSION,
  'io.modelcontextprotocol/clientInfo': { name: 'connection-lifecycle-test', version: '1.0.0' },
  'io.modelcontextprotocol/clientCapabilities': {},
};

interface FakeWire {
  readonly input: PassThrough;
  readonly output: PassThrough;
  readonly messages: any[];
  write(message: unknown): void;
  nextResponse(id: number, timeoutMs?: number): Promise<any>;
}

function createFakeWire(): FakeWire {
  const input = new PassThrough();
  const output = new PassThrough();
  const messages: any[] = [];
  let buffer = '';
  output.setEncoding('utf8');
  output.on('data', (chunk: string) => {
    buffer += chunk;
    let index: number;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line !== '') messages.push(JSON.parse(line));
    }
  });
  return {
    input,
    output,
    messages,
    write(message) {
      input.write(`${JSON.stringify(message)}\n`);
    },
    async nextResponse(id, timeoutMs = 3000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const response = messages.find((message) => message.id === id);
        if (response) return response;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error(`Timed out waiting for response ${id}: ${JSON.stringify(messages)}`);
    },
  };
}

async function waitFor(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(check()).toBe(true);
}

function bareFactory(): McpServer {
  return new McpServer({ name: 'connection-lifecycle-test', version: '1.0.0' });
}

describe('connection lifecycle', () => {
  it('shuts down owned jobs when the SDK transport fails internally (no stream end, close or stdout error)', async () => {
    const wire = createFakeWire();
    const shutdown = vi.fn(async () => {});
    const lifecycle = createConnectionLifecycle({
      shutdown,
      stdin: wire.input,
      stdout: wire.output,
      // A tiny bound makes the SDK's internal close reachable without a 10 MiB payload.
      maxBufferSize: 64,
    });
    const handle = serveStdio(bareFactory, { transport: lifecycle.transport });

    // The fault is inbound-only: the transport's own read buffer overflows, so
    // `StdioServerTransport._ondata` reports the error and closes itself. The
    // input stream is never ended or destroyed and stdout never errors, which
    // is exactly the close edge a watched stream/signal listener misses.
    wire.input.write('x'.repeat(256));

    await waitFor(() => shutdown.mock.calls.length > 0);
    expect(shutdown).toHaveBeenCalledTimes(1);
    expect(wire.input.readableEnded).toBe(false);
    expect(wire.input.destroyed).toBe(false);

    // Every later close edge converges on the same memoized shutdown.
    lifecycle.handlePhysicalClose();
    await lifecycle.transport.close();
    await handle.close();
    await lifecycle.shutdown();
    expect(shutdown).toHaveBeenCalledTimes(1);
  });

  it('shuts down once on normal stdin EOF', async () => {
    const wire = createFakeWire();
    const shutdown = vi.fn(async () => {});
    const lifecycle = createConnectionLifecycle({ shutdown, stdin: wire.input, stdout: wire.output });
    const handle = serveStdio(bareFactory, { transport: lifecycle.transport });

    wire.input.end();
    await waitFor(() => shutdown.mock.calls.length > 0);
    expect(shutdown).toHaveBeenCalledTimes(1);

    await handle.close();
    await lifecycle.shutdown();
    expect(shutdown).toHaveBeenCalledTimes(1);
  });

  it('does not shut down when the disposable discovery probe is discarded', async () => {
    const wire = createFakeWire();
    const shutdown = vi.fn(async () => {});
    const lifecycle = createConnectionLifecycle({ shutdown, stdin: wire.input, stdout: wire.output });
    const factory = vi.fn(() => bareFactory());
    const handle = serveStdio(factory, { transport: lifecycle.transport });

    wire.write({
      jsonrpc: '2.0',
      id: 1,
      method: 'server/discover',
      params: { _meta: MODERN_META },
    });
    const discover = await wire.nextResponse(1);
    expect(discover.result.supportedVersions).toContain(MODERN_PROTOCOL_VERSION);

    // The legacy opening causes the modern probe product to be discarded and a
    // second product to be pinned. Product disposal closes the instance
    // channel, never the wire, so the connection and its jobs stay alive.
    wire.write({
      jsonrpc: '2.0',
      id: 2,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'probe-discard-test', version: '1.0.0' },
      },
    });
    const initialize = await wire.nextResponse(2);
    expect(initialize.result.protocolVersion).toBe('2025-06-18');
    expect(factory).toHaveBeenCalledTimes(2);
    expect(shutdown).not.toHaveBeenCalled();

    // The same physical connection is still serving after the probe discard.
    wire.write({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
    expect(shutdown).not.toHaveBeenCalled();

    wire.input.end();
    await waitFor(() => shutdown.mock.calls.length > 0);
    expect(shutdown).toHaveBeenCalledTimes(1);
    await handle.close();
    expect(shutdown).toHaveBeenCalledTimes(1);
  });

  it('does not recurse when the owner shutdown closes the transport itself', async () => {
    let lifecycle!: ConnectionLifecycle;
    let runs = 0;
    const order: string[] = [];
    lifecycle = createConnectionLifecycle({
      shutdown: async () => {
        runs += 1;
        order.push('shutdown:start');
        // The connection owner tears the wire down as part of its teardown.
        await lifecycle.transport.close();
        lifecycle.handlePhysicalClose();
        order.push('shutdown:end');
      },
    });

    await lifecycle.transport.close();
    await lifecycle.shutdown();
    await lifecycle.shutdown();

    expect(runs).toBe(1);
    expect(order).toEqual(['shutdown:start', 'shutdown:end']);
  });

  it('shares one in-flight shutdown between a close edge and an explicit caller', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let runs = 0;
    const lifecycle = createConnectionLifecycle({
      shutdown: async () => {
        runs += 1;
        await gate;
      },
    });

    lifecycle.handlePhysicalClose();
    const explicit = lifecycle.shutdown();
    lifecycle.handlePhysicalClose();
    release();
    await explicit;

    expect(runs).toBe(1);
  });

  it('reports a shutdown failure from the close path instead of throwing', async () => {
    const wire = createFakeWire();
    const onError = vi.fn();
    const lifecycle = createConnectionLifecycle({
      shutdown: async () => { throw new Error('shutdown boom'); },
      onError,
      stdin: wire.input,
      stdout: wire.output,
      maxBufferSize: 64,
    });
    serveStdio(bareFactory, { transport: lifecycle.transport });

    wire.input.write('x'.repeat(256));
    await waitFor(() => onError.mock.calls.length > 0);
    expect((onError.mock.calls[0][0] as Error).message).toBe('shutdown boom');
  });
});
