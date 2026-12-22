import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import type { Readable, Writable } from 'node:stream';

/** Runs the owner's connection teardown. It may be requested more than once. */
export type ConnectionShutdownRunner = () => Promise<void>;

export interface ConnectionLifecycleOptions {
  /** Stops connection-owned resources (jobs, pinned product, wire). */
  shutdown: ConnectionShutdownRunner;
  /** Reports a shutdown failure that no request can surface. */
  onError?: (error: unknown) => void;
  /** Inbound stream; defaults to the process's stdin. */
  stdin?: Readable;
  /** Outbound stream; defaults to the process's stdout. */
  stdout?: Writable;
  /** Read-buffer bound forwarded to the transport (tests use a small one). */
  maxBufferSize?: number;
}

export interface ConnectionLifecycle {
  /**
   * The one transport the stdio entry must own for this connection. Its
   * physical close is the connection's teardown edge.
   */
  readonly transport: StdioServerTransport;
  /**
   * Notifies the lifecycle that the physical wire closed.
   *
   * The SDK transport closes itself on stdin EOF/close, on a stdout failure
   * **and** on internal inbound failures (for example a read-buffer overflow
   * or an unreadable chunk) without necessarily ending or erroring the stream
   * the entry could watch. Wrapping `close()` therefore observes every
   * physical close. Idempotent: only the first notification starts the
   * owner's shutdown.
   */
  handlePhysicalClose(): void;
  /**
   * Runs the owner's shutdown exactly once. Concurrent and late callers
   * receive the same promise, including a caller reached from inside the
   * shutdown itself (which must not recurse).
   */
  shutdown(): Promise<void>;
}

/**
 * A stdio transport that reports its own physical close to the connection
 * lifecycle. `serveStdio` assigns its own `onclose`, so the close is observed
 * by overriding the method every path funnels through instead.
 */
class CloseAwareStdioTransport extends StdioServerTransport {
  constructor(
    private readonly notifyClose: () => void,
    stdin?: Readable,
    stdout?: Writable,
    options?: { maxBufferSize?: number },
  ) {
    super(stdin, stdout, options);
  }

  override async close(): Promise<void> {
    try {
      await super.close();
    } finally {
      // `super.close()` is a no-op once closed; the notification stays
      // harmless because the lifecycle memoizes the shutdown.
      this.notifyClose();
    }
  }
}

/**
 * Binds one memoized job shutdown to the actual physical close of the stdio
 * transport.
 *
 * Protocol-product disposal is deliberately not part of this edge: the
 * disposable `server/discover` probe is closed through its instance channel,
 * not through the wire transport, so discarding it neither closes the
 * connection nor stops its jobs.
 */
export function createConnectionLifecycle(options: ConnectionLifecycleOptions): ConnectionLifecycle {
  const reportError = (error: unknown): void => {
    try {
      options.onError?.(error);
    } catch {
      // Reporting teardown failures must never break teardown.
    }
  };

  let started = false;
  let shutdownPromise: Promise<void> | undefined;

  const shutdown = (): Promise<void> => {
    if (!shutdownPromise) {
      // Mark first: `options.shutdown` may synchronously reach back here
      // through `transport.close()` (the transport is owned by the shutdown),
      // and that re-entry must observe the same in-flight shutdown.
      started = true;
      shutdownPromise = Promise.resolve().then(() => options.shutdown());
    }
    return shutdownPromise;
  };

  const handlePhysicalClose = (): void => {
    if (started) return;
    void shutdown().catch(reportError);
  };

  const transport = new CloseAwareStdioTransport(
    handlePhysicalClose,
    options.stdin,
    options.stdout,
    options.maxBufferSize === undefined ? undefined : { maxBufferSize: options.maxBufferSize },
  );

  return { transport, handlePhysicalClose, shutdown };
}
