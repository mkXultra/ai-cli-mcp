import { EventsExtension } from '@modelcontextprotocol/server/ext/events';
import * as z from 'zod/v4';

/**
 * Name of the MCP Events type published for terminal MCP run jobs.
 *
 * Modern (2026-07-28) stdio clients discover it through the standard
 * `io.modelcontextprotocol/events` extension and subscribe once with empty
 * arguments; one subscription then covers every job on that connection.
 */
export const JOB_FINISHED_EVENT = 'job.finished';

/** Terminal status carried by a `job.finished` event. */
export type JobFinishedStatus = 'completed' | 'failed';

/** Small payload published for a terminal MCP run job. */
export interface JobFinishedPayload {
  pid: number;
  agent: string;
  status: JobFinishedStatus;
}

/**
 * One terminal job as handed to a publisher: the payload plus the stable id
 * the emitting job was assigned when it started. The id travels in the event
 * envelope, never in `data`.
 */
export interface TerminalJobNotification extends JobFinishedPayload {
  eventId: string;
}

export interface JobEventPublisherOptions {
  /** Receives delivery and serialisation errors that no request can report. */
  onError?: (error: Error) => void;
}

/**
 * Publishes `job.finished` on the Events extension of one server (connection).
 *
 * One extension instance belongs to one server, so an event emitted here only
 * reaches subscriptions made on that server; another connection in the same
 * process cannot observe this server's jobs. The extension is intentionally
 * free of webhook delivery: ACM serves stdio only.
 */
export interface JobEventPublisher {
  /** Pass to the server's `extensions` option. */
  readonly extension: EventsExtension;
  /**
   * Publishes one terminal job exactly as emitted by the process service.
   * Never throws and never rejects: delivery failures are reported through
   * `onError` and must not influence the job's result.
   */
  publish(job: TerminalJobNotification): void;
}

/**
 * Creates the Events extension serving `job.finished` for a single server,
 * plus the publisher that emits terminal jobs on it.
 */
export function createJobEventPublisher(options: JobEventPublisherOptions = {}): JobEventPublisher {
  const reportError = (error: unknown): void => {
    try {
      if (options.onError) options.onError(error instanceof Error ? error : new Error(String(error)));
      else console.error('[Events]', error);
    } catch {
      // Reporting a delivery failure must never affect a job result.
    }
  };

  const extension = new EventsExtension({ onerror: reportError });
  const jobFinished = extension.registerEvent(JOB_FINISHED_EVENT, {
    emitOnly: true,
    description: 'An MCP run job reached a terminal state (completed or failed).',
    inputSchema: z.strictObject({}),
    payloadSchema: z.object({
      pid: z.number().int(),
      agent: z.string(),
      status: z.enum(['completed', 'failed']),
    }),
  });

  return {
    extension,
    publish(job) {
      // `data` carries the documented small payload only; the stable per-job
      // id stays in the event envelope.
      const data: JobFinishedPayload = {
        pid: job.pid,
        agent: job.agent,
        status: job.status,
      };
      try {
        void jobFinished.emit({ eventId: job.eventId, data }).catch(reportError);
      } catch (error) {
        reportError(error);
      }
    },
  };
}
