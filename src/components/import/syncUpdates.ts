import type { SyncJob } from '../../../server/app/dataSync/jobs.ts';

type Update = Pick<
  SyncJob,
  'runId' | 'institutionId' | 'connectionId' | 'status' | 'startedAt' | 'completedAt'
>;

export function isPendingSyncUpdate(job: Update): boolean {
  return (
    job.status === 'queued' ||
    job.status === 'running' ||
    job.status === 'importing' ||
    job.status === 'awaiting-confirmation'
  );
}

export function groupSyncUpdates<T extends Update>(
  jobs: readonly T[],
  dismissed: ReadonlySet<string>,
  now: number,
) {
  const pending = jobs.filter(isPendingSyncUpdate);
  const recent: T[] = [];
  const seen = new Set<string>();
  // Jobs are returned newest first. A new run supersedes the old status, not its saved review.
  for (const job of jobs) {
    const connection = JSON.stringify([job.institutionId, job.connectionId]);
    if (seen.has(connection)) continue;
    seen.add(connection);
    if (
      !isPendingSyncUpdate(job) &&
      !dismissed.has(job.runId) &&
      now - Date.parse(job.completedAt ?? job.startedAt) < 86_400_000
    ) {
      recent.push(job);
    }
  }
  return { pending, recent, failed: recent.filter((job) => job.status === 'failed').length };
}

export function syncUpdateMessage(job: Pick<SyncJob, 'institutionId' | 'message'>): {
  summary: string;
  details?: string;
} {
  const marker = ' (statement-request-not-observed';
  const at = job.message.indexOf(marker);
  if (job.institutionId === 'wells-fargo' && at !== -1) {
    return {
      summary: 'Could not download a statement. No data changed.',
      details: job.message.slice(at + 2),
    };
  }
  return { summary: job.message };
}
