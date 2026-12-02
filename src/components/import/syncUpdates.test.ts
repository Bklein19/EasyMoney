import { expect, test } from 'bun:test';
import { groupSyncUpdates, syncUpdateMessage } from './syncUpdates.ts';

const now = Date.parse('2026-12-01T20:00:00Z');
const startedAt = '2026-12-01T18:00:00Z';
const standalone = { institutionId: 'wells-fargo' as const, startedAt, completedAt: null };

test('keeps every pending review and collapses older outcomes by connection', () => {
  const jobs = [
    { ...standalone, runId: 'new-wells', status: 'complete' },
    {
      ...standalone,
      runId: 'ria-a',
      institutionId: 'vanguard',
      connectionId: 'a',
      status: 'failed',
    },
    {
      ...standalone,
      runId: 'ria-b',
      institutionId: 'vanguard',
      connectionId: 'b',
      status: 'awaiting-confirmation',
    },
    { ...standalone, runId: 'old-wells', status: 'failed' },
    { ...standalone, runId: 'review-wells', status: 'awaiting-confirmation' },
    {
      ...standalone,
      runId: 'ria-b-old',
      institutionId: 'vanguard',
      connectionId: 'b',
      status: 'failed',
    },
  ] as const;
  const { pending, recent, failed } = groupSyncUpdates(jobs, new Set(), now);
  expect(pending.map((job) => job.runId)).toEqual(['ria-b', 'review-wells']);
  expect(recent.map((job) => job.runId)).toEqual(['new-wells', 'ria-a']);
  expect(failed).toBe(1);
});

test('keeps recently completed runs even if they started long ago; honors dismissals', () => {
  const oldStart = '2026-11-27T13:00:00Z';
  const jobs = [
    {
      ...standalone,
      runId: 'recent',
      startedAt: oldStart,
      completedAt: startedAt,
      status: 'failed',
    },
    {
      ...standalone,
      runId: 'aged',
      connectionId: 'another',
      startedAt: oldStart,
      status: 'cancelled',
    },
  ] as const;
  expect(groupSyncUpdates(jobs, new Set(), now).recent.map((job) => job.runId)).toEqual(['recent']);
  expect(groupSyncUpdates(jobs, new Set(['recent']), now).recent).toEqual([]);
});

test('keeps Wells Fargo counters out of the visible summary', () => {
  expect(
    syncUpdateMessage({
      institutionId: 'wells-fargo',
      message: 'Could not open a statement. (statement-request-not-observed pdf-responses=0)',
    }),
  ).toEqual({
    summary: 'Could not download a statement. No data changed.',
    details: 'statement-request-not-observed pdf-responses=0)',
  });
});

test('explains how to recover when a Wells Fargo dialog intercepts the statement click', () => {
  const update = syncUpdateMessage({
    institutionId: 'wells-fargo',
    message:
      'Could not download. (statement-request-not-observed click-blocker=intercepted dialogs=1)',
  });
  expect(update.summary).toContain('check the Wells Fargo browser window');
  expect(update.details).toContain('click-blocker=intercepted');
});
