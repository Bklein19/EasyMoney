import { beforeEach, expect, test } from 'bun:test';
import { Buffer } from 'node:buffer';
import { Database } from 'bun:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeSnapshot, withSnapshotFile } from '../databaseSnapshots';

import type { SyncInstitutionId, SyncRunReview } from './dataSync/types.ts';

process.env.EASYMONEY_DB_PATH = path.join(os.tmpdir(), `easymoney-app-api-${process.pid}.sqlite`);
process.env.EASYMONEY_SYNC_ROOT = path.join(os.tmpdir(), `easymoney-sync-runs-${process.pid}`);

const { appRouter } = await import('./router.ts');
const {
  getDb,
  initDatabase,
  insertRow,
  syncLedgerReadModelFromLegacyTables,
  databaseBackupStatus,
} = await import('../database.ts');
const { hashImportContent, retainImportOriginal } = await import('./imports.ts');
const { findCommittedImportArtifactFactDuplicate, importArtifactFactFingerprint } =
  await import('./importArtifactIdentity.ts');
const { buildLedgerFromSourceFacts, ledgerFingerprint, materializeLedger } =
  await import('./ledgerRebuild.ts');
const { buildSyncArtifactReview, stageSyncArtifact } = await import('./dataSync/review.ts');
const { stageSyncArtifactManifest } = await import('./dataSync/staging.ts');
const { SYNC_WORKER_PROTOCOL_VERSION } = await import('./dataSync/types.ts');
const { upsertTransactionAnnotation } = await import('./transactionAnnotations.ts');
const {
  groupTransactionsForAiCategorization,
  matchHistoricalCategories,
  shouldTreatInvestmentCategoryAsTransfer,
  shouldReviewInvestmentAccountTransferDecision,
  categorizeModelDecisions,
  financialCategoryConcern,
  previewMerchantRecommendations,
} = await import('./aiCategorization.ts');
const { processMerchantRecommendationBatch } = await import('./merchantReview.ts');
const caller = appRouter.createCaller({});

test('category saves and Undo stay atomic without creating full-database backups', async () => {
  const accountId = Number(
    insertRow('accounts', { name: 'Category performance card', type: 'credit_card' }),
  );
  const original = Number(insertRow('categories', { name: 'Original', type: 'expense' }));
  const target = Number(insertRow('categories', { name: 'Target', type: 'expense' }));
  for (const id of ['category-fast-a', 'category-fast-b']) {
    insertRow('ledgerTransactions', {
      ledgerTransactionId: id,
      accountId,
      date: '2026-10-01',
      description: 'Same merchant',
      merchant: 'Same merchant',
      amountCents: -2000,
      transactionKind: 'activity',
    });
    upsertTransactionAnnotation(id, {
      categoryId: id.endsWith('a') ? original : null,
      notes: `Preserve ${id}`,
    });
  }
  const db = getDb();
  const facts = db.prepare('SELECT * FROM ledgerTransactions ORDER BY ledgerTransactionId').all();
  const annotations = () =>
    db
      .prepare(
        'SELECT ledgerTransactionId,categoryId,notes FROM transactionAnnotations ORDER BY ledgerTransactionId',
      )
      .all();
  const before = annotations();
  const directory = databaseBackupStatus().backupDirectory;
  const backups = () => (fs.existsSync(directory) ? fs.readdirSync(directory).sort() : []);
  const checkpoints = backups();
  const group = (await caller.categories.merchantQueue()).groups[0]!;
  const saved = await caller.categories.saveMerchant({
    groupId: group.id,
    scope: 'all',
    categoryId: target,
    fingerprint: group.fingerprint,
  });
  expect(saved.count).toBe(2);
  expect(backups()).toEqual(checkpoints);
  expect(
    db
      .prepare('SELECT id FROM transactionCategoryUndoOperations WHERE id=?')
      .get(saved.undoOperation!.id),
  ).toBeDefined();
  await caller.transactions.restoreCategories({ undoOperationId: saved.undoOperation!.id });
  expect(annotations()).toEqual(before);
  const reviewed = (await caller.transactions.list()).transactions.map((row) => ({
    transactionId: row.ledgerTransactionId!,
    categoryId: target,
    expected: {
      categoryId: row.category?.id ?? null,
      accountId,
      date: row.date,
      amountCents: Math.round(row.amount * 100),
      description: row.description,
    },
  }));
  await expect(
    caller.transactions.applyReviewedCategories({
      label: 'Stale review',
      changes: [
        reviewed[0]!,
        { ...reviewed[1]!, expected: { ...reviewed[1]!.expected, amountCents: -1 } },
      ],
    }),
  ).rejects.toThrow('changed');
  expect(annotations()).toEqual(before);
  const applied = await caller.transactions.applyReviewedCategories({
    label: 'Fast review',
    changes: reviewed,
  });
  expect(applied.count).toBe(2);
  expect(backups()).toEqual(checkpoints);
  await caller.transactions.restoreCategories({ undoOperationId: applied.undoOperation!.id });
  expect(annotations()).toEqual(before);
  expect(db.prepare('SELECT * FROM ledgerTransactions ORDER BY ledgerTransactionId').all()).toEqual(
    facts,
  );
  expect(backups()).toEqual(checkpoints);
  // Removing implicit per-click snapshots must not disable explicit recovery checkpoints.
  await caller.backups.create();
  expect(backups().length).toBe(checkpoints.length + 1);
});

test('review-only recommendations accept explicit brokerage cash transfers without weakening unattended decisions', () => {
  const categories = [
    {
      id: 1,
      name: 'Transfer',
      type: 'transfer',
      parentId: null,
      categoryGroup: null,
      description: null,
      color: null,
      icon: null,
    },
    {
      id: 2,
      name: 'Investment',
      type: 'investment',
      parentId: null,
      categoryGroup: null,
      description: null,
      color: null,
      icon: null,
    },
  ];
  for (const description of [
    'Funds Received: Funds received via Electronic Bank Transfer',
    'Transfer (incoming): Incoming Transfer From Another Account',
    'Electronic Funds Transfer Paid (Cash)',
  ]) {
    const groups = groupTransactionsForAiCategorization([
      {
        id: 1,
        ledgerTransactionId: 'review-transfer',
        accountName: 'Vanguard',
        accountInstitution: 'Vanguard',
        accountType: 'investment',
        date: '2026-07-16',
        amountCents: 10000000,
        description,
        merchant: description,
        originalDescription: null,
        originalCategory: null,
        transactionKind: 'activity',
      },
    ]);
    const decisions = [
      {
        groupId: groups[0]!.id,
        kind: 'transfer' as const,
        categoryName: '',
        reason: 'Explicit electronic cash transfer',
      },
    ];
    expect(categorizeModelDecisions({ groups, categories, decisions }).suggestions).toHaveLength(0);
    expect(
      categorizeModelDecisions({ groups, categories, decisions, reviewOnly: true }).suggestions[0]
        ?.categoryId,
    ).toBe(1);
  }
  const trade = groupTransactionsForAiCategorization([
    {
      id: 1,
      ledgerTransactionId: 'review-trade',
      accountName: 'Vanguard',
      accountInstitution: 'Vanguard',
      accountType: 'investment',
      date: '2026-07-16',
      amountCents: -100000,
      description: 'You bought VTI',
      merchant: 'Vanguard',
      originalDescription: null,
      originalCategory: null,
      transactionKind: 'investment',
    },
  ]);
  for (const kind of ['category', 'transfer'] as const)
    expect(
      categorizeModelDecisions({
        groups: trade,
        categories,
        reviewOnly: true,
        decisions: [
          {
            groupId: trade[0]!.id,
            kind,
            categoryName: kind === 'category' ? 'Transfer' : '',
            reason: 'Unsupported guess',
          },
        ],
      }).suggestions,
    ).toHaveLength(0);
});

test('review-only suggestions can use named payment context and explicit user tax guidance but not invent gifts', () => {
  const categories = [
    {
      id: 1,
      name: 'Housing',
      type: 'expense',
      parentId: null,
      categoryGroup: null,
      description: 'Includes moving expenses.',
      color: null,
      icon: null,
    },
    {
      id: 2,
      name: 'Gifts Received',
      type: 'income',
      parentId: null,
      categoryGroup: null,
      description: null,
      color: null,
      icon: null,
    },
  ];
  const groups = groupTransactionsForAiCategorization([
    {
      id: 1,
      ledgerTransactionId: 'moving',
      accountName: 'Checking',
      accountInstitution: 'Bank',
      accountType: 'checking',
      date: '2026-08-03',
      amountCents: -186500,
      description: 'Zelle payment to 4S MOVING INC',
      merchant: 'Zelle payment to 4S MOVING INC',
      originalDescription: null,
      originalCategory: null,
      transactionKind: 'activity',
    },
  ]);
  const decisions = [
    {
      groupId: groups[0]!.id,
      kind: 'category' as const,
      categoryName: 'Housing',
      reason: 'Moving company payment',
    },
  ];
  expect(categorizeModelDecisions({ groups, categories, decisions }).suggestions).toHaveLength(0);
  expect(
    categorizeModelDecisions({ groups, categories, decisions, reviewOnly: true }).suggestions[0]
      ?.categoryId,
  ).toBe(1);
  expect(
    categorizeModelDecisions({
      groups,
      categories,
      reviewOnly: true,
      decisions: [{ ...decisions[0]!, categoryName: 'Gifts Received' }],
    }).suggestions,
  ).toHaveLength(0);
  const tax = {
    merchant: 'Fidelity',
    description: 'Tax journaled: RSU US FEDERAL',
    originalDescription: null,
    amountCents: -163265,
  };
  const category = {
    name: 'Income',
    type: 'income',
    description: 'Includes any transactions with the IRS or state tax boards',
  };
  expect(financialCategoryConcern(tax, category)).toContain('withholding');
  expect(financialCategoryConcern(tax, category, { reviewOnly: true })).toBeNull();
  expect(
    financialCategoryConcern(tax, { ...category, description: null }, { reviewOnly: true }),
  ).toContain('outgoing');
  expect(
    financialCategoryConcern(
      {
        ...tax,
        merchant: 'Vanguard Marketi PAYMENTS',
        description: 'Vanguard Marketi PAYMENTS 260716',
      },
      { type: 'transfer', name: 'Transfer' },
      { reviewOnly: true },
    ),
  ).toBeNull();
});

test('merchant AI advice reaches the queue, caches across reads, and never edits annotations', async () => {
  const savedKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'synthetic-provider-injected';
  try {
    const { categoryId, ids } = automaticFixture(60);
    const group = (await caller.categories.merchantQueue()).groups[0]!;
    const before = getDb().prepare('SELECT * FROM transactionAnnotations').all();
    const facts = getDb().prepare('SELECT * FROM ledgerTransactions ORDER BY id').all();
    expect(group.recommendation.status).toBe('idle');
    expect((await caller.categories.recommendMerchants({ groupIds: [group.id] })).queued).toBe(1);
    expect((await caller.categories.recommendMerchants({ groupIds: [group.id] })).queued).toBe(0);
    let calls = 0;
    await processMerchantRecommendationBatch(async (requests) => {
      calls++;
      expect(requests[0]!.transactions).toHaveLength(60);
      return [{ groupId: group.id, categoryId, reason: 'Ice cream is dining.' }];
    });
    const updated = (await caller.categories.merchantQueue()).groups[0]!;
    expect(updated.suggestion).toEqual({
      categoryId,
      reason: 'Ice cream is dining.',
      source: 'ai',
    });
    expect(updated.recommendation.status).toBe('ready');
    expect(updated.reviewCount).toBe(ids.length);
    expect(JSON.stringify(updated)).not.toContain('sampleTransactions');
    expect((await caller.categories.recommendMerchants({ groupIds: [group.id] })).queued).toBe(0);
    expect(await processMerchantRecommendationBatch()).toBe(false);
    expect(calls).toBe(1);
    expect(getDb().prepare('SELECT * FROM transactionAnnotations').all()).toEqual(before);
    expect(getDb().prepare('SELECT * FROM ledgerTransactions ORDER BY id').all()).toEqual(facts);
    // A read after a taxonomy edit must not offer the old category.
    getDb()
      .prepare("UPDATE categories SET description='User-specific guidance' WHERE id=?")
      .run(categoryId);
    expect((await caller.categories.merchantQueue()).groups[0]!.suggestion).toBeNull();
    expect((await caller.categories.recommendMerchants({ groupIds: [group.id] })).queued).toBe(1);
  } finally {
    if (savedKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = savedKey;
  }
});

test('merchant advice covers categorized conflicts, preserves personal-context guards and discards in-flight stale results', async () => {
  const savedKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'synthetic-provider-injected';
  try {
    const { categoryId, ids } = automaticFixture();
    const education = Number(
      insertRow('categories', { name: 'Education conflict', type: 'expense' }),
    );
    upsertTransactionAnnotation(ids[0]!, { categoryId, notes: 'Private note' });
    upsertTransactionAnnotation(ids[1]!, { categoryId: education });
    let group = (await caller.categories.merchantQueue()).groups[0]!;
    expect(group.currentCount).toBe(0);
    await caller.categories.recommendMerchants({ groupIds: [group.id] });
    await processMerchantRecommendationBatch(async (requests) => {
      const advice = await previewMerchantRecommendations(requests, async (input) => {
        expect(input.groups[0]!.transactions).toHaveLength(2);
        expect(JSON.stringify(input.groups)).not.toContain('Private note');
        return {
          decisions: [
            {
              groupId: group.id,
              kind: 'category',
              categoryName: 'Food & Dining',
              reason: 'Dining merchant',
            },
          ],
        };
      });
      return advice;
    });
    expect((await caller.categories.merchantQueue()).groups[0]!.suggestion?.categoryId).toBe(
      categoryId,
    );
    // Metadata and original source descriptions are also recommendation evidence.
    getDb()
      .prepare(
        "UPDATE ledgerTransactions SET originalDescription='New source detail' WHERE ledgerTransactionId=?",
      )
      .run(ids[0]!);
    group = (await caller.categories.merchantQueue()).groups[0]!;
    expect(group.suggestion).toBeNull();
    await caller.categories.recommendMerchants({ groupIds: [group.id] });
    await processMerchantRecommendationBatch(async () => {
      upsertTransactionAnnotation(ids[0]!, {
        categoryId: education,
        notes: 'User changed while waiting',
      });
      return [{ groupId: group.id, categoryId, reason: 'Outdated guess' }];
    });
    expect(
      getDb().prepare('SELECT * FROM merchantRecommendations WHERE groupId=?').get(group.id),
    ).toBeNull();
    expect(
      getDb()
        .prepare('SELECT categoryId FROM transactionAnnotations WHERE ledgerTransactionId=?')
        .get(ids[0]!),
    ).toEqual({ categoryId: education });
    // Personal payment purpose cannot be inferred from a model guess.
    getDb()
      .prepare(
        "UPDATE ledgerTransactions SET merchant='Venmo',description='Venmo',originalDescription=NULL WHERE ledgerTransactionId=?",
      )
      .run(ids[0]!);
    const rows = (await caller.transactions.list()).transactions.filter(
      (row) => row.ledgerTransactionId === ids[0],
    );
    const advice = await previewMerchantRecommendations(
      [{ id: 'personal', name: 'Venmo', transactions: rows }],
      async () => ({
        decisions: [
          { groupId: 'personal', kind: 'category', categoryName: 'Food & Dining', reason: 'Guess' },
        ],
      }),
    );
    expect(advice[0]!.categoryId).toBeNull();
    expect(advice[0]!.reason).toContain('personal context');
  } finally {
    if (savedKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = savedKey;
  }
});

test('merchant recommendation failures persist until explicit retry and missing keys do not queue work', async () => {
  const savedKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'synthetic-provider-injected';
  try {
    automaticFixture();
    const group = (await caller.categories.merchantQueue()).groups[0]!;
    await caller.categories.recommendMerchants({ groupIds: [group.id] });
    await processMerchantRecommendationBatch(async () => {
      throw new Error('Sensitive provider response');
    });
    const failed = (await caller.categories.merchantQueue()).groups[0]!;
    expect(failed.recommendation.status).toBe('failed');
    expect(failed.recommendation.reason).not.toContain('Sensitive');
    expect((await caller.categories.recommendMerchants({ groupIds: [group.id] })).queued).toBe(0);
    expect(
      (await caller.categories.recommendMerchants({ groupIds: [group.id], retry: true })).queued,
    ).toBe(1);
    await processMerchantRecommendationBatch(async () => [
      { groupId: group.id, categoryId: null, reason: 'Needs your context' },
    ]);
    expect((await caller.categories.merchantQueue()).groups[0]!.recommendation.status).toBe(
      'review',
    );
    delete process.env.OPENAI_API_KEY;
    expect(
      (await caller.categories.recommendMerchants({ groupIds: [group.id], retry: true })).queued,
    ).toBe(0);
  } finally {
    if (savedKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = savedKey;
  }
});

test('merchant saves separate current unknowns from differing history and preserve exact occurrences and Undo', async () => {
  const accountId = Number(insertRow('accounts', { name: 'Merchant card', type: 'credit_card' }));
  const software = Number(insertRow('categories', { name: 'Software review', type: 'expense' }));
  const education = Number(insertRow('categories', { name: 'Education review', type: 'expense' }));
  for (let i = 0; i < 14; i++) {
    const id = `merchant-${i}`;
    insertRow('ledgerTransactions', {
      ledgerTransactionId: id,
      accountId,
      date: '2026-10-01',
      merchant: 'Exact merchant',
      description: 'Identical purchase',
      amountCents: -2000,
      transactionKind: 'activity',
    });
    if (i < 13)
      upsertTransactionAnnotation(id, {
        categoryId: i < 10 ? software : education,
        notes: `Keep ${i}`,
      });
  }
  const before = getDb().prepare('SELECT * FROM ledgerTransactions ORDER BY id').all();
  const group = (await caller.categories.merchantQueue()).groups[0]!;
  expect(group.currentCount).toBe(1);
  expect(group.historyTargets.find((target) => target.categoryId === software)?.count).toBe(3);
  const current = await caller.categories.merchantScope({ groupId: group.id, scope: 'current' });
  expect(current.transactions.map((row) => row.ledgerTransactionId)).toEqual(['merchant-13']);
  const saved = await caller.categories.saveMerchant({
    groupId: group.id,
    scope: 'current',
    categoryId: software,
    fingerprint: current.fingerprint,
  });
  expect(saved.count).toBe(1);
  const updated = (await caller.categories.merchantQueue()).groups[0]!;
  expect(updated.currentCount).toBe(0);
  expect(updated.historyTargets.find((target) => target.categoryId === software)?.count).toBe(3);
  const history = await caller.categories.merchantScope({
    groupId: group.id,
    scope: 'history',
    categoryId: software,
  });
  expect(history.count).toBe(3);
  expect(history.matchingHistoryCount).toBe(11);
  const moved = await caller.categories.saveMerchant({
    groupId: group.id,
    scope: 'history',
    categoryId: software,
    fingerprint: history.fingerprint,
  });
  expect(moved.count).toBe(3);
  expect((await caller.categories.merchantQueue()).totalCount).toBe(0);
  await caller.transactions.restoreCategories({ undoOperationId: moved.undoOperation!.id });
  expect(
    (
      await caller.categories.merchantScope({
        groupId: group.id,
        scope: 'history',
        categoryId: software,
      })
    ).count,
  ).toBe(3);
  expect(
    (await caller.transactions.list()).transactions.find(
      (row) => row.ledgerTransactionId === 'merchant-13',
    )?.category?.id,
  ).toBe(software);
  expect(
    (await caller.transactions.list()).transactions.find(
      (row) => row.ledgerTransactionId === 'merchant-10',
    )?.notes,
  ).toBe('Keep 10');
  expect(getDb().prepare('SELECT * FROM ledgerTransactions ORDER BY id').all()).toEqual(before);
  await expect(
    caller.categories.saveMerchant({
      groupId: group.id,
      scope: 'current',
      categoryId: software,
      fingerprint: current.fingerprint,
    }),
  ).rejects.toThrow();
});

test('merchant these/all scopes handle categorized conflicts, include acknowledged history only on all, and reject stale all plans', async () => {
  const accountId = Number(insertRow('accounts', { name: 'Scope account', type: 'credit_card' }));
  const otherAccount = Number(
    insertRow('accounts', { name: 'Other scope account', type: 'credit_card' }),
  );
  const first = Number(insertRow('categories', { name: 'Scope first', type: 'expense' }));
  const second = Number(insertRow('categories', { name: 'Scope second', type: 'expense' }));
  const target = Number(insertRow('categories', { name: 'Scope target', type: 'expense' }));
  const add = (id: string, categoryId: number | null, account = accountId) => {
    insertRow('ledgerTransactions', {
      ledgerTransactionId: id,
      accountId: account,
      date: '2026-10-01',
      merchant: 'Scope merchant',
      description: 'Same purchase',
      amountCents: -2000,
      transactionKind: 'activity',
    });
    if (categoryId) upsertTransactionAnnotation(id, { categoryId, notes: `Note ${id}` });
  };
  add('scope-first', first);
  add('scope-second', second);
  add('scope-other', first, otherAccount);
  const conflict = (await caller.categories.merchantQueue()).groups.find(
    (g) => g.accountName === 'Scope account',
  )!;
  const saved = await caller.categories.saveMerchant({
    groupId: conflict.id,
    scope: 'current',
    categoryId: target,
    fingerprint: conflict.primaryFingerprint,
  });
  expect(saved.count).toBe(2);
  await caller.transactions.restoreCategories({ undoOperationId: saved.undoOperation!.id });
  const restored = (await caller.categories.merchantQueue()).groups.find(
    (g) => g.id === conflict.id,
  )!;
  await caller.categories.keepMerchant({
    groupId: restored.id,
    scope: 'current',
    fingerprint: restored.primaryFingerprint,
  });
  add('scope-new', null);
  const pending = (await caller.categories.merchantQueue()).groups.find(
    (g) => g.id === conflict.id,
  )!;
  expect(pending.reviewCount).toBe(1);
  expect(pending.transactionCount).toBe(3);
  const current = await caller.categories.saveMerchant({
    groupId: pending.id,
    scope: 'current',
    categoryId: target,
    fingerprint: pending.primaryFingerprint,
  });
  expect(current.count).toBe(1);
  await caller.transactions.restoreCategories({ undoOperationId: current.undoOperation!.id });
  // A new same-merchant occurrence invalidates a previously displayed all count.
  add('scope-newer', null);
  await expect(
    caller.categories.saveMerchant({
      groupId: pending.id,
      scope: 'all',
      categoryId: target,
      fingerprint: pending.fingerprint,
    }),
  ).rejects.toThrow('This review changed');
  expect(
    (await caller.transactions.list()).transactions.find(
      (r) => r.ledgerTransactionId === 'scope-first',
    )?.category?.id,
  ).toBe(first);
  const fresh = (await caller.categories.merchantQueue()).groups.find((g) => g.id === conflict.id)!;
  const all = await caller.categories.saveMerchant({
    groupId: fresh.id,
    scope: 'all',
    categoryId: target,
    fingerprint: fresh.fingerprint,
  });
  expect(all.count).toBe(4);
  const rows = (await caller.transactions.list()).transactions;
  expect(
    rows.filter((r) => r.account?.id === accountId).every((r) => r.category?.id === target),
  ).toBe(true);
  expect(rows.find((r) => r.ledgerTransactionId === 'scope-other')?.category?.id).toBe(first);
  expect(rows.find((r) => r.ledgerTransactionId === 'scope-first')?.notes).toBe('Note scope-first');
  await caller.transactions.restoreCategories({ undoOperationId: all.undoOperation!.id });
  const undone = (await caller.transactions.list()).transactions;
  expect(undone.find((r) => r.ledgerTransactionId === 'scope-first')?.category?.id).toBe(first);
  expect(undone.find((r) => r.ledgerTransactionId === 'scope-second')?.category?.id).toBe(second);
  expect(undone.find((r) => r.ledgerTransactionId === 'scope-new')?.category).toBeNull();
  expect(getDb().prepare('SELECT COUNT(*) AS n FROM ledgerTransactions').get()).toEqual({ n: 5 });
});

test('intentional category differences remain acknowledged when new matching activity arrives but changed evidence reopens them', async () => {
  const accountId = Number(
    insertRow('accounts', { name: 'Intentional brokerage', type: 'investment' }),
  );
  const income = Number(insertRow('categories', { name: 'Income intentional', type: 'income' }));
  const investment = Number(
    insertRow('categories', { name: 'Investment intentional', type: 'investment' }),
  );
  const expense = Number(insertRow('categories', { name: 'Unexpected expense', type: 'expense' }));
  const put = (id: string, categoryId?: number) => {
    insertRow('ledgerTransactions', {
      ledgerTransactionId: id,
      accountId,
      date: '2026-10-02',
      merchant: 'RSU review',
      description: 'RSU vest',
      amountCents: 10000,
      transactionKind: 'activity',
    });
    if (categoryId) upsertTransactionAnnotation(id, { categoryId, notes: 'Unchanged note' });
  };
  put('intentional-a', income);
  put('intentional-b', investment);
  const original = getDb()
    .prepare('SELECT * FROM transactionAnnotations ORDER BY ledgerTransactionId')
    .all();
  const group = (await caller.categories.merchantQueue()).groups[0]!;
  await caller.categories.keepMerchant({
    groupId: group.id,
    scope: 'current',
    fingerprint: group.primaryFingerprint,
  });
  expect(
    getDb().prepare('SELECT * FROM transactionAnnotations ORDER BY ledgerTransactionId').all(),
  ).toEqual(original);
  expect((await caller.categories.merchantQueue()).totalCount).toBe(0);
  put('intentional-c', income);
  expect((await caller.categories.merchantQueue()).totalCount).toBe(0);
  put('intentional-new');
  const pending = (await caller.categories.merchantQueue()).groups[0]!;
  expect(pending.currentCount).toBe(1);
  expect(pending.historyTargets.find((target) => target.categoryId === income)?.count).toBe(0);
  await expect(
    caller.categories.keepMerchant({
      groupId: group.id,
      scope: 'current',
      fingerprint: pending.primaryFingerprint,
    }),
  ).rejects.toThrow();
  await caller.categories.saveMerchant({
    groupId: group.id,
    scope: 'current',
    categoryId: income,
    fingerprint: pending.primaryFingerprint,
  });
  expect((await caller.categories.merchantQueue()).totalCount).toBe(0);
  upsertTransactionAnnotation('intentional-a', { categoryId: expense });
  expect((await caller.categories.merchantQueue()).totalCount).toBe(1);
});

test('keeping earlier category differences acknowledges their comparison category without changing history or future transactions', async () => {
  const accountId = Number(insertRow('accounts', { name: 'History card', type: 'credit_card' }));
  const software = Number(insertRow('categories', { name: 'Software history', type: 'expense' }));
  const education = Number(insertRow('categories', { name: 'Education history', type: 'expense' }));
  for (let i = 0; i < 4; i++) {
    const id = `history-keep-${i}`;
    insertRow('ledgerTransactions', {
      ledgerTransactionId: id,
      accountId,
      date: '2026-10-01',
      merchant: 'History merchant',
      amountCents: -1000,
      transactionKind: 'activity',
    });
    if (i < 3) upsertTransactionAnnotation(id, { categoryId: i === 0 ? education : software });
  }
  const group = (await caller.categories.merchantQueue()).groups[0]!;
  const history = await caller.categories.merchantScope({
    groupId: group.id,
    scope: 'history',
    categoryId: software,
  });
  await caller.categories.keepMerchant({
    groupId: group.id,
    scope: 'history',
    categoryId: software,
    fingerprint: history.fingerprint,
  });
  const current = (await caller.categories.merchantQueue()).groups[0]!;
  expect(current.currentCount).toBe(1);
  expect(current.historyTargets.find((target) => target.categoryId === software)?.count).toBe(0);
  await caller.categories.saveMerchant({
    groupId: group.id,
    scope: 'current',
    categoryId: software,
    fingerprint: current.primaryFingerprint,
  });
  expect((await caller.categories.merchantQueue()).totalCount).toBe(0);
  const kept = (await caller.categories.merchantQueue({ status: 'kept' })).groups[0]!;
  await caller.categories.reopenMerchant({ groupId: group.id, fingerprint: kept.fingerprint });
  expect((await caller.categories.merchantQueue()).totalCount).toBe(1);
  expect(
    (await caller.transactions.list()).transactions.find(
      (row) => row.ledgerTransactionId === 'history-keep-0',
    )?.category?.id,
  ).toBe(education);
});

test('merchant Save covers the complete displayed count beyond a sample page and rejects stale source evidence atomically', async () => {
  const accountId = Number(
    insertRow('accounts', { name: 'Many occurrences', type: 'credit_card' }),
  );
  const categoryId = Number(
    insertRow('categories', { name: 'Dining occurrences', type: 'expense' }),
  );
  for (let i = 0; i < 60; i++)
    insertRow('ledgerTransactions', {
      ledgerTransactionId: `many-merchant-${i}`,
      accountId,
      date: '2026-10-01',
      merchant: 'Same cafe',
      description: 'Same purchase',
      amountCents: -500,
      transactionKind: 'activity',
    });
  const group = (await caller.categories.merchantQueue()).groups[0]!;
  const scope = await caller.categories.merchantScope({ groupId: group.id, scope: 'current' });
  expect(scope.count).toBe(60);
  expect(scope.transactions).toHaveLength(50);
  expect(scope.hasMore).toBe(true);
  getDb()
    .prepare('UPDATE ledgerTransactions SET amountCents=-501 WHERE ledgerTransactionId=?')
    .run('many-merchant-0');
  await expect(
    caller.categories.saveMerchant({
      groupId: group.id,
      scope: 'current',
      categoryId,
      fingerprint: scope.fingerprint,
    }),
  ).rejects.toThrow('review changed');
  expect(getDb().prepare('SELECT * FROM transactionAnnotations').all()).toHaveLength(0);
  const fresh = await caller.categories.merchantScope({ groupId: group.id, scope: 'current' });
  const saved = await caller.categories.saveMerchant({
    groupId: group.id,
    scope: 'current',
    categoryId,
    fingerprint: fresh.fingerprint,
  });
  expect(saved.count).toBe(60);
  expect((await caller.transactions.list()).transactions).toHaveLength(60);
});

test('category workspace queues all flagged groups with compact pages and preserves exact keep-as-is decisions', async () => {
  const accountId = Number(insertRow('accounts', { name: 'Review brokerage', type: 'investment' }));
  const incomeId = Number(insertRow('categories', { name: 'Review income', type: 'income' }));
  const investmentId = Number(
    insertRow('categories', { name: 'Review investment', type: 'investment' }),
  );
  for (let i = 0; i < 60; i++)
    insertRow('ledgerTransactions', {
      ledgerTransactionId: `queue-${i}`,
      accountId,
      date: '2026-10-01',
      merchant: `Unknown merchant ${i}`,
      amountCents: -1000,
      transactionKind: 'activity',
    });
  for (const id of ['vest-a', 'vest-b'])
    insertRow('ledgerTransactions', {
      ledgerTransactionId: id,
      accountId,
      date: '2026-10-02',
      description: 'RSU vest',
      merchant: 'HubSpot RSU',
      amountCents: 514560,
      transactionKind: 'activity',
    });
  upsertTransactionAnnotation('vest-a', { categoryId: incomeId, notes: 'User choice' });
  upsertTransactionAnnotation('vest-b', { categoryId: investmentId, notes: 'Keep note' });
  const page = await caller.categories.reviewQueue();
  expect(page.totalCount).toBe(61);
  expect(page.groups).toHaveLength(50);
  expect(page.groups.every((group) => !('transactions' in group))).toBe(true);
  expect((await caller.categories.reviewQueue({ offset: 50 })).groups).toHaveLength(11);
  const conflict = (await caller.categories.reviewQueue({ filter: 'conflicts' })).groups[0]!;
  expect(conflict.name).toBe('HubSpot RSU');
  const detail = await caller.categories.reviewDetail({ groupId: conflict.id });
  expect(detail?.transactions).toHaveLength(2);
  const annotations = getDb()
    .prepare('SELECT * FROM transactionAnnotations ORDER BY ledgerTransactionId')
    .all();
  const ledger = getDb().prepare('SELECT * FROM ledgerTransactions ORDER BY id').all();
  await caller.categories.decideReview({
    groupId: conflict.id,
    fingerprint: conflict.fingerprint,
    decision: 'keep',
  });
  expect((await caller.categories.reviewQueue({ filter: 'conflicts' })).totalCount).toBe(0);
  expect((await caller.categories.reviewQueue({ status: 'kept' })).groups[0]?.id).toBe(conflict.id);
  expect(
    getDb().prepare('SELECT * FROM transactionAnnotations ORDER BY ledgerTransactionId').all(),
  ).toEqual(annotations);
  expect(getDb().prepare('SELECT * FROM ledgerTransactions ORDER BY id').all()).toEqual(ledger);
  await caller.categories.decideReview({
    groupId: conflict.id,
    fingerprint: conflict.fingerprint,
    decision: 'reopen',
  });
  expect((await caller.categories.reviewQueue({ filter: 'conflicts' })).totalCount).toBe(1);
  await caller.categories.decideReview({
    groupId: conflict.id,
    fingerprint: conflict.fingerprint,
    decision: 'keep',
  });
  insertRow('ledgerTransactions', {
    ledgerTransactionId: 'vest-c',
    accountId,
    date: '2026-10-03',
    description: 'RSU vest',
    merchant: 'HubSpot RSU',
    amountCents: 514560,
    transactionKind: 'activity',
  });
  upsertTransactionAnnotation('vest-c', { categoryId: incomeId });
  expect((await caller.categories.reviewQueue({ filter: 'conflicts' })).totalCount).toBe(1);
  await expect(
    caller.categories.decideReview({
      groupId: conflict.id,
      fingerprint: conflict.fingerprint,
      decision: 'keep',
    }),
  ).rejects.toThrow('review changed');
  expect(await caller.categories.reviewDetail({ groupId: 'missing' })).toBeNull();
  expect((await caller.categories.reviewQueue({ search: 'no matching merchant' })).totalCount).toBe(
    0,
  );
});

test('category browse rolls up exact ledger occurrences across child categories and paginates without widening unknown selections', async () => {
  const accountId = Number(insertRow('accounts', { name: 'Browse card', type: 'credit_card' }));
  const parent = Number(insertRow('categories', { name: 'Food browse', type: 'expense' }));
  const child = Number(
    insertRow('categories', { name: 'Coffee browse', type: 'expense', parentId: parent }),
  );
  const explicitUnknown = Number(
    insertRow('categories', { name: 'Uncategorized', type: 'expense' }),
  );
  for (let i = 0; i < 53; i++) {
    const id = `browse-${i}`;
    insertRow('ledgerTransactions', {
      ledgerTransactionId: id,
      accountId,
      date: '2026-10-01',
      merchant: 'Cafe',
      description: 'Repeated real purchase',
      amountCents: -1001,
      transactionKind: 'activity',
    });
    upsertTransactionAnnotation(id, { categoryId: child, notes: i === 0 ? 'Find note' : '' });
  }
  for (const id of ['blank-category', 'explicit-unknown']) {
    insertRow('ledgerTransactions', {
      ledgerTransactionId: id,
      accountId,
      date: '2026-10-01',
      merchant: 'Unknown',
      amountCents: -2000,
      transactionKind: 'activity',
    });
  }
  upsertTransactionAnnotation('explicit-unknown', { categoryId: explicitUnknown });
  const browse = await caller.categories.browse();
  expect(browse.categories.find((category) => category.id === parent)).toMatchObject({
    transactionCount: 53,
    activityCents: 53053,
    merchantCount: 1,
  });
  expect(browse.categories.find((category) => category.id === child)).toMatchObject({
    transactionCount: 53,
    activityCents: 53053,
    depth: 1,
  });
  expect(browse.categories.find((category) => category.id === null)).toMatchObject({
    transactionCount: 2,
    activityCents: 4000,
  });
  const first = await caller.categories.browseTransactions({ categoryId: parent });
  const next = await caller.categories.browseTransactions({ categoryId: parent, offset: 50 });
  expect(first.transactions).toHaveLength(50);
  expect(next.transactions).toHaveLength(3);
  expect(
    new Set([...first.transactions, ...next.transactions].map((row) => row.ledgerTransactionId))
      .size,
  ).toBe(53);
  expect(
    (await caller.categories.browseTransactions({ categoryId: parent, search: 'Find note' }))
      .totalCount,
  ).toBe(1);
  expect((await caller.categories.browseTransactions({ categoryId: null })).totalCount).toBe(2);
  await expect(caller.categories.browseTransactions({ categoryId: 99999999 })).rejects.toThrow(
    'no longer exists',
  );
});

test('transaction context is bounded, occurrence-preserving, account-scoped and independent of review categories', async () => {
  const accountId = Number(
    insertRow('accounts', { name: 'Fidelity context', type: 'investment', status: 'archived' }),
  );
  const otherAccount = Number(
    insertRow('accounts', { name: 'Different Fidelity', type: 'investment' }),
  );
  const categoryId = Number(insertRow('categories', { name: 'Tax context', type: 'expense' }));
  const put = (ledgerTransactionId: string, changes: Record<string, unknown> = {}) =>
    insertRow('ledgerTransactions', {
      ledgerTransactionId,
      accountId,
      date: '2026-10-02',
      amountCents: 514560,
      description: 'RSU vest',
      merchant: 'HubSpot',
      transactionKind: 'activity',
      ...changes,
    });
  for (let index = 0; index < 120; index++) {
    put(
      `timeline-${String(index).padStart(3, '0')}`,
      index === 61
        ? {
            description: 'RSU tax withholding',
            merchant: 'Tax journal',
            transactionKind: 'internal_transfer',
            amountCents: -200000,
          }
        : {},
    );
  }
  upsertTransactionAnnotation('timeline-061', { categoryId, notes: 'Keep withholding note' });
  put('other-account-context', { accountId: otherAccount });
  put('earliest-context', { date: '2026-09-01' });
  put('latest-context', { date: '2026-11-01' });
  const beforeChanges = getDb().prepare('SELECT total_changes() n').get()?.n;
  const context = await caller.transactions.context({ ledgerTransactionId: 'timeline-060' });
  expect(context.anchor.account?.id).toBe(accountId);
  expect(context.anchor.ledgerTransactionId).toBe('timeline-060');
  expect(context.transactions.map((row) => row.ledgerTransactionId)).toEqual(
    Array.from({ length: 9 }, (_, index) => `timeline-${String(index + 56).padStart(3, '0')}`),
  );
  expect(context.hasEarlier).toBe(true);
  expect(context.hasLater).toBe(true);
  expect(
    context.transactions.find((row) => row.ledgerTransactionId === 'timeline-061'),
  ).toMatchObject({
    amount: -2000,
    description: 'RSU tax withholding',
    category: { id: categoryId },
    notes: 'Keep withholding note',
  });
  const expanded = await caller.transactions.context({
    ledgerTransactionId: 'timeline-060',
    beforeLimit: 50,
    afterLimit: 50,
  });
  expect(expanded.transactions).toHaveLength(101);
  expect(new Set(expanded.transactions.map((row) => row.ledgerTransactionId)).size).toBe(101);
  expect(expanded.transactions.every((row) => row.account?.id === accountId)).toBe(true);
  const first = await caller.transactions.context({ ledgerTransactionId: 'earliest-context' });
  expect(first.hasEarlier).toBe(false);
  expect(first.transactions[0]?.ledgerTransactionId).toBe('earliest-context');
  const last = await caller.transactions.context({ ledgerTransactionId: 'latest-context' });
  expect(last.hasLater).toBe(false);
  expect(last.transactions.at(-1)?.ledgerTransactionId).toBe('latest-context');
  await expect(
    caller.transactions.context({ ledgerTransactionId: 'missing-context' }),
  ).rejects.toThrow('no longer exists');
  await expect(
    caller.transactions.context({ ledgerTransactionId: 'timeline-060', beforeLimit: 51 }),
  ).rejects.toThrow();
  await expect(
    caller.transactions.context({ ledgerTransactionId: 'timeline-060', afterLimit: 0 }),
  ).rejects.toThrow();
  expect(getDb().prepare('SELECT total_changes() n').get()?.n).toBe(beforeChanges);
});

test('spending detail resolves exact backend scope, paginates occurrences, searches and never widens missing nodes', async () => {
  const accountId = Number(insertRow('accounts', { name: 'Scoped card', type: 'credit_card' }));
  const otherAccount = Number(insertRow('accounts', { name: 'Other card', type: 'credit_card' }));
  const parentId = Number(insertRow('categories', { name: 'Dining', type: 'expense' }));
  const childId = Number(insertRow('categories', { name: 'Coffee', type: 'expense', parentId }));
  const put = (id: string, changes: Record<string, unknown> = {}) =>
    insertRow('ledgerTransactions', {
      ledgerTransactionId: id,
      accountId,
      date: '2026-10-03',
      amountCents: -1000,
      description: 'Original coffee description',
      merchant: 'Cafe',
      transactionKind: 'activity',
      ...changes,
    });
  for (let index = 0; index < 53; index++) {
    const id = `explore-${String(index).padStart(2, '0')}`;
    put(id);
    upsertTransactionAnnotation(id, {
      categoryId: childId,
      notes: index === 52 ? 'Special note' : '',
    });
  }
  put('other-account', { accountId: otherAccount });
  put('other-date', { date: '2025-01-01' });
  put('other-category');
  put('income', { amountCents: 5000 });
  put('internal', { amountCents: -5000, transactionKind: 'internal_transfer' });
  const scope = { accountIds: [accountId], startDate: '2026-10-01', endDate: '2026-10-31' };
  const nodeId = `spending/category:${parentId}/category:${childId}/merchant:cafe`;
  const before = getDb().prepare('SELECT total_changes() n').get()?.n;
  const page = await caller.analytics.spendingTransactions({ scope, nodeId });
  expect(
    (await caller.analytics.spendingTransactions({ scope, nodeId: 'spending' })).totalCount,
  ).toBe(54);
  expect(
    (
      await caller.analytics.spendingTransactions({
        scope,
        nodeId: `spending/category:${parentId}`,
      })
    ).totalCount,
  ).toBe(53);
  expect(page.totalCount).toBe(53);
  expect(page.transactions).toHaveLength(50);
  expect(page.hasMore).toBe(true);
  expect(page.nextOffset).toBe(50);
  expect(page.totals.expenses).toBe(530);
  const next = await caller.analytics.spendingTransactions({ scope, nodeId, offset: 50 });
  expect(next.transactions).toHaveLength(3);
  expect(
    new Set([...page.transactions, ...next.transactions].map((row) => row.ledgerTransactionId))
      .size,
  ).toBe(53);
  expect(next.hasMore).toBe(false);
  const searched = await caller.analytics.spendingTransactions({
    scope,
    nodeId,
    search: 'Special note',
  });
  expect(searched.transactions.map((row) => row.ledgerTransactionId)).toEqual(['explore-52']);
  expect(searched.totals.expenses).toBe(10);
  expect(
    (await caller.analytics.spendingTransactions({ scope, nodeId: 'spending/removed' })).totalCount,
  ).toBe(0);
  expect(
    (
      await caller.analytics.spendingTransactions({
        scope: { ...scope, categoryFilterIds: [childId], categoryFilterMode: 'exclude' },
        nodeId,
      })
    ).transactions,
  ).toEqual([]);
  expect(
    (
      await caller.analytics.spendingTransactions({
        scope: { ...scope, accountIds: [] },
        nodeId: 'spending',
      })
    ).totalCount,
  ).toBe(0);
  expect(getDb().prepare('SELECT total_changes() n').get()?.n).toBe(before);
});

test('spending selection uses stable identities despite legacy display-ID collisions; edits preserve evidence and Undo', async () => {
  const accountId = Number(insertRow('accounts', { name: 'Checking', type: 'checking' }));
  const categoryId = Number(insertRow('categories', { name: 'Housing', type: 'expense' }));
  const legacyId = Number(
    insertRow('transactions', {
      accountId,
      date: '2024-01-03',
      amount: -1800,
      description: 'Old row',
    }),
  );
  insertRow('ledgerTransactions', {
    id: legacyId,
    ledgerTransactionId: 'unrelated-same-display-id',
    accountId,
    date: '2024-01-03',
    amountCents: -2000,
    description: 'Different merchant',
    merchant: 'Other',
  });
  insertRow('ledgerTransactions', {
    ledgerTransactionId: 'rent-check',
    legacyTransactionId: legacyId,
    accountId,
    date: '2024-01-03',
    amountCents: -180000,
    description: 'Check 254',
    merchant: 'Check 254',
  });
  upsertTransactionAnnotation('rent-check', { notes: 'Keep this note' });
  const scope = { accountIds: [accountId] };
  const nodeId = 'spending/category:uncategorized/merchant:check%20254';
  const rows = (await caller.analytics.spendingTransactions({ scope, nodeId })).transactions;
  expect(rows.map((row) => row.ledgerTransactionId)).toEqual(['rent-check']);
  const { reviewedTransaction } = await import('./transactionReview');
  const changes = rows.map((row) => ({ ...reviewedTransaction(row), categoryId }));
  const facts = getDb().prepare('SELECT * FROM ledgerTransactions ORDER BY id').all();
  const result = await caller.transactions.applyReviewedCategories({
    label: 'Explore spending categories',
    changes,
  });
  expect(result.count).toBe(1);
  expect(result.undoOperation?.count).toBe(1);
  expect(getDb().prepare('SELECT * FROM ledgerTransactions ORDER BY id').all()).toEqual(facts);
  expect(
    getDb()
      .prepare(
        'SELECT categoryId,notes,categoryOrigin FROM transactionAnnotations WHERE ledgerTransactionId=?',
      )
      .get('rent-check'),
  ).toEqual({ categoryId, notes: 'Keep this note', categoryOrigin: 'manual' });
  expect((await caller.analytics.spendingTransactions({ scope, nodeId })).transactions).toEqual([]);
  await expect(
    caller.transactions.applyReviewedCategories({ label: 'Stale explorer edit', changes }),
  ).rejects.toThrow('changed');
  await caller.transactions.restoreCategories({ undoOperationId: result.undoOperation!.id });
  expect(
    (await caller.analytics.spendingTransactions({ scope, nodeId })).transactions,
  ).toHaveLength(1);
  expect(
    getDb()
      .prepare('SELECT categoryId,notes FROM transactionAnnotations WHERE ledgerTransactionId=?')
      .get('rent-check'),
  ).toEqual({ categoryId: null, notes: 'Keep this note' });
});

const {
  queueUncategorizedTransactions,
  processAutomaticCategorizationBatch,
  automaticCategorizationStatus,
  retryAutomaticCategorization,
  resumeInterruptedCategorization,
} = await import('./automaticCategorization.ts');

function automaticFixture(count = 2) {
  const accountId = Number(insertRow('accounts', { name: 'Card', type: 'credit_card' }));
  const categoryId = Number(insertRow('categories', { name: 'Food & Dining', type: 'expense' }));
  const ids = Array.from({ length: count }, (_, index) => `automatic-${index}`);
  for (const id of ids)
    insertRow('ledgerTransactions', {
      ledgerTransactionId: id,
      accountId,
      date: '2026-09-21',
      amountCents: -1575,
      description: 'SQ *THE ICE CREAM BAR San FranciscoCA',
      merchant: 'THE ICE CREAM BAR',
      transactionKind: 'activity',
    });
  queueUncategorizedTransactions();
  return { accountId, categoryId, ids };
}

function fakeAutomaticPreview(
  categoryId: number,
  ids: string[],
): Parameters<typeof processAutomaticCategorizationBatch>[0] {
  return async () => ({
    configured: true,
    model: 'fixture',
    scanned: ids.length,
    groupCount: 1,
    reviewedGroupCount: 1,
    sort: 'count',
    suggestions: [
      {
        id: 'ice-cream',
        groupId: 'ice-cream',
        merchantName: 'THE ICE CREAM BAR',
        sourceMerchantKey: 'THE ICE CREAM BAR',
        canSplitMerchantGroup: false,
        recommendedSplitStrategy: null,
        decisionKind: 'category',
        aliases: [],
        accountNames: ['Card'],
        transactionIds: ids,
        transactionCount: ids.length,
        totalAmount: -15.75 * ids.length,
        categoryId,
        categoryName: 'Food & Dining',
        confidence: 'high',
        reason: 'An ice cream shop is dining.',
        transactions: [],
      },
    ],
    questions: [],
    ignoredDecisionCount: 0,
  });
}

test('post-import categorization queues only new identities, preserves identical purchases and supports one Undo', async () => {
  const { categoryId, ids } = automaticFixture();
  expect(automaticCategorizationStatus().pending).toBe(2);
  expect(queueUncategorizedTransactions()).toBe(0);
  const facts = getDb()
    .prepare('SELECT * FROM ledgerTransactions ORDER BY ledgerTransactionId')
    .all();
  await processAutomaticCategorizationBatch(fakeAutomaticPreview(categoryId, ids));
  expect(automaticCategorizationStatus()).toMatchObject({ pending: 0, applied: 2, failed: 0 });
  expect(
    getDb().prepare('SELECT * FROM ledgerTransactions ORDER BY ledgerTransactionId').all(),
  ).toEqual(facts);
  expect(getDb().prepare('SELECT categoryId FROM transactionAnnotations').all()).toEqual([
    { categoryId },
    { categoryId },
  ]);
  const detail = await caller.transactions.details({ ledgerTransactionId: ids[0]! });
  expect(detail.automaticCategory?.reason).toContain('ice cream');
  const undo = await caller.transactions.latestCategoryUndo();
  expect(undo?.count).toBe(2);
  await caller.transactions.restoreCategories({ undoOperationId: undo!.id });
  expect(getDb().prepare('SELECT categoryId FROM transactionAnnotations').all()).toEqual([
    { categoryId: null },
    { categoryId: null },
  ]);
  // Importing another overlapping file cannot reapply an undone guess.
  expect(queueUncategorizedTransactions()).toBe(0);
  expect(await processAutomaticCategorizationBatch(fakeAutomaticPreview(categoryId, ids))).toBe(
    false,
  );
});

test('a manual edit, even explicitly clearing a category, wins over in-flight categorization', async () => {
  const { categoryId, ids } = automaticFixture(3);
  const otherCategory = Number(insertRow('categories', { name: 'Shopping', type: 'expense' }));
  const fixture = fakeAutomaticPreview(categoryId, ids)!;
  await processAutomaticCategorizationBatch(async (options) => {
    upsertTransactionAnnotation(ids[0]!, { categoryId: otherCategory, notes: 'Keep my choice' });
    upsertTransactionAnnotation(ids[1]!, { categoryId: null, notes: 'Leave unknown' });
    getDb()
      .prepare('UPDATE ledgerTransactions SET amountCents = -2000 WHERE ledgerTransactionId = ?')
      .run(ids[2]!);
    return fixture(options);
  });
  expect(automaticCategorizationStatus()).toMatchObject({ skipped: 3, applied: 0, pending: 0 });
  expect(
    getDb()
      .prepare('SELECT categoryId, notes FROM transactionAnnotations ORDER BY ledgerTransactionId')
      .all(),
  ).toEqual([
    { categoryId: otherCategory, notes: 'Keep my choice' },
    { categoryId: null, notes: 'Leave unknown' },
  ]);
});

test('automatic categorization isolates failures from imports and retries failed work only', async () => {
  const { categoryId, ids } = automaticFixture();
  await processAutomaticCategorizationBatch(async () => {
    throw new Error('Private provider response');
  });
  expect(automaticCategorizationStatus()).toMatchObject({ failed: 2, pending: 0 });
  expect(getDb().prepare('SELECT * FROM transactionAnnotations').all()).toEqual([]);
  expect(
    JSON.stringify(getDb().prepare('SELECT * FROM automaticCategorizationTasks').all()),
  ).not.toContain('Private provider');
  retryAutomaticCategorization();
  await processAutomaticCategorizationBatch(fakeAutomaticPreview(categoryId, ids));
  expect(automaticCategorizationStatus()).toMatchObject({ applied: 2, failed: 0 });
});

test('post-import work rolls back with its import and skips disappeared or archived transactions', async () => {
  expect(() =>
    getDb().transaction(() => {
      automaticFixture();
      throw new Error('Import failed');
    })(),
  ).toThrow();
  expect(automaticCategorizationStatus().pending).toBe(0);
  const { categoryId, ids, accountId } = automaticFixture();
  getDb().prepare('DELETE FROM ledgerTransactions WHERE ledgerTransactionId = ?').run(ids[0]!);
  getDb().prepare("UPDATE accounts SET status = 'archived' WHERE id = ?").run(accountId);
  let called = false;
  await processAutomaticCategorizationBatch(async (options) => {
    called = true;
    return fakeAutomaticPreview(categoryId, ids)!(options);
  });
  expect(called).toBe(false);
  expect(automaticCategorizationStatus()).toMatchObject({ skipped: 2, applied: 0, pending: 0 });
});

test('changing category definitions during a model request requires retry rather than stale application', async () => {
  const { categoryId, ids } = automaticFixture();
  await processAutomaticCategorizationBatch(async (options) => {
    getDb()
      .prepare("UPDATE categories SET description = 'User changed the meaning' WHERE id = ?")
      .run(categoryId);
    return fakeAutomaticPreview(categoryId, ids)!(options);
  });
  expect(automaticCategorizationStatus()).toMatchObject({ failed: 2, applied: 0 });
});

test('automatic discovery covers the old backlog, explicit Uncategorized and note-only annotations', async () => {
  const { categoryId, accountId, ids } = automaticFixture(0);
  const unknown = Number(insertRow('categories', { name: 'Uncategorized', type: 'expense' }));
  for (const id of [
    'legacy-null',
    'legacy-explicit',
    'legacy-note',
    'manual-clear',
    'manual-unknown',
    'saved',
  ]) {
    insertRow('ledgerTransactions', {
      ledgerTransactionId: id,
      accountId,
      date: '2024-01-01',
      amountCents: -1575,
      description: 'THE ICE CREAM BAR',
      merchant: 'THE ICE CREAM BAR',
      transactionKind: 'activity',
    });
  }
  // Existing rows predate origin tracking; a note is not a category choice.
  getDb()
    .prepare(
      'INSERT INTO transactionAnnotations (ledgerTransactionId,categoryId,notes) VALUES (?,?,?)',
    )
    .run('legacy-explicit', unknown, 'Keep the bank note');
  upsertTransactionAnnotation('legacy-note', { notes: 'User note, no category choice' });
  upsertTransactionAnnotation('manual-clear', { categoryId: null });
  upsertTransactionAnnotation('manual-unknown', { categoryId: unknown });
  upsertTransactionAnnotation('saved', { categoryId });
  expect(ids).toEqual([]);
  expect(queueUncategorizedTransactions()).toBe(3);
  const targets = ['legacy-null', 'legacy-explicit', 'legacy-note'];
  await processAutomaticCategorizationBatch(fakeAutomaticPreview(categoryId, targets));
  expect(automaticCategorizationStatus()).toMatchObject({ applied: 3, pending: 0 });
  expect(
    getDb()
      .prepare(
        "SELECT notes,categoryOrigin FROM transactionAnnotations WHERE ledgerTransactionId='legacy-explicit'",
      )
      .get(),
  ).toEqual({ notes: 'Keep the bank note', categoryOrigin: 'automatic' });
  expect(
    getDb()
      .prepare(
        "SELECT categoryId FROM transactionAnnotations WHERE ledgerTransactionId='manual-clear'",
      )
      .get()?.categoryId,
  ).toBeNull();
  expect(
    getDb()
      .prepare(
        "SELECT categoryId FROM transactionAnnotations WHERE ledgerTransactionId='manual-unknown'",
      )
      .get()?.categoryId,
  ).toBe(unknown);
  expect(queueUncategorizedTransactions()).toBe(0);
});

test('ambiguous first-pass results are not sent to the model repeatedly on discovery', async () => {
  const { categoryId, ids } = automaticFixture(1);
  await processAutomaticCategorizationBatch(async (options) => ({
    ...(await fakeAutomaticPreview(categoryId, ids)!(options)),
    suggestions: [],
    questions: [],
  }));
  expect(automaticCategorizationStatus()).toMatchObject({ needsReview: 1, pending: 0 });
  for (let index = 0; index < 3; index++) expect(queueUncategorizedTransactions()).toBe(0);
  expect(await processAutomaticCategorizationBatch()).toBe(false);
});

test('stale facts get a fresh automatic pass while deliberate clearing remains protected', async () => {
  const { categoryId, ids } = automaticFixture(2);
  await processAutomaticCategorizationBatch(async (options) => {
    getDb()
      .prepare(
        "UPDATE ledgerTransactions SET description='Corrected source description' WHERE ledgerTransactionId=?",
      )
      .run(ids[0]!);
    upsertTransactionAnnotation(ids[1]!, { categoryId: null });
    return fakeAutomaticPreview(categoryId, ids)!(options);
  });
  expect(automaticCategorizationStatus()).toMatchObject({ skipped: 2 });
  expect(queueUncategorizedTransactions()).toBe(1);
  await processAutomaticCategorizationBatch(fakeAutomaticPreview(categoryId, [ids[0]!]));
  expect(automaticCategorizationStatus()).toMatchObject({ applied: 1, skipped: 1, pending: 0 });
  expect(queueUncategorizedTransactions()).toBe(0);
});

test('automatic categorization drains beyond one page without expanding the queued scope', async () => {
  const { categoryId, ids } = automaticFixture(129);
  const seen: string[][] = [];
  const fixture = fakeAutomaticPreview(categoryId, ids)!;
  const preview: NonNullable<Parameters<typeof processAutomaticCategorizationBatch>[0]> = async (
    options,
  ) => {
    seen.push([...(options?.transactionIds ?? [])]);
    return fixture(options);
  };
  await processAutomaticCategorizationBatch(preview);
  expect(automaticCategorizationStatus()).toMatchObject({ applied: 128, pending: 1 });
  await processAutomaticCategorizationBatch(preview);
  expect(automaticCategorizationStatus()).toMatchObject({ applied: 129, pending: 0 });
  expect(seen.map((batch) => batch.length)).toEqual([128, 1]);
  expect(await processAutomaticCategorizationBatch(preview)).toBe(false);
});

test('restart resumes only interrupted jobs and retains completed results', async () => {
  const { categoryId, ids } = automaticFixture();
  getDb()
    .prepare(
      "UPDATE automaticCategorizationTasks SET status = 'running' WHERE ledgerTransactionId = ?",
    )
    .run(ids[0]!);
  getDb()
    .prepare(
      "UPDATE automaticCategorizationTasks SET status = 'review' WHERE ledgerTransactionId = ?",
    )
    .run(ids[1]!);
  initDatabase();
  resumeInterruptedCategorization();
  expect(automaticCategorizationStatus()).toMatchObject({ pending: 1, needsReview: 1 });
  await processAutomaticCategorizationBatch(fakeAutomaticPreview(categoryId, [ids[0]!]));
  expect(automaticCategorizationStatus()).toMatchObject({ pending: 0, needsReview: 1, applied: 1 });
});

test('model decisions cannot manufacture gift or internal-transfer evidence or resolve conflicting guesses', () => {
  const { accountId } = automaticFixture(1);
  const row = {
    id: 1,
    ledgerTransactionId: 'test',
    accountId,
    accountName: 'Card',
    accountInstitution: 'Bank',
    accountType: 'credit_card',
    date: '2026-09-21',
    amountCents: -1575,
    description: 'ICE CREAM BAR',
    merchant: 'ICE CREAM BAR',
    originalDescription: null,
    originalCategory: null,
    transactionKind: 'activity',
  };
  const categories = [
    { id: 1, name: 'Gifts Received', type: 'income' },
    { id: 2, name: 'Internal Transfer', type: 'transfer' },
    { id: 3, name: 'Food & Dining', type: 'expense' },
  ] as Parameters<typeof categorizeModelDecisions>[0]['categories'];
  for (const text of ['ICE CREAM BAR', 'Zelle payment from Test']) {
    const groups = groupTransactionsForAiCategorization([
      { ...row, description: text, merchant: text },
    ]);
    for (const categoryName of ['Gifts Received', 'Internal Transfer']) {
      const result = categorizeModelDecisions({
        groups,
        categories,
        decisions: [
          { groupId: groups[0]!.id, kind: 'category', categoryName, reason: 'Model guessed' },
        ],
      });
      expect(result.suggestions).toHaveLength(0);
      expect(result.questions).toHaveLength(1);
    }
  }
  const groups = groupTransactionsForAiCategorization([row]);
  const decision = {
    groupId: groups[0]!.id,
    kind: 'category' as const,
    categoryName: 'Food & Dining',
    reason: 'Dining merchant',
  };
  expect(
    categorizeModelDecisions({ groups, categories, decisions: [decision] }).suggestions,
  ).toHaveLength(1);
  expect(
    categorizeModelDecisions({ groups, categories, decisions: [decision, decision] }).suggestions,
  ).toHaveLength(0);
});

test('automatic category safety checks reject tax guesses, negative income, and unsupported merchant transfers', () => {
  const row = {
    description: 'AIRLINE CREDIT',
    merchant: 'Airline',
    originalDescription: null,
    amountCents: 96078,
  };
  expect(financialCategoryConcern(row, { name: 'Transfer', type: 'transfer' })).toContain('refund');
  expect(
    financialCategoryConcern(
      { ...row, description: 'Payment from checking' },
      { name: 'Transfer', type: 'transfer' },
    ),
  ).toBeNull();
  expect(
    financialCategoryConcern({ ...row, amountCents: -1000 }, { name: 'Payroll', type: 'income' }),
  ).toContain('outgoing');
  expect(
    financialCategoryConcern(
      { ...row, description: 'Journaled RSU US Federal' },
      { name: 'Investment', type: 'investment' },
    ),
  ).toContain('withholding');
  expect(
    financialCategoryConcern(
      { ...row, description: 'ICE CREAM BAR', amountCents: -1575 },
      { name: 'Food & Dining', type: 'expense' },
    ),
  ).toBeNull();
});

test('legacy software entertainment labels yield to AI or a deliberate user category', () => {
  const row = {
    id: 1,
    ledgerTransactionId: 'software-new',
    accountId: 1,
    accountName: 'Card',
    accountInstitution: 'Bank',
    accountType: 'credit',
    date: '2026-01-01',
    amountCents: -2000,
    description: 'OPENAI',
    merchant: 'OPENAI',
    originalDescription: null,
    originalCategory: null,
    transactionKind: 'activity',
  };
  const categories = [
    { id: 1, name: 'Entertainment', type: 'expense' },
    { id: 2, name: 'Subscriptions', type: 'expense' },
  ] as Parameters<typeof matchHistoricalCategories>[1];
  const groups = groupTransactionsForAiCategorization([row]);
  expect(
    matchHistoricalCategories(groups, categories, [{ ...row, categoryId: 1 }]).unmatched,
  ).toHaveLength(1);
  expect(
    matchHistoricalCategories(groups, categories, [
      { ...row, categoryId: 1 },
      { ...row, categoryId: 2, categoryOrigin: 'automatic' },
    ]).suggestions[0]?.categoryId,
  ).toBe(2);
  expect(
    matchHistoricalCategories(groups, categories, [
      { ...row, categoryId: 1, categoryOrigin: 'manual' },
    ]).suggestions[0]?.categoryId,
  ).toBe(1);
});

test('shared account resolver recommends institution + suffix with conservative conflict handling', async () => {
  const { getImportAccountResolution: resolve } = await import('./imports.ts');
  const id = Number(
    insertRow('accounts', {
      name: 'Brokerage',
      institution: 'Fidelity',
      last4: '1234',
      accountHolder: 'Test Owner',
      status: 'active',
      type: 'investment',
    }),
  );
  const source = {
    id: 0,
    accountId: null,
    institution: ' fidelity ',
    sourceAccountName: 'Account ending in 1234',
    accountHolder: ' test  owner ',
  };
  expect(resolve(source)).toMatchObject({ resolvedAccountId: id, resolution: 'identifier' });
  expect(
    resolve({ ...source, sourceAccountName: null, sourceAccountKey: 'account:1234' }),
  ).toMatchObject({ resolvedAccountId: id, resolution: 'identifier' });
  expect(resolve({ ...source, accountHolder: null })).toMatchObject({ resolvedAccountId: id });
  expect(resolve({ ...source, accountHolder: 'Other Owner' })).toMatchObject({
    resolvedAccountId: null,
    resolution: 'unresolved',
  });
  expect(resolve({ ...source, institution: 'Other Bank' }).resolvedAccountId).toBeNull();
  expect(resolve({ ...source, sourceAccountName: 'Statement 2026' }).resolvedAccountId).toBeNull();
  expect(resolve({ ...source, sourceAccountKey: 'fidelity:9999' }).resolvedAccountId).toBeNull();
  getDb().prepare('UPDATE accounts SET status = ? WHERE id = ?').run('archived', id);
  expect(resolve(source)).toMatchObject({ resolvedAccountId: id, resolution: 'archived-match' });
  insertRow('accounts', {
    name: 'Other brokerage',
    institution: 'Fidelity',
    last4: '1234',
    accountHolder: 'Other Owner',
    type: 'investment',
  });
  expect(resolve(source)).toMatchObject({ resolvedAccountId: null, resolution: 'ambiguous' });
  expect(resolve({ ...source, accountId: id })).toMatchObject({
    resolvedAccountId: id,
    resolution: 'archived-match',
  });
});

test('shared resolver preserves confirmed aliases and supports retirement identity suffixes', async () => {
  const { getImportAccountResolution: resolve } = await import('./imports.ts');
  const id = Number(
    insertRow('accounts', {
      name: 'Retirement',
      institution: 'Example Retirement',
      last4: '5678',
      type: 'investment',
    }),
  );
  const source = {
    id: 0,
    accountId: null,
    institution: 'Example Retirement',
    sourceAccountName: 'Retirement plan 45678',
    sourceAccountKey: 'retirement:45678',
  };
  expect(resolve(source)).toMatchObject({ resolvedAccountId: id, resolution: 'identifier' });
  const confirmed = Number(
    insertRow('accounts', {
      name: 'Confirmed',
      institution: 'Example Retirement',
      type: 'investment',
    }),
  );
  insertRow('accountAliases', {
    institution: source.institution,
    alias: source.sourceAccountName,
    accountId: confirmed,
  });
  expect(resolve(source)).toMatchObject({ resolvedAccountId: confirmed, resolution: 'alias' });
});

test('uploaded and sync review share identifier recommendations without auto-confirming sync mapping', async () => {
  const { getImportAccountMappings } = await import('./imports.ts');
  const { hydrateSyncReviewEvidence } = await import('./dataSync/review.ts');
  const id = Number(
    insertRow('accounts', {
      name: 'Checking',
      institution: 'Bank of America',
      last4: '1234',
      type: 'checking',
    }),
  );
  const preview = await postImportPreview(
    'bofa-checking-1234-2026-01-01-to-2026-01-31.csv',
    [
      'Description,,Summary Amt.',
      'Opening Balance,,"1,000.00"',
      'Date,Description,Amount,Running Bal.',
      '01/05/2026,TRANSFER IN,"1,500.00","2,500.00"',
    ].join('\n'),
  );
  expect(getImportAccountMappings(preview.importFileId)[0]).toMatchObject({
    resolvedAccountId: id,
    resolution: 'identifier',
  });
  const artifact = buildSyncArtifactReview({ importFileId: preview.importFileId, status: 'ready' });
  expect(artifact.accountClaims[0]).toMatchObject({
    resolvedAccountId: id,
    resolution: 'identifier',
    requiresExplicitMapping: true,
  });
  const pending = {
    runId: 'test',
    institutionId: 'bank-of-america' as const,
    downloaded: 1,
    readyToImport: 1,
    alreadyImported: 0,
    artifacts: [
      {
        ...artifact,
        accountClaims: artifact.accountClaims.map((claim) => ({
          ...claim,
          resolvedAccountId: null,
          resolvedAccountName: null,
          resolution: 'auto-create' as const,
        })),
      },
    ],
  };
  expect(hydrateSyncReviewEvidence(pending).artifacts[0]!.accountClaims[0]).toMatchObject({
    resolvedAccountId: id,
    resolution: 'identifier',
    requiresExplicitMapping: true,
  });
  expect(
    getDb()
      .prepare('SELECT accountId FROM sourceAccounts WHERE id = ?')
      .get(artifact.accountClaims[0]!.sourceAccountId),
  ).toEqual({ accountId: null });
});

async function confirmReviewedSync(
  input: Omit<Parameters<typeof caller.dataSync.confirm>[0], 'outcomeRevision'>,
) {
  const outcomes = await caller.dataSync.outcomes(input);
  return caller.dataSync.confirm({ ...input, outcomeRevision: outcomes.revision });
}

// Legacy-shaped fixtures explicitly materialize during setup. Reads must never do this work.
function insertLegacyFixture(table: string, row: Record<string, unknown>) {
  const id = insertRow(table, row);
  syncLedgerReadModelFromLegacyTables();
  return id;
}

function resetAppTables() {
  const db = getDb();
  initDatabase();
  db.transaction(() => {
    for (const table of [
      'categoryReviewDecisions',
      'merchantRecommendations',
      'categoryReviewAcknowledgements',
      'ledgerRebuildState',
      'ledgerProvenance',
      'reviewedDistinctOverlaps',
      'parserAnnotationHistory',
      'parserRefreshAccountChoices',
      'parserDerivationHistory',
      'parserRefreshDiagnostics',
      'importReplacementVersions',
      'parserDerivations',
      'importOriginals',
      'sourceBalances',
      'sourceTransactions',
      'sourceAccounts',
      'sourceFiles',
      'importRows',
      'importFiles',
      'ledgerTransactions',
      'ledgerBalances',
      'transactionCategoryUndoOperations',
      'automaticCategorizationTasks',
      'transactionAnnotations',
      'merchantGroupingRules',
      'transactions',
      'balanceSnapshots',
      'accountAliases',
      'budgets',
      'categorizationRules',
      'importProfiles',
      'categories',
      'accounts',
    ]) {
      db.prepare(`DELETE FROM ${table}`).run();
      db.prepare(`DELETE FROM sqlite_sequence WHERE name = ?`).run(table);
    }
  })();
}

async function postImportPreview(
  fileName: string,
  text: string,
  profile: unknown = null,
): Promise<any> {
  const fileBytes = new TextEncoder().encode(text);
  const fileBase64 = Buffer.from(fileBytes).toString('base64');
  return caller.imports.preview({
    fileName,
    text,
    fileBase64,
    customProfile: profile,
  });
}

async function updateTransactionForTest(
  transactionId: number | string,
  changes: { categoryId?: number | string | null; notes?: string | null },
) {
  upsertTransactionAnnotation(transactionId, changes);
  return { ok: true };
}

const listAccountsForTest = (input?: { includeArchived?: boolean }): Promise<any> =>
  caller.accounts.list(input);
const listCategoriesForTest = (): Promise<any> => caller.categories.list();
const listTransactionsForTest = (
  input?: Parameters<typeof caller.transactions.list>[0],
): Promise<any> => caller.transactions.list(input);
const netWorthReportForTest = (): Promise<any> => caller.reports.netWorth();
const savingsRateReportForTest = (): Promise<any> => caller.reports.savingsRate();
const listImportHistoryForTest = (): Promise<any> => caller.imports.history();
const dataFreshnessForTest = (today?: string): Promise<any> =>
  caller.dataFreshness.report(today ? { today } : undefined);
const dataCatchUpForTest = (today?: string): Promise<any> =>
  caller.dataFreshness.catchUp(today ? { today } : undefined);
const commitImportForTest = (input: Parameters<typeof caller.imports.commit>[0]): Promise<any> =>
  caller.imports.commit(input);

function csvFromRows(rows: string[]) {
  return ['Transaction Date,Post Date,Description,Category,Type,Amount', ...rows].join('\n');
}

test('import commit refuses absent or corrupt original bytes without changing the ledger', async () => {
  await expect(caller.imports.commit({ accountId: null, transactions: [] })).rejects.toThrow(
    'original',
  );
  const preview = await postImportPreview(
    'retention.csv',
    csvFromRows(['01/05/2026,01/05/2026,COFFEE,Food,Sale,-5.00']),
  );
  const original = getDb()
    .prepare('SELECT * FROM importOriginals WHERE importFileId=?')
    .get(preview.importFileId)!;
  getDb().prepare('DELETE FROM importOriginals WHERE importFileId=?').run(preview.importFileId);
  await expect(
    caller.imports.commit({ accountId: null, importFileId: preview.importFileId }),
  ).rejects.toThrow('not retained');
  getDb()
    .prepare(
      'INSERT INTO importOriginals(importFileId,contentHash,bytesHash,bytes) VALUES(?,?,?,?)',
    )
    .run(preview.importFileId, original.contentHash, 'corrupt', original.bytes);
  await expect(
    caller.imports.commit({ accountId: null, importFileId: preview.importFileId }),
  ).rejects.toThrow('integrity');
  expect(
    getDb().prepare('SELECT status FROM importFiles WHERE id=?').get(preview.importFileId),
  ).toEqual({ status: 'previewed' });
  expect(getDb().prepare('SELECT COUNT(*) AS count FROM ledgerTransactions').get()).toEqual({
    count: 0,
  });
});

async function saveAwaitingSyncReview(review: {
  runId: string;
  institutionId: SyncInstitutionId;
  downloaded: number;
  readyToImport: number;
  alreadyImported: number;
  artifacts: unknown[];
}) {
  const directory = path.join(process.env.EASYMONEY_SYNC_ROOT!, review.runId);
  await fs.promises.mkdir(directory, { recursive: true });
  await fs.promises.writeFile(
    path.join(directory, 'run.json'),
    `${JSON.stringify(
      {
        databasePath: databaseBackupStatus().databasePath,
        runId: review.runId,
        institutionId: review.institutionId,
        goal: { kind: 'current', overlapDays: 7 },
        status: 'awaiting-confirmation',
        message: 'Downloads are ready to review',
        startedAt: '2026-08-19T00:00:00.000Z',
        completedAt: null,
        events: [],
        review,
        result: null,
        error: null,
      },
      null,
      2,
    )}\n`,
  );
}

test('discovers multiple saved reviews and discards only the selected connection batch', async () => {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'multi-review-'));
  const accountId = Number(
    insertRow('accounts', {
      name: 'Checking',
      institution: 'Bank of America',
      type: 'checking',
      currentBalance: 0,
    }),
  );
  const reviews: SyncRunReview[] = [];
  try {
    for (const index of [1, 2]) {
      const filePath = path.join(
        directory,
        `bofa-checking-1234-2026-01-0${index}-to-2026-01-0${index}.csv`,
      );
      await fs.promises.writeFile(
        filePath,
        `Description,,Summary Amt.\nOpening Balance,,100.00\nDate,Description,Amount,Running Bal.\n01/0${index}/2026,EXAMPLE ${index},10.00,110.00`,
      );
      const artifact = await stageSyncArtifact({ path: filePath, accountId });
      const review = {
        runId: `sync-multiple-${index}`,
        institutionId: 'bank-of-america' as const,
        downloaded: 1,
        readyToImport: 1,
        alreadyImported: 0,
        artifacts: [artifact],
      };
      await saveAwaitingSyncReview(review);
      reviews.push(review);
    }
    const recovered = await caller.dataSync.jobs();
    expect(recovered.filter((job) => job.runId.startsWith('sync-multiple-'))).toHaveLength(2);
    expect(recovered.find((job) => job.runId === reviews[1]!.runId)?.status).toBe(
      'awaiting-confirmation',
    );
    const duplicateStart = await caller.dataSync.start({
      institutionId: 'bank-of-america',
      goal: { kind: 'current', overlapDays: 7 },
    });
    expect(reviews.map((review) => review.runId)).toContain(duplicateStart.runId);
    expect(duplicateStart.status).toBe('awaiting-confirmation');
    await caller.dataSync.discard({ runId: reviews[0]!.runId });
    expect((await caller.dataSync.status({ runId: reviews[1]!.runId }))?.status).toBe(
      'awaiting-confirmation',
    );
    expect(
      getDb()
        .prepare('SELECT status FROM importFiles WHERE id=?')
        .get(reviews[1]!.artifacts[0]!.importFileId)?.status,
    ).toBe('previewed');
    expect(getDb().prepare('SELECT COUNT(*) AS count FROM ledgerTransactions').get()?.count).toBe(
      0,
    );
    await caller.dataSync.discard({ runId: reviews[1]!.runId });
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
});

let consolidatedSyncFixtureSequence = 0;

const SYNTHETIC_TIAA_ACCOUNT_IDS = [
  'SYNTH001',
  'SYNTH002',
  'SYNTH003',
  'SYNTH004',
  'SYNTH005',
  'SYNTH006',
] as const;

function syntheticTiaaActivityCsv(date: string) {
  return [
    'Date,AccountId,Action,Security,Price,Quantity,Amount,Text,Memo,Commission',
    ...SYNTHETIC_TIAA_ACCOUNT_IDS.map(
      (accountId, index) =>
        `${date},${accountId},Contribution,Synthetic Fund ${index + 1},1.00,10,${index + 1}.00,Synthetic contribution,,0`,
    ),
  ].join('\n');
}

function syntheticTiaaActivityRoutes() {
  return SYNTHETIC_TIAA_ACCOUNT_IDS.map((accountId) => ({
    remoteAccountId: `TIAA||Retirement Annuity ${accountId}`,
  }));
}

function stageConsolidatedSyncFacts(
  claims: Array<{
    remoteAccountId: string;
    accountName: string;
    amountCents?: number;
    balanceCents?: number;
    description?: string;
  }>,
  requestedFileName?: string,
  sourceType = 'activity-export',
) {
  const fileName = requestedFileName || `consolidated-${++consolidatedSyncFixtureSequence}.csv`;
  const originalBytes = new TextEncoder().encode(JSON.stringify({ fileName, claims }));
  const originalHash = new Bun.CryptoHasher('sha256').update(originalBytes).digest('hex');
  const sourceRole = sourceType === 'statement' ? 'statement-only' : 'activity';
  const createdAt = '2026-08-20T00:00:00.000Z';
  const importFileId = Number(
    insertRow('importFiles', {
      fileName,
      contentHash: originalHash,
      parserName: 'test-consolidated-parser',
      sourceType,
      institution: 'Example Institution',
      status: 'previewed',
      createdAt,
    }),
  );
  getDb()
    .prepare('INSERT INTO importOriginals VALUES (?,?,?,?)')
    .run(importFileId, originalHash, originalHash, originalBytes);
  const sourceFileId = Number(
    insertRow('sourceFiles', {
      importFileId,
      fileName,
      contentHash: originalHash,
      parserName: 'test-consolidated-parser',
      sourceType,
      institution: 'Example Institution',
      coveredFrom: '2026-08-01',
      coveredTo: '2026-08-01',
      status: 'previewed',
      createdAt,
    }),
  );
  const sourceAccountIds = claims.map((claim, index) => {
    const sourceAccountId = Number(
      insertRow('sourceAccounts', {
        sourceFileId,
        institution: 'Example Institution',
        sourceAccountKey: claim.remoteAccountId,
        sourceAccountName: claim.accountName,
        rawJson: JSON.stringify({ remoteAccountId: claim.remoteAccountId }),
        createdAt,
      }),
    );
    const amountCents = claim.amountCents ?? (index + 1) * 1000;
    const description = claim.description ?? `Example transaction ${index + 1}`;
    const importRowId = Number(
      insertRow('importRows', {
        importFileId,
        rowIndex: index,
        rowType: 'transaction',
        rawJson: '{}',
        normalizedJson: JSON.stringify({
          sourceRowIndex: index,
          date: '2026-08-01',
          amountCents,
          description,
          institution: 'Example Institution',
          account: claim.accountName,
          remoteAccountId: claim.remoteAccountId,
          sourceRole,
          raw: {},
        }),
        createdAt,
      }),
    );
    insertRow('sourceTransactions', {
      sourceFileId,
      sourceAccountId,
      importRowId,
      stableSourceId: `${fileName}:${claim.remoteAccountId}:transaction`,
      date: '2026-08-01',
      amountCents,
      description,
      sourceRole,
      rawJson: '{}',
      createdAt,
    });
    if (claim.balanceCents !== undefined) {
      const balanceRowId = Number(
        insertRow('importRows', {
          importFileId,
          rowIndex: claims.length + index,
          rowType: 'balance',
          rawJson: '{}',
          normalizedJson: JSON.stringify({
            sourceRowIndex: null,
            date: '2026-08-01',
            balanceCents: claim.balanceCents,
            institution: 'Example Institution',
            account: claim.accountName,
            remoteAccountId: claim.remoteAccountId,
            raw: {},
          }),
          createdAt,
        }),
      );
      insertRow('sourceBalances', {
        sourceFileId,
        sourceAccountId,
        importRowId: balanceRowId,
        date: '2026-08-01',
        balanceCents: claim.balanceCents,
        rawJson: '{}',
        createdAt,
      });
    }
    return sourceAccountId;
  });
  return { importFileId, sourceAccountIds, fileName };
}

function snapshotAccountTransactions(accountId: number) {
  return getDb()
    .prepare(
      `
    SELECT date, amount, description, merchant, originalDescription, originalCategory, type, transactionKind, status, fingerprint, importBatchId, ledgerTransactionId, occurrenceIndex
    FROM transactions
    WHERE accountId = ?
    ORDER BY ledgerTransactionId ASC
  `,
    )
    .all(accountId);
}

function snapshotBalanceSnapshots(accountId: number) {
  return getDb()
    .prepare(
      `
    SELECT accountId, month, balance, capturedAt
    FROM balanceSnapshots
    WHERE accountId = ?
    ORDER BY month ASC
  `,
    )
    .all(accountId);
}

function resetMaterializedImports(accountId: number) {
  const db = getDb();
  db.transaction(() => {
    db.prepare(
      'DELETE FROM ledgerProvenance WHERE ledgerTransactionId IN (SELECT ledgerTransactionId FROM ledgerTransactions WHERE accountId = ?)',
    ).run(accountId);
    db.prepare('DELETE FROM ledgerRebuildState').run();
    db.prepare('DELETE FROM transactions WHERE accountId = ?').run(accountId);
    db.prepare('DELETE FROM ledgerTransactions WHERE accountId = ?').run(accountId);
    db.prepare('UPDATE accounts SET currentBalance = 0 WHERE id = ?').run(accountId);
    db.prepare('UPDATE importRows SET fingerprint = NULL, transactionId = NULL').run();
    db.prepare(
      "UPDATE importFiles SET status = 'previewed', importBatchId = NULL, committedAt = NULL",
    ).run();
  })();
}

beforeEach(() => {
  resetAppTables();
});

test('init database records account owner schema migration', () => {
  const migration = getDb()
    .prepare("SELECT name FROM schemaMigrations WHERE name = '2026-06-20-account-owner'")
    .get() as { name: string } | undefined;
  const accountColumns = getDb().prepare('PRAGMA table_info(accounts)').all() as Array<{
    name: string;
  }>;

  expect(migration).toEqual({ name: '2026-06-20-account-owner' });
  expect(accountColumns.map((column) => column.name)).toContain('accountHolder');
});

test('init database records and conservatively backfills account last four migrations', () => {
  const db = getDb();
  const inferredAccountId = Number(
    insertRow('accounts', {
      name: 'Inferred Checking',
      institution: 'Example Bank',
      type: 'checking',
      last4: null,
    }),
  );
  const preservedAccountId = Number(
    insertRow('accounts', {
      name: 'Preserved Checking',
      institution: 'Example Bank',
      type: 'checking',
      last4: '9999',
    }),
  );
  const ambiguousAccountId = Number(
    insertRow('accounts', {
      name: 'Ambiguous Checking',
      institution: 'Example Bank',
      type: 'checking',
      last4: null,
    }),
  );
  for (const [institution, alias, accountId] of [
    ['Example Bank', 'Inferred Checking ending in 0123', inferredAccountId],
    ['Example Bank', 'Preserved Checking ending in 0123', preservedAccountId],
    ['First Example Bank', 'Ambiguous Checking ending in 1111', ambiguousAccountId],
    ['Second Example Bank', 'Ambiguous Checking ending in 2222', ambiguousAccountId],
  ] as const) {
    insertRow('accountAliases', { institution, alias, accountId });
  }

  db.prepare("DELETE FROM schemaMigrations WHERE name = '2026-08-27-account-last4-backfill'").run();
  initDatabase();

  expect(
    db
      .prepare(
        `
    SELECT id, last4
    FROM accounts
    ORDER BY id
  `,
      )
      .all(),
  ).toEqual([
    { id: inferredAccountId, last4: '0123' },
    { id: preservedAccountId, last4: '9999' },
    { id: ambiguousAccountId, last4: null },
  ]);
  expect(
    db.prepare("SELECT name FROM schemaMigrations WHERE name = '2026-08-27-account-last4'").get(),
  ).toEqual({ name: '2026-08-27-account-last4' });
  expect(
    (db.prepare('PRAGMA table_info(accounts)').all() as Array<{ name: string }>).map(
      (column) => column.name,
    ),
  ).toContain('last4');
  expect(
    db
      .prepare("SELECT name FROM schemaMigrations WHERE name = '2026-08-27-account-last4-backfill'")
      .get(),
  ).toEqual({ name: '2026-08-27-account-last4-backfill' });
});

test('init database repairs only unsupported year-like last four backfills', () => {
  const db = getDb();
  const suspectAccountId = Number(
    insertRow('accounts', {
      name: 'Example Investment',
      institution: 'Example Bank',
      type: 'investment',
      last4: '2026',
    }),
  );
  const supportedAccountId = Number(
    insertRow('accounts', {
      name: 'Supported Investment',
      institution: 'Example Bank',
      type: 'investment',
      last4: '2026',
    }),
  );
  const manualAccountId = Number(
    insertRow('accounts', {
      name: 'Investment account 2026',
      institution: 'Example Bank',
      type: 'investment',
      last4: '2026',
      updatedAt: '2999-01-01T00:00:00.000Z',
    }),
  );
  const sourceFileId = Number(
    insertRow('sourceFiles', {
      fileName: 'synthetic-year-label.csv',
      contentHash: 'synthetic-year-label-hash',
      status: 'committed',
    }),
  );
  insertRow('sourceAccounts', {
    sourceFileId,
    accountId: suspectAccountId,
    institution: 'Example Bank',
    sourceAccountKey: 'synthetic-year-label',
    sourceAccountName: 'Investment account 2026',
  });
  insertRow('accountAliases', {
    institution: 'Example Bank',
    alias: 'Supported Investment ending in 2026',
    accountId: supportedAccountId,
  });

  db.prepare(
    "DELETE FROM schemaMigrations WHERE name = '2026-08-27-account-last4-year-repair'",
  ).run();
  initDatabase();

  expect(db.prepare('SELECT id, last4 FROM accounts ORDER BY id').all()).toEqual([
    { id: suspectAccountId, last4: null },
    { id: supportedAccountId, last4: '2026' },
    { id: manualAccountId, last4: '2026' },
  ]);
  expect(
    db
      .prepare(
        "SELECT name FROM schemaMigrations WHERE name = '2026-08-27-account-last4-year-repair'",
      )
      .get(),
  ).toEqual({ name: '2026-08-27-account-last4-year-repair' });
});

test('init database records source account owner schema migration', () => {
  const migration = getDb()
    .prepare("SELECT name FROM schemaMigrations WHERE name = '2026-07-06-source-account-owner'")
    .get() as { name: string } | undefined;
  const sourceAccountColumns = getDb().prepare('PRAGMA table_info(sourceAccounts)').all() as Array<{
    name: string;
  }>;

  expect(migration).toEqual({ name: '2026-07-06-source-account-owner' });
  expect(sourceAccountColumns.map((column) => column.name)).toContain('accountHolder');
});

test('init database records category group schema migration', () => {
  const migration = getDb()
    .prepare("SELECT name FROM schemaMigrations WHERE name = '2026-06-22-category-groups'")
    .get() as { name: string } | undefined;
  const categoryColumns = getDb().prepare('PRAGMA table_info(categories)').all() as Array<{
    name: string;
  }>;

  expect(migration).toEqual({ name: '2026-06-22-category-groups' });
  expect(categoryColumns.map((column) => column.name)).toContain('categoryGroup');
});

test('init database records category description schema migration', () => {
  const migration = getDb()
    .prepare("SELECT name FROM schemaMigrations WHERE name = '2026-06-23-category-descriptions'")
    .get() as { name: string } | undefined;
  const categoryColumns = getDb().prepare('PRAGMA table_info(categories)').all() as Array<{
    name: string;
  }>;

  expect(migration).toEqual({ name: '2026-06-23-category-descriptions' });
  expect(categoryColumns.map((column) => column.name)).toContain('description');
});

test('init database records credit-card sign repair migration', () => {
  const migration = getDb()
    .prepare(
      "SELECT name FROM schemaMigrations WHERE name = '2026-06-23-credit-card-cashflow-signs'",
    )
    .get() as { name: string } | undefined;

  expect(migration).toEqual({ name: '2026-06-23-credit-card-cashflow-signs' });
});

test('credit-card sign repair migration converts old money liability signs to cashflow signs', () => {
  const db = getDb();
  const accountId = Number(
    insertRow('accounts', {
      name: 'Credit Card',
      institution: 'Test Bank',
      type: 'credit',
      currency: 'USD',
    }),
  );
  const importFileId = Number(
    insertRow('importFiles', {
      fileName: 'test-credit-card.pdf',
      contentHash: 'credit-card-sign-test',
      parserName: 'Test Credit Card',
      sourceType: 'statement',
      status: 'committed',
    }),
  );
  const sourceFileId = Number(
    insertRow('sourceFiles', {
      importFileId,
      fileName: 'test-credit-card.pdf',
      contentHash: 'credit-card-sign-test',
      parserName: 'Test Credit Card',
      sourceType: 'statement',
      status: 'committed',
    }),
  );
  const sourceAccountId = Number(
    insertRow('sourceAccounts', {
      sourceFileId,
      accountId,
      institution: 'Test Bank',
      sourceAccountKey: 'Test Bank|Credit Card',
      sourceAccountName: 'Credit Card',
    }),
  );
  const purchaseImportRowId = Number(
    insertRow('importRows', {
      importFileId,
      rowIndex: 0,
      rowType: 'transaction',
      rawJson: '{}',
      normalizedJson: JSON.stringify({
        sourceRowIndex: 0,
        date: '2026-06-01',
        amountCents: 1250,
        description: 'Coffee shop',
        institution: 'Test Bank',
        account: 'Credit Card',
        sourceRole: 'activity',
        raw: { moneyCategory: 'activity', type: 'credit-card-activity' },
      }),
      fingerprint: 'bad-purchase',
    }),
  );
  const paymentImportRowId = Number(
    insertRow('importRows', {
      importFileId,
      rowIndex: 1,
      rowType: 'transaction',
      rawJson: '{}',
      normalizedJson: JSON.stringify({
        sourceRowIndex: 1,
        date: '2026-06-02',
        amountCents: -50000,
        description: 'ONLINE PAYMENT THANK YOU',
        institution: 'Test Bank',
        account: 'Credit Card',
        sourceRole: 'activity',
        raw: { moneyCategory: 'activity', type: 'credit-card-activity' },
      }),
      fingerprint: 'bad-payment',
    }),
  );
  const purchaseSourceTransactionId = Number(
    insertRow('sourceTransactions', {
      sourceFileId,
      sourceAccountId,
      importRowId: purchaseImportRowId,
      stableSourceId: 'bad-purchase-source-id',
      date: '2026-06-01',
      amountCents: 1250,
      description: 'Coffee shop',
      sourceRole: 'activity',
      priority: 50,
      rawJson: JSON.stringify({ moneyCategory: 'activity', type: 'credit-card-activity' }),
    }),
  );
  const paymentSourceTransactionId = Number(
    insertRow('sourceTransactions', {
      sourceFileId,
      sourceAccountId,
      importRowId: paymentImportRowId,
      stableSourceId: 'bad-payment-source-id',
      date: '2026-06-02',
      amountCents: -50000,
      description: 'ONLINE PAYMENT THANK YOU',
      sourceRole: 'activity',
      priority: 50,
      rawJson: JSON.stringify({ moneyCategory: 'activity', type: 'credit-card-activity' }),
    }),
  );
  const purchaseTransactionId = Number(
    insertRow('transactions', {
      accountId,
      date: '2026-06-01',
      amount: 12.5,
      description: 'Coffee shop',
      type: 'credit',
      transactionKind: 'card_payment',
      ledgerTransactionId: 'txn_purchase_old',
      fingerprint: 'bad-purchase',
    }),
  );
  const paymentTransactionId = Number(
    insertRow('transactions', {
      accountId,
      date: '2026-06-02',
      amount: -500,
      description: 'ONLINE PAYMENT THANK YOU',
      type: 'debit',
      transactionKind: null,
      ledgerTransactionId: 'txn_payment_old',
      fingerprint: 'bad-payment',
    }),
  );
  insertRow('ledgerTransactions', {
    ledgerTransactionId: 'txn_purchase_old',
    legacyTransactionId: purchaseTransactionId,
    accountId,
    date: '2026-06-01',
    amountCents: 1250,
    description: 'Coffee shop',
    type: 'credit',
    transactionKind: 'card_payment',
    fingerprint: 'bad-purchase',
    sourceRole: 'activity',
    importFileId,
    importRowId: purchaseImportRowId,
    sourceTransactionId: purchaseSourceTransactionId,
  });
  insertRow('ledgerTransactions', {
    ledgerTransactionId: 'txn_payment_old',
    legacyTransactionId: paymentTransactionId,
    accountId,
    date: '2026-06-02',
    amountCents: -50000,
    description: 'ONLINE PAYMENT THANK YOU',
    type: 'debit',
    transactionKind: null,
    fingerprint: 'bad-payment',
    sourceRole: 'activity',
    importFileId,
    importRowId: paymentImportRowId,
    sourceTransactionId: paymentSourceTransactionId,
  });

  db.prepare(
    "DELETE FROM schemaMigrations WHERE name = '2026-06-23-credit-card-cashflow-signs'",
  ).run();
  initDatabase();

  expect(
    db
      .prepare('SELECT amountCents FROM sourceTransactions WHERE id = ?')
      .get(purchaseSourceTransactionId),
  ).toEqual({ amountCents: -1250 });
  expect(
    db
      .prepare('SELECT amountCents FROM sourceTransactions WHERE id = ?')
      .get(paymentSourceTransactionId),
  ).toEqual({ amountCents: 50000 });
  expect(
    db
      .prepare('SELECT amount, type, transactionKind FROM transactions WHERE id = ?')
      .get(purchaseTransactionId),
  ).toEqual({
    amount: -12.5,
    type: 'debit',
    transactionKind: null,
  });
  expect(
    db
      .prepare('SELECT amount, type, transactionKind FROM transactions WHERE id = ?')
      .get(paymentTransactionId),
  ).toEqual({
    amount: 500,
    type: 'credit',
    transactionKind: 'card_payment',
  });
});

test('app accounts endpoint returns domain-shaped accounts', async () => {
  const accountId = Number(
    insertRow('accounts', {
      name: 'Checking',
      institution: 'Local Bank',
      type: 'checking',
      currentBalance: 1234.56,
      currency: 'USD',
      accountHolder: 'Example Owner',
      last4: '0123',
      updatedAt: '2026-06-14T12:00:00.000Z',
    }),
  );
  insertRow('ledgerBalances', {
    accountId,
    month: '2026-06',
    balanceCents: 234567,
    capturedAt: '2026-06-30T00:00:00.000Z',
  });
  insertRow('accountAliases', {
    institution: 'Local Bank',
    alias: 'Everyday Checking - 1234',
    accountId,
    createdAt: '2026-06-14T12:00:00.000Z',
    updatedAt: '2026-06-14T12:00:00.000Z',
  });

  const body = await listAccountsForTest();

  expect(body).toEqual({
    accounts: [
      {
        id: 1,
        name: 'Checking',
        institution: 'Local Bank',
        type: 'checking',
        balance: 2345.67,
        latestBalanceMonth: '2026-06',
        isClosed: false,
        currency: 'USD',
        accountHolder: 'Example Owner',
        last4: '0123',
        status: 'active',
        freshnessPolicy: 'regular',
        archivedAt: null,
        updatedAt: '2026-06-14T12:00:00.000Z',
        reportingClosedOn: null,
        closureBalanceConflict: false,
        aliases: [
          {
            id: 1,
            institution: 'Local Bank',
            alias: 'Everyday Checking - 1234',
          },
        ],
      },
    ],
  });
});

test('app accounts endpoint derives closed accounts from zero ledger balances', async () => {
  const accountId = Number(
    insertRow('accounts', {
      name: 'Closed Card',
      institution: 'Local Bank',
      type: 'credit-card',
      currentBalance: 12.34,
      currency: 'USD',
      updatedAt: '2026-06-14T12:00:00.000Z',
    }),
  );
  insertRow('ledgerBalances', {
    accountId,
    month: '2026-06',
    balanceCents: 0,
    capturedAt: '2026-06-30T00:00:00.000Z',
  });

  const body = (await listAccountsForTest()) as {
    accounts: Array<{
      id: number;
      balance: number;
      latestBalanceMonth: string | null;
      isClosed: boolean;
      status: string;
    }>;
  };

  expect(body.accounts).toEqual([
    expect.objectContaining({
      id: accountId,
      balance: 0,
      latestBalanceMonth: '2026-06',
      isClosed: true,
      status: 'active',
    }),
  ]);
});

test('app accounts endpoint updates account owner metadata', async () => {
  const accountId = Number(
    insertRow('accounts', {
      name: 'Joint Brokerage',
      institution: 'Vanguard',
      type: 'investment',
      currentBalance: 0,
    }),
  );

  await caller.accounts.updateMetadata({
    id: accountId,
    changes: { accountHolder: 'Example Owner' },
  });
  expect(await listAccountsForTest()).toMatchObject({
    accounts: [
      expect.objectContaining({
        id: accountId,
        accountHolder: 'Example Owner',
      }),
    ],
  });

  await caller.accounts.updateMetadata({ id: accountId, changes: { accountHolder: '' } });
  expect(await listAccountsForTest()).toMatchObject({
    accounts: [
      expect.objectContaining({
        id: accountId,
        accountHolder: null,
      }),
    ],
  });
});

test('app accounts endpoint normalizes, preserves, and clears a numeric last four', async () => {
  const accountId = Number(
    insertRow('accounts', {
      name: 'Numbered Brokerage',
      institution: 'Example Brokerage',
      type: 'investment',
      currentBalance: 0,
    }),
  );

  await caller.accounts.updateMetadata({ id: accountId, changes: { last4: ' 0123 ' } });
  expect(await listAccountsForTest()).toMatchObject({
    accounts: [expect.objectContaining({ id: accountId, last4: '0123' })],
  });

  for (const invalid of ['123', '12345', '12A4']) {
    await expect(
      caller.accounts.updateMetadata({ id: accountId, changes: { last4: invalid } }),
    ).rejects.toThrow('Account last four must contain exactly four digits.');
  }
  expect(getDb().prepare('SELECT last4 FROM accounts WHERE id = ?').get(accountId)).toEqual({
    last4: '0123',
  });

  await caller.accounts.updateMetadata({ id: accountId, changes: { last4: '' } });
  expect(getDb().prepare('SELECT last4 FROM accounts WHERE id = ?').get(accountId)).toEqual({
    last4: null,
  });
});

test('trpc accounts mutations update metadata and archive state', async () => {
  const accountId = Number(
    insertRow('accounts', {
      name: 'TRPC Checking',
      institution: 'Bank',
      type: 'checking',
      currentBalance: 0,
    }),
  );

  await caller.accounts.updateMetadata({
    id: accountId,
    changes: { name: 'TRPC Cash', accountHolder: 'M' },
  });
  expect(await caller.accounts.list()).toMatchObject({
    accounts: [expect.objectContaining({ id: accountId, name: 'TRPC Cash', accountHolder: 'M' })],
  });

  await caller.accounts.archive({ id: accountId });
  expect(await caller.accounts.list()).toMatchObject({ accounts: [] });
  expect(await caller.accounts.list({ includeArchived: true })).toMatchObject({
    accounts: [expect.objectContaining({ id: accountId, status: 'archived' })],
  });

  await caller.accounts.unarchive({ id: accountId });
  expect(await caller.accounts.list()).toMatchObject({
    accounts: [expect.objectContaining({ id: accountId, status: 'active' })],
  });

  await caller.accounts.markClosed({ id: accountId });
  expect(await caller.accounts.list()).toMatchObject({
    accounts: [expect.objectContaining({ id: accountId, status: 'closed', isClosed: true })],
  });

  await caller.accounts.unarchive({ id: accountId });
  expect(await caller.accounts.list()).toMatchObject({
    accounts: [expect.objectContaining({ id: accountId, status: 'active' })],
  });
});

test('app account archive hides defaults without deleting source links or annotations', async () => {
  const accountId = Number(
    insertRow('accounts', {
      name: 'Archive Me',
      institution: 'Local Bank',
      type: 'checking',
      currentBalance: 0,
    }),
  );
  const importFileId = Number(
    insertRow('importFiles', {
      fileName: 'archive.csv',
      contentHash: 'archive-hash',
      parserName: 'fixture',
      status: 'committed',
      createdAt: new Date().toISOString(),
      committedAt: new Date().toISOString(),
    }),
  );
  const sourceFileId = Number(
    insertRow('sourceFiles', {
      importFileId,
      fileName: 'archive.csv',
      contentHash: 'archive-hash',
      parserName: 'fixture',
      status: 'committed',
      createdAt: new Date().toISOString(),
      committedAt: new Date().toISOString(),
    }),
  );
  const sourceAccountId = Number(
    insertRow('sourceAccounts', {
      sourceFileId,
      accountId,
      institution: 'Local Bank',
      sourceAccountKey: 'local|archive',
      sourceAccountName: 'Archive Me',
      rawJson: '{}',
      createdAt: new Date().toISOString(),
    }),
  );
  insertRow('sourceTransactions', {
    sourceFileId,
    sourceAccountId,
    stableSourceId: 'archive-txn',
    date: '2026-06-01',
    amountCents: -1200,
    description: 'Archived transaction',
    sourceRole: 'activity',
    priority: 1,
    rawJson: '{}',
    createdAt: new Date().toISOString(),
  });
  materializeLedger(getDb(), buildLedgerFromSourceFacts(getDb()));
  const ledgerTransaction = getDb()
    .prepare('SELECT ledgerTransactionId FROM ledgerTransactions WHERE accountId = ?')
    .get(accountId) as {
    ledgerTransactionId: string;
  };
  insertRow('transactionAnnotations', {
    ledgerTransactionId: ledgerTransaction.ledgerTransactionId,
    notes: 'keep archived note',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });

  await caller.accounts.archive({ id: accountId });

  expect(await listAccountsForTest()).toEqual({ accounts: [] });
  const withArchived = (await listAccountsForTest({ includeArchived: true })) as {
    accounts: Array<{ id: number; status: string; archivedAt: string | null }>;
  };
  expect(withArchived.accounts).toMatchObject([{ id: accountId, status: 'archived' }]);
  expect(withArchived.accounts[0].archivedAt).toEqual(expect.any(String));
  expect(await listTransactionsForTest()).toMatchObject({ transactions: [] });
  expect(
    getDb().prepare('SELECT accountId FROM sourceAccounts WHERE id = ?').get(sourceAccountId),
  ).toMatchObject({ accountId });
  expect(
    getDb()
      .prepare('SELECT notes FROM transactionAnnotations WHERE ledgerTransactionId = ?')
      .get(ledgerTransaction.ledgerTransactionId),
  ).toMatchObject({
    notes: 'keep archived note',
  });

  await caller.accounts.unarchive({ id: accountId });
  expect(await listAccountsForTest()).toMatchObject({
    accounts: [expect.objectContaining({ id: accountId, status: 'active', archivedAt: null })],
  });
  await caller.accounts.updateMetadata({ id: accountId, changes: { name: 'Archive Restored' } });
  expect(await listAccountsForTest()).toMatchObject({
    accounts: [expect.objectContaining({ name: 'Archive Restored' })],
  });
});

test('app categories endpoint returns domain-shaped categories', async () => {
  insertRow('categories', {
    name: 'Groceries',
    parentId: null,
    type: 'expense',
    categoryGroup: 'variable',
    description: 'Groceries and household staples.',
    color: '#22c55e',
    icon: 'shopping-cart',
  });

  const body = await listCategoriesForTest();

  expect(body).toEqual({
    categories: [
      {
        id: 1,
        name: 'Groceries',
        parentId: null,
        type: 'expense',
        categoryGroup: 'variable',
        description: 'Groceries and household staples.',
        color: '#22c55e',
        icon: 'shopping-cart',
      },
    ],
  });
});

test('category delete reassigns annotations to Uncategorized and protects Uncategorized', async () => {
  const accountId = insertRow('accounts', {
    name: 'Checking',
    institution: 'Local Bank',
    type: 'checking',
  });
  const uncategorizedId = insertRow('categories', { name: 'Uncategorized', type: 'expense' });
  const groceriesId = insertRow('categories', { name: 'Groceries', type: 'expense' });
  const transactionId = insertLegacyFixture('transactions', {
    accountId,
    date: '2026-06-16',
    amount: -25,
    description: 'Market',
    type: 'expense',
  });
  await updateTransactionForTest(transactionId, { categoryId: groceriesId });

  await caller.categories.delete({ id: groceriesId });

  expect(getDb().prepare('SELECT id FROM categories WHERE id = ?').get(groceriesId)).toBeNull();
  expect(getDb().prepare('SELECT categoryId FROM transactionAnnotations').get()).toEqual({
    categoryId: uncategorizedId,
  });

  await expect(caller.categories.delete({ id: uncategorizedId })).rejects.toThrow(
    'Uncategorized cannot be deleted.',
  );
  expect(getDb().prepare('SELECT id FROM categories WHERE id = ?').get(uncategorizedId)).toEqual({
    id: uncategorizedId,
  });
});

test('category editing supports income subcategories and rejects invalid names', async () => {
  const payroll = await caller.categories.create({
    name: ' Payroll ',
    type: 'income',
    categoryGroup: 'income',
  });
  const gifts = await caller.categories.create({
    name: 'Gifts received',
    type: 'income',
    categoryGroup: 'income',
  });
  await caller.categories.update({
    id: payroll.id,
    name: 'Salary',
    type: 'income',
    description: 'Pay from work',
  });
  expect(await caller.categories.list()).toMatchObject({
    categories: expect.arrayContaining([
      expect.objectContaining({
        id: payroll.id,
        name: 'Salary',
        type: 'income',
        description: 'Pay from work',
      }),
      expect.objectContaining({ id: gifts.id, name: 'Gifts received', type: 'income' }),
    ]),
  });
  await expect(caller.categories.create({ name: '   ' })).rejects.toThrow(
    'Category name is required',
  );
  await expect(caller.categories.create({ name: 'salary' })).rejects.toThrow('already exists');
  await expect(caller.categories.update({ id: gifts.id, name: ' Salary ' })).rejects.toThrow(
    'already exists',
  );
  await expect(caller.categories.update({ id: gifts.id, name: ' ' })).rejects.toThrow(
    'Category name is required',
  );
  const uncategorized = await caller.categories.create({ name: 'Uncategorized', type: 'expense' });
  await expect(caller.categories.update({ id: uncategorized.id, name: 'Other' })).rejects.toThrow(
    'cannot be renamed',
  );
  await expect(caller.categories.update({ id: uncategorized.id, type: 'income' })).rejects.toThrow(
    'cannot be renamed',
  );
});

test('income defaults upgrade additively and preserve existing annotations and customized metadata', async () => {
  const { seedDatabase } = await import('../seed');
  const db = getDb();
  db.prepare('DELETE FROM schemaMigrations WHERE name = ?').run('income-subcategories-v1');
  const income = await caller.categories.create({
    name: 'Income',
    type: 'income',
    categoryGroup: 'income',
  });
  const gifts = await caller.categories.create({
    name: 'Gifts received',
    type: 'income',
    description: 'Confirmed presents only',
  });
  insertRow('transactionAnnotations', {
    ledgerTransactionId: 'preserve-income-category',
    categoryId: income.id,
    notes: 'Keep my note',
  });
  seedDatabase();
  const categories = (await caller.categories.list()).categories;
  for (const name of ['Payroll', 'Bonuses', 'Interest', 'Other Income']) {
    expect(categories.find((category) => category.name === name)).toMatchObject({
      parentId: income.id,
      type: 'income',
      categoryGroup: 'income',
      description: expect.any(String),
    });
  }
  expect(categories.find((category) => category.id === gifts.id)).toMatchObject({
    name: 'Gifts received',
    parentId: income.id,
    description: 'Confirmed presents only',
  });
  expect(
    categories.filter((category) => category.name.toLowerCase() === 'gifts received'),
  ).toHaveLength(1);
  const payroll = categories.find((category) => category.name === 'Payroll')!;
  await caller.categories.update({
    id: payroll.id,
    parentId: null,
    description: 'My custom payroll guidance',
  });
  seedDatabase();
  expect((await caller.categories.list()).categories).toHaveLength(categories.length);
  expect(
    db.prepare('SELECT parentId, description FROM categories WHERE id = ?').get(payroll.id),
  ).toEqual({ parentId: null, description: 'My custom payroll guidance' });
  expect(
    db
      .prepare('SELECT categoryId, notes FROM transactionAnnotations WHERE ledgerTransactionId = ?')
      .get('preserve-income-category'),
  ).toEqual({ categoryId: income.id, notes: 'Keep my note' });
});

test('income defaults preserve existing custom types and parents', async () => {
  const { seedDatabase } = await import('../seed');
  const db = getDb();
  db.prepare('DELETE FROM schemaMigrations WHERE name = ?').run('income-subcategories-v1');
  const custom = await caller.categories.create({ name: 'Custom', type: 'income' });
  const gifts = await caller.categories.create({
    name: 'Gifts Received',
    type: 'income',
    parentId: custom.id,
  });
  const payroll = await caller.categories.create({ name: 'Payroll', type: 'expense' });
  seedDatabase();
  expect(db.prepare('SELECT parentId FROM categories WHERE id = ?').get(gifts.id)).toEqual({
    parentId: custom.id,
  });
  expect(db.prepare('SELECT type, parentId FROM categories WHERE id = ?').get(payroll.id)).toEqual({
    type: 'expense',
    parentId: null,
  });
});

test('income defaults do not create a cycle in older custom hierarchy metadata', async () => {
  const { seedDatabase } = await import('../seed');
  const db = getDb();
  db.prepare('DELETE FROM schemaMigrations WHERE name = ?').run('income-subcategories-v1');
  const gifts = await caller.categories.create({ name: 'Gifts Received', type: 'income' });
  await caller.categories.create({ name: 'Income', type: 'income', parentId: gifts.id });
  seedDatabase();
  expect(db.prepare('SELECT parentId FROM categories WHERE id = ?').get(gifts.id)).toEqual({
    parentId: null,
  });
});

test('category parents reject missing parents and cycles; deleting a parent keeps children', async () => {
  const income = await caller.categories.create({ name: 'Income', type: 'income' });
  const payroll = await caller.categories.create({
    name: 'Payroll',
    type: 'income',
    parentId: String(income.id),
  });
  const child = await caller.categories.create({
    name: 'Salary',
    type: 'income',
    parentId: payroll.id,
  });
  await expect(caller.categories.create({ name: 'Invalid', parentId: 99999 })).rejects.toThrow(
    'Parent category not found',
  );
  await expect(caller.categories.update({ id: income.id, parentId: income.id })).rejects.toThrow(
    'descendants',
  );
  await expect(caller.categories.update({ id: income.id, parentId: child.id })).rejects.toThrow(
    'descendants',
  );
  await expect(caller.categories.update({ id: payroll.id, parentId: 99999 })).rejects.toThrow(
    'Parent category not found',
  );
  await caller.categories.delete({ id: income.id });
  expect((await caller.categories.list()).categories).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: payroll.id, parentId: null }),
      expect.objectContaining({ id: child.id, parentId: payroll.id }),
    ]),
  );
});

test('trpc categories and categorization rules expose typed crud', async () => {
  const created = await caller.categories.create({
    name: 'TRPC Category',
    type: 'expense',
    categoryGroup: 'variable',
    description: 'Created through tRPC',
    color: '#123456',
    icon: 'tag',
  });
  await caller.categories.update({
    id: created.id,
    name: 'TRPC Category Updated',
    description: 'Updated through tRPC',
  });
  expect(await caller.categories.list()).toMatchObject({
    categories: [
      expect.objectContaining({
        id: created.id,
        name: 'TRPC Category Updated',
        description: 'Updated through tRPC',
      }),
    ],
  });

  const rule = await caller.categorizationRules.create({
    categoryId: created.id,
    pattern: 'trpc-rule',
    matchType: 'contains',
    priority: 42,
  });
  await caller.categorizationRules.update({ id: rule.id, priority: 84 });
  expect(await caller.categorizationRules.list()).toEqual([
    expect.objectContaining({
      id: rule.id,
      categoryId: created.id,
      pattern: 'trpc-rule',
      priority: 84,
    }),
  ]);
  await caller.categorizationRules.delete({ id: rule.id });
  expect(await caller.categorizationRules.list()).toEqual([]);

  await caller.categories.delete({ id: created.id });
  expect((await caller.categories.list()).categories).toEqual([]);
});

test('trpc category delete reassigns annotations to Uncategorized', async () => {
  const accountId = insertRow('accounts', {
    name: 'Checking',
    type: 'checking',
    currentBalance: 0,
  });
  const uncategorizedId = insertRow('categories', { name: 'Uncategorized', type: 'expense' });
  const diningId = insertRow('categories', { name: 'Dining', type: 'expense' });
  insertLegacyFixture('transactions', {
    accountId,
    date: '2026-06-01',
    amount: -12,
    description: 'Dinner',
    ledgerTransactionId: 'trpc-category-delete',
  });
  insertRow('transactionAnnotations', {
    ledgerTransactionId: 'trpc-category-delete',
    categoryId: diningId,
  });

  await caller.categories.delete({ id: diningId });
  expect(
    getDb()
      .prepare('SELECT categoryId FROM transactionAnnotations WHERE ledgerTransactionId = ?')
      .get('trpc-category-delete'),
  ).toMatchObject({
    categoryId: uncategorizedId,
  });
});

test('app transactions endpoint joins account and category details', async () => {
  const accountId = insertRow('accounts', {
    name: 'Checking',
    institution: 'Local Bank',
    type: 'checking',
    currentBalance: 0,
  });
  const categoryId = insertRow('categories', {
    name: 'Groceries',
    type: 'expense',
    color: '#22c55e',
    icon: 'shopping-cart',
  });
  const transactionId = insertLegacyFixture('transactions', {
    accountId,
    date: '2026-06-14',
    amount: -42.5,
    description: 'Neighborhood Market',
    merchant: 'Market',
    originalDescription: 'POS MARKET 123',
    originalCategory: 'Shopping',
    type: 'expense',
    transactionKind: 'debit',
    status: 'cleared',
    importBatchId: 'batch-1',
    fingerprint: 'fingerprint-1',
    createdAt: '2026-06-14T12:00:00.000Z',
  });
  await updateTransactionForTest(transactionId, {
    categoryId,
    notes: 'weekly shop',
  });

  const body = await listTransactionsForTest();

  expect(body.transactions).toHaveLength(1);
  expect(body.transactions[0].ledgerTransactionId.startsWith('txn_')).toBe(true);
  expect(body.transactions[0]).toMatchObject({
    id: 1,
    account: {
      id: accountId,
      name: 'Checking',
      institution: 'Local Bank',
      type: 'checking',
    },
    category: {
      id: categoryId,
      name: 'Groceries',
      type: 'expense',
      color: '#22c55e',
      icon: 'shopping-cart',
    },
    date: '2026-06-14',
    amount: -42.5,
    description: 'Neighborhood Market',
    merchant: 'Market',
    originalDescription: 'POS MARKET 123',
    originalCategory: 'Shopping',
    type: 'expense',
    transactionKind: 'debit',
    status: 'cleared',
    notes: 'weekly shop',
    importBatchId: 'batch-1',
    fingerprint: 'fingerprint-1',
    createdAt: '2026-06-14T12:00:00.000Z',
  });
});

test('app transactions endpoint supports domain query filters', async () => {
  const accountId = insertRow('accounts', {
    name: 'Checking',
    institution: 'Local Bank',
    type: 'checking',
  });
  const foodId = insertRow('categories', { name: 'Food', type: 'expense' });
  const incomeId = insertRow('categories', { name: 'Income', type: 'income' });

  const cafeId = insertLegacyFixture('transactions', {
    accountId,
    date: '2026-06-14',
    amount: -20,
    description: 'Cafe',
    merchant: 'Blue Cafe',
    type: 'expense',
  });
  await updateTransactionForTest(cafeId, { categoryId: foodId });

  const payrollId = insertLegacyFixture('transactions', {
    accountId,
    date: '2026-06-15',
    amount: 100,
    description: 'Payroll',
    merchant: 'Employer',
    type: 'income',
  });
  await updateTransactionForTest(payrollId, { categoryId: incomeId });

  const body = await listTransactionsForTest({
    type: 'expense',
    search: 'cafe',
    startDate: '2026-06-01',
    endDate: '2026-06-30',
  });

  expect(
    body.transactions.map((transaction: { description: string }) => transaction.description),
  ).toEqual(['Cafe']);
});

test('app transactions endpoint supports infinite-scroll paging metadata', async () => {
  const accountId = insertRow('accounts', {
    name: 'Checking',
    institution: 'Local Bank',
    type: 'checking',
  });

  insertLegacyFixture('transactions', {
    accountId,
    date: '2026-06-16',
    amount: -30,
    description: 'Newest',
    type: 'expense',
  });
  insertLegacyFixture('transactions', {
    accountId,
    date: '2026-06-15',
    amount: 100,
    description: 'Middle',
    type: 'income',
  });
  insertLegacyFixture('transactions', {
    accountId,
    date: '2026-06-14',
    amount: -20,
    description: 'Oldest',
    type: 'expense',
  });

  const firstPage = (await listTransactionsForTest({ limit: 2, offset: 0 })) as {
    transactions: Array<{ description: string }>;
    totalCount: number;
    hasMore: boolean;
    nextOffset: number | null;
    totals: { income: number; expenses: number; net: number };
  };
  const secondPage = (await listTransactionsForTest({ limit: 2, offset: 2 })) as {
    transactions: Array<{ description: string }>;
    totalCount: number;
    hasMore: boolean;
    nextOffset: number | null;
  };

  expect(firstPage.transactions.map((transaction) => transaction.description)).toEqual([
    'Newest',
    'Middle',
  ]);
  expect(firstPage.totalCount).toBe(3);
  expect(firstPage.hasMore).toBe(true);
  expect(firstPage.nextOffset).toBe(2);
  expect(firstPage.totals).toMatchObject({ income: 100, expenses: 50, net: 50 });
  expect(secondPage.transactions.map((transaction) => transaction.description)).toEqual(['Oldest']);
  expect(secondPage.totalCount).toBe(3);
  expect(secondPage.hasMore).toBe(false);
  expect(secondPage.nextOffset).toBeNull();
});

test('trpc transaction totals classify bank-side card payments and investment transfers outside spending', async () => {
  const checkingId = insertRow('accounts', {
    name: 'Checking',
    institution: 'Local Bank',
    type: 'checking',
  });
  insertRow('accounts', {
    name: 'Chase Sapphire',
    institution: 'Chase',
    type: 'credit-card',
  });
  insertRow('accounts', {
    name: 'Vanguard Brokerage',
    institution: 'Vanguard',
    type: 'investment',
  });

  insertLegacyFixture('transactions', {
    accountId: checkingId,
    date: '2026-06-16',
    amount: -300,
    description: 'CHASE CREDIT CARD PAYMENT',
    merchant: 'Chase Card',
    type: 'expense',
  });
  insertLegacyFixture('transactions', {
    accountId: checkingId,
    date: '2026-06-17',
    amount: -400,
    description: 'VANGUARD BROKERAGE TRANSFER',
    merchant: 'Vanguard',
    type: 'expense',
  });
  insertLegacyFixture('transactions', {
    accountId: checkingId,
    date: '2026-06-18',
    amount: -25,
    description: 'Coffee',
    merchant: 'Cafe',
    type: 'expense',
  });

  const body = await listTransactionsForTest();

  expect(body.totals).toMatchObject({
    income: 0,
    expenses: 25,
    internalMovement: 300,
    investments: 400,
    net: -25,
  });
});

test('account sets scope transaction pages, totals, analytics and bulk categorization', async () => {
  const ids = ['One', 'Two', 'Three'].map((name) =>
    insertRow('accounts', { name, institution: 'Bank', type: 'checking' }),
  );
  for (const [index, accountId] of ids.entries()) {
    insertLegacyFixture('transactions', {
      accountId,
      date: '2026-06-10',
      amount: -(index + 1) * 10,
      description: `Purchase ${index}`,
      type: 'expense',
    });
  }
  const accountIds = [ids[0]!, ids[2]!];
  const result = await caller.transactions.list({ accountIds, limit: 1 });
  expect(result.totalCount).toBe(2);
  expect(result.totals.expenses).toBe(40);
  expect(result.transactions).toHaveLength(1);
  const second = await caller.transactions.list({ accountIds, limit: 1, offset: 1 });
  expect(
    new Set([...result.transactions, ...second.transactions].map((row) => row.account?.id)),
  ).toEqual(new Set(accountIds));
  expect((await caller.analytics.report({ accountIds })).summary.expenses).toBe(40);
  const selectedSpending = (await caller.analytics.report({ accountIds })).spendingExplorer;
  expect(selectedSpending.amountCents).toBe(4000);
  expect(selectedSpending.transactionIds).toHaveLength(2);
  expect((await caller.transactions.list({ accountIds: [] })).totalCount).toBe(0);
  expect((await caller.analytics.report({ accountIds: [] })).summary.transactionCount).toBe(0);
  expect((await caller.transactions.list()).totalCount).toBe(3);
  expect((await caller.transactions.list({ accountIds: [ids[0]!, ids[0]!] })).totalCount).toBe(1);
  const categoryId = insertRow('categories', { name: 'Selected only', type: 'expense' });
  expect(
    (await caller.transactions.categorizeMatching({ query: { accountIds: [] }, categoryId })).count,
  ).toBe(0);
  expect(
    (await caller.transactions.categorizeMatching({ query: { accountIds }, categoryId })).count,
  ).toBe(2);
  expect(
    (await caller.transactions.list({ accountIds: [ids[1]!] })).transactions[0]?.category,
  ).toBeNull();
  await expect(caller.transactions.list({ accountIds: [-1] })).rejects.toThrow();
});

test('Analytics measures retained activity and explains the difference from net cash flow', async () => {
  const cash = Number(insertRow('accounts', { name: 'Checking', type: 'checking' }));
  const card = Number(insertRow('accounts', { name: 'Card', type: 'credit' }));
  const fund = Number(insertRow('accounts', { name: 'Fund', type: 'retirement' }));
  const accountIds = [cash, card, fund];
  const add = (
    accountId: number,
    date: string,
    amountCents: number,
    description: string,
    transactionKind = 'activity',
  ) =>
    insertRow('ledgerTransactions', {
      accountId,
      ledgerTransactionId: crypto.randomUUID(),
      date,
      amountCents,
      description,
      transactionKind,
    });
  insertRow('ledgerBalances', { accountId: cash, month: '2026-03', balanceCents: 10000000 });
  insertRow('ledgerBalances', { accountId: fund, month: '2026-03', balanceCents: 5000000 });
  add(cash, '2026-03-01', 100000, 'Pay');
  add(cash, '2026-03-12', -40000, 'Rent');
  add(cash, '2026-03-15', -20000, 'To retirement', 'internal_transfer');
  add(fund, '2026-03-15', 20000, 'Funds received', 'internal_transfer');
  add(fund, '2026-03-16', 5000, 'Employee contribution', 'investment');
  add(fund, '2026-03-16', 500, 'Dividend reinvestment', 'investment');
  add(fund, '2026-03-16', -9000, 'Security trade', 'investment');
  add(card, '2026-03-18', -15000, 'Dining');
  add(cash, '2026-03-21', -10000, 'Pay card', 'card_payment');
  add(card, '2026-03-21', 10000, 'Payment', 'card_payment');
  add(cash, '2026-04-01', 50000, 'Pay');
  add(cash, '2026-04-02', -60000, 'Rent');
  add(fund, '2026-04-02', -5000, 'Funds transferred', 'investment');
  add(cash, '2026-05-02', -1000, 'Dining');

  const report = await caller.analytics.report({ accountIds, groupMode: 'Monthly' });
  expect(report.cashFlow[0]).toMatchObject({
    income: 1000,
    expenses: 550,
    net: 450,
    savings: {
      cash: 300,
      contributions: 250,
      retained: 550,
      rate: 0.55,
      difference: 100,
      nonCashAdjustment: 150,
      otherCash: -300,
    },
  });
  expect(report.cashFlow[1]!.savings).toMatchObject({
    cash: -100,
    contributions: -50,
    retained: -150,
    rate: -0.3,
  });
  expect(report.cashFlow[2]!.savings).toMatchObject({ retained: -10, rate: null });
  expect(report.summary.savings).toMatchObject({ retained: 390, rate: 390 / 1500 });
  const quarterly = await caller.analytics.report({
    accountIds,
    groupMode: 'Quarterly',
    includeTransactions: false,
  });
  expect(quarterly.summary).toEqual(report.summary);
  expect(quarterly.cashFlow).toHaveLength(2);
  expect(quarterly.cashFlow[0]).toMatchObject({
    label: 'Q1 2026',
    startDate: '2026-01-01',
    endDate: '2026-03-31',
    savings: report.cashFlow[0]!.savings,
  });
  const partial = await caller.analytics.report({
    accountIds: [cash],
    startDate: '2026-03-15',
    endDate: '2026-03-21',
  });
  expect(partial.summary.savings).toMatchObject({ cash: -300, contributions: 0, rate: null });
  expect((await caller.analytics.report({ accountIds: [] })).cashFlow).toEqual([]);
});

test('trpc analytics report aggregates backend-owned cashflow semantics', async () => {
  const checkingId = insertRow('accounts', {
    name: 'Checking',
    institution: 'Local Bank',
    type: 'checking',
  });
  insertRow('accounts', {
    name: 'Vanguard Brokerage',
    institution: 'Vanguard',
    type: 'investment',
  });
  const diningId = insertRow('categories', {
    name: 'Dining',
    type: 'expense',
    color: '#f97316',
  });
  const incomeId = insertRow('categories', {
    name: 'Income',
    type: 'income',
    color: '#22c55e',
  });

  const cafeId = insertLegacyFixture('transactions', {
    accountId: checkingId,
    date: '2026-06-10',
    amount: -25,
    description: 'Cafe',
    merchant: 'Blue Cafe',
    type: 'expense',
  });
  await updateTransactionForTest(cafeId, { categoryId: diningId });
  const payrollId = insertLegacyFixture('transactions', {
    accountId: checkingId,
    date: '2026-06-15',
    amount: 1000,
    description: 'Payroll',
    merchant: 'ACME Payroll',
    type: 'income',
  });
  await updateTransactionForTest(payrollId, { categoryId: incomeId });
  insertLegacyFixture('transactions', {
    accountId: checkingId,
    date: '2026-06-16',
    amount: -400,
    description: 'VANGUARD BROKERAGE TRANSFER',
    merchant: 'Vanguard',
    type: 'expense',
  });

  const report = await caller.analytics.report({
    startDate: '2026-06-01',
    endDate: '2026-06-30',
    groupMode: 'Monthly',
  });

  expect(report.summary).toMatchObject({
    income: 1000,
    expenses: 25,
    investments: 400,
    net: 975,
    transactionCount: 3,
  });
  expect(report.cashFlow).toEqual([
    expect.objectContaining({
      key: '2026-06',
      income: 1000,
      expenses: 25,
      net: 975,
      categoryAmounts: { Dining: 25 },
    }),
  ]);
  expect(report.spendingByCategory).toEqual([
    expect.objectContaining({ id: String(diningId), name: 'Dining', amount: 25 }),
  ]);
  expect(report.spendingExplorer).toMatchObject({ amountCents: 2500, transactionIds: [cafeId] });
  const overview = await caller.analytics.report({ ...report.input, includeTransactions: false });
  expect(overview).toEqual({ ...report, transactions: [], analysisTransactionIds: [] });
  expect(report.analysisTransactionIds.sort()).toEqual([Number(cafeId), Number(payrollId)].sort());
  expect(report.transactions.find((row) => row.id === cafeId)).toMatchObject({
    label: 'Blue Cafe',
    amount: -25,
  });
  expect(Object.keys(report.transactions.find((row) => row.id === cafeId)!).sort()).toEqual([
    'accountId',
    'amount',
    'categoryId',
    'date',
    'id',
    'label',
    'ledgerTransactionId',
    'notes',
  ]);
  expect(report).not.toHaveProperty('analysisTransactions');
  expect(
    report.analysisTransactionIds.every((id) => report.transactions.some((row) => row.id === id)),
  ).toBe(true);
  expect(
    report.investments
      .flatMap((row) => row.transactionIds)
      .every((id) => !report.analysisTransactionIds.includes(id)),
  ).toBe(true);
  expect(report.spendingExplorer.children[0]).toMatchObject({
    name: 'Dining',
    amountCents: 2500,
    children: [expect.objectContaining({ name: 'Blue Cafe', transactionIds: [cafeId] })],
  });
  expect(
    (await caller.analytics.report({ startDate: '2026-07-01', endDate: '2026-07-31' }))
      .spendingExplorer.amountCents,
  ).toBe(0);
  expect(report.topMerchants).toEqual([
    expect.objectContaining({ name: 'Blue Cafe', amount: 25, count: 1 }),
  ]);
  expect(report.incomeStreams).toEqual([
    expect.objectContaining({ name: 'ACME Payroll', amount: 1000, count: 1 }),
  ]);
  expect(report.incomeByCategory).toEqual([
    { id: String(incomeId), name: 'Income', amount: 1000, transactionIds: [Number(payrollId)] },
  ]);
  expect(
    await caller.analytics.spendingExplorer({ startDate: '2026-06-01', endDate: '2026-06-30' }),
  ).toEqual(report.spendingExplorer);
  expect(report.investments).toEqual([expect.objectContaining({ key: '2026-06', amount: 400 })]);

  const diningOnly = await caller.analytics.report({
    categoryFilterIds: [diningId],
    categoryFilterMode: 'include',
  });
  expect(diningOnly.summary).toMatchObject({ income: 0, expenses: 25, net: -25 });
  expect(diningOnly.summary.savings).toMatchObject({ cash: -25, retained: -25, rate: null });
  expect(diningOnly.incomeByCategory).toEqual([]);
  expect(diningOnly.spendingExplorer.amountCents).toBe(2500);
  expect(
    (
      await caller.analytics.report({
        categoryFilterIds: [diningId],
        categoryFilterMode: 'exclude',
      })
    ).spendingExplorer.amountCents,
  ).toBe(0);
});

test('app transactions endpoint supports column sort keys', async () => {
  const checkingId = insertRow('accounts', {
    name: 'Checking',
    institution: 'Local Bank',
    type: 'checking',
  });
  const savingsId = insertRow('accounts', {
    name: 'Savings',
    institution: 'Local Bank',
    type: 'savings',
  });
  const groceriesId = insertRow('categories', { name: 'Groceries', type: 'expense' });
  const travelId = insertRow('categories', { name: 'Travel', type: 'expense' });

  const betaId = insertLegacyFixture('transactions', {
    accountId: savingsId,
    date: '2026-06-15',
    amount: -20,
    description: 'Beta merchant',
    type: 'expense',
  });
  await updateTransactionForTest(betaId, { categoryId: travelId });

  const alphaId = insertLegacyFixture('transactions', {
    accountId: checkingId,
    date: '2026-06-16',
    amount: -10,
    description: 'Alpha merchant',
    type: 'expense',
  });
  await updateTransactionForTest(alphaId, { categoryId: groceriesId });

  const descriptionAsc = (await listTransactionsForTest({ sortBy: 'description_asc' })) as {
    transactions: Array<{ description: string }>;
  };
  const accountDesc = (await listTransactionsForTest({ sortBy: 'account_desc' })) as {
    transactions: Array<{ account: { name: string } }>;
  };
  const categoryDesc = (await listTransactionsForTest({ sortBy: 'category_desc' })) as {
    transactions: Array<{ category: { name: string } }>;
  };

  expect(descriptionAsc.transactions.map((transaction) => transaction.description)).toEqual([
    'Alpha merchant',
    'Beta merchant',
  ]);
  expect(accountDesc.transactions.map((transaction) => transaction.account.name)).toEqual([
    'Savings',
    'Checking',
  ]);
  expect(categoryDesc.transactions.map((transaction) => transaction.category.name)).toEqual([
    'Travel',
    'Groceries',
  ]);
});

test('app transactions endpoint filters uncategorized transactions by missing or explicit uncategorized category', async () => {
  const accountId = insertRow('accounts', {
    name: 'Checking',
    institution: 'Local Bank',
    type: 'checking',
  });
  const uncategorizedId = insertRow('categories', { name: 'Uncategorized', type: 'expense' });
  const foodId = insertRow('categories', { name: 'Food', type: 'expense' });

  const missingCategoryId = insertLegacyFixture('transactions', {
    accountId,
    date: '2026-06-14',
    amount: -10,
    description: 'Missing category',
    type: 'expense',
  });
  const explicitUncategorizedId = insertLegacyFixture('transactions', {
    accountId,
    date: '2026-06-15',
    amount: -20,
    description: 'Explicit uncategorized',
    type: 'expense',
  });
  await updateTransactionForTest(explicitUncategorizedId, { categoryId: uncategorizedId });
  const categorizedId = insertLegacyFixture('transactions', {
    accountId,
    date: '2026-06-16',
    amount: -30,
    description: 'Categorized',
    type: 'expense',
  });
  await updateTransactionForTest(categorizedId, { categoryId: foodId });

  const body = await listTransactionsForTest({ categoryId: 'uncategorized' });

  expect(
    body.transactions.map((transaction: { description: string }) => transaction.description),
  ).toEqual(['Explicit uncategorized', 'Missing category']);
  expect(body.transactions.map((transaction: { id: number }) => transaction.id)).toEqual([
    explicitUncategorizedId,
    missingCategoryId,
  ]);
});

test('app transactions search includes notes', async () => {
  const accountId = insertRow('accounts', {
    name: 'Checking',
    institution: 'Local Bank',
    type: 'checking',
  });

  const transactionId = insertLegacyFixture('transactions', {
    accountId,
    date: '2026-06-16',
    amount: -12,
    description: 'Card purchase',
    merchant: 'Store',
    type: 'expense',
  });
  await updateTransactionForTest(transactionId, { notes: 'reimbursable team lunch' });

  const body = await listTransactionsForTest({ search: 'reimbursable' });

  expect(body.transactions.map((transaction: { notes: string }) => transaction.notes)).toEqual([
    'reimbursable team lunch',
  ]);
});

test('app transactions search includes signed and unsigned amounts with optional thousands separators', async () => {
  const accountId = insertRow('accounts', {
    name: 'Checking',
    institution: 'Local Bank',
    type: 'checking',
  });

  insertLegacyFixture('transactions', {
    accountId,
    date: '2026-06-17',
    amount: -1234.56,
    description: 'Large expense',
    type: 'expense',
  });
  insertLegacyFixture('transactions', {
    accountId,
    date: '2026-06-18',
    amount: 1234.56,
    description: 'Large income',
    type: 'income',
  });
  insertLegacyFixture('transactions', {
    accountId,
    date: '2026-06-19',
    amount: -12.34,
    description: 'Small expense',
    type: 'expense',
  });

  const unsignedWithoutSeparator = await listTransactionsForTest({ search: '1234.56' });
  const unsignedWithSeparator = await listTransactionsForTest({ search: '1,234.56' });
  const signedNegative = await listTransactionsForTest({ search: '-1234.56' });

  expect(
    unsignedWithoutSeparator.transactions.map(
      (transaction: { description: string }) => transaction.description,
    ),
  ).toEqual(['Large income', 'Large expense']);
  expect(
    unsignedWithSeparator.transactions.map(
      (transaction: { description: string }) => transaction.description,
    ),
  ).toEqual(['Large income', 'Large expense']);
  expect(
    signedNegative.transactions.map(
      (transaction: { description: string }) => transaction.description,
    ),
  ).toEqual(['Large expense']);
});

test('app transactions search requires all terms to match', async () => {
  const accountId = insertRow('accounts', {
    name: 'Checking',
    institution: 'Local Bank',
    type: 'checking',
  });

  insertLegacyFixture('transactions', {
    accountId,
    date: '2026-06-17',
    amount: -930,
    description: 'Check 1234',
    type: 'expense',
  });
  insertLegacyFixture('transactions', {
    accountId,
    date: '2026-06-18',
    amount: -930,
    description: 'Online transfer',
    type: 'expense',
  });
  insertLegacyFixture('transactions', {
    accountId,
    date: '2026-06-19',
    amount: -120,
    description: 'Check 5678',
    type: 'expense',
  });

  const body = await listTransactionsForTest({ search: 'check 930.00' });

  expect(
    body.transactions.map((transaction: { description: string }) => transaction.description),
  ).toEqual(['Online transfer', 'Check 1234']);
});

test('app transactions search supports quoted phrase terms', async () => {
  const accountId = insertRow('accounts', {
    name: 'Checking',
    institution: 'Local Bank',
    type: 'checking',
  });

  insertLegacyFixture('transactions', {
    accountId,
    date: '2026-06-17',
    amount: -9000,
    description: 'Customer Withdrawal Image',
    type: 'expense',
  });
  insertLegacyFixture('transactions', {
    accountId,
    date: '2026-06-18',
    amount: -9000,
    description: 'Customer Deposit Image',
    type: 'expense',
  });

  const body = await listTransactionsForTest({ search: '"customer withdrawal" 9000' });

  expect(
    body.transactions.map((transaction: { description: string }) => transaction.description),
  ).toEqual(['Customer Withdrawal Image']);
});

test('app transactions ignore legacy category and notes columns without annotations', async () => {
  const accountId = insertRow('accounts', {
    name: 'Checking',
    institution: 'Local Bank',
    type: 'checking',
  });
  const categoryId = insertRow('categories', { name: 'Legacy Category', type: 'expense' });
  insertLegacyFixture('transactions', {
    accountId,
    categoryId,
    date: '2026-06-16',
    amount: -12,
    description: 'Legacy row',
    merchant: 'Store',
    notes: 'legacy-only-note',
    type: 'expense',
  });

  const body = await listTransactionsForTest();
  expect(body.transactions[0].category).toBeNull();
  expect(body.transactions[0].notes).toBeNull();

  const categoryFiltered = await listTransactionsForTest({ categoryId });
  expect(categoryFiltered.transactions).toEqual([]);

  const searchFiltered = await listTransactionsForTest({ search: 'legacy-only-note' });
  expect(searchFiltered.transactions).toEqual([]);
});

test('app transaction updates store category and notes only as annotations', async () => {
  const accountId = insertRow('accounts', {
    name: 'Checking',
    institution: 'Local Bank',
    type: 'checking',
  });
  const categoryId = insertRow('categories', { name: 'Groceries', type: 'expense' });
  const transactionId = insertLegacyFixture('transactions', {
    accountId,
    date: '2026-06-16',
    amount: -12,
    description: 'Card purchase',
    merchant: 'Store',
    type: 'expense',
  });

  await updateTransactionForTest(transactionId, {
    categoryId,
    notes: 'annotation-only',
  });

  const transaction = getDb()
    .prepare('SELECT categoryId, notes FROM transactions WHERE id = ?')
    .get(transactionId) as {
    categoryId: number | null;
    notes: string | null;
  };
  expect(transaction.categoryId).toBeNull();
  expect(transaction.notes).toBeNull();

  const body = await listTransactionsForTest({ search: 'annotation-only' });
  expect(body.transactions[0].category.id).toBe(categoryId);
  expect(body.transactions[0].notes).toBe('annotation-only');
});

test('transaction annotations survive transaction row rebuild', async () => {
  const accountId = insertRow('accounts', {
    name: 'Checking',
    institution: 'Local Bank',
    type: 'checking',
  });
  const categoryId = insertRow('categories', { name: 'Groceries', type: 'expense' });
  const transactionId = insertLegacyFixture('transactions', {
    accountId,
    date: '2026-06-16',
    amount: -12,
    description: 'Card purchase',
    merchant: 'Store',
    type: 'expense',
  });

  await updateTransactionForTest(transactionId, {
    categoryId,
    notes: 'household groceries',
  });

  const annotation = getDb().prepare('SELECT * FROM transactionAnnotations').get() as {
    ledgerTransactionId: string;
    categoryId: number;
    notes: string;
  };
  expect(annotation.categoryId).toBe(categoryId);
  expect(annotation.notes).toBe('household groceries');

  getDb().prepare('DELETE FROM transactions WHERE id = ?').run(transactionId);
  insertLegacyFixture('transactions', {
    accountId,
    ledgerTransactionId: annotation.ledgerTransactionId,
    date: '2026-06-16',
    amount: -12,
    description: 'Card purchase',
    merchant: 'Store',
    type: 'expense',
  });

  const body = await listTransactionsForTest();
  expect(body.transactions[0].category.id).toBe(categoryId);
  expect(body.transactions[0].notes).toBe('household groceries');
});

test('app transactions endpoint reads and annotates ledger rows without legacy transaction rows', async () => {
  const accountId = Number(
    insertRow('accounts', {
      name: 'Checking',
      institution: 'Local Bank',
      type: 'checking',
    }),
  );
  const categoryId = Number(insertRow('categories', { name: 'Dining', type: 'expense' }));
  const transactionId = Number(
    insertLegacyFixture('transactions', {
      accountId,
      date: '2026-06-16',
      amount: -12.34,
      description: 'Ledger Cafe',
      merchant: 'Cafe',
      originalDescription: 'POS LEDGER CAFE',
      type: 'expense',
      status: 'cleared',
    }),
  );

  await updateTransactionForTest(transactionId, {
    categoryId,
    notes: 'before legacy delete',
  });

  const beforeDelete = await listTransactionsForTest({ search: 'Ledger Cafe' });
  expect(beforeDelete.transactions).toHaveLength(1);
  const ledgerTransactionId = beforeDelete.transactions[0].ledgerTransactionId;
  expect(ledgerTransactionId.startsWith('txn_')).toBe(true);

  getDb().prepare('DELETE FROM transactions WHERE id = ?').run(transactionId);

  const ledgerOnly = await listTransactionsForTest({ search: 'Ledger Cafe' });
  expect(ledgerOnly.transactions).toHaveLength(1);
  expect(ledgerOnly.transactions[0]).toMatchObject({
    ledgerTransactionId,
    account: {
      id: accountId,
      name: 'Checking',
    },
    category: {
      id: categoryId,
      name: 'Dining',
    },
    amount: -12.34,
    notes: 'before legacy delete',
  });
  expect(
    (getDb().prepare('SELECT COUNT(*) AS count FROM transactions').get() as { count: number })
      .count,
  ).toBe(0);

  await updateTransactionForTest(ledgerOnly.transactions[0].id, {
    notes: 'ledger-only annotation',
  });
  const updated = await listTransactionsForTest({ search: 'ledger-only annotation' });
  expect(updated.transactions).toHaveLength(1);
  expect(updated.transactions[0].ledgerTransactionId).toBe(ledgerTransactionId);
});

test('trpc transactions procedures read and categorize transactions', async () => {
  const accountId = insertRow('accounts', {
    name: 'Checking',
    type: 'checking',
    currentBalance: 0,
  });
  const categoryId = insertRow('categories', { name: 'Food', type: 'expense' });
  const transactionId = Number(
    insertLegacyFixture('transactions', {
      accountId,
      date: '2026-06-02',
      amount: -18.25,
      description: 'TRPC Cafe',
      type: 'expense',
      status: 'cleared',
    }),
  );

  const before = await caller.transactions.list({ search: 'TRPC Cafe', limit: 1 });
  expect(before.transactions).toHaveLength(1);
  expect(before.totalCount).toBe(1);
  expect(before.hasMore).toBe(false);
  expect(before.nextOffset).toBeNull();
  expect(before.transactions[0].category).toBeNull();

  await caller.transactions.categorize({
    transactionIds: [transactionId],
    categoryId,
  });

  const after = await caller.transactions.list({ search: 'TRPC Cafe', limit: 1 });
  expect(after.transactions).toHaveLength(1);
  expect(after.transactions[0].category?.id).toBe(categoryId);
});

test('trpc transactions categorize matching applies to the full filtered result set', async () => {
  const accountId = insertRow('accounts', {
    name: 'Checking',
    type: 'checking',
    currentBalance: 0,
  });
  const categoryId = insertRow('categories', { name: 'Coffee', type: 'expense' });
  insertLegacyFixture('transactions', {
    accountId,
    date: '2026-06-03',
    amount: -4.25,
    description: 'Bulk Coffee One',
    type: 'expense',
    status: 'cleared',
  });
  insertLegacyFixture('transactions', {
    accountId,
    date: '2026-06-04',
    amount: -5.75,
    description: 'Bulk Coffee Two',
    type: 'expense',
    status: 'cleared',
  });
  insertLegacyFixture('transactions', {
    accountId,
    date: '2026-06-05',
    amount: -18.25,
    description: 'Unmatched Lunch',
    type: 'expense',
    status: 'cleared',
  });

  const previewPage = await caller.transactions.list({ search: 'Bulk Coffee', limit: 1 });
  expect(previewPage.transactions).toHaveLength(1);
  expect(previewPage.totalCount).toBe(2);

  const result = await caller.transactions.categorizeMatching({
    query: { search: 'Bulk Coffee' },
    categoryId,
  });
  expect(result.ok).toBe(true);
  expect(result.count).toBe(2);
  expect(result.undoOperation).toMatchObject({
    categoryName: 'Coffee',
    count: 2,
  });
  expect(typeof result.undoOperation?.id).toBe('number');

  const pendingUndo = await caller.transactions.latestCategoryUndo();
  expect(pendingUndo).toEqual(result.undoOperation);

  const matching = await caller.transactions.list({ search: 'Bulk Coffee' });
  expect(matching.transactions).toHaveLength(2);
  expect(
    matching.transactions.every((transaction) => transaction.category?.id === categoryId),
  ).toBe(true);

  const unmatched = await caller.transactions.list({ search: 'Unmatched Lunch' });
  expect(unmatched.transactions).toHaveLength(1);
  expect(unmatched.transactions[0].category).toBeNull();

  const undo = await caller.transactions.restoreCategories({
    undoOperationId: result.undoOperation?.id ?? 0,
  });
  expect(undo).toEqual({ ok: true, count: 2 });
  expect(await caller.transactions.latestCategoryUndo()).toBeNull();

  const restored = await caller.transactions.list({ search: 'Bulk Coffee' });
  expect(restored.transactions).toHaveLength(2);
  expect(restored.transactions.every((transaction) => transaction.category === null)).toBe(true);
});

test('trpc transactions categorization coverage summarizes categorized count and money', async () => {
  const accountId = Number(
    insertRow('accounts', { name: 'Checking', type: 'checking', currentBalance: 0 }),
  );
  const archivedAccountId = Number(
    insertRow('accounts', {
      name: 'Archived Checking',
      type: 'checking',
      currentBalance: 0,
      status: 'archived',
    }),
  );
  const foodCategoryId = Number(insertRow('categories', { name: 'Food', type: 'expense' }));
  const uncategorizedCategoryId = Number(
    insertRow('categories', { name: 'Uncategorized', type: 'expense' }),
  );
  const now = new Date().toISOString();
  const insertLedger = (ledgerTransactionId: string, amountCents: number, account = accountId) => {
    insertRow('ledgerTransactions', {
      ledgerTransactionId,
      accountId: account,
      date: '2026-06-01',
      amountCents,
      description: ledgerTransactionId,
      type: amountCents >= 0 ? 'income' : 'expense',
      transactionKind: 'activity',
      createdAt: now,
    });
  };

  insertLedger('coverage_food', -1000);
  insertLedger('coverage_uncategorized', -2500);
  insertLedger('coverage_null', 3000);
  insertLedger('coverage_archived', -5000, archivedAccountId);
  insertRow('transactionAnnotations', {
    ledgerTransactionId: 'coverage_food',
    categoryId: foodCategoryId,
    createdAt: now,
    updatedAt: now,
  });
  insertRow('transactionAnnotations', {
    ledgerTransactionId: 'coverage_uncategorized',
    categoryId: uncategorizedCategoryId,
    createdAt: now,
    updatedAt: now,
  });
  insertRow('transactionAnnotations', {
    ledgerTransactionId: 'coverage_archived',
    categoryId: foodCategoryId,
    createdAt: now,
    updatedAt: now,
  });

  const coverage = await caller.transactions.categorizationCoverage();

  expect(coverage).toEqual({
    totalCount: 3,
    categorizedCount: 1,
    uncategorizedCount: 2,
    transactionPercent: 1 / 3,
    totalAmountCents: 6500,
    categorizedAmountCents: 1000,
    uncategorizedAmountCents: 5500,
    amountPercent: 1000 / 6500,
  });
});

test('trpc budgets and import profiles expose typed crud', async () => {
  const categoryId = Number(insertRow('categories', { name: 'Food', type: 'expense' }));

  const set = (await caller.budgets.set({ categoryId, month: '2026-06', amount: 450 })) as {
    id: number;
  };
  const budgetId = Number(set.id);
  expect(Number.isFinite(budgetId)).toBe(true);
  expect(await caller.budgets.list({ month: '2026-06' })).toEqual([
    expect.objectContaining({ id: budgetId, categoryId, month: '2026-06', amount: 450 }),
  ]);
  await caller.budgets.delete({ id: budgetId });
  expect(await caller.budgets.list({ month: '2026-06' })).toEqual([]);

  const profile = await caller.importProfiles.upsert({
    headerSignature: 'trpc-profile',
    profileName: 'TRPC Profile',
    profileJson: JSON.stringify({ name: 'TRPC Profile' }),
    mappingJson: JSON.stringify({ dateColumn: 'Date' }),
    lastAccountId: null,
  });
  await caller.importProfiles.upsert({
    headerSignature: 'trpc-profile',
    profileName: 'TRPC Profile Updated',
    profileJson: JSON.stringify({ name: 'TRPC Profile Updated' }),
    mappingJson: JSON.stringify({ dateColumn: 'Posted' }),
    lastAccountId: null,
  });
  expect(await caller.importProfiles.list()).toEqual([
    expect.objectContaining({
      id: profile.id,
      headerSignature: 'trpc-profile',
      profileName: 'TRPC Profile Updated',
    }),
  ]);
});

test('trpc budgeting report computes period actuals and variance on the backend', async () => {
  const checkingId = insertRow('accounts', {
    name: 'Checking',
    institution: 'Local Bank',
    type: 'checking',
  });
  insertRow('accounts', {
    name: 'Vanguard Brokerage',
    institution: 'Vanguard',
    type: 'investment',
  });
  const diningId = Number(
    insertRow('categories', {
      name: 'Dining',
      type: 'expense',
      color: '#f97316',
    }),
  );
  const incomeId = Number(
    insertRow('categories', {
      name: 'Income',
      type: 'income',
    }),
  );
  await caller.budgets.set({ categoryId: diningId, month: '2026-06', amount: 100 });

  const cafeId = insertLegacyFixture('transactions', {
    accountId: checkingId,
    date: '2026-06-10',
    amount: -126,
    description: 'Cafe',
    merchant: 'Blue Cafe',
    type: 'expense',
  });
  await updateTransactionForTest(cafeId, { categoryId: diningId });
  const payrollId = insertLegacyFixture('transactions', {
    accountId: checkingId,
    date: '2026-06-15',
    amount: 1000,
    description: 'Payroll',
    merchant: 'ACME Payroll',
    type: 'income',
  });
  await updateTransactionForTest(payrollId, { categoryId: incomeId });
  insertLegacyFixture('transactions', {
    accountId: checkingId,
    date: '2026-06-16',
    amount: -400,
    description: 'VANGUARD BROKERAGE TRANSFER',
    merchant: 'Vanguard',
    type: 'expense',
  });

  const report = await caller.budgets.report({
    startDate: '2026-06-01',
    endDate: '2026-06-30',
    month: '2026-06',
  });

  expect(report.cashFlow).toMatchObject({
    income: 1000,
    expenses: 126,
    byCategory: { [String(diningId)]: 126 },
  });
  expect(report.summary).toMatchObject({
    income: 1000,
    expenses: 126,
    budgetRemaining: -26,
    unplannedCount: 0,
    overCount: 1,
  });
  expect(report.rows).toContainEqual(
    expect.objectContaining({
      actual: 126,
      budgetAmount: 100,
      variance: 26,
      status: 'over',
      category: expect.objectContaining({ id: diningId, name: 'Dining' }),
    }),
  );
});

test('ai categorization apply writes transaction annotations by ledger id', async () => {
  const oldCategoryId = Number(insertRow('categories', { name: 'Uncategorized', type: 'expense' }));
  const categoryId = Number(insertRow('categories', { name: 'Dining', type: 'expense' }));
  const accountId = Number(
    insertRow('accounts', {
      name: 'AI Test Checking',
      type: 'checking',
      currentBalance: 0,
    }),
  );
  insertRow('ledgerTransactions', {
    ledgerTransactionId: 'txn_ai_apply',
    accountId,
    date: '2026-06-01',
    amountCents: -1800,
    description: 'Cafe Test',
    merchant: 'Cafe Test',
    type: 'expense',
    transactionKind: 'activity',
    createdAt: new Date().toISOString(),
  });
  insertRow('transactionAnnotations', {
    ledgerTransactionId: 'txn_ai_apply',
    categoryId: oldCategoryId,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });

  const result = await caller.transactions.applyAiCategorization({
    suggestions: [{ transactionId: 'txn_ai_apply', categoryId }],
  });

  expect(result).toMatchObject({
    count: 1,
    requested: 1,
    appliedTransactionIds: ['txn_ai_apply'],
    skipped: [],
    undoOperation: {
      categoryName: 'Dining',
      count: 1,
    },
  });
  expect(
    getDb()
      .prepare('SELECT categoryId FROM transactionAnnotations WHERE ledgerTransactionId = ?')
      .get('txn_ai_apply'),
  ).toMatchObject({ categoryId });

  expect(result.undoOperation).not.toBeNull();
  await caller.transactions.restoreCategories({
    undoOperationId: result.undoOperation!.id,
  });
  expect(
    getDb()
      .prepare('SELECT categoryId FROM transactionAnnotations WHERE ledgerTransactionId = ?')
      .get('txn_ai_apply'),
  ).toMatchObject({ categoryId: oldCategoryId });
});

test('ai categorization apply reports skipped already categorized transactions', async () => {
  const oldCategoryId = Number(insertRow('categories', { name: 'Old Category', type: 'expense' }));
  const newCategoryId = Number(insertRow('categories', { name: 'New Category', type: 'expense' }));
  const accountId = Number(
    insertRow('accounts', {
      name: 'AI Test Checking',
      type: 'checking',
      currentBalance: 0,
    }),
  );
  insertRow('ledgerTransactions', {
    ledgerTransactionId: 'txn_ai_skip',
    accountId,
    date: '2026-06-01',
    amountCents: -1800,
    description: 'Already Done',
    merchant: 'Already Done',
    type: 'expense',
    transactionKind: 'activity',
    createdAt: new Date().toISOString(),
  });
  insertRow('transactionAnnotations', {
    ledgerTransactionId: 'txn_ai_skip',
    categoryId: oldCategoryId,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });

  const result = await caller.transactions.applyAiCategorization({
    suggestions: [{ transactionId: 'txn_ai_skip', categoryId: newCategoryId }],
  });

  expect(result).toMatchObject({
    count: 0,
    requested: 1,
    skipped: [{ transactionId: 'txn_ai_skip', reason: 'Already categorized' }],
  });
  expect(
    getDb()
      .prepare('SELECT categoryId FROM transactionAnnotations WHERE ledgerTransactionId = ?')
      .get('txn_ai_skip'),
  ).toMatchObject({ categoryId: oldCategoryId });
});

test('ai categorization preview includes both forms of uncategorized transactions', async () => {
  const previousOpenAiKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = '';
  const uncategorizedId = Number(
    insertRow('categories', { name: 'Uncategorized', type: 'expense' }),
  );
  const accountId = Number(
    insertRow('accounts', {
      name: 'AI Review Checking',
      type: 'checking',
      currentBalance: 0,
    }),
  );
  insertRow('ledgerTransactions', {
    ledgerTransactionId: 'txn_ai_empty',
    accountId,
    date: '2026-06-01',
    amountCents: -1000,
    description: 'Needs Review Coffee',
    merchant: 'Needs Review Coffee',
    type: 'expense',
    transactionKind: 'activity',
    createdAt: new Date().toISOString(),
  });
  insertRow('ledgerTransactions', {
    ledgerTransactionId: 'txn_ai_explicit_uncategorized',
    accountId,
    date: '2026-06-02',
    amountCents: -2000,
    description: 'Leave Uncategorized',
    merchant: 'Leave Uncategorized',
    type: 'expense',
    transactionKind: 'activity',
    createdAt: new Date().toISOString(),
  });
  insertRow('transactionAnnotations', {
    ledgerTransactionId: 'txn_ai_explicit_uncategorized',
    categoryId: uncategorizedId,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });

  try {
    const result = await caller.transactions.aiCategorizationPreview({ limit: 32 });

    expect(result).toMatchObject({
      configured: false,
      scanned: 2,
      groupCount: 2,
      reviewedGroupCount: 2,
    });
  } finally {
    if (previousOpenAiKey === undefined) {
      delete process.env.OPENAI_API_KEY;
    } else {
      process.env.OPENAI_API_KEY = previousOpenAiKey;
    }
  }
});

test('ai categorization auto-apply reports missing server key without categorizing', async () => {
  const previousOpenAiKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = '';
  const accountId = Number(
    insertRow('accounts', {
      name: 'AI Auto Checking',
      type: 'checking',
      currentBalance: 0,
    }),
  );
  insertRow('ledgerTransactions', {
    ledgerTransactionId: 'txn_ai_auto_no_key',
    accountId,
    date: '2026-06-03',
    amountCents: -2500,
    description: 'Auto Apply Coffee',
    merchant: 'Auto Apply Coffee',
    type: 'expense',
    transactionKind: 'activity',
    createdAt: new Date().toISOString(),
  });

  try {
    const result = await caller.transactions.autoApplyAiCategorization({ sort: 'count' });

    expect(result).toMatchObject({
      configured: false,
      scanned: 1,
      groupCount: 1,
      reviewedGroupCount: 0,
      unresolvedGroupCount: 1,
      appliedCount: 0,
      requested: 0,
      skippedCount: 0,
      undoOperation: null,
    });
    expect(
      getDb()
        .prepare('SELECT categoryId FROM transactionAnnotations WHERE ledgerTransactionId = ?')
        .get('txn_ai_auto_no_key'),
    ).toBeNull();
  } finally {
    if (previousOpenAiKey === undefined) {
      delete process.env.OPENAI_API_KEY;
    } else {
      process.env.OPENAI_API_KEY = previousOpenAiKey;
    }
  }
});

test('ai categorization auto-apply job reports progress without blocking on missing key', async () => {
  const previousOpenAiKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = '';
  const accountId = Number(
    insertRow('accounts', {
      name: 'AI Auto Job Checking',
      type: 'checking',
      currentBalance: 0,
    }),
  );
  insertRow('ledgerTransactions', {
    ledgerTransactionId: 'txn_ai_auto_job_no_key',
    accountId,
    date: '2026-06-04',
    amountCents: -2600,
    description: 'Auto Apply Job Coffee',
    merchant: 'Auto Apply Job Coffee',
    type: 'expense',
    transactionKind: 'activity',
    createdAt: new Date().toISOString(),
  });

  try {
    const job = await caller.transactions.startAutoApplyAiCategorization({ sort: 'count' });
    expect(['queued', 'running']).toContain(job.status);
    expect(job.sort).toBe('count');

    let finalJob = job;
    for (let attempt = 0; attempt < 10 && finalJob.status !== 'completed'; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      finalJob = await caller.transactions.autoApplyAiCategorizationJob({ jobId: job.id });
    }

    expect(finalJob).toMatchObject({
      status: 'completed',
      configured: false,
      scanned: 1,
      groupCount: 1,
      appliedCount: 0,
      requested: 0,
    });
  } finally {
    if (previousOpenAiKey === undefined) {
      delete process.env.OPENAI_API_KEY;
    } else {
      process.env.OPENAI_API_KEY = previousOpenAiKey;
    }
  }
});

test('ai categorization groups uncategorized transactions by merchant before model review', () => {
  const groups = groupTransactionsForAiCategorization([
    {
      id: 1,
      ledgerTransactionId: 'check_123',
      accountId: 1,
      accountName: 'Checking',
      accountInstitution: 'Bank',
      accountType: 'checking',
      date: '2026-06-01',
      amountCents: -20000,
      description: 'Check 123',
      merchant: 'Check 123',
      originalDescription: 'Check 123',
      originalCategory: null,
      transactionKind: 'activity',
    },
    {
      id: 2,
      ledgerTransactionId: 'check_124',
      accountId: 1,
      accountName: 'Checking',
      accountInstitution: 'Bank',
      accountType: 'checking',
      date: '2026-06-08',
      amountCents: -20000,
      description: 'Check 124',
      merchant: 'Check 124',
      originalDescription: 'Check 124',
      originalCategory: null,
      transactionKind: 'activity',
    },
    {
      id: 3,
      ledgerTransactionId: 'coffee_1',
      accountName: 'Checking',
      accountInstitution: 'Bank',
      accountType: 'checking',
      date: '2026-06-09',
      amountCents: -575,
      description: 'Starbucks #999',
      merchant: 'Starbucks #999',
      originalDescription: 'Starbucks #999',
      originalCategory: null,
      transactionKind: 'activity',
    },
  ]);

  expect(groups[0]).toMatchObject({
    merchantName: 'Checks · $200.00',
    transactionIds: ['check_124', 'check_123'],
    transactionCount: 2,
    totalAmount: -400,
    absoluteAmount: 400,
  });
  expect(groups[1]).toMatchObject({
    merchantName: 'Starbucks',
    transactionIds: ['coffee_1'],
    transactionCount: 1,
  });
});

test('check review groups use signed cents and account identity without collapsing occurrences', () => {
  const rows = [-7500, -7500, -7501, -150000, 7500, -7500].map((amountCents, index) => ({
    id: index + 1,
    ledgerTransactionId: `amount-check-${index}`,
    accountId: index === 5 ? 2 : 1,
    accountName: 'Same name',
    accountInstitution: 'Bank',
    accountType: 'checking',
    date: '2026-06-01',
    amountCents,
    description: `Check ${index + 1}*`,
    merchant: `Check ${index + 1}*`,
    originalDescription: null,
    originalCategory: null,
    transactionKind: 'activity',
  }));
  const groups = groupTransactionsForAiCategorization(rows);
  expect(groups).toHaveLength(5);
  expect(groups[0]!.transactionCount).toBe(2);
  expect(groups[0]!.merchantName).toBe('Checks · $75.00');
  expect(groups.flatMap((group) => group.transactionIds).sort()).toEqual(
    rows.map((row) => row.ledgerTransactionId).sort(),
  );
  expect(groups.some((group) => group.merchantName === 'Checks · +$75.00')).toBe(true);
  expect(
    groupTransactionsForAiCategorization(rows.map((row) => ({ ...row, accountId: undefined }))),
  ).toHaveLength(6);
});

test('history works without an AI key and automatic application remains undoable', async () => {
  const previous = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  try {
    const accountId = Number(insertRow('accounts', { name: 'Checking', type: 'checking' }));
    const categoryId = Number(insertRow('categories', { name: 'Food', type: 'expense' }));
    for (const id of ['history-old', 'history-new'])
      insertRow('ledgerTransactions', {
        ledgerTransactionId: id,
        accountId,
        date: '2026-06-01',
        amountCents: -1000,
        description: 'Specific Coffee',
        merchant: 'Specific Coffee',
        type: 'expense',
        transactionKind: 'activity',
      });
    upsertTransactionAnnotation('history-old', { categoryId });
    const preview = await caller.transactions.aiCategorizationPreview();
    expect(preview.suggestions[0]).toMatchObject({ source: 'history', categoryId });
    expect(
      getDb()
        .prepare(
          "SELECT categoryId FROM transactionAnnotations WHERE ledgerTransactionId='history-new'",
        )
        .get(),
    ).toBeNull();
    const result = await caller.transactions.autoApplyAiCategorization({});
    expect(result.appliedCount).toBe(1);
    expect(result.undoOperation).not.toBeNull();
    expect(
      getDb()
        .prepare(
          "SELECT categoryId FROM transactionAnnotations WHERE ledgerTransactionId='history-new'",
        )
        .get()?.categoryId,
    ).toBe(categoryId);
    await caller.transactions.restoreCategories({ undoOperationId: result.undoOperation!.id });
    expect(
      getDb()
        .prepare(
          "SELECT categoryId FROM transactionAnnotations WHERE ledgerTransactionId='history-new'",
        )
        .get()?.categoryId ?? null,
    ).toBeNull();
    expect(
      getDb()
        .prepare(
          "SELECT categoryId FROM transactionAnnotations WHERE ledgerTransactionId='history-old'",
        )
        .get()?.categoryId,
    ).toBe(categoryId);
  } finally {
    if (previous === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previous;
  }
});

test('a repeated check amount is not sufficient evidence to inherit its purpose', () => {
  const row = {
    id: 1,
    ledgerTransactionId: 'new-check',
    accountId: 1,
    accountName: 'Checking',
    accountInstitution: 'Bank',
    accountType: 'checking',
    date: '2026-06-01',
    amountCents: -7500,
    description: 'Check 123',
    merchant: 'Check 123',
    originalDescription: null,
    originalCategory: null,
    transactionKind: 'activity',
  };
  const categories = [
    { id: 1, name: 'Education', type: 'expense' },
    { id: 2, name: 'Housing', type: 'expense' },
  ] as Parameters<typeof matchHistoricalCategories>[1];
  const groups = groupTransactionsForAiCategorization([row]);
  const history = [
    { ...row, ledgerTransactionId: 'old-check', merchant: 'Check 122', categoryId: 1 },
  ];
  const matched = matchHistoricalCategories(groups, categories, history);
  expect(matched.suggestions).toHaveLength(0);
  expect(matched.questions).toHaveLength(1);
  expect(matched.unmatched).toHaveLength(0);
  for (const different of [{ accountId: 2 }, { amountCents: -7501 }, { amountCents: 7500 }]) {
    expect(
      matchHistoricalCategories(
        groups,
        categories,
        history.map((r) => ({ ...r, ...different })),
      ).suggestions,
    ).toHaveLength(0);
  }
  const conflict = matchHistoricalCategories(groups, categories, [
    ...history,
    { ...history[0]!, categoryId: 2 },
  ]);
  expect(conflict.questions).toHaveLength(1);
  expect(conflict.unmatched).toHaveLength(0);
  expect(conflict.suggestions).toHaveLength(0);
});

test('bank-decorated processors cannot inherit rent or gift labels from history', () => {
  for (const text of [
    'Venmo Payment Annie Weng',
    'VENMO DES:PAYMENT ID:123 INDN:TEST WEB',
    'Zelle payment from Test',
    'PAYPAL DES:INST XFER ID:123',
    'Cash App transfer',
    'Mobile deposit',
  ]) {
    const row = {
      id: 1,
      ledgerTransactionId: 'new',
      accountId: 1,
      accountName: 'Checking',
      accountInstitution: 'Bank',
      accountType: 'checking',
      date: '2026-06-01',
      amountCents: -1000,
      description: text,
      merchant: text,
      originalDescription: null,
      originalCategory: null,
      transactionKind: 'activity',
    };
    const categories = [{ id: 1, name: 'Housing', type: 'expense' }] as Parameters<
      typeof matchHistoricalCategories
    >[1];
    const result = matchHistoricalCategories(
      groupTransactionsForAiCategorization([row]),
      categories,
      [{ ...row, categoryId: 1 }],
    );
    expect(result.suggestions).toHaveLength(0);
    expect(result.questions).toHaveLength(1);
    expect(result.unmatched).toHaveLength(0);
  }
});

test('AI review includes explicit Uncategorized while preserving saved categories and notes', async () => {
  const previous = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  try {
    const accountId = Number(insertRow('accounts', { name: 'Checking', type: 'checking' }));
    const categoryId = Number(insertRow('categories', { name: 'Food', type: 'expense' }));
    const unknownId = Number(insertRow('categories', { name: 'Uncategorized', type: 'expense' }));
    for (const id of ['known', 'explicit', 'missing'])
      insertRow('ledgerTransactions', {
        ledgerTransactionId: id,
        accountId,
        date: '2026-06-01',
        amountCents: -1000,
        description: 'Specific Coffee',
        merchant: 'Specific Coffee',
        transactionKind: 'activity',
      });
    upsertTransactionAnnotation('known', { categoryId });
    upsertTransactionAnnotation('explicit', { categoryId: unknownId, notes: 'Keep note' });
    const before = getDb()
      .prepare('SELECT * FROM transactionAnnotations ORDER BY ledgerTransactionId')
      .all();
    const preview = await caller.transactions.aiCategorizationPreview();
    expect(preview.scanned).toBe(2);
    expect(preview.suggestions[0]?.transactionIds.sort()).toEqual(['explicit', 'missing']);
    expect(
      getDb().prepare('SELECT * FROM transactionAnnotations ORDER BY ledgerTransactionId').all(),
    ).toEqual(before);
    const applied = await caller.transactions.autoApplyAiCategorization({});
    expect(applied.appliedCount).toBe(2);
    expect(
      getDb()
        .prepare("SELECT notes FROM transactionAnnotations WHERE ledgerTransactionId='explicit'")
        .get()?.notes,
    ).toBe('Keep note');
    await caller.transactions.restoreCategories({ undoOperationId: applied.undoOperation!.id });
    expect(
      getDb()
        .prepare(
          "SELECT categoryId FROM transactionAnnotations WHERE ledgerTransactionId='explicit'",
        )
        .get()?.categoryId,
    ).toBe(unknownId);
    expect(
      getDb()
        .prepare(
          "SELECT categoryId FROM transactionAnnotations WHERE ledgerTransactionId='missing'",
        )
        .get()?.categoryId ?? null,
    ).toBeNull();
  } finally {
    if (previous === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previous;
  }
});

test('historical categories never imply internal transfer pairs or generic processor payees', () => {
  const row = {
    id: 1,
    ledgerTransactionId: 'new',
    accountId: 1,
    accountName: 'Checking',
    accountInstitution: 'Bank',
    accountType: 'checking',
    date: '2026-06-01',
    amountCents: -1000,
    description: 'Venmo',
    merchant: 'Venmo',
    originalDescription: null,
    originalCategory: null,
    transactionKind: 'activity',
  };
  const categories = [
    { id: 1, name: 'Food', type: 'expense' },
    { id: 2, name: 'Internal Transfer', type: 'internal_transfer' },
  ] as Parameters<typeof matchHistoricalCategories>[1];
  expect(
    matchHistoricalCategories(groupTransactionsForAiCategorization([row]), categories, [
      { ...row, categoryId: 1 },
    ]).suggestions,
  ).toHaveLength(0);
  const merchant = { ...row, merchant: 'Specific merchant' };
  expect(
    matchHistoricalCategories(groupTransactionsForAiCategorization([merchant]), categories, [
      { ...merchant, categoryId: 2 },
    ]).suggestions,
  ).toHaveLength(0);
});

test('history reuses confirmed income subcategories, not legacy broad income', () => {
  const row = {
    id: 1,
    ledgerTransactionId: 'new-pay',
    accountId: 1,
    accountName: 'Checking',
    accountInstitution: 'Bank',
    accountType: 'checking',
    date: '2026-06-01',
    amountCents: 150000,
    description: 'Example employer',
    merchant: 'Example employer',
    originalDescription: null,
    originalCategory: null,
    transactionKind: 'activity',
  };
  const categories = [
    { id: 1, name: 'Income', type: 'income', parentId: null },
    { id: 2, name: 'Payroll', type: 'income', parentId: 1 },
    { id: 3, name: 'Bonuses', type: 'income', parentId: 1 },
  ] as Parameters<typeof matchHistoricalCategories>[1];
  const groups = groupTransactionsForAiCategorization([row]);
  const broad = { ...row, ledgerTransactionId: 'old-income', categoryId: 1 };
  expect(matchHistoricalCategories(groups, categories, [broad])).toMatchObject({
    suggestions: [],
    questions: [],
    unmatched: groups,
  });
  const payroll = { ...row, ledgerTransactionId: 'old-payroll', categoryId: 2 };
  expect(
    matchHistoricalCategories(groups, categories, [broad, payroll]).suggestions[0],
  ).toMatchObject({ source: 'history', categoryId: 2 });
  expect(
    matchHistoricalCategories(groups, categories, [payroll, { ...row, categoryId: 3 }]).questions,
  ).toHaveLength(1);
});

test('transaction detail and scoped review share active ledger rows; category edits are backed up and guarded', async () => {
  const accountId = Number(insertRow('accounts', { name: 'Review checking', type: 'checking' }));
  const foodId = Number(insertRow('categories', { name: 'Food', type: 'expense' }));
  const shoppingId = Number(insertRow('categories', { name: 'Shopping', type: 'expense' }));
  for (const [index, amountCents] of [-1000, -1000, 1000].entries()) {
    insertRow('ledgerTransactions', {
      ledgerTransactionId: `related-${index}`,
      accountId,
      date: '2026-10-01',
      amountCents,
      description: 'Coffee Shop',
      merchant: 'Coffee Shop',
      transactionKind: 'activity',
      originalDescription: 'Original evidence',
    });
    upsertTransactionAnnotation(`related-${index}`, {
      categoryId: index === 0 ? foodId : shoppingId,
      notes: 'Keep note',
    });
  }
  const detail = await caller.transactions.details({ ledgerTransactionId: 'related-0' });
  expect(detail.related.map((row) => row.ledgerTransactionId)).toEqual(['related-1']);
  expect(detail.categoryNames).toEqual(['Food', 'Shopping']);
  expect(detail.transaction.originalDescription).toBe('Original evidence');
  const report = await caller.analytics.report({
    accountIds: [accountId],
    startDate: '2026-10-01',
    endDate: '2026-10-02',
  });
  expect(report).not.toHaveProperty('worthReviewing');
  const reviews = await caller.categories.reviewQueue({ filter: 'conflicts' });
  expect(reviews.groups).toHaveLength(1);
  expect(
    (await caller.categories.reviewDetail({ groupId: reviews.groups[0]!.id }))?.transactions,
  ).toHaveLength(2);
  const beforeLedger = getDb().prepare('SELECT * FROM ledgerTransactions ORDER BY id').all();
  const result = await caller.transactions.applyReviewedCategories({
    label: 'Reviewed coffee',
    changes: [{ ...detail.review, categoryId: shoppingId }],
  });
  expect(result.count).toBe(1);
  expect(result.undoOperation?.count).toBe(1);
  expect((await caller.backups.list()).backups.length).toBeGreaterThan(0);
  expect(getDb().prepare('SELECT * FROM ledgerTransactions ORDER BY id').all()).toEqual(
    beforeLedger,
  );
  expect(
    getDb()
      .prepare('SELECT notes FROM transactionAnnotations WHERE ledgerTransactionId = ?')
      .get('related-0')?.notes,
  ).toBe('Keep note');
  await expect(
    caller.transactions.applyReviewedCategories({
      label: 'Stale',
      changes: [{ ...detail.review, categoryId: foodId }],
    }),
  ).rejects.toThrow('changed');
  await caller.transactions.restoreCategories({ undoOperationId: result.undoOperation!.id });
  expect(
    (await caller.transactions.details({ ledgerTransactionId: 'related-0' })).selected.category?.id,
  ).toBe(foodId);
  const cleared = await caller.transactions.applyReviewedCategories({
    label: 'Clear category',
    changes: [{ ...detail.review, categoryId: null }],
  });
  expect(
    (await caller.transactions.details({ ledgerTransactionId: 'related-0' })).selected.category,
  ).toBeNull();
  await caller.transactions.restoreCategories({ undoOperationId: cleared.undoOperation!.id });
});

test('conservative category cleanup previews only evidenced unknowns and applies as one reversible annotation batch', async () => {
  const { previewConservativeCategoryCleanup } = await import('./categoryCleanup');
  const checking = Number(
    insertRow('accounts', { name: 'Checking', type: 'checking', last4: '1111' }),
  );
  const savings = Number(
    insertRow('accounts', { name: 'Savings', type: 'savings', last4: '2222' }),
  );
  const brokerage = Number(insertRow('accounts', { name: 'Brokerage', type: 'investment' }));
  const food = Number(insertRow('categories', { name: 'Food', type: 'expense' }));
  const unknown = Number(insertRow('categories', { name: 'Uncategorized', type: 'expense' }));
  const investment = Number(insertRow('categories', { name: 'Investment', type: 'investment' }));
  const payroll = Number(insertRow('categories', { name: 'Payroll', type: 'income' }));
  const transfer = Number(insertRow('categories', { name: 'Transfer', type: 'transfer' }));
  const put = (
    id: string,
    description: string,
    amountCents: number,
    accountId = checking,
    categoryId: number | null = null,
  ) => {
    insertRow('ledgerTransactions', {
      ledgerTransactionId: id,
      accountId,
      date: '2026-10-01',
      amountCents,
      description,
      merchant: description,
      transactionKind: 'activity',
    });
    if (categoryId !== null) upsertTransactionAnnotation(id, { categoryId, notes: 'Keep note' });
  };
  put('buy-one', 'VTSAX Buy Cash 1.000 100.00', -10000, brokerage);
  put('buy-two', 'VTSAX Buy Cash 1.000 100.00', -10000, brokerage, unknown);
  put('buy-saved', 'VTSAX Buy Cash 1.000 100.00', -10000, brokerage, food);
  put('tax', 'JOURNALED RSU US FEDERAL (Cash)', -1000, brokerage);
  put('fee', 'Service fee', -100, brokerage);
  put('fee-old', 'Service fee', -100, brokerage, investment);
  put('coffee-old', 'Specific Coffee', -500, checking, food);
  put('coffee', 'Specific Coffee', -500);
  put('venmo-old', 'Venmo Payment Test', -500, checking, food);
  put('venmo', 'Venmo Payment Test', -500, checking, unknown);
  put('check-old', 'Check 123', -7500, checking, food);
  put('check', 'Check 124', -7500);
  put('payroll', 'Employer PAYROLL123', 90000);
  put('p2p-payroll', 'Zelle payroll reimbursement', 90000);
  put('transfer-out', 'Online Banking transfer to CHK 1111 Confirmation# ABC123', -10000, savings);
  put('transfer-in', 'Online Banking transfer from SAV 2222 Confirmation# ABC123', 10000);
  put(
    'unpaired-transfer',
    'Online Banking transfer to CHK 1111 Confirmation# OTHER123',
    -10000,
    savings,
  );
  const facts = getDb().prepare('SELECT * FROM ledgerTransactions ORDER BY id').all();
  const annotations = getDb()
    .prepare(
      'SELECT ledgerTransactionId,categoryId,notes FROM transactionAnnotations ORDER BY ledgerTransactionId',
    )
    .all();
  const preview = previewConservativeCategoryCleanup();
  expect(preview.changes.map((row) => row.transactionId).sort()).toEqual([
    'buy-one',
    'buy-two',
    'coffee',
    'payroll',
    'transfer-in',
    'transfer-out',
  ]);
  expect(
    preview.candidates.find((row) => row.transaction.ledgerTransactionId === 'payroll')?.categoryId,
  ).toBe(payroll);
  expect(
    preview.candidates.find((row) => row.transaction.ledgerTransactionId === 'transfer-out')
      ?.categoryId,
  ).toBe(transfer);
  expect(
    getDb()
      .prepare(
        'SELECT ledgerTransactionId,categoryId,notes FROM transactionAnnotations ORDER BY ledgerTransactionId',
      )
      .all(),
  ).toEqual(annotations);
  const result = await caller.transactions.applyReviewedCategories({
    label: 'Conservative cleanup',
    changes: preview.changes,
  });
  expect(result.count).toBe(6);
  expect(result.undoOperation?.count).toBe(6);
  expect(getDb().prepare('SELECT * FROM ledgerTransactions ORDER BY id').all()).toEqual(facts);
  expect(
    getDb()
      .prepare("SELECT notes FROM transactionAnnotations WHERE ledgerTransactionId='buy-two'")
      .get()?.notes,
  ).toBe('Keep note');
  await caller.transactions.restoreCategories({ undoOperationId: result.undoOperation!.id });
  for (const before of annotations)
    expect(
      getDb()
        .prepare(
          'SELECT ledgerTransactionId,categoryId,notes FROM transactionAnnotations WHERE ledgerTransactionId=?',
        )
        .get(before.ledgerTransactionId),
    ).toEqual(before);
  expect(
    getDb()
      .prepare("SELECT categoryId FROM transactionAnnotations WHERE ledgerTransactionId='coffee'")
      .get()?.categoryId ?? null,
  ).toBeNull();
});

test('reviewed category changes are atomic, preserve notes and ledger facts, and undo as one operation', async () => {
  const { applyReviewedCategoryChanges } = await import('./transactions');
  const accountId = Number(insertRow('accounts', { name: 'Checking', type: 'checking' }));
  const incomeId = Number(insertRow('categories', { name: 'Income', type: 'income' }));
  const payrollId = Number(insertRow('categories', { name: 'Payroll', type: 'income' }));
  const giftsId = Number(insertRow('categories', { name: 'Gifts Received', type: 'income' }));
  const changes = ['reviewed-payroll', 'reviewed-gift'].map((transactionId, index) => {
    const expected = {
      accountId,
      date: '2026-01-01',
      amountCents: 10000,
      description: `Receipt ${index}`,
      categoryId: incomeId,
    };
    insertRow('ledgerTransactions', { ledgerTransactionId: transactionId, ...expected });
    upsertTransactionAnnotation(transactionId, { categoryId: incomeId, notes: `Note ${index}` });
    return { transactionId, categoryId: index === 0 ? payrollId : giftsId, expected };
  });
  insertRow('ledgerBalances', { accountId, month: '2026-01', balanceCents: 90000 });
  const db = getDb();
  const before = db.prepare('SELECT * FROM ledgerTransactions ORDER BY ledgerTransactionId').all();
  const result = applyReviewedCategoryChanges({ label: 'Historical income cleanup', changes });
  expect(result.count).toBe(2);
  expect(result.undoOperation).toMatchObject({
    categoryName: 'Historical income cleanup',
    count: 2,
  });
  expect(db.prepare('SELECT * FROM ledgerTransactions ORDER BY ledgerTransactionId').all()).toEqual(
    before,
  );
  expect(
    db.prepare('SELECT balanceCents FROM ledgerBalances WHERE accountId = ?').get(accountId),
  ).toEqual({ balanceCents: 90000 });
  expect(
    db.prepare('SELECT notes FROM transactionAnnotations ORDER BY ledgerTransactionId').all(),
  ).toEqual([{ notes: 'Note 1' }, { notes: 'Note 0' }]);
  await caller.transactions.restoreCategories({ undoOperationId: result.undoOperation!.id });
  expect(
    db
      .prepare('SELECT categoryId, notes FROM transactionAnnotations ORDER BY ledgerTransactionId')
      .all(),
  ).toEqual([
    { categoryId: incomeId, notes: 'Note 1' },
    { categoryId: incomeId, notes: 'Note 0' },
  ]);
});

test('reviewed category plans reject stale annotations, facts, destinations, missing rows and duplicates without any writes', async () => {
  const { applyReviewedCategoryChanges } = await import('./transactions');
  const accountId = Number(insertRow('accounts', { name: 'Checking', type: 'checking' }));
  const incomeId = Number(insertRow('categories', { name: 'Income', type: 'income' }));
  const payrollId = Number(insertRow('categories', { name: 'Payroll', type: 'income' }));
  const expected = {
    accountId,
    date: '2026-01-01',
    amountCents: 10000,
    description: 'Receipt',
    categoryId: incomeId,
  };
  for (const transactionId of ['reviewed-first', 'reviewed-second']) {
    insertRow('ledgerTransactions', { ledgerTransactionId: transactionId, ...expected });
    upsertTransactionAnnotation(transactionId, { categoryId: incomeId, notes: 'Keep' });
  }
  const first = { transactionId: 'reviewed-first', categoryId: payrollId, expected };
  const second = { transactionId: 'reviewed-second', categoryId: payrollId, expected };
  const invalid = [
    { ...second, expected: { ...expected, categoryId: null } },
    { ...second, expected: { ...expected, accountId: 999 } },
    { ...second, expected: { ...expected, amountCents: 12000 } },
    { ...second, expected: { ...expected, date: '2026-02-01' } },
    { ...second, expected: { ...expected, description: 'Different receipt' } },
    { ...second, categoryId: 99999 },
    { ...second, transactionId: 'missing' },
    first,
  ];
  const db = getDb();
  for (const bad of invalid) {
    expect(() =>
      applyReviewedCategoryChanges({ label: 'Reviewed', changes: [first, bad] }),
    ).toThrow();
    expect(
      db
        .prepare('SELECT categoryId FROM transactionAnnotations ORDER BY ledgerTransactionId')
        .all(),
    ).toEqual([{ categoryId: incomeId }, { categoryId: incomeId }]);
    expect(db.prepare('SELECT COUNT(*) n FROM transactionCategoryUndoOperations').get()?.n).toBe(0);
  }
});

test('ai categorization can sort merchant groups by money instead of count', () => {
  const baseRow = {
    accountName: 'Checking',
    accountInstitution: 'Bank',
    accountType: 'checking',
    originalCategory: null,
    transactionKind: 'activity',
  };
  const rows = [
    {
      ...baseRow,
      id: 1,
      ledgerTransactionId: 'coffee_1',
      date: '2026-06-01',
      amountCents: -500,
      description: 'Coffee',
      merchant: 'Coffee',
      originalDescription: 'Coffee',
    },
    {
      ...baseRow,
      id: 2,
      ledgerTransactionId: 'coffee_2',
      date: '2026-06-02',
      amountCents: -500,
      description: 'Coffee',
      merchant: 'Coffee',
      originalDescription: 'Coffee',
    },
    {
      ...baseRow,
      id: 3,
      ledgerTransactionId: 'rent_1',
      date: '2026-06-03',
      amountCents: -250000,
      description: 'Rent',
      merchant: 'Rent',
      originalDescription: 'Rent',
    },
  ];

  expect(groupTransactionsForAiCategorization(rows).map((group) => group.merchantName)).toEqual([
    'Coffee',
    'Rent',
  ]);
  expect(
    groupTransactionsForAiCategorization(rows, { sort: 'money' }).map(
      (group) => group.merchantName,
    ),
  ).toEqual(['Rent', 'Coffee']);
});

test('ai categorization persists merchant grouping rules for generic processor descriptions', async () => {
  const processorRows = [
    {
      id: 1,
      ledgerTransactionId: 'processor_uber',
      accountName: 'BofA Checking',
      accountInstitution: 'Bank of America',
      accountType: 'checking',
      date: '2026-06-01',
      amountCents: -3993,
      description: 'PROCESSOR DES:INST XFER ID:UBER INDN:TEST USER CO ID:PAYPALTEST WEB',
      merchant: 'PROCESSOR DES:INST XFER ID:UBER INDN:TEST USER CO ID:PAYPALTEST WEB',
      originalDescription: 'PROCESSOR DES:INST XFER ID:UBER INDN:TEST USER CO ID:PAYPALTEST WEB',
      originalCategory: null,
      transactionKind: 'activity',
    },
    {
      id: 2,
      ledgerTransactionId: 'processor_suit',
      accountName: 'BofA Checking',
      accountInstitution: 'Bank of America',
      accountType: 'checking',
      date: '2026-06-02',
      amountCents: -16594,
      description: 'PROCESSOR DES:INST XFER ID:SUITSUPPLYU 041 INDN:TEST USER CO ID:PAYPALTEST WEB',
      merchant: 'PROCESSOR DES:INST XFER ID:SUITSUPPLYU 041 INDN:TEST USER CO ID:PAYPALTEST WEB',
      originalDescription:
        'PROCESSOR DES:INST XFER ID:SUITSUPPLYU 041 INDN:TEST USER CO ID:PAYPALTEST WEB',
      originalCategory: null,
      transactionKind: 'activity',
    },
  ];

  const [combinedGroup] = groupTransactionsForAiCategorization(processorRows);
  expect(combinedGroup).toMatchObject({
    merchantName: 'Processor Des Inst Xfer Indn Test User Co Web',
    transactionCount: 2,
    sourceMerchantKey: 'PROCESSOR DES INST XFER INDN TEST USER CO WEB',
  });

  const rule = await caller.transactions.createMerchantGroupingRule({
    sourceMerchantKey: combinedGroup!.sourceMerchantKey,
  });
  expect(rule).toMatchObject({
    sourceMerchantKey: 'PROCESSOR DES INST XFER INDN TEST USER CO WEB',
    strategy: 'bank_description_counterparty',
  });

  const splitGroups = groupTransactionsForAiCategorization(processorRows);
  expect(
    splitGroups.map((group) => ({
      merchantName: group.merchantName,
      transactionIds: group.transactionIds,
    })),
  ).toEqual([
    { merchantName: 'Suitsupplyu', transactionIds: ['processor_suit'] },
    { merchantName: 'Uber', transactionIds: ['processor_uber'] },
  ]);
});

test('ai categorization normalizes Money Line EFT reference suffixes', () => {
  const rows = [
    {
      id: 1,
      ledgerTransactionId: 'money_line_1',
      accountName: 'Brokerage',
      accountInstitution: 'Fidelity',
      accountType: 'investment',
      date: '2026-06-01',
      amountCents: -40000,
      description: 'Money Line Paid EFT FUNDS PAID ED84859299',
      merchant: 'Money Line Paid EFT FUNDS PAID ED84859299',
      originalDescription: 'Money Line Paid EFT FUNDS PAID ED84859299',
      originalCategory: null,
      transactionKind: 'activity',
    },
    {
      id: 2,
      ledgerTransactionId: 'money_line_2',
      accountName: 'Brokerage',
      accountInstitution: 'Fidelity',
      accountType: 'investment',
      date: '2026-06-02',
      amountCents: -40000,
      description: 'Money Line Paid EFT FUNDS PAID ED68854613 /WEB',
      merchant: 'Money Line Paid EFT FUNDS PAID ED68854613 /WEB',
      originalDescription: 'Money Line Paid EFT FUNDS PAID ED68854613 /WEB',
      originalCategory: null,
      transactionKind: 'activity',
    },
  ];

  const groups = groupTransactionsForAiCategorization(rows);

  expect(groups).toHaveLength(1);
  expect(groups[0]).toMatchObject({
    merchantName: 'Money Line Paid Eft Funds Paid',
    normalizedMerchant: 'MONEY LINE PAID EFT FUNDS PAID',
    transactionIds: ['money_line_2', 'money_line_1'],
  });
});

test('ai categorization can split a merchant into individual transaction review groups', async () => {
  const rows = [
    {
      id: 1,
      ledgerTransactionId: 'venmo_rent',
      accountName: 'Checking',
      accountInstitution: 'Bank',
      accountType: 'checking',
      date: '2026-06-01',
      amountCents: -120000,
      description: 'Venmo',
      merchant: 'Venmo',
      originalDescription: 'Venmo',
      originalCategory: null,
      transactionKind: 'activity',
    },
    {
      id: 2,
      ledgerTransactionId: 'venmo_dinner',
      accountName: 'Checking',
      accountInstitution: 'Bank',
      accountType: 'checking',
      date: '2026-06-02',
      amountCents: -4500,
      description: 'Venmo',
      merchant: 'Venmo',
      originalDescription: 'Venmo',
      originalCategory: null,
      transactionKind: 'activity',
    },
  ];

  const [combinedGroup] = groupTransactionsForAiCategorization(rows);
  expect(combinedGroup).toMatchObject({
    merchantName: 'Venmo',
    transactionIds: ['venmo_dinner', 'venmo_rent'],
  });

  const rule = await caller.transactions.createMerchantGroupingRule({
    sourceMerchantKey: combinedGroup!.sourceMerchantKey,
    strategy: 'individual_transactions',
  });
  expect(rule).toMatchObject({
    sourceMerchantKey: 'VENMO',
    strategy: 'individual_transactions',
  });

  const splitGroups = groupTransactionsForAiCategorization(rows);
  expect(
    splitGroups.map((group) => ({
      merchantName: group.merchantName,
      transactionIds: group.transactionIds,
      transactionCount: group.transactionCount,
    })),
  ).toEqual([
    { merchantName: 'Venmo', transactionIds: ['venmo_rent'], transactionCount: 1 },
    { merchantName: 'Venmo', transactionIds: ['venmo_dinner'], transactionCount: 1 },
  ]);
});

test('ai categorization normalizes PayPal processor descriptions to counterparties', () => {
  const groups = groupTransactionsForAiCategorization([
    {
      id: 1,
      ledgerTransactionId: 'paypal_apple_purchase',
      accountName: 'BofA Checking',
      accountInstitution: 'Bank of America',
      accountType: 'checking',
      date: '2026-05-19',
      amountCents: -1593,
      description: 'PAYPAL DES:PURCHASE ID:APPLE.COM BILL INDN:TEST USER CO ID:PAYPALTEST WEB',
      merchant: 'PAYPAL DES:PURCHASE ID:APPLE.COM BILL INDN:TEST USER CO ID:PAYPALTEST WEB',
      originalDescription:
        'PAYPAL DES:PURCHASE ID:APPLE.COM BILL INDN:TEST USER CO ID:PAYPALTEST WEB',
      originalCategory: null,
      transactionKind: 'activity',
    },
    {
      id: 2,
      ledgerTransactionId: 'paypal_apple_inst_xfer',
      accountName: 'BofA Checking',
      accountInstitution: 'Bank of America',
      accountType: 'checking',
      date: '2026-03-19',
      amountCents: -2867,
      description: 'PAYPAL DES:INST XFER ID:APPLE.COM BILL INDN:TEST USER CO ID:PAYPALTEST WEB',
      merchant: 'PAYPAL DES:INST XFER ID:APPLE.COM BILL INDN:TEST USER CO ID:PAYPALTEST WEB',
      originalDescription:
        'PAYPAL DES:INST XFER ID:APPLE.COM BILL INDN:TEST USER CO ID:PAYPALTEST WEB',
      originalCategory: null,
      transactionKind: 'activity',
    },
    {
      id: 3,
      ledgerTransactionId: 'paypal_uber',
      accountName: 'BofA Checking',
      accountInstitution: 'Bank of America',
      accountType: 'checking',
      date: '2026-04-17',
      amountCents: -3293,
      description: 'PAYPAL DES:PURCHASE ID:UBER INDN:TEST USER CO ID:PAYPALTEST WEB',
      merchant: 'PAYPAL DES:PURCHASE ID:UBER INDN:TEST USER CO ID:PAYPALTEST WEB',
      originalDescription: 'PAYPAL DES:PURCHASE ID:UBER INDN:TEST USER CO ID:PAYPALTEST WEB',
      originalCategory: null,
      transactionKind: 'activity',
    },
    {
      id: 4,
      ledgerTransactionId: 'paypal_digital_ocean',
      accountName: 'BofA Checking',
      accountInstitution: 'Bank of America',
      accountType: 'checking',
      date: '2025-12-04',
      amountCents: -171,
      description: 'PAYPAL *DIGITALOCEA 4029357733 NY',
      merchant: 'PAYPAL *DIGITALOCEA 4029357733 NY',
      originalDescription: 'PAYPAL *DIGITALOCEA 4029357733 NY',
      originalCategory: null,
      transactionKind: 'activity',
    },
  ]);

  expect(
    groups.map((group) => ({
      merchantName: group.merchantName,
      transactionIds: group.transactionIds,
    })),
  ).toEqual([
    {
      merchantName: 'Apple Com Bill',
      transactionIds: ['paypal_apple_purchase', 'paypal_apple_inst_xfer'],
    },
    { merchantName: 'Uber', transactionIds: ['paypal_uber'] },
    { merchantName: 'Digitalocea', transactionIds: ['paypal_digital_ocean'] },
  ]);
});

test('ai categorization reviews investment-account transfer decisions instead of auto-applying transfer', () => {
  const [cashTransferGroup] = groupTransactionsForAiCategorization([
    {
      id: 1,
      ledgerTransactionId: 'sequoia_transfer_1',
      accountName: 'BofA Checking',
      accountInstitution: 'Bank of America',
      accountType: 'checking',
      date: '2026-06-01',
      amountCents: -40000,
      description: '0051 SEQUOIA DES:INVESTMENT ID:111111 INDN:TEST USER CO WEB',
      merchant: '0051 Sequoia Des Investment Indn Test User Co Web',
      originalDescription: '0051 SEQUOIA DES:INVESTMENT ID:111111 INDN:TEST USER CO WEB',
      originalCategory: null,
      transactionKind: 'activity',
    },
  ]);
  const [investmentAccountGroup] = groupTransactionsForAiCategorization([
    {
      id: 2,
      ledgerTransactionId: 'vanguard_buy_1',
      accountName: 'Brokerage',
      accountInstitution: 'Vanguard',
      accountType: 'investment',
      date: '2026-06-01',
      amountCents: -40000,
      description: 'Buy Vanguard Total Stock Market Index Fund',
      merchant: 'Buy Vanguard Total Stock Market Index Fund',
      originalDescription: 'Buy Vanguard Total Stock Market Index Fund',
      originalCategory: null,
      transactionKind: 'activity',
    },
  ]);
  const [retirementContributionGroup] = groupTransactionsForAiCategorization([
    {
      id: 3,
      ledgerTransactionId: 'fidelity_401k_contribution_1',
      accountName: 'Fidelity 401(k)',
      accountInstitution: 'Fidelity',
      accountType: '401k',
      date: '2026-05-31',
      amountCents: 250000,
      description: '401(k) contributions (employee + employer)',
      merchant: '401(k) contributions (employee + employer)',
      originalDescription: '401(k) contributions (employee + employer)',
      originalCategory: null,
      transactionKind: 'activity',
    },
  ]);
  const investmentCategory = {
    id: 1,
    name: 'Investment',
    parentId: null,
    type: 'investment',
    categoryGroup: 'savings_investment',
    description: null,
    color: '#f59e0b',
    icon: 'trending-up',
  };

  expect(
    shouldTreatInvestmentCategoryAsTransfer({
      group: cashTransferGroup!,
      category: investmentCategory,
    }),
  ).toBe(true);
  expect(
    shouldTreatInvestmentCategoryAsTransfer({
      group: investmentAccountGroup!,
      category: investmentCategory,
    }),
  ).toBe(false);
  expect(
    shouldReviewInvestmentAccountTransferDecision({
      group: retirementContributionGroup!,
    }),
  ).toBe(true);
});
test('trpc net worth report is backend-owned and reads ledger balances', async () => {
  const checkingId = insertRow('accounts', {
    name: 'Checking',
    type: 'checking',
    currentBalance: 1500,
  });
  const creditId = insertRow('accounts', {
    name: 'Card',
    type: 'credit',
    currentBalance: 250,
  });

  insertLegacyFixture('balanceSnapshots', {
    accountId: checkingId,
    month: '2026-05',
    balance: 1000,
    capturedAt: '2026-05-31T00:00:00.000Z',
  });
  insertLegacyFixture('balanceSnapshots', {
    accountId: creditId,
    month: '2026-05',
    balance: 200,
    capturedAt: '2026-05-31T00:00:00.000Z',
  });

  const report = await caller.netWorth.report();
  expect(report.currentNetWorth).toBe(800);
  expect(report.history).toEqual([{ month: '2026-05', netWorth: 800 }]);
  expect(report.percentChange).toBeCloseTo(0);
});

test('investment report endpoints expose money-style ledger reports', async () => {
  const accountId = Number(
    insertRow('accounts', {
      name: 'Brokerage',
      institution: 'Vanguard',
      type: 'investment',
      accountHolder: 'Example Owner',
      currentBalance: 0,
    }),
  );
  insertRow('ledgerTransactions', {
    ledgerTransactionId: 'txn_report_contribution',
    accountId,
    date: '2026-01-15',
    amountCents: 100000,
    description: 'ACH contribution',
    sourceRole: 'activity',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  insertRow('ledgerTransactions', {
    ledgerTransactionId: 'txn_report_dividend',
    accountId,
    date: '2026-02-15',
    amountCents: 5000,
    description: 'Dividend received',
    sourceRole: 'activity',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  insertRow('ledgerBalances', {
    accountId,
    month: '2026-01',
    balanceCents: 100000,
    capturedAt: '2026-01-31T00:00:00.000Z',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  insertRow('ledgerBalances', {
    accountId,
    month: '2026-02',
    balanceCents: 112000,
    capturedAt: '2026-02-28T00:00:00.000Z',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });

  const netWorth = (await netWorthReportForTest()) as {
    accounts: Array<{
      id: number;
      name: string;
      institution: string;
      type: string;
      account_holder: string | null;
    }>;
    rows: Array<{
      month: string;
      account_id: number;
      contributions_cents: number;
      dividends_cents: number;
      gains_cents: number | null;
      end_balance_cents: number | null;
    }>;
    returns: Array<{ account_id: number; ending_balance_cents: number }>;
  };
  expect(netWorth.accounts).toContainEqual(
    expect.objectContaining({
      id: accountId,
      name: 'Brokerage',
      institution: 'Vanguard',
      type: 'investment',
      account_holder: 'Example Owner',
    }),
  );
  expect(netWorth.rows).toContainEqual(
    expect.objectContaining({
      month: '2026-01',
      account_id: accountId,
      contributions_cents: 100000,
      end_balance_cents: 100000,
    }),
  );
  expect(netWorth.rows).toContainEqual(
    expect.objectContaining({
      month: '2026-02',
      account_id: accountId,
      dividends_cents: 5000,
      gains_cents: 7000,
      end_balance_cents: 112000,
    }),
  );
  expect(netWorth.returns).toContainEqual(
    expect.objectContaining({
      account_id: accountId,
      ending_balance_cents: 112000,
    }),
  );

  const savingsRate = (await savingsRateReportForTest()) as {
    account_months: Array<{
      account_id: number;
      month: string;
      income_cents: number;
      market_income_cents: number;
      investment_delta_cents: number;
    }>;
    income_sources: Array<{ label: string; amount_cents: number; is_market_income: boolean }>;
  };
  expect(savingsRate.account_months).toContainEqual(
    expect.objectContaining({
      account_id: accountId,
      month: '2026-02',
      income_cents: 5000,
      market_income_cents: 5000,
      investment_delta_cents: 0,
    }),
  );
  expect(savingsRate.income_sources).toContainEqual(
    expect.objectContaining({
      label: 'Dividends',
      amount_cents: 5000,
      is_market_income: true,
    }),
  );

  const trpcNetWorth = await caller.reports.netWorth();
  expect(trpcNetWorth.rows).toContainEqual(
    expect.objectContaining({
      month: '2026-02',
      account_id: accountId,
      dividends_cents: 5000,
      gains_cents: 7000,
      end_balance_cents: 112000,
    }),
  );
  const trpcSavingsRate = await caller.reports.savingsRate();
  expect(trpcSavingsRate.income_sources).toContainEqual(
    expect.objectContaining({
      label: 'Dividends',
      amount_cents: 5000,
      is_market_income: true,
    }),
  );
});

test('reporting closure carries basis into an existing destination without a fictitious loss or double-counting later transfers', async () => {
  const source = Number(
    insertRow('accounts', {
      name: 'Source fund',
      type: 'investment',
      reportingClosedOn: '2026-08-19',
    }),
  );
  const destination = Number(
    insertRow('accounts', { name: 'Existing brokerage', type: 'investment' }),
  );
  const { confirmClosureTransfer } = await import('./transferRecords');
  confirmClosureTransfer(source, '2026-08-19', destination);
  for (const [accountId, month, balanceCents, capturedAt] of [
    [source, '2026-01', 1000000, '2026-01-31'],
    [source, '2026-06', 1500000, '2026-06-30'],
    [source, '2026-08', 0, '2026-08-19'],
    [destination, '2026-01', 2000000, '2026-01-31'],
    [destination, '2026-08', 3500000, '2026-08-31'],
  ] as const)
    insertRow('ledgerBalances', { accountId, month, balanceCents, capturedAt });
  const sum = (rows: Array<{ contributions_cents: number; gains_cents: number | null }>) =>
    rows.reduce((a, r) => [a[0]! + r.contributions_cents, a[1]! + (r.gains_cents ?? 0)], [0, 0]);
  const before = await caller.reports.netWorth();
  expect(before.transfer_links).toContainEqual(
    expect.objectContaining({
      id: `closure:${source}`,
      confirmation: 'confirmed',
      evidence_status: 'awaiting-bank-records',
      amount_cents: null,
    }),
  );
  expect(sum(before.rows.filter((r) => r.account_id === source))).toEqual([0, 0]);
  expect(sum(before.rows.filter((r) => r.account_id === destination))).toEqual([3000000, 500000]);
  expect(
    before.rows
      .filter((r) => r.account_id === source && r.month < '2026-08')
      .every((r) => (r.gains_cents ?? 0) >= 0),
  ).toBe(true);
  expect(before.returns.find((r) => r.account_id === source)?.end_date).toBe('2026-06-30');
  for (const [accountId, amountCents, id] of [
    [source, -1500000, 'out'],
    [destination, 1500000, 'in'],
  ] as const) {
    insertRow('ledgerTransactions', {
      accountId,
      date: '2026-08-19',
      amountCents,
      description: `Transfer ${id}`,
      ledgerTransactionId: id,
    });
  }
  const after = await caller.reports.netWorth();
  expect(sum(after.rows.filter((r) => r.account_id === source))).toEqual([0, 0]);
  expect(sum(after.rows.filter((r) => r.account_id === destination))).toEqual([3000000, 500000]);
  expect(after.transfer_links).toHaveLength(1);
  expect(after.transfer_links[0]).toMatchObject({
    id: `closure:${source}`,
    confirmation: 'confirmed',
    evidence_status: 'matched',
    amount_cents: 1500000,
  });
});

test('investment report carries basis and gains across Roth IRA transfers', async () => {
  const fidelityRothId = Number(
    insertRow('accounts', {
      name: 'Roth Individual',
      institution: 'Fidelity',
      type: 'investment',
      currentBalance: 0,
    }),
  );
  const robinhoodRothId = Number(
    insertRow('accounts', {
      name: 'Robinhood Roth IRA - 8978',
      institution: 'Robinhood',
      type: 'investment',
      currentBalance: 0,
    }),
  );
  const now = new Date().toISOString();

  for (const row of [
    {
      accountId: fidelityRothId,
      month: '2023-01',
      balanceCents: 943634,
      capturedAt: '2023-01-31T00:00:00.000Z',
    },
    {
      accountId: fidelityRothId,
      month: '2024-03',
      balanceCents: 3760135,
      capturedAt: '2024-03-31T00:00:00.000Z',
    },
    {
      accountId: fidelityRothId,
      month: '2024-04',
      balanceCents: 52074,
      capturedAt: '2024-04-30T00:00:00.000Z',
    },
    {
      accountId: robinhoodRothId,
      month: '2024-04',
      balanceCents: 3565305,
      capturedAt: '2024-04-30T00:00:00.000Z',
    },
  ]) {
    insertRow('ledgerBalances', {
      ...row,
      createdAt: now,
      updatedAt: now,
    });
  }

  for (const row of [
    {
      ledgerTransactionId: 'fidelity-roth-acat-out',
      accountId: fidelityRothId,
      date: '2024-04-22',
      amountCents: -3626685,
      description: 'Fidelity transfer out: securities transferred out',
    },
    {
      ledgerTransactionId: 'robinhood-roth-acat-cash-in',
      accountId: robinhoodRothId,
      date: '2024-04-22',
      amountCents: 2122,
      description: 'ACATI ACAT IN control_num = 20241070049362',
    },
    {
      ledgerTransactionId: 'robinhood-roth-match',
      accountId: robinhoodRothId,
      date: '2024-04-22',
      amountCents: 108271,
      description: 'MTCH Interest on Contribution (IRA Match)',
    },
    {
      ledgerTransactionId: 'robinhood-roth-spy-buy',
      accountId: robinhoodRothId,
      date: '2024-04-22',
      amountCents: -110393,
      description: 'Buy SPDR S&P 500 ETF',
    },
  ]) {
    insertRow('ledgerTransactions', {
      ...row,
      sourceRole: 'activity',
      createdAt: now,
      updatedAt: now,
    });
  }

  const netWorth = (await netWorthReportForTest()) as {
    rows: Array<{
      month: string;
      account_id: number;
      contributions_cents: number;
      interest_cents: number;
      gains_cents: number | null;
      end_balance_cents: number | null;
    }>;
    transfer_links: Array<{
      source_account_id: number;
      destination_account_id: number;
      amount_cents: number;
      basis_cents: number;
      gains_cents: number;
    }>;
  };

  expect(netWorth.transfer_links).toContainEqual(
    expect.objectContaining({
      source_account_id: fidelityRothId,
      destination_account_id: robinhoodRothId,
      amount_cents: 3457034,
      basis_cents: 943634,
      gains_cents: 2513400,
    }),
  );
  expect(netWorth.rows).toContainEqual(
    expect.objectContaining({
      month: '2024-04',
      account_id: robinhoodRothId,
      contributions_cents: 943634,
      interest_cents: 108271,
      gains_cents: 2513400,
      end_balance_cents: 3565305,
    }),
  );
  expect(netWorth.rows).toContainEqual(
    expect.objectContaining({
      month: '2024-04',
      account_id: fidelityRothId,
      contributions_cents: -943634,
      gains_cents: -2764427,
      end_balance_cents: 52074,
    }),
  );
});

test('net worth uses balance snapshots rather than transaction activity for cash accounts', async () => {
  const checkingWithoutBalancesId = Number(
    insertRow('accounts', {
      name: 'CSV-only Checking',
      institution: 'Wells Fargo',
      type: 'checking',
      currentBalance: 0,
    }),
  );
  const checkingWithBalancesId = Number(
    insertRow('accounts', {
      name: 'Statement Checking',
      institution: 'Wells Fargo',
      type: 'checking',
      currentBalance: 0,
    }),
  );
  const now = new Date().toISOString();

  for (const row of [
    {
      ledgerTransactionId: 'csv-only-checking-spend',
      accountId: checkingWithoutBalancesId,
      date: '2026-01-10',
      amountCents: -2500,
      description: 'Coffee shop',
    },
    {
      ledgerTransactionId: 'statement-checking-payroll',
      accountId: checkingWithBalancesId,
      date: '2026-01-15',
      amountCents: 100000,
      description: 'Payroll deposit',
    },
    {
      ledgerTransactionId: 'statement-checking-rent',
      accountId: checkingWithBalancesId,
      date: '2026-02-01',
      amountCents: -180000,
      description: 'Rent payment',
    },
  ]) {
    insertRow('ledgerTransactions', {
      ...row,
      sourceRole: 'activity',
      createdAt: now,
      updatedAt: now,
    });
  }

  for (const row of [
    {
      accountId: checkingWithBalancesId,
      month: '2026-01',
      balanceCents: 500000,
      capturedAt: '2026-01-31T00:00:00.000Z',
    },
    {
      accountId: checkingWithBalancesId,
      month: '2026-02',
      balanceCents: 425000,
      capturedAt: '2026-02-28T00:00:00.000Z',
    },
  ]) {
    insertRow('ledgerBalances', {
      ...row,
      createdAt: now,
      updatedAt: now,
    });
  }

  const netWorth = (await netWorthReportForTest()) as {
    rows: Array<{
      month: string;
      account_id: number;
      contributions_cents: number;
      gains_cents: number | null;
      end_balance_cents: number | null;
    }>;
  };

  expect(netWorth.rows.some((row) => row.account_id === checkingWithoutBalancesId)).toBe(false);
  expect(netWorth.rows).toContainEqual(
    expect.objectContaining({
      month: '2026-01',
      account_id: checkingWithBalancesId,
      contributions_cents: 500000,
      gains_cents: 0,
      end_balance_cents: 500000,
    }),
  );
  expect(netWorth.rows).toContainEqual(
    expect.objectContaining({
      month: '2026-02',
      account_id: checkingWithBalancesId,
      contributions_cents: -75000,
      gains_cents: 0,
      end_balance_cents: 425000,
    }),
  );
});

test('init database backfills ledger read model from legacy app tables', () => {
  const accountId = Number(
    insertRow('accounts', {
      name: 'Checking',
      institution: 'Local Bank',
      type: 'checking',
    }),
  );
  const categoryId = Number(insertRow('categories', { name: 'Dining', type: 'expense' }));
  const transactionId = Number(
    insertRow('transactions', {
      accountId,
      categoryId,
      date: '2026-06-14',
      amount: -18.42,
      description: 'Lunch',
      merchant: 'Cafe',
      originalDescription: 'POS CAFE',
      originalCategory: 'Food',
      type: 'expense',
      status: 'cleared',
      notes: 'legacy-note',
      fingerprint: 'legacy-fingerprint',
      createdAt: '2026-06-14T12:00:00.000Z',
    }),
  );
  insertRow('balanceSnapshots', {
    accountId,
    month: '2026-06',
    balance: 1234.56,
    capturedAt: '2026-06-30T00:00:00.000Z',
  });

  getDb()
    .prepare('DELETE FROM schemaMigrations WHERE name = ?')
    .run('2026-09-07-ledger-read-cutover');
  getDb()
    .prepare('DELETE FROM schemaMigrations WHERE name = ?')
    .run('2026-09-07-legacy-annotations');
  initDatabase();

  const transaction = getDb()
    .prepare('SELECT ledgerTransactionId FROM transactions WHERE id = ?')
    .get(transactionId) as {
    ledgerTransactionId: string;
  };
  expect(transaction.ledgerTransactionId.startsWith('txn_')).toBe(true);

  const ledgerTransaction = getDb()
    .prepare('SELECT * FROM ledgerTransactions WHERE legacyTransactionId = ?')
    .get(transactionId) as {
    ledgerTransactionId: string;
    accountId: number;
    amountCents: number;
    description: string;
    originalDescription: string;
    fingerprint: string;
  };
  expect(ledgerTransaction).toMatchObject({
    ledgerTransactionId: transaction.ledgerTransactionId,
    accountId,
    amountCents: -1842,
    description: 'Lunch',
    originalDescription: 'POS CAFE',
    fingerprint: 'legacy-fingerprint',
  });

  const annotation = getDb()
    .prepare('SELECT * FROM transactionAnnotations WHERE ledgerTransactionId = ?')
    .get(transaction.ledgerTransactionId) as {
    categoryId: number;
    notes: string;
  };
  expect(annotation).toMatchObject({
    categoryId,
    notes: 'legacy-note',
  });

  const ledgerBalance = getDb()
    .prepare('SELECT * FROM ledgerBalances WHERE accountId = ? AND month = ?')
    .get(accountId, '2026-06') as {
    balanceCents: number;
    capturedAt: string;
  };
  expect(ledgerBalance).toMatchObject({
    balanceCents: 123456,
    capturedAt: '2026-06-30T00:00:00.000Z',
  });
});

test('app imports preview parses a Chase CSV on the backend', async () => {
  const csv = fs.readFileSync(
    path.resolve(import.meta.dir, '..', '..', 'sample-imports', 'chase-credit-card-demo.csv'),
    'utf8',
  );

  const body = await postImportPreview('chase-credit-card-demo.csv', csv);

  expect(body.requiresMapping).toBe(false);
  expect(body.profileUsed).toBe('Chase Credit Card');
  expect(body.importFileId).toBe(1);
  expect(body.headers).toEqual([
    'Transaction Date',
    'Post Date',
    'Description',
    'Category',
    'Type',
    'Amount',
  ]);
  expect(body.balances).toEqual([]);
  expect(body.transactions).toHaveLength(10);
  expect(body.transactions[0]).toMatchObject({
    importFileId: 1,
    importRowId: 1,
    sourceRowIndex: 0,
    date: '2026-06-14T00:00:00.000Z',
    description: 'ACME PAYROLL',
    amount: 1250,
    originalCategory: 'Payment',
  });

  const sourceFile = getDb()
    .prepare('SELECT * FROM sourceFiles WHERE importFileId = ?')
    .get(body.importFileId) as {
    parserName: string;
    sourceType: string;
    status: string;
  };
  expect(sourceFile).toMatchObject({
    parserName: 'chase-credit-card-csv',
    sourceType: 'activity-export',
    status: 'previewed',
  });
  const sourceTransactionCount = getDb()
    .prepare('SELECT COUNT(*) AS count FROM sourceTransactions')
    .get() as { count: number };
  expect(sourceTransactionCount.count).toBe(10);
});

test('trpc imports preview and history use the backend parser path', async () => {
  const csv = fs.readFileSync(
    path.resolve(import.meta.dir, '..', '..', 'sample-imports', 'chase-credit-card-demo.csv'),
    'utf8',
  );

  const preview = (await caller.imports.preview({
    fileName: 'chase-credit-card-demo.csv',
    text: csv,
    fileBase64: Buffer.from(csv).toString('base64'),
    customProfile: null,
  })) as Awaited<ReturnType<typeof postImportPreview>>;

  expect(preview).toMatchObject({
    requiresMapping: false,
    profileUsed: 'Chase Credit Card',
    importFileId: 1,
  });
  expect(preview.transactions).toHaveLength(10);

  const accountId = insertRow('accounts', {
    name: 'Chase Sapphire',
    institution: 'Chase',
    type: 'credit',
    currentBalance: 0,
  });
  const commit = await caller.imports.commit({
    accountId,
    importFileId: preview.importFileId,
    importRowIds: preview.transactions.map(
      (transaction: { importRowId: number }) => transaction.importRowId,
    ),
    forceImportRowIds: [],
    balanceRowIds: [],
    accountMappings: [],
    importMeta: {
      importFileId: preview.importFileId,
      headers: preview.headers,
      profile: preview.profile,
      mapping: preview.mapping,
      profileName: preview.profileUsed,
    },
  });

  expect(commit.importedCount).toBe(10);
  expect(await caller.imports.history()).toMatchObject({
    imports: [
      expect.objectContaining({
        id: preview.importFileId,
        status: 'committed',
        transactionCount: 10,
      }),
    ],
  });
});

test('app imports preview requires explicit mapping for unknown CSVs', async () => {
  const csv = ['When,Details,Value', '06/14/2026,Coffee Shop,-6.75'].join('\n');

  const unmapped = await postImportPreview('unknown-bank.csv', csv);
  expect(unmapped.requiresMapping).toBe(true);
  expect(unmapped.transactions).toBeUndefined();
  expect(unmapped.mapping).toMatchObject({
    dateColumn: '',
    descriptionColumn: 'Details',
    amountColumn: '',
  });

  const mapped = await postImportPreview('unknown-bank.csv', csv, {
    name: 'Custom CSV',
    statementType: 'bank',
    dateColumns: ['When'],
    dateFormats: ['MM/dd/yyyy'],
    descriptionColumn: 'Details',
    merchantColumn: 'Details',
    categoryColumn: null,
    amountConfig: { type: 'single', column: 'Value', negativeIsDebit: true },
  });

  expect(mapped.requiresMapping).toBe(false);
  expect(mapped.profileUsed).toBe('Custom CSV');
  expect(mapped.transactions).toHaveLength(1);
  expect(mapped.transactions[0]).toMatchObject({
    amount: -6.75,
    description: 'Coffee Shop',
    merchant: 'Coffee Shop',
  });
  const importFile = getDb()
    .prepare('SELECT parserName FROM importFiles WHERE id = ?')
    .get(mapped.importFileId) as { parserName: string };
  expect(importFile.parserName).toBe('custom-csv');
});

test('app imports commit inserts unique transactions and updates account balance', async () => {
  const csv = fs.readFileSync(
    path.resolve(import.meta.dir, '..', '..', 'sample-imports', 'chase-credit-card-demo.csv'),
    'utf8',
  );
  const accountId = insertRow('accounts', {
    name: 'Chase Sapphire',
    institution: 'Chase',
    type: 'credit',
    currentBalance: 100,
  });
  const preview = await postImportPreview('chase-credit-card-demo.csv', csv);

  const firstCommit = await commitImportForTest({
    accountId,
    importFileId: preview.importFileId,
    importRowIds: preview.transactions.map(
      (transaction: { importRowId: number }) => transaction.importRowId,
    ),
    importMeta: {
      importFileId: preview.importFileId,
      headers: preview.headers,
      profile: preview.profile,
      mapping: preview.mapping,
      profileName: preview.profileUsed,
    },
  });

  expect(firstCommit.importedCount).toBe(10);
  expect(firstCommit.skippedDuplicateCount).toBe(0);
  expect(firstCommit.insertedFingerprints).toHaveLength(10);
  expect(automaticCategorizationStatus().pending).toBe(10);
  expect(getDb().prepare('SELECT * FROM transactionAnnotations').all()).toEqual([]);

  const importFile = getDb()
    .prepare('SELECT * FROM importFiles WHERE id = ?')
    .get(preview.importFileId) as {
    status: string;
    parserName: string;
    sourceType: string;
    parserPriority: number;
    institution: string;
    rowCount: number;
    importBatchId: string;
  };
  expect(importFile).toMatchObject({
    status: 'committed',
    parserName: 'chase-credit-card-csv',
    sourceType: 'activity-export',
    parserPriority: 100,
    institution: 'Chase',
    rowCount: 10,
    importBatchId: firstCommit.importBatchId,
  });
  expect(
    (
      getDb()
        .prepare('SELECT status FROM sourceFiles WHERE importFileId = ?')
        .get(preview.importFileId) as { status: string }
    ).status,
  ).toBe('committed');

  const account = getDb()
    .prepare('SELECT currentBalance FROM accounts WHERE id = ?')
    .get(accountId) as { currentBalance: number };
  expect(account.currentBalance).toBeCloseTo(1350.22);

  const imported = getDb()
    .prepare('SELECT * FROM transactions WHERE accountId = ? ORDER BY date DESC')
    .all(accountId);
  expect(imported).toHaveLength(10);
  expect(imported[0]).toMatchObject({
    description: 'ACME PAYROLL',
    transactionKind: 'card_payment',
    fingerprint: firstCommit.insertedFingerprints[0],
  });

  const sourceRow = getDb()
    .prepare('SELECT * FROM importRows WHERE id = ?')
    .get(preview.transactions[0].importRowId) as {
    transactionId: number;
    fingerprint: string;
    rawJson: string;
    normalizedJson: string;
  };
  expect(sourceRow.transactionId).toBe(imported[0].id);
  expect(sourceRow.fingerprint).toBe(firstCommit.insertedFingerprints[0]);
  expect(JSON.parse(sourceRow.rawJson).Description).toBe('ACME PAYROLL');
  expect(JSON.parse(sourceRow.normalizedJson)).toMatchObject({
    amountCents: 125000,
    institution: 'Chase',
    sourceRole: 'activity',
    raw: {
      category: 'Payment',
    },
  });

  const ledgerRows = getDb()
    .prepare(
      `
    SELECT lt.*, t.id AS transactionId
    FROM ledgerTransactions lt
    JOIN transactions t ON t.ledgerTransactionId = lt.ledgerTransactionId
    WHERE lt.accountId = ?
    ORDER BY lt.date DESC
  `,
    )
    .all(accountId) as Array<{
    transactionId: number;
    legacyTransactionId: number;
    amountCents: number;
    description: string;
    sourceRole: string;
    importRowId: number;
  }>;
  expect(ledgerRows).toHaveLength(10);
  expect(ledgerRows[0]).toMatchObject({
    transactionId: imported[0].id,
    legacyTransactionId: imported[0].id,
    amountCents: 125000,
    description: 'ACME PAYROLL',
    sourceRole: 'activity',
    importRowId: preview.transactions[0].importRowId,
  });

  const savedProfile = getDb().prepare('SELECT * FROM importProfiles').get();
  expect(savedProfile).toBeNull();

  const secondCommit = await commitImportForTest({
    accountId,
    importFileId: preview.importFileId,
    importRowIds: preview.transactions.map(
      (transaction: { importRowId: number }) => transaction.importRowId,
    ),
    importMeta: {
      importFileId: preview.importFileId,
      headers: preview.headers,
      profile: preview.profile,
      mapping: preview.mapping,
      profileName: preview.profileUsed,
    },
  });

  expect(secondCommit.importedCount).toBe(0);
  expect(secondCommit.skippedDuplicateCount).toBe(10);

  const forcedCommit = await commitImportForTest({
    accountId,
    importFileId: preview.importFileId,
    importRowIds: preview.transactions.map(
      (transaction: { importRowId: number }) => transaction.importRowId,
    ),
    forceImportRowIds: [preview.transactions[0].importRowId],
    importMeta: {
      importFileId: preview.importFileId,
      headers: preview.headers,
      profile: preview.profile,
      mapping: preview.mapping,
      profileName: preview.profileUsed,
    },
  });

  expect(forcedCommit.importedCount).toBe(1);
  expect(forcedCommit.skippedDuplicateCount).toBe(9);
  expect(
    getDb()
      .prepare('SELECT COUNT(*) AS count FROM transactions WHERE accountId = ?')
      .get(accountId),
  ).toMatchObject({
    count: 11,
  });
});

test('app import history lists committed files and can unimport one', async () => {
  const csv = fs.readFileSync(
    path.resolve(import.meta.dir, '..', '..', 'sample-imports', 'chase-credit-card-demo.csv'),
    'utf8',
  );
  const accountId = insertRow('accounts', {
    name: 'Chase Sapphire',
    institution: 'Chase',
    type: 'credit',
    currentBalance: 100,
    accountHolder: 'Example Owner',
  });
  const preview = await postImportPreview('chase-credit-card-demo.csv', csv);

  await commitImportForTest({
    accountId,
    importFileId: preview.importFileId,
    importRowIds: preview.transactions.map(
      (transaction: { importRowId: number }) => transaction.importRowId,
    ),
  });
  const annotatedTransaction = getDb()
    .prepare(
      `
    SELECT ledgerTransactionId
    FROM ledgerTransactions
    WHERE importFileId = ?
    ORDER BY ledgerTransactionId ASC
    LIMIT 1
  `,
    )
    .get(preview.importFileId) as { ledgerTransactionId: string };
  insertRow('transactionAnnotations', {
    ledgerTransactionId: annotatedTransaction.ledgerTransactionId,
    notes: 'keep this user note',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });

  const history = (await listImportHistoryForTest()) as {
    imports: Array<{
      id: number;
      fileName: string;
      status: string;
      transactionCount: number;
      sourceKind: string;
      accounts: Array<{
        id: number | null;
        name: string | null;
        accountHolder: string | null;
      }>;
    }>;
  };
  expect(history.imports[0]).toMatchObject({
    id: preview.importFileId,
    fileName: 'chase-credit-card-demo.csv',
    status: 'committed',
    transactionCount: 10,
    sourceKind: 'activity',
    accounts: [
      {
        id: accountId,
        name: 'Chase Sapphire',
        accountHolder: 'Example Owner',
      },
    ],
  });

  await caller.imports.unimport({ importFileId: preview.importFileId });

  expect(
    getDb()
      .prepare('SELECT COUNT(*) AS count FROM transactions WHERE accountId = ?')
      .get(accountId),
  ).toMatchObject({ count: 0 });
  expect(
    getDb()
      .prepare('SELECT COUNT(*) AS count FROM ledgerTransactions WHERE accountId = ?')
      .get(accountId),
  ).toMatchObject({ count: 0 });
  expect(
    getDb().prepare('SELECT status FROM importFiles WHERE id = ?').get(preview.importFileId),
  ).toMatchObject({ status: 'unimported' });
  expect(
    getDb()
      .prepare('SELECT status FROM sourceFiles WHERE importFileId = ?')
      .get(preview.importFileId),
  ).toMatchObject({ status: 'unimported' });
  expect(
    getDb()
      .prepare(
        'SELECT accountId FROM sourceAccounts WHERE sourceFileId = (SELECT id FROM sourceFiles WHERE importFileId = ?)',
      )
      .get(preview.importFileId),
  ).toMatchObject({ accountId });
  expect(
    getDb()
      .prepare('SELECT notes FROM transactionAnnotations WHERE ledgerTransactionId = ?')
      .get(annotatedTransaction.ledgerTransactionId),
  ).toMatchObject({
    notes: 'keep this user note',
  });

  const reimport = await caller.imports.reimport({ importFileId: preview.importFileId });
  expect(reimport).toMatchObject({
    ok: true,
    importFileId: preview.importFileId,
    transactionCount: 10,
  });
  expect(
    getDb()
      .prepare('SELECT COUNT(*) AS count FROM transactions WHERE accountId = ?')
      .get(accountId),
  ).toMatchObject({ count: 10 });
  expect(
    getDb().prepare('SELECT status FROM importFiles WHERE id = ?').get(preview.importFileId),
  ).toMatchObject({ status: 'committed' });
  expect(
    getDb()
      .prepare('SELECT status FROM sourceFiles WHERE importFileId = ?')
      .get(preview.importFileId),
  ).toMatchObject({ status: 'committed' });
  expect(
    getDb()
      .prepare(
        'SELECT accountId FROM sourceAccounts WHERE sourceFileId = (SELECT id FROM sourceFiles WHERE importFileId = ?)',
      )
      .get(preview.importFileId),
  ).toMatchObject({ accountId });
  expect(
    getDb()
      .prepare('SELECT notes FROM transactionAnnotations WHERE ledgerTransactionId = ?')
      .get(annotatedTransaction.ledgerTransactionId),
  ).toMatchObject({
    notes: 'keep this user note',
  });
});

test('app import history returns each consolidated file once with deduplicated account metadata', async () => {
  const csv = fs.readFileSync(
    path.resolve(import.meta.dir, '..', '..', 'sample-imports', 'chase-credit-card-demo.csv'),
    'utf8',
  );
  const primaryAccountId = insertRow('accounts', {
    name: 'Primary Card',
    institution: 'Chase',
    type: 'credit',
    currentBalance: 100,
    accountHolder: 'Example Owner',
  });
  const secondaryAccountId = insertRow('accounts', {
    name: 'Household Card',
    institution: 'Chase',
    type: 'credit',
    currentBalance: 50,
    accountHolder: 'Another Owner',
  });
  const preview = await postImportPreview('consolidated-cards.csv', csv);

  await commitImportForTest({
    accountId: primaryAccountId,
    importFileId: preview.importFileId,
    importRowIds: preview.transactions.map(
      (transaction: { importRowId: number }) => transaction.importRowId,
    ),
  });

  const sourceFile = getDb()
    .prepare('SELECT id FROM sourceFiles WHERE importFileId = ?')
    .get(preview.importFileId) as {
    id: number;
  };
  insertRow('sourceAccounts', {
    sourceFileId: sourceFile.id,
    accountId: primaryAccountId,
    institution: 'Chase',
    sourceAccountKey: 'primary-alias',
    sourceAccountName: 'Primary Card Alias',
    accountHolder: 'Parsed Owner',
  });
  insertRow('sourceAccounts', {
    sourceFileId: sourceFile.id,
    accountId: secondaryAccountId,
    institution: 'Chase',
    sourceAccountKey: 'secondary',
    sourceAccountName: 'Household Card',
    accountHolder: 'Another Owner',
  });

  const history = await caller.imports.history();
  expect(history.imports).toHaveLength(1);
  expect(history.imports[0]?.accounts).toEqual([
    {
      id: secondaryAccountId,
      name: 'Household Card',
      accountHolder: 'Another Owner',
    },
    {
      id: primaryAccountId,
      name: 'Primary Card',
      accountHolder: 'Example Owner',
    },
  ]);
});

test('quiet account reminders are explicit, reversible and do not manufacture balances', async () => {
  const id = Number(
    insertRow('accounts', { name: 'Quiet IRA', institution: 'Vanguard', type: 'investment' }),
  );
  await caller.accounts.updateMetadata({ id, changes: { freshnessPolicy: 'on-demand' } });
  const report = await caller.dataFreshness.report({ today: '2026-09-21' });
  expect(report.accounts.find((a) => a.accountId === id)).toMatchObject({
    status: 'on-demand',
    balanceStatus: 'no-data',
    latestBalanceDate: null,
    activityCheckedThrough: null,
  });
  expect(report.catchUp.items.some((a) => a.accountId === id)).toBe(false);
  expect((await caller.accounts.list()).accounts.find((a) => a.id === id)).toMatchObject({
    status: 'active',
    freshnessPolicy: 'on-demand',
  });
  expect(getDb().prepare('SELECT COUNT(*) AS n FROM sourceBalances').get()!.n).toBe(0);
  await expect(
    caller.accounts.updateMetadata({ id, changes: { freshnessPolicy: 'invalid' as 'regular' } }),
  ).rejects.toThrow();
  await caller.accounts.updateMetadata({ id, changes: { freshnessPolicy: 'regular' } });
  expect(
    (await caller.dataFreshness.report({ today: '2026-09-21' })).catchUp.items.some(
      (a) => a.accountId === id,
    ),
  ).toBe(true);
});

test('declared single-account coverage recognizes quiet periods without refreshing a balance', async () => {
  const id = Number(
    insertRow('accounts', { name: 'Quiet IRA', institution: 'Vanguard', type: 'investment' }),
  );
  const file = Number(
    insertRow('sourceFiles', {
      fileName: 'quiet.csv',
      contentHash: 'quiet',
      parserName: 'test',
      status: 'committed',
      coverageBasis: 'declared',
      coveredFrom: '2026-09-01',
      coveredTo: '2026-09-20',
    }),
  );
  const sourceAccountId = Number(
    insertRow('sourceAccounts', {
      sourceFileId: file,
      accountId: id,
      sourceAccountKey: 'quiet',
      institution: 'Vanguard',
    }),
  );
  const account = async () =>
    (await caller.dataFreshness.report({ today: '2026-09-21' })).accounts.find(
      (a) => a.accountId === id,
    )!;
  expect(await account()).toMatchObject({
    transactionStatus: 'current',
    activityCheckedThrough: '2026-09-20',
    latestTransactionDate: null,
    balanceStatus: 'no-data',
    latestBalanceDate: null,
  });
  insertRow('sourceBalances', {
    sourceFileId: file,
    sourceAccountId,
    date: '2026-09-20',
    balanceCents: 0,
    priority: 100,
  });
  expect(await account()).toMatchObject({
    status: 'current',
    transactionStatus: 'current',
    balanceStatus: 'current',
    latestBalanceDate: '2026-09-20',
  });
  expect(
    (await caller.dataFreshness.report({ today: '2026-12-01' })).accounts.find(
      (a) => a.accountId === id,
    ),
  ).toMatchObject({ status: 'stale', transactionStatus: 'stale', balanceStatus: 'stale' });
  getDb().prepare("UPDATE sourceFiles SET coverageBasis='observed' WHERE id=?").run(file);
  expect((await account()).activityCheckedThrough).toBeNull();
  getDb()
    .prepare("UPDATE sourceFiles SET coverageBasis='declared', status='unimported' WHERE id=?")
    .run(file);
  expect((await account()).activityCheckedThrough).toBeNull();
  getDb()
    .prepare("UPDATE sourceFiles SET status='committed', coveredTo='2027-01-01' WHERE id=?")
    .run(file);
  expect((await account()).activityCheckedThrough).toBeNull();
  getDb().prepare("UPDATE sourceFiles SET coveredTo='2026-09-20' WHERE id=?").run(file);
  insertRow('sourceAccounts', {
    sourceFileId: file,
    accountId: id,
    sourceAccountKey: 'another',
    institution: 'Vanguard',
  });
  expect((await account()).activityCheckedThrough).toBeNull();
});

test('app data freshness reports latest source fact dates by account', async () => {
  const checkingId = Number(
    insertRow('accounts', {
      name: 'Fresh Checking',
      institution: 'Bank of America',
      type: 'checking',
      currentBalance: 0,
    }),
  );
  const staleCardId = Number(
    insertRow('accounts', {
      name: 'Old Card',
      institution: 'Chase',
      type: 'credit-card',
      currentBalance: 0,
    }),
  );
  const noDataId = Number(
    insertRow('accounts', {
      name: 'Never Imported',
      institution: 'Marcus',
      type: 'savings',
      currentBalance: 0,
    }),
  );
  const closedId = Number(
    insertRow('accounts', {
      name: 'Closed Brokerage',
      institution: 'Vanguard',
      type: 'investment',
      status: 'closed',
      currentBalance: 0,
    }),
  );
  insertRow('accounts', {
    name: 'Archived Account',
    institution: 'Bank of America',
    type: 'checking',
    status: 'archived',
    currentBalance: 0,
  });

  const freshImportFileId = Number(
    insertRow('importFiles', {
      fileName: 'bofa-checking.csv',
      contentHash: 'fresh-hash',
      parserName: 'Bank of America Activity',
      institution: 'Bank of America',
      sourceType: 'activity-export',
      status: 'committed',
      committedAt: '2026-06-25T12:00:00.000Z',
    }),
  );
  const freshSourceFileId = Number(
    insertRow('sourceFiles', {
      importFileId: freshImportFileId,
      fileName: 'bofa-checking.csv',
      contentHash: 'fresh-hash',
      parserName: 'Bank of America Activity',
      institution: 'Bank of America',
      sourceType: 'activity-export',
      status: 'committed',
      committedAt: '2026-06-25T12:00:00.000Z',
    }),
  );
  const freshSourceAccountId = Number(
    insertRow('sourceAccounts', {
      sourceFileId: freshSourceFileId,
      accountId: checkingId,
      institution: 'Bank of America',
      sourceAccountKey: 'bofa-checking',
      sourceAccountName: 'Fresh Checking',
    }),
  );
  insertRow('sourceTransactions', {
    sourceFileId: freshSourceFileId,
    sourceAccountId: freshSourceAccountId,
    stableSourceId: 'fresh-transaction',
    date: '2026-06-20',
    amountCents: -1200,
    description: 'Fresh Coffee',
    sourceRole: 'activity',
    priority: 100,
  });
  insertRow('sourceBalances', {
    sourceFileId: freshSourceFileId,
    sourceAccountId: freshSourceAccountId,
    date: '2026-06-25',
    balanceCents: 100000,
    priority: 100,
  });

  const staleImportFileId = Number(
    insertRow('importFiles', {
      fileName: 'chase.csv',
      contentHash: 'stale-hash',
      parserName: 'Chase Credit Card',
      institution: 'Chase',
      sourceType: 'activity-export',
      status: 'committed',
      committedAt: '2026-04-01T12:00:00.000Z',
    }),
  );
  const staleSourceFileId = Number(
    insertRow('sourceFiles', {
      importFileId: staleImportFileId,
      fileName: 'chase.csv',
      contentHash: 'stale-hash',
      parserName: 'Chase Credit Card',
      institution: 'Chase',
      sourceType: 'activity-export',
      status: 'committed',
      committedAt: '2026-04-01T12:00:00.000Z',
    }),
  );
  const staleSourceAccountId = Number(
    insertRow('sourceAccounts', {
      sourceFileId: staleSourceFileId,
      accountId: staleCardId,
      institution: 'Chase',
      sourceAccountKey: 'chase-card',
      sourceAccountName: 'Old Card',
    }),
  );
  insertRow('sourceTransactions', {
    sourceFileId: staleSourceFileId,
    sourceAccountId: staleSourceAccountId,
    stableSourceId: 'stale-transaction',
    date: '2026-04-01',
    amountCents: -3400,
    description: 'Old Dinner',
    sourceRole: 'activity',
    priority: 100,
  });

  const body = await dataFreshnessForTest('2026-07-01');
  const checking = body.accounts.find(
    (account: { accountId: number }) => account.accountId === checkingId,
  );
  const staleCard = body.accounts.find(
    (account: { accountId: number }) => account.accountId === staleCardId,
  );
  const noData = body.accounts.find(
    (account: { accountId: number }) => account.accountId === noDataId,
  );
  const closed = body.accounts.find(
    (account: { accountId: number }) => account.accountId === closedId,
  );

  expect(body.summary).toMatchObject({
    totalAccounts: 4,
    currentAccounts: 1,
    staleAccounts: 1,
    noDataAccounts: 1,
    closedAccounts: 1,
  });
  expect(checking).toMatchObject({
    latestTransactionDate: '2026-06-20',
    latestBalanceDate: '2026-06-25',
    latestFactDate: '2026-06-25',
    status: 'current',
    latestImportFileName: 'bofa-checking.csv',
  });
  expect(checking.suggestedDownloads).toContain('Activity CSV');
  expect(checking.suggestedDownloads).toContain('Statement PDF');
  expect(staleCard).toMatchObject({
    latestFactDate: '2026-04-01',
    status: 'stale',
  });
  expect(staleCard.suggestedDownloads).toContain('Credit-card activity CSV');
  expect(noData).toMatchObject({
    latestFactDate: null,
    status: 'no-data',
  });
  expect(closed).toMatchObject({
    latestFactDate: null,
    status: 'closed',
    accountStatus: 'closed',
  });
  expect(body.catchUp).toMatchObject({
    generatedAt: '2026-07-01',
    totalItems: 2,
  });
  expect(body.catchUp.items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: `account-${staleCardId}`,
        accountId: staleCardId,
        institution: 'Chase',
        status: 'stale',
        latestFactDate: '2026-04-01',
        downloadWindow: {
          startDate: '2026-03-25',
          endDate: '2026-07-01',
          overlapDays: 7,
          label: '2026-03-25 through 2026-07-01',
        },
        suggestedDownloads: expect.arrayContaining(['Credit-card activity CSV']),
      }),
      expect.objectContaining({
        id: `account-${noDataId}`,
        accountId: noDataId,
        institution: 'Marcus',
        status: 'no-data',
        latestFactDate: null,
        downloadWindow: {
          startDate: '2025-07-01',
          endDate: '2026-07-01',
          overlapDays: 0,
          label: 'last 12 months through 2026-07-01',
        },
        suggestedDownloads: expect.arrayContaining(['Activity CSV', 'Statement PDF']),
      }),
    ]),
  );
  expect(body.catchUp.groups).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        institution: 'Chase',
        statuses: { due: 0, stale: 1, noData: 0 },
      }),
      expect.objectContaining({
        institution: 'Marcus',
        statuses: { due: 0, stale: 0, noData: 1 },
      }),
    ]),
  );

  const catchUp = await dataCatchUpForTest('2026-07-01');
  expect(catchUp).toMatchObject({
    generatedAt: '2026-07-01',
    totalItems: 2,
  });
  expect(catchUp.items.map((item: { accountId: number }) => item.accountId).sort()).toEqual(
    [noDataId, staleCardId].sort(),
  );
  expect(catchUp.items.map((item: { accountId: number }) => item.accountId)).not.toContain(
    closedId,
  );

  const trpcReport = await caller.dataFreshness.report({ today: '2026-07-01' });
  expect(trpcReport.summary).toMatchObject({
    totalAccounts: 4,
    currentAccounts: 1,
    staleAccounts: 1,
    noDataAccounts: 1,
    closedAccounts: 1,
  });
  const trpcCatchUp = await caller.dataFreshness.catchUp({ today: '2026-07-01' });
  expect(trpcCatchUp).toMatchObject({
    generatedAt: '2026-07-01',
    totalItems: 2,
  });
});

test('Vanguard sync targets survive reversible unimport provenance', async () => {
  const accountId = Number(
    insertRow('accounts', {
      name: 'Vanguard',
      institution: 'Vanguard',
      type: 'investment',
      accountHolder: 'Example Holder',
      currentBalance: 0,
    }),
  );
  const sourceFileId = Number(
    insertRow('sourceFiles', {
      fileName: '2026-07-31-Brokerage---account-2.pdf',
      contentHash: 'unimported-vanguard-profile',
      parserName: 'vanguard-statement',
      sourceType: 'statement',
      institution: 'Vanguard',
      status: 'unimported',
      createdAt: '2026-08-01T00:00:00.000Z',
    }),
  );
  insertRow('sourceAccounts', {
    sourceFileId,
    accountId,
    institution: 'Vanguard',
    sourceAccountKey: 'brokerage-1234',
    sourceAccountName: 'Brokerage - 1234',
    accountHolder: 'Example Holder',
    createdAt: '2026-08-01T00:00:00.000Z',
  });

  expect(await caller.dataSync.targets()).toContainEqual({
    id: 'vanguard:account-2',
    accountIds: [accountId],
    institutionId: 'vanguard',
    connectionId: 'account-2',
    label: 'Vanguard (Example Holder)',
  });
});

test('TIAA has one app catch-up target for any active local TIAA account', async () => {
  insertRow('accounts', {
    name: 'Synthetic 403(b)',
    institution: 'TIAA',
    type: 'investment',
    accountHolder: 'Synthetic Holder',
    currentBalance: 0,
    currency: 'USD',
    status: 'active',
  });

  expect(
    (await caller.dataSync.targets()).filter((target) => target.institutionId === 'tiaa'),
  ).toEqual([
    {
      id: 'tiaa',
      accountIds: [1],
      institutionId: 'tiaa',
      label: 'TIAA',
    },
  ]);
});

test('Robinhood card discovery is available before import and replaces local card export catch-up', async () => {
  expect(
    (await caller.dataSync.targets()).filter(
      (target) => target.institutionId === 'robinhood-credit',
    ),
  ).toEqual([
    {
      id: 'robinhood-credit',
      accountIds: [],
      institutionId: 'robinhood-credit',
      label: 'Robinhood Credit Card',
    },
  ]);
  const accountId = Number(
    insertRow('accounts', {
      name: 'Synthetic Gold Card',
      institution: 'Robinhood',
      type: 'credit',
      currentBalance: 0,
      status: 'active',
    }),
  );
  const targets = (await caller.dataSync.targets()).filter((target) =>
    target.institutionId.startsWith('robinhood'),
  );
  expect(targets).toEqual([
    {
      id: 'robinhood-credit',
      accountIds: [accountId],
      institutionId: 'robinhood-credit',
      label: 'Robinhood Credit Card',
    },
  ]);
});

test('Fidelity local accounts expose exactly one registered app catch-up menu target', async () => {
  insertRow('accounts', {
    name: 'Synthetic account at another institution',
    institution: 'Different Institution',
    type: 'investment',
    accountHolder: 'Synthetic Holder',
    currentBalance: 0,
    currency: 'USD',
    status: 'active',
  });

  expect(
    (await caller.dataSync.targets()).filter((target) => target.institutionId === 'fidelity'),
  ).toEqual([]);

  for (const name of ['Synthetic brokerage', 'Synthetic retirement plan']) {
    insertRow('accounts', {
      name,
      institution: 'Fidelity Investments',
      type: 'investment',
      accountHolder: 'Synthetic Holder',
      currentBalance: 0,
      currency: 'USD',
      status: 'active',
    });
  }

  expect(
    (await caller.dataSync.targets()).filter((target) => target.institutionId === 'fidelity'),
  ).toEqual([
    {
      id: 'fidelity',
      accountIds: [2, 3],
      institutionId: 'fidelity',
      label: 'Fidelity (Synthetic Holder)',
    },
  ]);
});

test('institution catch-up stages reviewable claims before explicit confirmation', async () => {
  const accountId = Number(
    insertRow('accounts', {
      name: 'Primary Checking',
      institution: 'Bank of America',
      type: 'checking',
      currentBalance: 0,
      currency: 'USD',
      status: 'active',
    }),
  );
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'easymoney-sync-review-'));
  const fileName = 'bofa-checking-1234-2026-01-01-to-2026-01-31.csv';
  const filePath = path.join(directory, fileName);
  await fs.promises.writeFile(
    filePath,
    [
      'Description,,Summary Amt.',
      'Opening Balance,,1000.00',
      'Date,Description,Amount,Running Bal.',
      '01/05/2026,EXAMPLE PAYROLL,2500.00,3500.00',
      '01/06/2026,EXAMPLE UTILITY,-125.50,3374.50',
    ].join('\n'),
  );

  try {
    const artifact = await stageSyncArtifact({ path: filePath, accountId });
    expect(artifact).toMatchObject({
      fileName,
      status: 'ready',
      accountId,
      accountName: 'Primary Checking',
      parserName: 'bofa-activity-csv',
      coveredFrom: '2026-01-05',
      coveredTo: '2026-01-06',
      transactionCount: 2,
      balanceCount: 2,
      inflowCents: 250000,
      outflowCents: 12550,
      netAmountCents: 237450,
    });
    expect(artifact.accountClaims).toEqual([
      expect.objectContaining({
        remoteAccountId: 'Bank of America||Adv Plus Banking - 1234',
        accountName: 'Adv Plus Banking - 1234',
        resolvedAccountId: accountId,
        resolution: 'connector',
        transactionCount: 2,
        balanceCount: 2,
      }),
    ]);
    expect(artifact.transactionSamples).toHaveLength(2);
    expect(artifact.balanceClaims).toHaveLength(2);
    expect(
      getDb().prepare('SELECT status FROM importFiles WHERE id = ?').get(artifact.importFileId),
    ).toEqual({ status: 'previewed' });
    expect(getDb().prepare('SELECT COUNT(*) AS count FROM ledgerTransactions').get()).toEqual({
      count: 0,
    });
    expect((await listImportHistoryForTest()).imports).toHaveLength(0);

    const repeatedPreview = await stageSyncArtifact({ path: filePath, accountId });
    expect(repeatedPreview).toMatchObject({
      importFileId: artifact.importFileId,
      status: 'ready',
    });
    expect(getDb().prepare('SELECT COUNT(*) AS count FROM importFiles').get()).toEqual({
      count: 1,
    });

    // Production connector review/confirmation must survive loss of its download
    // staging file and a database backup round-trip.
    const downloadedBytes = await fs.promises.readFile(filePath);
    const retained = getDb()
      .prepare('SELECT bytes FROM importOriginals WHERE importFileId=?')
      .get(artifact.importFileId);
    expect(Buffer.from(retained!.bytes)).toEqual(downloadedBytes);
    const snapshotSource = new Database(databaseBackupStatus().databasePath, { readonly: true });
    const backupDirectory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'retention-backup-'));
    const snapshot = writeSnapshot(snapshotSource, backupDirectory, 'retention-test');
    try {
      withSnapshotFile(snapshot.path, (file) => {
        const restored = new Database(file, { readonly: true });
        try {
          const restoredOriginal = restored
            .query('SELECT bytes FROM importOriginals WHERE importFileId=?')
            .get(artifact.importFileId) as { bytes: Uint8Array };
          expect(Buffer.from(restoredOriginal.bytes)).toEqual(downloadedBytes);
        } finally {
          restored.close();
        }
      });
    } finally {
      snapshotSource.close();
      await fs.promises.rm(backupDirectory, { recursive: true, force: true });
    }
    await fs.promises.unlink(filePath);

    const review = {
      runId: 'sync-test-review',
      institutionId: 'bank-of-america' as const,
      downloaded: 1,
      readyToImport: 1,
      alreadyImported: 0,
      artifacts: [artifact],
    };
    await saveAwaitingSyncReview(review);
    const persistedJob = await caller.dataSync.status({ runId: review.runId });
    expect(persistedJob).toMatchObject({
      status: 'awaiting-confirmation',
      review: { readyToImport: 1 },
    });
    const firstOutcomes = await caller.dataSync.outcomes({ runId: review.runId });
    expect(firstOutcomes.canConfirm).toBe(true);
    getDb().prepare('UPDATE accounts SET name = ? WHERE id = ?').run('Renamed checking', accountId);
    await expect(
      caller.dataSync.confirm({ runId: review.runId, outcomeRevision: firstOutcomes.revision }),
    ).rejects.toThrow('stale');
    expect((await caller.dataSync.status({ runId: review.runId }))?.status).toBe(
      'awaiting-confirmation',
    );
    expect(
      getDb().prepare('SELECT status FROM importFiles WHERE id = ?').get(artifact.importFileId),
    ).toEqual({ status: 'previewed' });
    expect(getDb().prepare('SELECT COUNT(*) AS count FROM ledgerTransactions').get()).toEqual({
      count: 0,
    });
    const confirmedJob = await confirmReviewedSync({ runId: review.runId });
    expect(confirmedJob).toMatchObject({
      status: 'complete',
      result: {
        recordedTransactionFacts: 2,
        recordedBalanceFacts: 2,
        skippedArtifacts: 0,
      },
    });
    expect(
      getDb().prepare('SELECT status FROM importFiles WHERE id = ?').get(artifact.importFileId),
    ).toEqual({ status: 'committed' });
    expect(getDb().prepare('SELECT DISTINCT accountId FROM sourceAccounts').all()).toEqual([
      { accountId },
    ]);
    expect(getDb().prepare('SELECT COUNT(*) AS count FROM accounts').get()).toEqual({ count: 1 });
    expect(getDb().prepare('SELECT COUNT(*) AS count FROM ledgerTransactions').get()).toEqual({
      count: 2,
    });
    expect((await listImportHistoryForTest()).imports).toHaveLength(1);

    await fs.promises.writeFile(filePath, downloadedBytes);
    const duplicate = await stageSyncArtifact({ path: filePath, accountId });
    expect(duplicate.status).toBe('already-imported');
    const duplicateWithChangedConnectorIdentities = await stageSyncArtifact({
      path: filePath,
      accountRoutes: [
        { remoteAccountId: 'new-parser:first' },
        { remoteAccountId: 'new-parser:second' },
      ],
    });
    expect(duplicateWithChangedConnectorIdentities).toMatchObject({
      importFileId: artifact.importFileId,
      status: 'already-imported',
    });
    expect(getDb().prepare('SELECT COUNT(*) AS count FROM importFiles').get()).toEqual({
      count: 1,
    });
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
});

test('institution catch-up stages parser-backed Fidelity activity JSON', async () => {
  const directory = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), 'easymoney-fidelity-json-review-'),
  );
  const fileName = 'fidelity-retail-brokerage-1234-activity-2026-07-01-to-2026-07-31.json';
  const filePath = path.join(directory, fileName);
  const text = JSON.stringify({
    errors: [],
    data: {
      transactions: [
        {
          acctNum: 'Z00001234',
          date: Date.parse('2026-07-15T00:00:00.000Z') / 1_000,
          amtDetail: { net: 12.34 },
          description: `Example activity ${'detail '.repeat(1_000)}`,
        },
      ],
    },
  });
  expect(text.length).toBeGreaterThan(4_096);
  await fs.promises.writeFile(filePath, text);

  try {
    const artifact = await stageSyncArtifact({
      path: filePath,
      accountRoutes: [{ remoteAccountId: 'fidelity:Z00001234' }],
    });
    expect(artifact).toMatchObject({
      fileName,
      status: 'ready',
      parserName: 'fidelity-activity-api-json',
      transactionCount: 1,
      balanceCount: 0,
      coveredFrom: '2026-07-15',
      coveredTo: '2026-07-15',
    });
    expect(artifact.accountClaims).toEqual([
      expect.objectContaining({
        remoteAccountId: 'fidelity:Z00001234',
        accountName: 'Fidelity account ending in 1234',
        resolution: 'auto-create',
        requiresExplicitMapping: true,
        transactionCount: 1,
      }),
    ]);
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
});

test('independent sync previews arbitrate identical content once at confirmation', async () => {
  const firstAccountId = Number(
    insertRow('accounts', {
      name: 'First Synthetic Checking',
      institution: 'Bank of America',
      type: 'checking',
      currentBalance: 0,
      currency: 'USD',
      status: 'active',
    }),
  );
  const secondAccountId = Number(
    insertRow('accounts', {
      name: 'Second Synthetic Checking',
      institution: 'Bank of America',
      type: 'checking',
      currentBalance: 0,
      currency: 'USD',
      status: 'active',
    }),
  );
  const directory = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), 'easymoney-sync-arbitration-'),
  );
  const fileName = 'bofa-checking-1234-2026-07-01-to-2026-07-31.csv';
  const fileBytes = new TextEncoder().encode(
    [
      'Description,,Summary Amt.',
      'Opening Balance,,1000.00',
      'Date,Description,Amount,Running Bal.',
      '07/05/2026,SYNTHETIC PAYROLL,2500.00,3500.00',
    ].join('\n'),
  );
  await fs.promises.writeFile(path.join(directory, fileName), fileBytes);
  const manifest = (runId: string, accountId: number) => ({
    protocolVersion: SYNC_WORKER_PROTOCOL_VERSION,
    runId,
    institutionId: 'bank-of-america' as const,
    artifacts: [
      {
        fileName,
        accountId,
        sizeBytes: fileBytes.byteLength,
        sha256: new Bun.CryptoHasher('sha256').update(fileBytes).digest('hex'),
      },
    ],
  });

  try {
    const first = await stageSyncArtifactManifest(
      manifest('sync-arbitration-first', firstAccountId),
      directory,
      () => {},
    );
    const second = await stageSyncArtifactManifest(
      manifest('sync-arbitration-second', secondAccountId),
      directory,
      () => {},
    );
    expect(second.review.artifacts[0]!.importFileId).not.toBe(
      first.review.artifacts[0]!.importFileId,
    );
    await saveAwaitingSyncReview(first.review);
    await saveAwaitingSyncReview(second.review);

    expect(await confirmReviewedSync({ runId: first.review.runId })).toMatchObject({
      status: 'complete',
      result: { recordedTransactionFacts: 1, skippedArtifacts: 0 },
    });
    expect(await confirmReviewedSync({ runId: second.review.runId })).toMatchObject({
      status: 'complete',
      result: { recordedTransactionFacts: 0, skippedArtifacts: 1 },
    });
    expect(
      getDb()
        .prepare(
          `
      SELECT status, COUNT(*) AS count
      FROM importFiles
      GROUP BY status
      ORDER BY status
    `,
        )
        .all(),
    ).toEqual([
      { status: 'committed', count: 1 },
      { status: 'discarded', count: 1 },
    ]);
    expect(
      getDb()
        .prepare(
          `
      SELECT DISTINCT sa.accountId
      FROM sourceAccounts sa
      JOIN sourceFiles sf ON sf.id = sa.sourceFileId
      WHERE sf.status = 'committed'
    `,
        )
        .all(),
    ).toEqual([{ accountId: firstAccountId }]);
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
});

test('artifact fact identity ignores storage provenance and row order but preserves semantic differences', () => {
  const claims = [
    {
      remoteAccountId: 'remote:checking',
      accountName: 'Remote Checking',
      amountCents: -1200,
      balanceCents: 98_800,
      description: 'Example debit',
    },
    {
      remoteAccountId: 'remote:savings',
      accountName: 'Remote Savings',
      amountCents: 3400,
      balanceCents: 203_400,
      description: 'Example credit',
    },
  ];
  const first = stageConsolidatedSyncFacts(claims, 'first-storage-name.csv');
  const reordered = stageConsolidatedSyncFacts([...claims].reverse(), 'different-storage-name.csv');

  expect(importArtifactFactFingerprint(reordered.importFileId)).toBe(
    importArtifactFactFingerprint(first.importFileId),
  );
  getDb()
    .prepare("UPDATE importFiles SET status = 'committed' WHERE id = ?")
    .run(first.importFileId);
  getDb()
    .prepare("UPDATE sourceFiles SET status = 'committed' WHERE importFileId = ?")
    .run(first.importFileId);
  expect(findCommittedImportArtifactFactDuplicate(reordered.importFileId)).toBe(first.importFileId);

  const changedBalance = stageConsolidatedSyncFacts(
    [{ ...claims[0]!, balanceCents: 98_801 }, claims[1]!],
    'changed-balance.csv',
  );
  expect(findCommittedImportArtifactFactDuplicate(changedBalance.importFileId)).toBeNull();

  const changedCoverage = stageConsolidatedSyncFacts(claims, 'changed-coverage.csv');
  getDb()
    .prepare("UPDATE sourceFiles SET coveredTo = '2026-08-02' WHERE importFileId = ?")
    .run(changedCoverage.importFileId);
  expect(findCommittedImportArtifactFactDuplicate(changedCoverage.importFileId)).toBeNull();

  const changedParser = stageConsolidatedSyncFacts(claims, 'changed-parser.csv');
  getDb()
    .prepare("UPDATE sourceFiles SET parserName = 'different-parser' WHERE importFileId = ?")
    .run(changedParser.importFileId);
  expect(findCommittedImportArtifactFactDuplicate(changedParser.importFileId)).toBeNull();

  const changedSourceType = stageConsolidatedSyncFacts(claims, 'changed-source-type.csv');
  getDb()
    .prepare("UPDATE sourceFiles SET sourceType = 'statement' WHERE importFileId = ?")
    .run(changedSourceType.importFileId);
  expect(findCommittedImportArtifactFactDuplicate(changedSourceType.importFileId)).toBeNull();

  const changedAccount = stageConsolidatedSyncFacts(
    [{ ...claims[0]!, remoteAccountId: 'remote:other-checking' }, claims[1]!],
    'changed-account.csv',
  );
  expect(findCommittedImportArtifactFactDuplicate(changedAccount.importFileId)).toBeNull();

  const changedTransaction = stageConsolidatedSyncFacts(
    [{ ...claims[0]!, description: 'Materially different debit' }, claims[1]!],
    'changed-transaction.csv',
  );
  expect(findCommittedImportArtifactFactDuplicate(changedTransaction.importFileId)).toBeNull();

  const changedOccurrence = stageConsolidatedSyncFacts(claims, 'changed-occurrence.csv');
  const occurrenceSourceFile = getDb()
    .prepare('SELECT id FROM sourceFiles WHERE importFileId = ?')
    .get(changedOccurrence.importFileId) as { id: number };
  const occurrenceAccount = getDb()
    .prepare('SELECT id FROM sourceAccounts WHERE sourceFileId = ? ORDER BY id LIMIT 1')
    .get(occurrenceSourceFile.id) as { id: number };
  insertRow('sourceTransactions', {
    sourceFileId: occurrenceSourceFile.id,
    sourceAccountId: occurrenceAccount.id,
    stableSourceId: 'extra-occurrence',
    date: '2026-08-01',
    amountCents: -1200,
    description: 'Example debit',
    sourceRole: 'activity',
    rawJson: '{}',
  });
  expect(findCommittedImportArtifactFactDuplicate(changedOccurrence.importFileId)).toBeNull();

  getDb()
    .prepare("UPDATE importFiles SET status = 'unimported' WHERE id = ?")
    .run(first.importFileId);
  getDb()
    .prepare("UPDATE sourceFiles SET status = 'unimported' WHERE importFileId = ?")
    .run(first.importFileId);
  expect(findCommittedImportArtifactFactDuplicate(reordered.importFileId)).toBeNull();
});

test('manual balance-only preview marks byte-distinct repeated facts already imported', async () => {
  const accountId = Number(
    insertRow('accounts', {
      name: 'Advantage Savings - 1234',
      institution: 'Bank of America',
      type: 'savings',
      currentBalance: 0,
      currency: 'USD',
      last4: '1234',
      status: 'active',
    }),
  );
  const text = [
    'Description,,Summary Amt.',
    'Opening Balance,,1000.00',
    'Date,Description,Amount,Running Bal.',
    '01/05/2026,BALANCE SNAPSHOT,,1000.00',
  ].join('\n');
  const first = await postImportPreview('bofa-savings-1234-2026-01-01-to-2026-01-31.csv', text);
  expect(first.transactions).toHaveLength(0);
  expect(first.balanceRowIds).toHaveLength(1);
  await commitImportForTest({
    accountId: null,
    importFileId: first.importFileId,
    importRowIds: [],
    balanceRowIds: first.balanceRowIds,
    accountMappings: [
      {
        sourceAccountId: first.accountMappings[0].sourceAccountId,
        mode: 'existing',
        accountId,
        last4: '1234',
      },
    ],
  });

  const repeated = await postImportPreview(
    'bofa-savings-1234-2025-01-01-to-2027-01-31.csv',
    `${text}\n`,
  );
  expect(
    getDb().prepare('SELECT contentHash FROM importFiles WHERE id = ?').get(repeated.importFileId),
  ).not.toEqual(
    getDb().prepare('SELECT contentHash FROM importFiles WHERE id = ?').get(first.importFileId),
  );
  expect(repeated).toMatchObject({
    alreadyImported: true,
    duplicateOfImportFileId: first.importFileId,
    transactions: [],
  });
  expect(repeated.balanceRowIds).toHaveLength(1);
  expect(
    getDb().prepare('SELECT status FROM importFiles WHERE id = ?').get(repeated.importFileId),
  ).toEqual({ status: 'discarded' });
  expect(
    getDb().prepare("SELECT COUNT(*) AS count FROM sourceFiles WHERE status = 'committed'").get(),
  ).toEqual({ count: 1 });
});

test('sync review recognizes byte-distinct repeated balance facts before confirmation', async () => {
  const accountId = Number(
    insertRow('accounts', {
      name: 'Advantage Savings - 1234',
      institution: 'Bank of America',
      type: 'savings',
      currentBalance: 0,
      currency: 'USD',
      last4: '1234',
      status: 'active',
    }),
  );
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'easymoney-semantic-sync-'));
  const firstName = 'bofa-savings-1234-2026-01-01-to-2026-01-31.csv';
  const repeatedName = 'bofa-savings-1234-2025-01-01-to-2027-01-31.csv';
  const text = [
    'Description,,Summary Amt.',
    'Opening Balance,,1000.00',
    'Date,Description,Amount,Running Bal.',
    '01/05/2026,BALANCE SNAPSHOT,,1000.00',
  ].join('\n');
  await fs.promises.writeFile(path.join(directory, firstName), text);
  await fs.promises.writeFile(path.join(directory, repeatedName), `${text}\n`);

  try {
    const first = await stageSyncArtifact({
      path: path.join(directory, firstName),
      accountId,
    });
    const review = {
      runId: 'sync-semantic-first',
      institutionId: 'bank-of-america' as const,
      downloaded: 1,
      readyToImport: 1,
      alreadyImported: 0,
      artifacts: [first],
    };
    await saveAwaitingSyncReview(review);
    await confirmReviewedSync({ runId: review.runId });

    const repeated = await stageSyncArtifact({
      path: path.join(directory, repeatedName),
      accountId,
    });
    expect(repeated).toMatchObject({
      importFileId: first.importFileId,
      status: 'already-imported',
      transactionCount: 0,
      balanceCount: 1,
    });
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
});

test('independent byte-distinct semantic previews arbitrate once at confirmation', async () => {
  const accountId = Number(
    insertRow('accounts', {
      name: 'Advantage Savings - 1234',
      institution: 'Bank of America',
      type: 'savings',
      currentBalance: 0,
      currency: 'USD',
      last4: '1234',
      status: 'active',
    }),
  );
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'easymoney-semantic-race-'));
  const firstName = 'bofa-savings-1234-2026-01-01-to-2026-01-31.csv';
  const secondName = 'bofa-savings-1234-2025-01-01-to-2027-01-31.csv';
  const firstBytes = new TextEncoder().encode(
    [
      'Description,,Summary Amt.',
      'Opening Balance,,1000.00',
      'Date,Description,Amount,Running Bal.',
      '01/05/2026,BALANCE SNAPSHOT,,1000.00',
    ].join('\n'),
  );
  const secondBytes = new Uint8Array([...firstBytes, 10]);
  await fs.promises.writeFile(path.join(directory, firstName), firstBytes);
  await fs.promises.writeFile(path.join(directory, secondName), secondBytes);
  const manifest = (runId: string, fileName: string, bytes: Uint8Array) => ({
    protocolVersion: SYNC_WORKER_PROTOCOL_VERSION,
    runId,
    institutionId: 'bank-of-america' as const,
    artifacts: [
      {
        fileName,
        accountId,
        sizeBytes: bytes.byteLength,
        sha256: new Bun.CryptoHasher('sha256').update(bytes).digest('hex'),
      },
    ],
  });

  try {
    const first = await stageSyncArtifactManifest(
      manifest('sync-semantic-race-first', firstName, firstBytes),
      directory,
      () => {},
    );
    const second = await stageSyncArtifactManifest(
      manifest('sync-semantic-race-second', secondName, secondBytes),
      directory,
      () => {},
    );
    expect(first.review.readyToImport).toBe(1);
    expect(second.review.readyToImport).toBe(1);
    await saveAwaitingSyncReview(first.review);
    await saveAwaitingSyncReview(second.review);

    expect(await confirmReviewedSync({ runId: first.review.runId })).toMatchObject({
      status: 'complete',
      result: { recordedBalanceFacts: 1, skippedArtifacts: 0 },
    });
    expect(await confirmReviewedSync({ runId: second.review.runId })).toMatchObject({
      status: 'complete',
      result: { recordedBalanceFacts: 0, skippedArtifacts: 1 },
    });
    expect(
      getDb()
        .prepare(
          'SELECT status, COUNT(*) AS count FROM importFiles GROUP BY status ORDER BY status',
        )
        .all(),
    ).toEqual([
      { status: 'committed', count: 1 },
      { status: 'discarded', count: 1 },
    ]);
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
});

test('TIAA worker staging keeps six repeated activity identities and one statement identity distinct', async () => {
  const accountId = Number(
    insertRow('accounts', {
      name: 'Synthetic 403(b)',
      institution: 'TIAA',
      type: 'investment',
      accountHolder: 'Synthetic Holder',
      currentBalance: 0,
      currency: 'USD',
      status: 'active',
    }),
  );
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'easymoney-tiaa-routes-'));
  const activityFiles = [
    {
      fileName: 'tiaa-retirement-annuity-2026-period-one.csv',
      text: syntheticTiaaActivityCsv('01/05/2026'),
    },
    {
      fileName: 'tiaa-retirement-annuity-2026-period-two.csv',
      text: syntheticTiaaActivityCsv('07/05/2026'),
    },
  ];

  try {
    const manifestArtifacts = [];
    for (const activity of activityFiles) {
      const bytes = new TextEncoder().encode(activity.text);
      await fs.promises.writeFile(path.join(directory, activity.fileName), bytes);
      manifestArtifacts.push({
        fileName: activity.fileName,
        accountRoutes: syntheticTiaaActivityRoutes(),
        sizeBytes: bytes.byteLength,
        sha256: new Bun.CryptoHasher('sha256').update(bytes).digest('hex'),
      });
    }
    const stagedActivity = await stageSyncArtifactManifest(
      {
        protocolVersion: SYNC_WORKER_PROTOCOL_VERSION,
        runId: 'sync-tiaa-grouped-identities',
        institutionId: 'tiaa',
        artifacts: manifestArtifacts,
      },
      directory,
      () => {},
    );
    const statement = stageConsolidatedSyncFacts(
      [
        {
          remoteAccountId: 'TIAA||Retirement Annuity',
          accountName: 'Retirement Annuity',
          amountCents: 125_00,
          balanceCents: 900_000_00,
        },
      ],
      'tiaa-2026-06-30-retirement-q2-2026-acde1234abcd.pdf',
      'statement',
    );
    const statementReview = buildSyncArtifactReview({
      importFileId: statement.importFileId,
      fileName: statement.fileName,
      status: 'ready',
      accountRoutes: [{ remoteAccountId: 'TIAA||Retirement Annuity' }],
    });
    const artifacts = [...stagedActivity.review.artifacts, statementReview];
    const claims = artifacts.flatMap((artifact) => artifact.accountClaims);
    const claimsByRemoteId = new Map<string, (typeof claims)[number]>();
    for (const claim of claims) claimsByRemoteId.set(claim.remoteAccountId, claim);

    expect(
      stagedActivity.review.artifacts.map((artifact) => artifact.accountClaims.length),
    ).toEqual([6, 6]);
    expect(claims).toHaveLength(13);
    expect([...claimsByRemoteId.keys()].sort()).toEqual(
      [
        'TIAA||Retirement Annuity',
        ...SYNTHETIC_TIAA_ACCOUNT_IDS.map((accountId) => `TIAA||Retirement Annuity ${accountId}`),
      ].sort(),
    );
    expect(claimsByRemoteId.size).toBe(7);
    expect(claims.every((claim) => claim.requiresExplicitMapping)).toBe(true);

    const review = {
      runId: 'sync-tiaa-grouped-identities',
      institutionId: 'tiaa' as const,
      downloaded: 3,
      readyToImport: 3,
      alreadyImported: 0,
      artifacts,
    };
    await saveAwaitingSyncReview(review);
    const confirmed = await confirmReviewedSync({
      runId: review.runId,
      accountMappings: [...claimsByRemoteId.values()].map((claim) => ({
        sourceAccountId: claim.sourceAccountId,
        mode: 'existing' as const,
        accountId,
      })),
    });

    expect(confirmed).toMatchObject({
      status: 'complete',
      result: {
        recordedTransactionFacts: 13,
        recordedBalanceFacts: 1,
        skippedArtifacts: 0,
      },
    });
    expect(
      getDb()
        .prepare('SELECT COUNT(*) AS count FROM sourceAccounts WHERE accountId = ?')
        .get(accountId),
    ).toEqual({ count: 13 });
    expect(
      getDb().prepare("SELECT COUNT(*) AS count FROM importFiles WHERE status = 'committed'").get(),
    ).toEqual({ count: 3 });
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
});

test('TIAA manifest staging discards earlier previews when a later artifact fails', async () => {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'easymoney-tiaa-partial-'));
  const fileName = 'tiaa-retirement-annuity-2026-period-one.csv';
  const text = syntheticTiaaActivityCsv('01/05/2026');
  const bytes = new TextEncoder().encode(text);
  await fs.promises.writeFile(path.join(directory, fileName), bytes);

  try {
    await expect(
      stageSyncArtifactManifest(
        {
          protocolVersion: SYNC_WORKER_PROTOCOL_VERSION,
          runId: 'sync-tiaa-partial-staging',
          institutionId: 'tiaa',
          artifacts: [
            {
              fileName,
              accountRoutes: syntheticTiaaActivityRoutes(),
              sizeBytes: bytes.byteLength,
              sha256: new Bun.CryptoHasher('sha256').update(bytes).digest('hex'),
            },
            {
              fileName: 'tiaa-retirement-annuity-2026-missing.csv',
              accountRoutes: syntheticTiaaActivityRoutes(),
              sizeBytes: 1,
              sha256: '0'.repeat(64),
            },
          ],
        },
        directory,
        () => {},
      ),
    ).rejects.toThrow();

    expect(getDb().prepare('SELECT status FROM importFiles').all()).toEqual([
      { status: 'discarded' },
    ]);
    expect(getDb().prepare('SELECT status FROM sourceFiles').all()).toEqual([
      { status: 'discarded' },
    ]);
    expect(
      getDb().prepare("SELECT COUNT(*) AS count FROM importFiles WHERE status = 'previewed'").get(),
    ).toEqual({ count: 0 });
    expect(getDb().prepare('SELECT COUNT(*) AS count FROM accounts').get()).toEqual({ count: 0 });
    expect(getDb().prepare('SELECT COUNT(*) AS count FROM ledgerTransactions').get()).toEqual({
      count: 0,
    });
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
});

test('TIAA committed duplicate reuse ignores obsolete stored parser identities', async () => {
  const accountId = Number(
    insertRow('accounts', {
      name: 'Synthetic 403(b)',
      institution: 'TIAA',
      type: 'investment',
      currentBalance: 0,
      currency: 'USD',
      status: 'active',
    }),
  );
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'easymoney-tiaa-committed-'));
  const fileName = 'tiaa-retirement-annuity-2026-current.csv';
  const text = syntheticTiaaActivityCsv('01/05/2026');
  const bytes = new TextEncoder().encode(text);
  const contentHash = hashImportContent(text, bytes);
  await fs.promises.writeFile(path.join(directory, fileName), bytes);
  const importFileId = Number(
    insertRow('importFiles', {
      fileName: 'legacy-tiaa-activity.csv',
      contentHash,
      parserName: 'tiaa-activity-csv',
      sourceType: 'activity-export',
      institution: 'TIAA',
      status: 'committed',
    }),
  );
  const sourceFileId = Number(
    insertRow('sourceFiles', {
      importFileId,
      fileName: 'legacy-tiaa-activity.csv',
      contentHash,
      parserName: 'tiaa-activity-csv',
      sourceType: 'activity-export',
      institution: 'TIAA',
      status: 'committed',
    }),
  );
  insertRow('sourceAccounts', {
    sourceFileId,
    accountId,
    institution: 'TIAA',
    sourceAccountKey: 'TIAA||Retirement Annuity',
    sourceAccountName: 'Retirement Annuity',
  });

  try {
    const staged = await stageSyncArtifactManifest(
      {
        protocolVersion: SYNC_WORKER_PROTOCOL_VERSION,
        runId: 'sync-tiaa-committed-duplicate',
        institutionId: 'tiaa',
        artifacts: [
          {
            fileName,
            accountRoutes: syntheticTiaaActivityRoutes(),
            sizeBytes: bytes.byteLength,
            sha256: new Bun.CryptoHasher('sha256').update(bytes).digest('hex'),
          },
        ],
      },
      directory,
      () => {},
    );

    expect(staged.createdImportFileIds).toEqual([]);
    expect(staged.review).toMatchObject({
      readyToImport: 0,
      alreadyImported: 1,
      artifacts: [
        {
          importFileId,
          status: 'already-imported',
          accountClaims: [{ remoteAccountId: 'TIAA||Retirement Annuity' }],
          warnings: [],
        },
      ],
    });
    expect(getDb().prepare('SELECT COUNT(*) AS count FROM importFiles').get()).toEqual({
      count: 1,
    });
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
});

test('TIAA re-download leaves an inactive legacy import untouched and stages new parser claims', async () => {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'easymoney-tiaa-unimported-'));
  const fileName = 'tiaa-retirement-annuity-2026-current.csv';
  const text = syntheticTiaaActivityCsv('01/05/2026');
  const bytes = new TextEncoder().encode(text);
  const contentHash = hashImportContent(text, bytes);
  await fs.promises.writeFile(path.join(directory, fileName), bytes);
  const legacyImportFileId = Number(
    insertRow('importFiles', {
      fileName: 'legacy-tiaa-activity.csv',
      contentHash,
      parserName: 'tiaa-activity-csv',
      sourceType: 'activity-export',
      institution: 'TIAA',
      status: 'unimported',
    }),
  );
  const legacySourceFileId = Number(
    insertRow('sourceFiles', {
      importFileId: legacyImportFileId,
      fileName: 'legacy-tiaa-activity.csv',
      contentHash,
      parserName: 'tiaa-activity-csv',
      sourceType: 'activity-export',
      institution: 'TIAA',
      status: 'unimported',
    }),
  );
  insertRow('sourceAccounts', {
    sourceFileId: legacySourceFileId,
    institution: 'TIAA',
    sourceAccountKey: 'TIAA||Retirement Annuity',
    sourceAccountName: 'Retirement Annuity',
  });

  try {
    const staged = await stageSyncArtifactManifest(
      {
        protocolVersion: SYNC_WORKER_PROTOCOL_VERSION,
        runId: 'sync-tiaa-unimported-redownload',
        institutionId: 'tiaa',
        artifacts: [
          {
            fileName,
            accountRoutes: syntheticTiaaActivityRoutes(),
            sizeBytes: bytes.byteLength,
            sha256: new Bun.CryptoHasher('sha256').update(bytes).digest('hex'),
          },
        ],
      },
      directory,
      () => {},
    );

    expect(staged.review.artifacts[0]!.accountClaims).toHaveLength(6);
    expect(
      staged.review.artifacts[0]!.accountClaims.every((claim) => claim.requiresExplicitMapping),
    ).toBe(true);
    expect(
      getDb().prepare('SELECT status FROM importFiles WHERE id = ?').get(legacyImportFileId),
    ).toEqual({ status: 'unimported' });
    expect(
      getDb().prepare('SELECT status FROM sourceFiles WHERE id = ?').get(legacySourceFileId),
    ).toEqual({ status: 'unimported' });
    expect(
      getDb().prepare("SELECT COUNT(*) AS count FROM importFiles WHERE status = 'previewed'").get(),
    ).toEqual({ count: 1 });
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
});

test('catch-up commits two consolidated source-account claims to independent local accounts', async () => {
  const firstAccountId = Number(
    insertRow('accounts', {
      name: 'First Local Account',
      institution: 'Example Institution',
      type: 'checking',
      currentBalance: 0,
      currency: 'USD',
      status: 'active',
    }),
  );
  const secondAccountId = Number(
    insertRow('accounts', {
      name: 'Second Local Account',
      institution: 'Example Institution',
      type: 'savings',
      currentBalance: 0,
      currency: 'USD',
      status: 'active',
    }),
  );
  const staged = stageConsolidatedSyncFacts(
    [
      { remoteAccountId: 'remote:first', accountName: 'Remote Checking', amountCents: -1200 },
      { remoteAccountId: 'remote:second', accountName: 'Remote Savings', amountCents: 3400 },
    ],
    'consolidated-two-account-review.csv',
  );
  const artifact = buildSyncArtifactReview({
    importFileId: staged.importFileId,
    fileName: staged.fileName,
    status: 'ready',
    accountRoutes: [
      { remoteAccountId: 'remote:first', accountId: firstAccountId },
      { remoteAccountId: 'remote:second', accountId: secondAccountId },
    ],
  });

  expect(artifact).toMatchObject({ accountId: null, accountName: null, transactionCount: 2 });
  expect(artifact.accountClaims).toEqual([
    expect.objectContaining({
      remoteAccountId: 'remote:first',
      resolvedAccountId: firstAccountId,
      resolution: 'connector',
    }),
    expect.objectContaining({
      remoteAccountId: 'remote:second',
      resolvedAccountId: secondAccountId,
      resolution: 'connector',
    }),
  ]);

  const review = {
    runId: 'sync-consolidated-two-account',
    institutionId: 'bank-of-america' as const,
    downloaded: 1,
    readyToImport: 1,
    alreadyImported: 0,
    artifacts: [artifact],
  };
  await saveAwaitingSyncReview(review);
  const confirmed = await confirmReviewedSync({
    runId: review.runId,
    accountMappings: artifact.accountClaims.map((claim) => ({
      sourceAccountId: claim.sourceAccountId,
      mode: 'auto',
    })),
  });

  expect(confirmed.status).toBe('complete');
  expect(getDb().prepare('SELECT accountId FROM sourceAccounts ORDER BY id').all()).toEqual([
    { accountId: firstAccountId },
    { accountId: secondAccountId },
  ]);
  expect(
    getDb()
      .prepare(
        'SELECT accountId, COUNT(*) AS count FROM ledgerTransactions GROUP BY accountId ORDER BY accountId',
      )
      .all(),
  ).toEqual([
    { accountId: firstAccountId, count: 1 },
    { accountId: secondAccountId, count: 1 },
  ]);
  expect(automaticCategorizationStatus().pending).toBe(2);
  expect(getDb().prepare('SELECT * FROM transactionAnnotations').all()).toEqual([]);
});

test('catch-up requires explicit choices for partial and destinationless connector routes', async () => {
  const routedAccountId = Number(
    insertRow('accounts', {
      name: 'Routed Local Account',
      institution: 'Example Institution',
      type: 'checking',
      currentBalance: 0,
      currency: 'USD',
      status: 'active',
    }),
  );
  const suggestedAccountId = Number(
    insertRow('accounts', {
      name: 'Suggested Remote Savings',
      institution: 'Example Institution',
      type: 'savings',
      currentBalance: 0,
      currency: 'USD',
      status: 'active',
    }),
  );
  const unroutedAccountId = Number(
    insertRow('accounts', {
      name: 'Unrouted Remote Card',
      institution: 'Example Institution',
      type: 'credit',
      currentBalance: 0,
      currency: 'USD',
      status: 'active',
    }),
  );
  const staged = stageConsolidatedSyncFacts(
    [
      { remoteAccountId: 'remote:routed', accountName: 'Remote Checking' },
      { remoteAccountId: 'remote:destinationless', accountName: 'Suggested Remote Savings' },
      { remoteAccountId: 'remote:unrouted', accountName: 'Unrouted Remote Card' },
    ],
    'partial-connector-routes.csv',
  );
  const artifact = buildSyncArtifactReview({
    importFileId: staged.importFileId,
    fileName: staged.fileName,
    status: 'ready',
    accountRoutes: [
      { remoteAccountId: 'remote:routed', accountId: routedAccountId },
      { remoteAccountId: 'remote:destinationless' },
    ],
  });

  expect(artifact.accountClaims).toEqual([
    expect.objectContaining({
      remoteAccountId: 'remote:routed',
      resolvedAccountId: routedAccountId,
      resolution: 'connector',
      requiresExplicitMapping: false,
    }),
    expect.objectContaining({
      remoteAccountId: 'remote:destinationless',
      resolvedAccountId: suggestedAccountId,
      resolution: 'exact',
      requiresExplicitMapping: true,
    }),
    expect.objectContaining({
      remoteAccountId: 'remote:unrouted',
      resolvedAccountId: unroutedAccountId,
      resolution: 'exact',
      requiresExplicitMapping: true,
    }),
  ]);

  const review = {
    runId: 'sync-partial-connector-routes',
    institutionId: 'bank-of-america' as const,
    downloaded: 1,
    readyToImport: 1,
    alreadyImported: 0,
    artifacts: [artifact],
  };
  await saveAwaitingSyncReview(review);
  await expect(confirmReviewedSync({ runId: review.runId })).rejects.toThrow(
    'Resolve every source account before confirming the catch-up.',
  );

  const confirmed = await confirmReviewedSync({
    runId: review.runId,
    accountMappings: [
      { sourceAccountId: staged.sourceAccountIds[0]!, mode: 'auto' },
      {
        sourceAccountId: staged.sourceAccountIds[1]!,
        mode: 'existing',
        accountId: suggestedAccountId,
      },
      {
        sourceAccountId: staged.sourceAccountIds[2]!,
        mode: 'existing',
        accountId: unroutedAccountId,
      },
    ],
  });
  expect(confirmed.status).toBe('complete');
  expect(getDb().prepare('SELECT accountId FROM sourceAccounts ORDER BY id').all()).toEqual([
    { accountId: routedAccountId },
    { accountId: suggestedAccountId },
    { accountId: unroutedAccountId },
  ]);
});

test('catch-up confirmation rejects unvalidated mapping decision variants at the API boundary', async () => {
  const staged = stageConsolidatedSyncFacts(
    [{ remoteAccountId: 'remote:validated-input', accountName: 'Validated Input Account' }],
    'validated-confirmation-input.csv',
  );
  const artifact = buildSyncArtifactReview({
    importFileId: staged.importFileId,
    fileName: staged.fileName,
    status: 'ready',
    accountRoutes: [{ remoteAccountId: 'remote:validated-input' }],
  });
  const review = {
    runId: 'sync-validated-confirmation-input',
    institutionId: 'bank-of-america' as const,
    downloaded: 1,
    readyToImport: 1,
    alreadyImported: 0,
    artifacts: [artifact],
  };
  await saveAwaitingSyncReview(review);

  await expect(
    confirmReviewedSync({
      runId: review.runId,
      accountMappings: [
        {
          sourceAccountId: staged.sourceAccountIds[0]!,
          mode: 'invented-mode',
          accountId: 1,
        },
      ],
    } as never),
  ).rejects.toThrow();
  expect((await caller.dataSync.status({ runId: review.runId }))?.status).toBe(
    'awaiting-confirmation',
  );
});

test('catch-up review exposes conservative last-four and latest downloaded balance evidence', () => {
  const staged = stageConsolidatedSyncFacts(
    [
      {
        remoteAccountId: 'remote:masked-balance-evidence',
        accountName: 'Example Savings ending in 1234',
        balanceCents: 12_345,
      },
      {
        remoteAccountId: 'remote:unlabeled-balance-evidence',
        accountName: 'Example Savings projection 2026',
      },
    ],
    'account-evidence-review.csv',
  );
  const sourceFile = getDb()
    .prepare(
      `
    SELECT sourceFileId
    FROM sourceAccounts
    WHERE id = ?
  `,
    )
    .get(staged.sourceAccountIds[0]!) as { sourceFileId: number };
  insertRow('sourceBalances', {
    sourceFileId: sourceFile.sourceFileId,
    sourceAccountId: staged.sourceAccountIds[0]!,
    date: '2026-08-15',
    balanceCents: 0,
    rawJson: '{}',
    createdAt: '2026-08-20T00:00:00.000Z',
  });

  const artifact = buildSyncArtifactReview({
    importFileId: staged.importFileId,
    fileName: staged.fileName,
    status: 'ready',
    accountRoutes: [
      { remoteAccountId: 'remote:masked-balance-evidence' },
      { remoteAccountId: 'remote:unlabeled-balance-evidence' },
    ],
  });

  expect(artifact.accountClaims[0]).toEqual(
    expect.objectContaining({
      last4: '1234',
      balanceCount: 2,
      latestBalanceDate: '2026-08-15',
      latestBalanceCents: 0,
    }),
  );
  expect(artifact.accountClaims[1]).toEqual(
    expect.objectContaining({
      last4: null,
      balanceCount: 0,
      latestBalanceDate: null,
      latestBalanceCents: null,
    }),
  );
});

test('catch-up enriches legacy review claims with current staged last-four evidence', async () => {
  const staged = stageConsolidatedSyncFacts(
    [
      {
        remoteAccountId: 'remote:legacy-review-evidence',
        accountName: 'Legacy Review Savings ending in 4321',
        balanceCents: 50_000,
      },
    ],
    'legacy-account-evidence-review.csv',
  );
  const artifact = buildSyncArtifactReview({
    importFileId: staged.importFileId,
    fileName: staged.fileName,
    status: 'ready',
    accountRoutes: [{ remoteAccountId: 'remote:legacy-review-evidence' }],
  });
  const legacyAccountClaims = artifact.accountClaims.map((claim) => {
    const legacyClaim: Partial<typeof claim> = { ...claim };
    legacyClaim.resolution = 'ambiguous';
    delete legacyClaim.last4;
    delete legacyClaim.latestBalanceDate;
    delete legacyClaim.latestBalanceCents;
    return legacyClaim;
  });
  const review = {
    runId: 'sync-legacy-account-evidence-review',
    institutionId: 'bank-of-america' as const,
    downloaded: 1,
    readyToImport: 1,
    alreadyImported: 0,
    artifacts: [{ ...artifact, accountClaims: legacyAccountClaims }],
  };
  await saveAwaitingSyncReview(review);

  const loaded = await caller.dataSync.status({ runId: review.runId });
  expect(loaded?.review?.artifacts[0]?.accountClaims[0]).toEqual(
    expect.objectContaining({
      sourceAccountId: staged.sourceAccountIds[0]!,
      remoteAccountId: 'remote:legacy-review-evidence',
      resolution: 'ambiguous',
      last4: '4321',
      latestBalanceDate: '2026-08-01',
      latestBalanceCents: 50_000,
    }),
  );

  const confirmed = await confirmReviewedSync({
    runId: review.runId,
    accountMappings: [
      {
        sourceAccountId: staged.sourceAccountIds[0]!,
        mode: 'create',
        account: {
          name: 'Legacy Evidence Destination',
          institution: 'Example Institution',
          type: 'savings',
          currency: 'USD',
        },
      },
    ],
  });

  expect(confirmed.status).toBe('complete');
  expect(
    getDb()
      .prepare(
        `
    SELECT last4
    FROM accounts
    WHERE name = 'Legacy Evidence Destination'
  `,
      )
      .get(),
  ).toEqual({ last4: '4321' });
});

test('catch-up rejects conflicting last-four evidence for one remote identity', async () => {
  const first = stageConsolidatedSyncFacts(
    [
      {
        remoteAccountId: 'remote:conflicting-last-four',
        accountName: 'Example Account ending in 1111',
      },
    ],
    'conflicting-last-four-activity.csv',
  );
  const second = stageConsolidatedSyncFacts(
    [
      {
        remoteAccountId: 'remote:conflicting-last-four',
        accountName: 'Example Account ending in 2222',
      },
    ],
    'conflicting-last-four-statement.pdf',
    'statement',
  );
  const artifacts = [first, second].map((stagedArtifact) =>
    buildSyncArtifactReview({
      importFileId: stagedArtifact.importFileId,
      fileName: stagedArtifact.fileName,
      status: 'ready',
      accountRoutes: [{ remoteAccountId: 'remote:conflicting-last-four' }],
    }),
  );
  const review = {
    runId: 'sync-conflicting-last-four-evidence',
    institutionId: 'bank-of-america' as const,
    downloaded: 2,
    readyToImport: 2,
    alreadyImported: 0,
    artifacts,
  };
  await saveAwaitingSyncReview(review);

  await expect(
    confirmReviewedSync({
      runId: review.runId,
      accountMappings: [
        {
          sourceAccountId: first.sourceAccountIds[0]!,
          mode: 'create',
          account: {
            name: 'Conflicting Evidence Destination',
            institution: 'Example Institution',
            type: 'savings',
            currency: 'USD',
          },
        },
      ],
    }),
  ).rejects.toThrow('Downloaded files disagree about the account last four.');
  expect(getDb().prepare('SELECT COUNT(*) AS count FROM accounts').get()).toEqual({ count: 0 });
  expect(getDb().prepare('SELECT status FROM importFiles ORDER BY id').all()).toEqual([
    { status: 'previewed' },
    { status: 'previewed' },
  ]);
});

test('catch-up rejects a submitted last four that conflicts with downloaded evidence', async () => {
  const staged = stageConsolidatedSyncFacts(
    [
      {
        remoteAccountId: 'remote:submitted-last-four-conflict',
        accountName: 'Example Checking ending in 1234',
      },
    ],
    'submitted-last-four-conflict.csv',
  );
  const artifact = buildSyncArtifactReview({
    importFileId: staged.importFileId,
    fileName: staged.fileName,
    status: 'ready',
    accountRoutes: [{ remoteAccountId: 'remote:submitted-last-four-conflict' }],
  });
  const review = {
    runId: 'sync-submitted-last-four-conflict',
    institutionId: 'bank-of-america' as const,
    downloaded: 1,
    readyToImport: 1,
    alreadyImported: 0,
    artifacts: [artifact],
  };
  await saveAwaitingSyncReview(review);

  await expect(
    confirmReviewedSync({
      runId: review.runId,
      accountMappings: [
        {
          sourceAccountId: staged.sourceAccountIds[0]!,
          last4: '5678',
          mode: 'create',
          account: {
            name: 'Submitted Conflict Destination',
            institution: 'Example Institution',
            type: 'checking',
            currency: 'USD',
          },
        },
      ],
    }),
  ).rejects.toThrow('Downloaded account last four conflicts with the submitted account last four.');
  expect(getDb().prepare('SELECT COUNT(*) AS count FROM accounts').get()).toEqual({ count: 0 });
  expect(getDb().prepare('SELECT status FROM importFiles').all()).toEqual([
    { status: 'previewed' },
  ]);
});

test('catch-up creates one local account for the same remote identity across activity and statements', async () => {
  const activity = stageConsolidatedSyncFacts(
    [
      {
        remoteAccountId: 'remote:shared-retirement',
        accountName: 'Retirement Activity ending in 8765',
      },
    ],
    'shared-retirement-activity.csv',
    'activity-export',
  );
  const statement = stageConsolidatedSyncFacts(
    [
      {
        remoteAccountId: 'remote:shared-retirement',
        accountName: 'Retirement Quarterly Statement ending in 8765',
        balanceCents: 7250000,
      },
    ],
    'shared-retirement-statement.pdf',
    'statement',
  );
  const artifacts = [activity, statement].map((staged) =>
    buildSyncArtifactReview({
      importFileId: staged.importFileId,
      fileName: staged.fileName,
      status: 'ready',
      accountRoutes: [{ remoteAccountId: 'remote:shared-retirement' }],
    }),
  );
  const review = {
    runId: 'sync-shared-remote-identity',
    institutionId: 'bank-of-america' as const,
    downloaded: 2,
    readyToImport: 2,
    alreadyImported: 0,
    artifacts,
  };
  await saveAwaitingSyncReview(review);

  const confirmed = await confirmReviewedSync({
    runId: review.runId,
    accountMappings: [
      {
        sourceAccountId: activity.sourceAccountIds[0]!,
        mode: 'create',
        account: {
          name: 'Shared Retirement Account',
          institution: 'Example Institution',
          type: 'investment',
          currency: 'USD',
        },
      },
    ],
  });

  expect(confirmed.status).toBe('complete');
  const createdAccounts = getDb()
    .prepare(
      `
    SELECT id, last4
    FROM accounts
    WHERE name = 'Shared Retirement Account'
  `,
    )
    .all() as Array<{ id: number; last4: string | null }>;
  expect(createdAccounts).toHaveLength(1);
  expect(createdAccounts[0]!.last4).toBe('8765');
  expect(
    getDb()
      .prepare(
        `
    SELECT DISTINCT accountId
    FROM sourceAccounts
    WHERE sourceAccountKey = 'remote:shared-retirement'
  `,
      )
      .all(),
  ).toEqual([{ accountId: createdAccounts[0]!.id }]);
  expect(
    getDb()
      .prepare(
        `
    SELECT COUNT(*) AS count
    FROM sourceAccounts
    WHERE sourceAccountKey = 'remote:shared-retirement'
      AND accountId = ?
  `,
      )
      .get(createdAccounts[0]!.id),
  ).toEqual({ count: 2 });
  expect(getDb().prepare('SELECT status FROM importFiles ORDER BY id').all()).toEqual([
    { status: 'committed' },
    { status: 'committed' },
  ]);
});

test('catch-up rejects conflicting destinations for repeated remote identities', async () => {
  const firstAccountId = Number(
    insertRow('accounts', {
      name: 'First Existing Destination',
      institution: 'Example Institution',
      type: 'investment',
      currentBalance: 0,
      status: 'active',
    }),
  );
  const secondAccountId = Number(
    insertRow('accounts', {
      name: 'Second Existing Destination',
      institution: 'Example Institution',
      type: 'investment',
      currentBalance: 0,
      status: 'active',
    }),
  );
  const first = stageConsolidatedSyncFacts(
    [{ remoteAccountId: 'remote:conflicting-destination', accountName: 'First Download' }],
    'conflicting-destination-activity.csv',
  );
  const second = stageConsolidatedSyncFacts(
    [{ remoteAccountId: 'remote:conflicting-destination', accountName: 'Second Download' }],
    'conflicting-destination-statement.pdf',
    'statement',
  );
  const artifacts = [first, second].map((staged) =>
    buildSyncArtifactReview({
      importFileId: staged.importFileId,
      fileName: staged.fileName,
      status: 'ready',
      accountRoutes: [{ remoteAccountId: 'remote:conflicting-destination' }],
    }),
  );
  const review = {
    runId: 'sync-conflicting-remote-destination',
    institutionId: 'bank-of-america' as const,
    downloaded: 2,
    readyToImport: 2,
    alreadyImported: 0,
    artifacts,
  };
  await saveAwaitingSyncReview(review);

  await expect(
    confirmReviewedSync({
      runId: review.runId,
      accountMappings: [
        {
          sourceAccountId: first.sourceAccountIds[0]!,
          mode: 'existing',
          accountId: firstAccountId,
        },
        {
          sourceAccountId: second.sourceAccountIds[0]!,
          mode: 'existing',
          accountId: secondAccountId,
        },
      ],
    }),
  ).rejects.toThrow(
    'Remote account remote:conflicting-destination has conflicting account choices.',
  );
  expect(getDb().prepare('SELECT accountId FROM sourceAccounts ORDER BY id').all()).toEqual([
    { accountId: null },
    { accountId: null },
  ]);
  expect(getDb().prepare('SELECT status FROM importFiles ORDER BY id').all()).toEqual([
    { status: 'previewed' },
    { status: 'previewed' },
  ]);
});

test('catch-up rejects one auto decision when repeated remote claims resolve to different accounts', async () => {
  const firstAccountId = Number(
    insertRow('accounts', {
      name: 'First Automatic Destination',
      institution: 'Example Institution',
      type: 'investment',
      currentBalance: 0,
      status: 'active',
    }),
  );
  const secondAccountId = Number(
    insertRow('accounts', {
      name: 'Second Automatic Destination',
      institution: 'Example Institution',
      type: 'investment',
      currentBalance: 0,
      status: 'active',
    }),
  );
  const first = stageConsolidatedSyncFacts(
    [{ remoteAccountId: 'remote:conflicting-auto', accountName: 'First Automatic Download' }],
    'conflicting-auto-activity.csv',
  );
  const second = stageConsolidatedSyncFacts(
    [{ remoteAccountId: 'remote:conflicting-auto', accountName: 'Second Automatic Download' }],
    'conflicting-auto-statement.pdf',
    'statement',
  );
  const firstArtifact = buildSyncArtifactReview({
    importFileId: first.importFileId,
    fileName: first.fileName,
    status: 'ready',
    accountRoutes: [{ remoteAccountId: 'remote:conflicting-auto', accountId: firstAccountId }],
  });
  const secondArtifact = buildSyncArtifactReview({
    importFileId: second.importFileId,
    fileName: second.fileName,
    status: 'ready',
    accountRoutes: [{ remoteAccountId: 'remote:conflicting-auto', accountId: secondAccountId }],
  });
  const review = {
    runId: 'sync-conflicting-auto-destination',
    institutionId: 'bank-of-america' as const,
    downloaded: 2,
    readyToImport: 2,
    alreadyImported: 0,
    artifacts: [firstArtifact, secondArtifact],
  };
  await saveAwaitingSyncReview(review);

  await expect(
    confirmReviewedSync({
      runId: review.runId,
      accountMappings: [
        {
          sourceAccountId: first.sourceAccountIds[0]!,
          mode: 'auto',
        },
      ],
    }),
  ).rejects.toThrow(
    'Remote account remote:conflicting-auto has no single safe automatic destination',
  );

  expect(getDb().prepare('SELECT accountId FROM sourceAccounts ORDER BY id').all()).toEqual([
    { accountId: null },
    { accountId: null },
  ]);
  expect(getDb().prepare('SELECT status FROM importFiles ORDER BY id').all()).toEqual([
    { status: 'previewed' },
    { status: 'previewed' },
  ]);
  expect(getDb().prepare('SELECT COUNT(*) AS count FROM accountAliases').get()).toEqual({
    count: 0,
  });
  expect(getDb().prepare('SELECT COUNT(*) AS count FROM ledgerTransactions').get()).toEqual({
    count: 0,
  });
  expect((await caller.dataSync.status({ runId: review.runId }))?.status).toBe(
    'awaiting-confirmation',
  );
});

test('failed catch-up confirmation rolls back earlier account creation, links, and artifacts', async () => {
  const first = stageConsolidatedSyncFacts(
    [{ remoteAccountId: 'remote:rollback-first', accountName: 'Rollback First Account' }],
    'rollback-first-activity.csv',
  );
  const second = stageConsolidatedSyncFacts(
    [{ remoteAccountId: 'remote:rollback-second', accountName: 'Rollback Second Account' }],
    'rollback-second-activity.csv',
  );
  const artifacts = [first, second].map((staged) =>
    buildSyncArtifactReview({
      importFileId: staged.importFileId,
      fileName: staged.fileName,
      status: 'ready',
      accountRoutes: [
        { remoteAccountId: staged === first ? 'remote:rollback-first' : 'remote:rollback-second' },
      ],
    }),
  );
  getDb()
    .prepare(
      `
    UPDATE importRows
    SET normalizedJson = '{invalid json'
    WHERE importFileId = ?
  `,
    )
    .run(second.importFileId);
  const review = {
    runId: 'sync-confirmation-rollback',
    institutionId: 'bank-of-america' as const,
    downloaded: 2,
    readyToImport: 2,
    alreadyImported: 0,
    artifacts,
  };
  await saveAwaitingSyncReview(review);

  await expect(
    confirmReviewedSync({
      runId: review.runId,
      accountMappings: [
        {
          sourceAccountId: first.sourceAccountIds[0]!,
          mode: 'create',
          account: {
            name: 'Rollback First Account',
            institution: 'Example Institution',
            type: 'checking',
            currency: 'USD',
          },
        },
        {
          sourceAccountId: second.sourceAccountIds[0]!,
          mode: 'create',
          account: {
            name: 'Rollback Second Account',
            institution: 'Example Institution',
            type: 'checking',
            currency: 'USD',
          },
        },
      ],
    }),
  ).rejects.toThrow();

  expect(getDb().prepare('SELECT COUNT(*) AS count FROM accounts').get()).toEqual({ count: 0 });
  expect(getDb().prepare('SELECT COUNT(*) AS count FROM accountAliases').get()).toEqual({
    count: 0,
  });
  expect(getDb().prepare('SELECT accountId FROM sourceAccounts ORDER BY id').all()).toEqual([
    { accountId: null },
    { accountId: null },
  ]);
  expect(getDb().prepare('SELECT status FROM importFiles ORDER BY id').all()).toEqual([
    { status: 'previewed' },
    { status: 'previewed' },
  ]);
  expect(getDb().prepare('SELECT COUNT(*) AS count FROM ledgerTransactions').get()).toEqual({
    count: 0,
  });
  expect((await caller.dataSync.status({ runId: review.runId }))?.status).toBe(
    'awaiting-confirmation',
  );
});

test('catch-up retains a newly discovered remote account until an explicit create decision', async () => {
  const staged = stageConsolidatedSyncFacts(
    [
      {
        remoteAccountId: 'remote:new',
        accountName: 'New Remote Savings',
        amountCents: 2500,
        balanceCents: 500000,
      },
    ],
    'new-remote-account-review.csv',
  );
  const artifact = buildSyncArtifactReview({
    importFileId: staged.importFileId,
    fileName: staged.fileName,
    status: 'ready',
    accountRoutes: [{ remoteAccountId: 'remote:new' }],
  });
  expect(artifact.accountClaims).toEqual([
    expect.objectContaining({
      remoteAccountId: 'remote:new',
      resolvedAccountId: null,
      resolution: 'auto-create',
      transactionCount: 1,
      balanceCount: 1,
    }),
  ]);

  const review = {
    runId: 'sync-new-remote-account',
    institutionId: 'bank-of-america' as const,
    downloaded: 1,
    readyToImport: 1,
    alreadyImported: 0,
    artifacts: [artifact],
  };
  await saveAwaitingSyncReview(review);
  await expect(confirmReviewedSync({ runId: review.runId })).rejects.toThrow(
    'Resolve every source account before confirming the catch-up.',
  );
  expect(
    getDb().prepare('SELECT status FROM importFiles WHERE id = ?').get(staged.importFileId),
  ).toEqual({ status: 'previewed' });

  const confirmed = await confirmReviewedSync({
    runId: review.runId,
    accountMappings: [
      {
        sourceAccountId: staged.sourceAccountIds[0]!,
        mode: 'create',
        account: {
          name: 'Confirmed New Savings',
          institution: 'Example Institution',
          type: 'savings',
          currency: 'USD',
        },
      },
    ],
  });
  expect(confirmed.status).toBe('complete');
  const created = getDb()
    .prepare("SELECT id, type, status FROM accounts WHERE name = 'Confirmed New Savings'")
    .get() as {
    id: number;
    type: string;
    status: string;
  };
  expect(created).toMatchObject({ type: 'savings', status: 'active' });
  expect(
    getDb()
      .prepare('SELECT accountId FROM sourceAccounts WHERE id = ?')
      .get(staged.sourceAccountIds[0]!),
  ).toEqual({ accountId: created.id });
});

test('catch-up rejects ambiguous parser and local account identities', async () => {
  const duplicateRemote = stageConsolidatedSyncFacts(
    [{ remoteAccountId: 'remote:duplicate', accountName: 'Parsed Account' }],
    'ambiguous-remote-identity.csv',
  );
  expect(() =>
    buildSyncArtifactReview({
      importFileId: duplicateRemote.importFileId,
      status: 'ready',
      accountRoutes: [
        { remoteAccountId: 'remote:duplicate' },
        { remoteAccountId: 'remote:duplicate' },
      ],
    }),
  ).toThrow('Ambiguous connector account identity: remote:duplicate');

  for (const name of ['First Duplicate Local', 'Second Duplicate Local']) {
    insertRow('accounts', {
      name: 'Ambiguous Remote Account',
      institution: 'Example Institution',
      type: 'checking',
      currentBalance: 0,
      currency: 'USD',
      status: 'active',
      accountHolder: name,
    });
  }
  const ambiguousLocal = stageConsolidatedSyncFacts(
    [{ remoteAccountId: 'remote:ambiguous-local', accountName: 'Ambiguous Remote Account' }],
    'ambiguous-local-identity.csv',
  );
  const artifact = buildSyncArtifactReview({
    importFileId: ambiguousLocal.importFileId,
    status: 'ready',
  });
  expect(artifact.accountClaims[0]).toMatchObject({
    resolution: 'ambiguous',
    resolvedAccountId: null,
  });
  const review = {
    runId: 'sync-ambiguous-local-account',
    institutionId: 'bank-of-america' as const,
    downloaded: 1,
    readyToImport: 1,
    alreadyImported: 0,
    artifacts: [artifact],
  };
  await saveAwaitingSyncReview(review);
  await expect(confirmReviewedSync({ runId: review.runId })).rejects.toThrow(
    'Resolve every source account before confirming the catch-up.',
  );
  expect(
    getDb().prepare('SELECT status FROM importFiles WHERE id = ?').get(ambiguousLocal.importFileId),
  ).toEqual({ status: 'previewed' });
});

test('discarding an institution catch-up leaves staged facts out of the ledger and history', async () => {
  const accountId = Number(
    insertRow('accounts', {
      name: 'Primary Checking',
      institution: 'Bank of America',
      type: 'checking',
      currentBalance: 0,
      currency: 'USD',
      status: 'active',
    }),
  );
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'easymoney-sync-discard-'));
  const fileName = 'bofa-checking-1234-2026-02-01-to-2026-02-28.csv';
  const filePath = path.join(directory, fileName);
  await fs.promises.writeFile(
    filePath,
    [
      'Description,,Summary Amt.',
      'Opening Balance,,1000.00',
      'Date,Description,Amount,Running Bal.',
      '02/05/2026,EXAMPLE PAYROLL,2500.00,3500.00',
    ].join('\n'),
  );

  try {
    const artifact = await stageSyncArtifact({ path: filePath, accountId });
    const review = {
      runId: 'sync-test-discard',
      institutionId: 'bank-of-america' as const,
      downloaded: 1,
      readyToImport: 1,
      alreadyImported: 0,
      artifacts: [artifact],
    };
    await saveAwaitingSyncReview(review);
    const discardedJob = await caller.dataSync.discard({ runId: review.runId });
    expect(discardedJob.status).toBe('cancelled');

    expect(
      getDb().prepare('SELECT status FROM importFiles WHERE id = ?').get(artifact.importFileId),
    ).toEqual({ status: 'discarded' });
    expect(
      getDb()
        .prepare('SELECT status FROM sourceFiles WHERE importFileId = ?')
        .get(artifact.importFileId),
    ).toEqual({ status: 'discarded' });
    expect(getDb().prepare('SELECT COUNT(*) AS count FROM ledgerTransactions').get()).toEqual({
      count: 0,
    });
    expect((await listImportHistoryForTest()).imports).toHaveLength(0);
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
});

test('app import history can bulk unimport and reimport committed source facts', async () => {
  const accountId = insertRow('accounts', {
    name: 'Chase Sapphire',
    institution: 'Chase',
    type: 'credit',
    currentBalance: 100,
  });
  const firstCsv = csvFromRows(['06/14/2026,06/14/2026,TACO TEMPLE,Food & Drink,Sale,-42.37']);
  const secondCsv = csvFromRows([
    '06/15/2026,06/15/2026,WHOLE FOODS MARKET,Groceries,Sale,-132.18',
  ]);
  const firstPreview = await postImportPreview('chase-credit-card-first.csv', firstCsv);
  const secondPreview = await postImportPreview('chase-credit-card-second.csv', secondCsv);

  await commitImportForTest({
    accountId,
    importFileId: firstPreview.importFileId,
    importRowIds: firstPreview.transactions.map(
      (transaction: { importRowId: number }) => transaction.importRowId,
    ),
  });
  await commitImportForTest({
    accountId,
    importFileId: secondPreview.importFileId,
    importRowIds: secondPreview.transactions.map(
      (transaction: { importRowId: number }) => transaction.importRowId,
    ),
  });

  expect(
    getDb()
      .prepare('SELECT COUNT(*) AS count FROM ledgerTransactions WHERE accountId = ?')
      .get(accountId),
  ).toMatchObject({ count: 2 });

  const importFileIds = [firstPreview.importFileId, secondPreview.importFileId];
  const unimport = await caller.imports.bulkUnimport({ importFileIds });
  expect(unimport).toMatchObject({ ok: true, count: 2, importFileIds });
  expect(
    getDb()
      .prepare('SELECT COUNT(*) AS count FROM ledgerTransactions WHERE accountId = ?')
      .get(accountId),
  ).toMatchObject({ count: 0 });
  expect(
    getDb().prepare("SELECT COUNT(*) AS count FROM importFiles WHERE status = 'unimported'").get(),
  ).toMatchObject({ count: 2 });
  expect(
    getDb()
      .prepare('SELECT COUNT(*) AS count FROM sourceAccounts WHERE accountId = ?')
      .get(accountId),
  ).toMatchObject({ count: 2 });

  const reimport = await caller.imports.bulkReimport({ importFileIds });
  expect(reimport).toMatchObject({ ok: true, count: 2, importFileIds, transactionCount: 2 });
  expect(
    getDb()
      .prepare('SELECT COUNT(*) AS count FROM ledgerTransactions WHERE accountId = ?')
      .get(accountId),
  ).toMatchObject({ count: 2 });
  expect(
    getDb().prepare("SELECT COUNT(*) AS count FROM importFiles WHERE status = 'committed'").get(),
  ).toMatchObject({ count: 2 });
  expect(
    getDb()
      .prepare('SELECT COUNT(*) AS count FROM sourceAccounts WHERE accountId = ?')
      .get(accountId),
  ).toMatchObject({ count: 2 });
});

test('app imports commit resolves parser-emitted accounts without selected account', async () => {
  const now = '2026-06-16T00:00:00.000Z';
  const importFileId = Number(
    insertRow('importFiles', {
      fileName: 'multi-account.csv',
      contentHash: hashImportContent('multi-account-hash'),
      parserName: 'test-parser',
      headerSignature: 'date|description|amount',
      rowCount: 2,
      sourceType: 'activity-export',
      parserPriority: 10,
      institution: 'Fixture Bank',
      status: 'previewed',
      createdAt: now,
    }),
  );
  retainImportOriginal(importFileId, new TextEncoder().encode('multi-account-hash'));
  const sourceFileId = Number(
    insertRow('sourceFiles', {
      importFileId,
      fileName: 'multi-account.csv',
      contentHash: hashImportContent('multi-account-hash'),
      parserName: 'test-parser',
      sourceType: 'activity-export',
      parserPriority: 10,
      institution: 'Fixture Bank',
      coveredFrom: '2026-06-15',
      coveredTo: '2026-06-16',
      status: 'previewed',
      createdAt: now,
    }),
  );
  const sourceAccountId = Number(
    insertRow('sourceAccounts', {
      sourceFileId,
      institution: 'Fixture Bank',
      sourceAccountKey: 'Fixture Bank|Rewards Card - 1234',
      sourceAccountName: 'Rewards Card - 1234',
      rawJson: '{}',
      createdAt: now,
    }),
  );
  const transactionRowId = Number(
    insertRow('importRows', {
      importFileId,
      rowIndex: 0,
      rowType: 'transaction',
      rawJson: JSON.stringify({ row: 'charge' }),
      normalizedJson: JSON.stringify({
        sourceRowIndex: 0,
        date: '2026-06-15',
        amountCents: -4200,
        description: 'Parser emitted charge',
        institution: 'Fixture Bank',
        account: 'Rewards Card - 1234',
        sourceRole: 'activity',
        raw: {},
      }),
      createdAt: now,
    }),
  );
  insertRow('sourceTransactions', {
    sourceFileId,
    sourceAccountId,
    importRowId: transactionRowId,
    stableSourceId: 'src_txn_fixture_account',
    date: '2026-06-15',
    amountCents: -4200,
    description: 'Parser emitted charge',
    sourceRole: 'activity',
    priority: 10,
    rawJson: '{}',
    createdAt: now,
  });

  const commit = await commitImportForTest({
    accountId: null,
    importFileId,
    importRowIds: [transactionRowId],
  });

  expect(commit.importedCount).toBe(1);
  const account = getDb()
    .prepare(
      `
    SELECT *
    FROM accounts
    WHERE institution = 'Fixture Bank' AND name = 'Rewards Card - 1234'
  `,
    )
    .get() as { id: number; type: string; currentBalance: number };
  expect(account).toMatchObject({
    type: 'credit',
    currentBalance: -42,
  });
  const alias = getDb()
    .prepare('SELECT accountId FROM accountAliases WHERE institution = ? AND alias = ?')
    .get('Fixture Bank', 'Rewards Card - 1234') as { accountId: number };
  expect(alias.accountId).toBe(account.id);
  const sourceAccount = getDb()
    .prepare('SELECT accountId FROM sourceAccounts WHERE id = ?')
    .get(sourceAccountId) as { accountId: number };
  expect(sourceAccount.accountId).toBe(account.id);
  const transaction = getDb()
    .prepare(
      `
    SELECT t.accountId, t.amount
    FROM transactions t
    JOIN importRows ir ON ir.transactionId = t.id
    WHERE ir.id = ?
  `,
    )
    .get(transactionRowId) as {
    accountId: number;
    amount: number;
  };
  expect(transaction).toMatchObject({
    accountId: account.id,
    amount: -42,
  });
});

test('source facts can rebuild committed transaction app rows without losing annotations', async () => {
  const csv = fs.readFileSync(
    path.resolve(import.meta.dir, '..', '..', 'sample-imports', 'chase-credit-card-demo.csv'),
    'utf8',
  );
  const accountId = insertRow('accounts', {
    name: 'Chase Sapphire',
    institution: 'Chase',
    type: 'credit',
    currentBalance: 100,
  });
  const categoryId = insertRow('categories', {
    name: 'Income',
    type: 'income',
  });
  const preview = await postImportPreview('chase-credit-card-demo.csv', csv);
  await commitImportForTest({
    accountId,
    importFileId: preview.importFileId,
    importRowIds: preview.transactions.map(
      (transaction: { importRowId: number }) => transaction.importRowId,
    ),
  });

  const payroll = getDb()
    .prepare("SELECT id, ledgerTransactionId FROM transactions WHERE description = 'ACME PAYROLL'")
    .get() as {
    id: number;
    ledgerTransactionId: string;
  };
  await updateTransactionForTest(payroll.id, {
    categoryId,
    notes: 'source-fact-safe',
  });

  const beforeTransactions = snapshotAccountTransactions(accountId);
  const beforeBalances = snapshotBalanceSnapshots(accountId);
  const builtLedger = buildLedgerFromSourceFacts(getDb());
  const firstFingerprint = ledgerFingerprint(builtLedger);
  expect(builtLedger.transactions).toHaveLength(10);

  getDb().transaction(() => {
    getDb().prepare('DELETE FROM transactions').run();
    getDb().prepare('DELETE FROM balanceSnapshots').run();
  })();

  const rebuiltLedger = buildLedgerFromSourceFacts(getDb());
  expect(ledgerFingerprint(rebuiltLedger)).toBe(firstFingerprint);
  materializeLedger(getDb(), rebuiltLedger);

  expect(snapshotAccountTransactions(accountId)).toEqual(beforeTransactions);
  expect(snapshotBalanceSnapshots(accountId)).toEqual(beforeBalances);

  const body = await listTransactionsForTest({ search: 'source-fact-safe' });
  expect(body.transactions).toHaveLength(1);
  expect(body.transactions[0].category.id).toBe(categoryId);
  expect(body.transactions[0].notes).toBe('source-fact-safe');
  expect(body.transactions[0].description).toBe('ACME PAYROLL');
  expect(
    (
      getDb()
        .prepare("SELECT ledgerTransactionId FROM transactions WHERE description = 'ACME PAYROLL'")
        .get() as { ledgerTransactionId: string }
    ).ledgerTransactionId,
  ).toBe(payroll.ledgerTransactionId);
});

test('app imports commit materializes staged statement balances', async () => {
  const accountId = insertRow('accounts', {
    name: 'Fixture Account',
    institution: 'Fixture Bank',
    type: 'investment',
    currentBalance: 0,
  });
  const now = new Date().toISOString();
  const importFileId = Number(
    insertRow('importFiles', {
      fileName: 'fixture-statement.pdf',
      contentHash: hashImportContent('fixture-hash'),
      parserName: 'fixture-statement-parser',
      sourceType: 'statement',
      parserPriority: 50,
      institution: 'Fixture Bank',
      rowCount: 2,
      status: 'previewed',
      createdAt: now,
    }),
  );
  retainImportOriginal(importFileId, new TextEncoder().encode('fixture-hash'));
  const transactionRowId = Number(
    insertRow('importRows', {
      importFileId,
      rowIndex: 0,
      rowType: 'transaction',
      rawJson: JSON.stringify({ row: 'statement interest row' }),
      normalizedJson: JSON.stringify({
        sourceRowIndex: 0,
        date: '2026-06-15',
        amountCents: 12500,
        description: 'Statement interest',
        institution: 'Fixture Bank',
        account: 'Fixture Account',
        sourceRole: 'activity',
        raw: { row: 'statement interest row' },
      }),
      createdAt: now,
    }),
  );
  const balanceRowId = Number(
    insertRow('importRows', {
      importFileId,
      rowIndex: 1,
      rowType: 'balance',
      rawJson: JSON.stringify({ row: 'statement balance row' }),
      normalizedJson: JSON.stringify({
        sourceRowIndex: 0,
        date: '2026-06-30',
        balanceCents: 987654,
        institution: 'Fixture Bank',
        account: 'Fixture Account',
        raw: { row: 'statement balance row' },
      }),
      createdAt: now,
    }),
  );

  const commit = await commitImportForTest({
    accountId,
    importFileId,
    importRowIds: [],
    balanceRowIds: [balanceRowId],
  });

  expect(transactionRowId).toBe(1);
  expect(commit.importedCount).toBe(0);
  expect(commit.importedBalanceCount).toBe(1);

  const snapshot = getDb()
    .prepare('SELECT * FROM balanceSnapshots WHERE accountId = ?')
    .get(accountId) as {
    month: string;
    balance: number;
    capturedAt: string;
  };
  expect(snapshot).toMatchObject({
    month: '2026-06',
    balance: 9876.54,
    capturedAt: '2026-06-30T00:00:00.000Z',
  });

  const account = getDb()
    .prepare('SELECT currentBalance FROM accounts WHERE id = ?')
    .get(accountId) as { currentBalance: number };
  expect(account.currentBalance).toBe(9876.54);
  const transactionCount = getDb()
    .prepare('SELECT COUNT(*) AS count FROM transactions WHERE accountId = ?')
    .get(accountId) as { count: number };
  expect(transactionCount.count).toBe(0);

  const balanceRow = getDb()
    .prepare("SELECT * FROM importRows WHERE rowType = 'balance'")
    .get() as {
    rawJson: string;
    normalizedJson: string;
  };
  expect(JSON.parse(balanceRow.rawJson)).toEqual({ row: 'statement balance row' });
  expect(JSON.parse(balanceRow.normalizedJson)).toMatchObject({ balanceCents: 987654 });
});

test('app import preview allows native parsers to handle malformed institution CSV quoting', async () => {
  const preview = await postImportPreview(
    'bofa-checking-1234-2026-01-01-to-2026-01-31.csv',
    [
      'Description,,Summary Amt.',
      'Opening Balance,,"1,000.00"',
      'Date,Description,Amount,Running Bal.',
      '01/05/2026,"Zelle payment from Renter for "JAN RENT"; Conf# ABC123","1,500.00","2,500.00"',
    ].join('\n'),
  );

  expect(preview.profileUsed).toBe('Bank of America Activity');
  expect(preview.transactions).toHaveLength(1);
  expect(preview.transactions[0]).toMatchObject({
    date: '2026-01-05',
    amount: 1500,
    description: 'Zelle payment from Renter for JAN RENT; Conf# ABC123',
    account: 'Adv Plus Banking - 1234',
    sourceAccountId: expect.any(Number),
  });
  expect(preview.accountMappings).toEqual([
    {
      sourceAccountId: preview.transactions[0].sourceAccountId,
      institution: 'Bank of America',
      sourceAccountName: 'Adv Plus Banking - 1234',
      sourceAccountHolder: null,
      last4: '1234',
      resolvedAccountId: null,
      resolvedAccountStatus: null,
      resolution: 'auto-create',
      transactionCount: 1,
      balanceCount: 1,
    },
  ]);
  expect(preview.balanceRowIds).toHaveLength(1);
});

test('app imports commit uses source account mapping overrides', async () => {
  const existingAccountId = Number(
    insertRow('accounts', {
      name: 'BofA Checking',
      institution: 'Bank of America',
      type: 'checking',
      currentBalance: 100,
      currency: 'USD',
      accountHolder: 'Manual Owner',
    }),
  );
  const preview = await postImportPreview(
    'bofa-checking-1234-2026-01-01-to-2026-01-31.csv',
    [
      'Description,,Summary Amt.',
      'Opening Balance,,"1,000.00"',
      'Date,Description,Amount,Running Bal.',
      '01/05/2026,TRANSFER IN,"1,500.00","2,500.00"',
    ].join('\n'),
  );

  const sourceAccountId = preview.accountMappings[0].sourceAccountId;
  getDb()
    .prepare('UPDATE sourceAccounts SET accountHolder = ? WHERE id = ?')
    .run('Parsed Owner', sourceAccountId);
  const commit = await commitImportForTest({
    accountId: null,
    importFileId: preview.importFileId,
    importRowIds: preview.transactions.map(
      (transaction: { importRowId: number }) => transaction.importRowId,
    ),
    balanceRowIds: preview.balanceRowIds,
    accountMappings: [
      {
        sourceAccountId,
        last4: '1234',
        accountId: existingAccountId,
      },
    ],
  });

  expect(commit.importedCount).toBe(1);
  expect(commit.importedBalanceCount).toBe(1);

  const transactions = getDb()
    .prepare('SELECT accountId, amount FROM transactions')
    .all() as Array<{
    accountId: number;
    amount: number;
  }>;
  expect(transactions).toEqual([{ accountId: existingAccountId, amount: 1500 }]);

  const duplicateAccount = getDb()
    .prepare(
      `
    SELECT id
    FROM accounts
    WHERE institution = 'Bank of America'
      AND name = 'Adv Plus Banking - 1234'
  `,
    )
    .get();
  expect(duplicateAccount).toBeNull();

  const alias = getDb()
    .prepare(
      `
    SELECT accountId
    FROM accountAliases
    WHERE institution = ? AND alias = ?
  `,
    )
    .get('Bank of America', 'Adv Plus Banking - 1234') as { accountId: number };
  expect(alias.accountId).toBe(existingAccountId);

  const sourceAccount = getDb()
    .prepare('SELECT accountId FROM sourceAccounts WHERE id = ?')
    .get(sourceAccountId) as {
    accountId: number;
  };
  expect(sourceAccount.accountId).toBe(existingAccountId);
  expect(
    getDb()
      .prepare('SELECT accountHolder, last4 FROM accounts WHERE id = ?')
      .get(existingAccountId),
  ).toEqual({
    accountHolder: 'Manual Owner',
    last4: '1234',
  });
});

test('app imports auto mappings preserve a leading-zero last four', async () => {
  const accountId = Number(
    insertRow('accounts', {
      name: 'Adv Plus Banking - 0123',
      institution: 'Bank of America',
      type: 'checking',
      currentBalance: 0,
      currency: 'USD',
      last4: null,
    }),
  );
  const preview = await postImportPreview(
    'bofa-checking-0123-2026-01-01-to-2026-01-31.csv',
    [
      'Description,,Summary Amt.',
      'Opening Balance,,"1,000.00"',
      'Date,Description,Amount,Running Bal.',
      '01/05/2026,TRANSFER IN,"1,500.00","2,500.00"',
    ].join('\n'),
  );

  expect(preview.accountMappings[0]).toMatchObject({
    last4: '0123',
    resolvedAccountId: accountId,
    resolution: 'exact',
  });

  await commitImportForTest({
    accountId: null,
    importFileId: preview.importFileId,
    importRowIds: preview.transactions.map(
      (transaction: { importRowId: number }) => transaction.importRowId,
    ),
    balanceRowIds: preview.balanceRowIds,
    accountMappings: [
      {
        sourceAccountId: preview.accountMappings[0].sourceAccountId,
        mode: 'auto',
        last4: '0123',
      },
    ],
  });

  expect(getDb().prepare('SELECT last4 FROM accounts WHERE id = ?').get(accountId)).toEqual({
    last4: '0123',
  });
  expect(
    getDb()
      .prepare('SELECT accountId FROM sourceAccounts WHERE id = ?')
      .get(preview.accountMappings[0].sourceAccountId),
  ).toEqual({ accountId });
});

test('app imports reject a staged last four conflicting with an existing destination when payload omits it', async () => {
  const accountId = Number(
    insertRow('accounts', {
      name: 'Existing Destination',
      institution: 'Bank of America',
      type: 'checking',
      currentBalance: 0,
      currency: 'USD',
      last4: '9999',
    }),
  );
  const preview = await postImportPreview(
    'bofa-checking-1234-2026-01-01-to-2026-01-31.csv',
    [
      'Description,,Summary Amt.',
      'Opening Balance,,"1,000.00"',
      'Date,Description,Amount,Running Bal.',
      '01/05/2026,TRANSFER IN,"1,500.00","2,500.00"',
    ].join('\n'),
  );
  const sourceAccountId = preview.accountMappings[0].sourceAccountId;

  await expect(
    commitImportForTest({
      accountId: null,
      importFileId: preview.importFileId,
      importRowIds: preview.transactions.map(
        (transaction: { importRowId: number }) => transaction.importRowId,
      ),
      balanceRowIds: preview.balanceRowIds,
      accountMappings: [
        {
          sourceAccountId,
          mode: 'existing',
          accountId,
        },
      ],
    }),
  ).rejects.toThrow('Selected account has a conflicting last four.');

  expect(getDb().prepare('SELECT last4 FROM accounts WHERE id = ?').get(accountId)).toEqual({
    last4: '9999',
  });
  expect(
    getDb().prepare('SELECT accountId FROM sourceAccounts WHERE id = ?').get(sourceAccountId),
  ).toEqual({ accountId: null });
  expect(
    getDb().prepare('SELECT status FROM importFiles WHERE id = ?').get(preview.importFileId),
  ).toEqual({ status: 'previewed' });
  expect(getDb().prepare('SELECT COUNT(*) AS count FROM accountAliases').get()).toEqual({
    count: 0,
  });
  expect(getDb().prepare('SELECT COUNT(*) AS count FROM ledgerTransactions').get()).toEqual({
    count: 0,
  });
});

test('app imports reject a submitted last four conflicting with authoritative staged evidence', async () => {
  const accountId = Number(
    insertRow('accounts', {
      name: 'Existing Destination',
      institution: 'Bank of America',
      type: 'checking',
      currentBalance: 0,
      currency: 'USD',
      last4: null,
    }),
  );
  const preview = await postImportPreview(
    'bofa-checking-1234-2026-01-01-to-2026-01-31.csv',
    [
      'Description,,Summary Amt.',
      'Opening Balance,,"1,000.00"',
      'Date,Description,Amount,Running Bal.',
      '01/05/2026,TRANSFER IN,"1,500.00","2,500.00"',
    ].join('\n'),
  );
  const sourceAccountId = preview.accountMappings[0].sourceAccountId;

  await expect(
    commitImportForTest({
      accountId: null,
      importFileId: preview.importFileId,
      importRowIds: preview.transactions.map(
        (transaction: { importRowId: number }) => transaction.importRowId,
      ),
      balanceRowIds: preview.balanceRowIds,
      accountMappings: [
        {
          sourceAccountId,
          mode: 'existing',
          accountId,
          last4: '9999',
        },
      ],
    }),
  ).rejects.toThrow('Downloaded account last four conflicts with the submitted account last four.');

  expect(getDb().prepare('SELECT last4 FROM accounts WHERE id = ?').get(accountId)).toEqual({
    last4: null,
  });
  expect(
    getDb().prepare('SELECT accountId FROM sourceAccounts WHERE id = ?').get(sourceAccountId),
  ).toEqual({ accountId: null });
  expect(
    getDb().prepare('SELECT status FROM importFiles WHERE id = ?').get(preview.importFileId),
  ).toEqual({ status: 'previewed' });
  expect(getDb().prepare('SELECT COUNT(*) AS count FROM ledgerTransactions').get()).toEqual({
    count: 0,
  });
});

test('app imports enforce staged last four during automatic resolution without a mapping payload', async () => {
  const accountId = Number(
    insertRow('accounts', {
      name: 'Adv Plus Banking - 1234',
      institution: 'Bank of America',
      type: 'checking',
      currentBalance: 0,
      currency: 'USD',
      last4: '9999',
    }),
  );
  const preview = await postImportPreview(
    'bofa-checking-1234-2026-01-01-to-2026-01-31.csv',
    [
      'Description,,Summary Amt.',
      'Opening Balance,,"1,000.00"',
      'Date,Description,Amount,Running Bal.',
      '01/05/2026,TRANSFER IN,"1,500.00","2,500.00"',
    ].join('\n'),
  );

  expect(preview.accountMappings[0]).toMatchObject({
    resolvedAccountId: accountId,
    resolution: 'exact',
    last4: '1234',
  });
  await expect(
    commitImportForTest({
      accountId: null,
      importFileId: preview.importFileId,
      importRowIds: preview.transactions.map(
        (transaction: { importRowId: number }) => transaction.importRowId,
      ),
      balanceRowIds: preview.balanceRowIds,
    }),
  ).rejects.toThrow('Selected account has a conflicting last four.');

  expect(getDb().prepare('SELECT last4 FROM accounts WHERE id = ?').get(accountId)).toEqual({
    last4: '9999',
  });
  expect(
    getDb()
      .prepare('SELECT accountId FROM sourceAccounts WHERE id = ?')
      .get(preview.accountMappings[0].sourceAccountId),
  ).toEqual({ accountId: null });
  expect(
    getDb().prepare('SELECT status FROM importFiles WHERE id = ?').get(preview.importFileId),
  ).toEqual({ status: 'previewed' });
  expect(getDb().prepare('SELECT COUNT(*) AS count FROM ledgerTransactions').get()).toEqual({
    count: 0,
  });
});

test('app imports reject malformed mapping last four at the API boundary', async () => {
  const accountId = Number(
    insertRow('accounts', {
      name: 'Existing Destination',
      institution: 'Bank of America',
      type: 'checking',
      currentBalance: 0,
      currency: 'USD',
    }),
  );
  const preview = await postImportPreview(
    'bofa-checking-1234-2026-01-01-to-2026-01-31.csv',
    [
      'Description,,Summary Amt.',
      'Opening Balance,,"1,000.00"',
      'Date,Description,Amount,Running Bal.',
      '01/05/2026,TRANSFER IN,"1,500.00","2,500.00"',
    ].join('\n'),
  );

  await expect(
    caller.imports.commit({
      accountId: null,
      importFileId: preview.importFileId,
      importRowIds: preview.transactions.map(
        (transaction: { importRowId: number }) => transaction.importRowId,
      ),
      balanceRowIds: preview.balanceRowIds,
      accountMappings: [
        {
          sourceAccountId: preview.accountMappings[0].sourceAccountId,
          mode: 'existing',
          accountId,
          last4: '123',
        },
      ],
    } as never),
  ).rejects.toThrow();

  expect(getDb().prepare('SELECT last4 FROM accounts WHERE id = ?').get(accountId)).toEqual({
    last4: null,
  });
  expect(
    getDb().prepare('SELECT status FROM importFiles WHERE id = ?').get(preview.importFileId),
  ).toEqual({ status: 'previewed' });
});

test('app import preview reports archived matches and commit requires explicit unarchive decision', async () => {
  const archivedAccountId = Number(
    insertRow('accounts', {
      name: 'Adv Plus Banking - 1234',
      institution: 'Bank of America',
      type: 'checking',
      currentBalance: 0,
      currency: 'USD',
      status: 'archived',
      archivedAt: '2026-06-01T00:00:00.000Z',
    }),
  );
  insertRow('accountAliases', {
    institution: 'Bank of America',
    alias: 'Adv Plus Banking - 1234',
    accountId: archivedAccountId,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  const preview = await postImportPreview(
    'bofa-checking-1234-2026-01-01-to-2026-01-31.csv',
    [
      'Description,,Summary Amt.',
      'Opening Balance,,"1,000.00"',
      'Date,Description,Amount,Running Bal.',
      '01/05/2026,TRANSFER IN,"1,500.00","2,500.00"',
    ].join('\n'),
  );

  expect(preview.accountMappings[0]).toMatchObject({
    resolvedAccountId: archivedAccountId,
    resolvedAccountStatus: 'archived',
    resolution: 'archived-match',
  });

  await expect(
    commitImportForTest({
      accountId: null,
      importFileId: preview.importFileId,
      importRowIds: preview.transactions.map(
        (transaction: { importRowId: number }) => transaction.importRowId,
      ),
      accountMappings: [
        { sourceAccountId: preview.accountMappings[0].sourceAccountId, mode: 'auto' },
      ],
    }),
  ).rejects.toThrow('Import account mapping requires an explicit account choice.');

  const commit = await commitImportForTest({
    accountId: null,
    importFileId: preview.importFileId,
    importRowIds: preview.transactions.map(
      (transaction: { importRowId: number }) => transaction.importRowId,
    ),
    balanceRowIds: preview.balanceRowIds,
    accountMappings: [
      {
        sourceAccountId: preview.accountMappings[0].sourceAccountId,
        mode: 'unarchive',
        accountId: archivedAccountId,
        last4: '1234',
      },
    ],
  });

  expect(commit.importedCount).toBe(1);
  expect(
    getDb()
      .prepare('SELECT status, archivedAt, last4 FROM accounts WHERE id = ?')
      .get(archivedAccountId),
  ).toMatchObject({
    status: 'active',
    archivedAt: null,
    last4: '1234',
  });
  expect(
    getDb()
      .prepare('SELECT accountId FROM sourceAccounts WHERE id = ?')
      .get(preview.accountMappings[0].sourceAccountId),
  ).toMatchObject({
    accountId: archivedAccountId,
  });
});

test('app imports commit creates accounts from explicit source account mapping decisions', async () => {
  const preview = await postImportPreview(
    'bofa-savings-4321-2026-01-01-to-2026-01-31.csv',
    [
      'Description,,Summary Amt.',
      'Opening Balance,,"1,000.00"',
      'Date,Description,Amount,Running Bal.',
      '01/05/2026,TRANSFER IN,"1,500.00","2,500.00"',
    ].join('\n'),
  );

  const commit = await commitImportForTest({
    accountId: null,
    importFileId: preview.importFileId,
    importRowIds: preview.transactions.map(
      (transaction: { importRowId: number }) => transaction.importRowId,
    ),
    balanceRowIds: preview.balanceRowIds,
    accountMappings: [
      {
        sourceAccountId: preview.accountMappings[0].sourceAccountId,
        mode: 'create',
        last4: '4321',
        account: {
          name: 'Imported Savings',
          institution: 'Bank of America',
          type: 'savings',
          currency: 'USD',
          accountHolder: 'Example Owner',
        },
      },
    ],
  });

  expect(commit.importedCount).toBe(1);
  const account = getDb()
    .prepare("SELECT * FROM accounts WHERE name = 'Imported Savings'")
    .get() as {
    id: number;
    institution: string;
    type: string;
    status: string;
    accountHolder: string | null;
    last4: string | null;
  };
  expect(account).toMatchObject({
    institution: 'Bank of America',
    type: 'savings',
    accountHolder: 'Example Owner',
    last4: '4321',
    status: 'active',
  });
  expect(
    getDb()
      .prepare('SELECT accountId FROM sourceAccounts WHERE id = ?')
      .get(preview.accountMappings[0].sourceAccountId),
  ).toMatchObject({
    accountId: account.id,
  });
  expect(
    getDb()
      .prepare('SELECT accountId FROM accountAliases WHERE alias = ?')
      .get('Advantage Savings - 4321'),
  ).toMatchObject({
    accountId: account.id,
  });
});

test('app import preview stages multiple source balances for the same account and date', async () => {
  const preview = await postImportPreview(
    'bofa-savings-1234-2026-01-01-to-2026-01-31.csv',
    [
      'Description,,Summary Amt.',
      'Opening Balance,,"1,000.00"',
      'Date,Description,Amount,Running Bal.',
      '01/05/2026,TRANSFER IN,"1,500.00","2,500.00"',
      '01/05/2026,UTILITY BILL,"-125.50","2,374.50"',
    ].join('\n'),
  );

  expect(preview.profileUsed).toBe('Bank of America Activity');
  expect(preview.transactions).toHaveLength(2);
  expect(preview.balanceRowIds).toHaveLength(2);

  const sourceBalances = getDb()
    .prepare(
      `
    SELECT sb.date, sb.balanceCents
    FROM sourceBalances sb
    JOIN sourceFiles sf ON sf.id = sb.sourceFileId
    WHERE sf.importFileId = ?
    ORDER BY sb.importRowId ASC
  `,
    )
    .all(preview.importFileId);
  expect(sourceBalances).toEqual([
    { date: '2026-01-05', balanceCents: 250000 },
    { date: '2026-01-05', balanceCents: 237450 },
  ]);
});

test('app import materialization is independent of import file commit order', async () => {
  const accountId = insertRow('accounts', {
    name: 'Chase Sapphire',
    institution: 'Chase',
    type: 'credit',
    currentBalance: 0,
  });
  const rows = [
    '06/14/2026,06/14/2026,ACME PAYROLL,Payment,Payment,1250.00',
    '06/13/2026,06/14/2026,TACO TEMPLE,Food & Drink,Sale,-42.37',
    '06/12/2026,06/13/2026,WHOLE FOODS MARKET,Groceries,Sale,-132.18',
    '06/11/2026,06/12/2026,SHELL OIL 123456,Gas,Sale,-47.52',
  ];
  const previewA = await postImportPreview('chase-a.csv', csvFromRows(rows.slice(0, 3)));
  const previewB = await postImportPreview('chase-b.csv', csvFromRows(rows.slice(1, 4)));

  const commitPreview = (preview: {
    importFileId: number;
    transactions: Array<{ importRowId: number }>;
  }) =>
    commitImportForTest({
      accountId,
      importFileId: preview.importFileId,
      importRowIds: preview.transactions.map((transaction) => transaction.importRowId),
    });

  await commitPreview(previewA);
  await commitPreview(previewB);
  const forward = snapshotAccountTransactions(accountId);

  resetMaterializedImports(accountId);

  await commitPreview(previewB);
  await commitPreview(previewA);
  const reverse = snapshotAccountTransactions(accountId);

  expect(reverse).toEqual(forward);
});

test('manual import, unimport, and reimport preserve unrelated account rows and legacy IDs', async () => {
  const first = Number(insertRow('accounts', { name: 'First scoped card', type: 'credit' }));
  const other = Number(insertRow('accounts', { name: 'Untouched scoped card', type: 'credit' }));
  const firstPreview = await postImportPreview(
    'scoped-first.csv',
    csvFromRows([
      '06/13/2026,06/14/2026,FIRST PURCHASE,Food & Drink,Sale,-42.37',
      '06/13/2026,06/14/2026,FIRST PURCHASE,Food & Drink,Sale,-42.37',
    ]),
  );
  const otherPreview = await postImportPreview(
    'scoped-other.csv',
    csvFromRows(['06/12/2026,06/13/2026,OTHER PURCHASE,Food & Drink,Sale,-10.00']),
  );
  await commitImportForTest({ accountId: other, importFileId: otherPreview.importFileId });
  const untouched = getDb()
    .prepare('SELECT * FROM ledgerTransactions WHERE accountId = ?')
    .all(other);
  const legacy = getDb().prepare('SELECT * FROM transactions WHERE accountId = ?').all(other);
  const importRows = getDb()
    .prepare('SELECT * FROM importRows WHERE importFileId = ?')
    .all(otherPreview.importFileId);
  await commitImportForTest({ accountId: first, importFileId: firstPreview.importFileId });
  const assertUntouched = () => {
    expect(
      getDb().prepare('SELECT * FROM ledgerTransactions WHERE accountId = ?').all(other),
    ).toEqual(untouched);
    expect(getDb().prepare('SELECT * FROM transactions WHERE accountId = ?').all(other)).toEqual(
      legacy,
    );
    expect(
      getDb()
        .prepare('SELECT * FROM importRows WHERE importFileId = ?')
        .all(otherPreview.importFileId),
    ).toEqual(importRows);
  };
  assertUntouched();
  await caller.imports.unimport({ importFileId: firstPreview.importFileId });
  assertUntouched();
  await caller.imports.reimport({ importFileId: firstPreview.importFileId });
  assertUntouched();
  await caller.imports.bulkUnimport({ importFileIds: [firstPreview.importFileId] });
  assertUntouched();
  await caller.imports.bulkReimport({ importFileIds: [firstPreview.importFileId] });
  assertUntouched();
  const built = buildLedgerFromSourceFacts();
  expect(getDb().prepare('SELECT COUNT(*) n FROM ledgerTransactions').get()).toEqual({
    n: built.transactions.length,
  });
  expect(built.transactions.filter((row) => row.accountId === first)).toHaveLength(2);
});

test('sync confirmation scopes a consolidated artifact without rewriting another account', async () => {
  const other = Number(insertRow('accounts', { name: 'Untouched sync card', type: 'credit' }));
  const preview = await postImportPreview(
    'untouched-sync.csv',
    csvFromRows(['06/12/2026,06/13/2026,UNRELATED PURCHASE,Food & Drink,Sale,-10.00']),
  );
  await commitImportForTest({ accountId: other, importFileId: preview.importFileId });
  const untouched = getDb()
    .prepare('SELECT * FROM ledgerTransactions WHERE accountId = ?')
    .all(other);
  const legacy = getDb().prepare('SELECT * FROM transactions WHERE accountId = ?').all(other);
  const accounts = ['First', 'Second'].map((name) =>
    Number(
      insertRow('accounts', {
        name: `Scoped sync ${name}`,
        institution: 'Example Institution',
        type: 'checking',
      }),
    ),
  );
  const staged = stageConsolidatedSyncFacts(
    [
      { remoteAccountId: 'remote:scoped-first', accountName: 'First' },
      { remoteAccountId: 'remote:scoped-second', accountName: 'Second' },
    ],
    'scoped-consolidated.csv',
  );
  const artifact = buildSyncArtifactReview({
    importFileId: staged.importFileId,
    fileName: staged.fileName,
    status: 'ready',
    accountRoutes: [
      { remoteAccountId: 'remote:scoped-first', accountId: accounts[0]! },
      { remoteAccountId: 'remote:scoped-second', accountId: accounts[1]! },
    ],
  });
  const review = {
    runId: 'sync-scoped-consolidated',
    institutionId: 'bank-of-america' as const,
    downloaded: 1,
    readyToImport: 1,
    alreadyImported: 0,
    artifacts: [artifact],
  };
  await saveAwaitingSyncReview(review);
  expect((await confirmReviewedSync({ runId: review.runId })).status).toBe('complete');
  expect(
    getDb().prepare('SELECT * FROM ledgerTransactions WHERE accountId = ?').all(other),
  ).toEqual(untouched);
  expect(getDb().prepare('SELECT * FROM transactions WHERE accountId = ?').all(other)).toEqual(
    legacy,
  );
  expect(
    getDb().prepare('SELECT DISTINCT accountId FROM ledgerTransactions ORDER BY accountId').all(),
  ).toEqual([other, ...accounts].map((accountId) => ({ accountId })));
  expect(
    getDb()
      .prepare('SELECT ledgerTransactionId FROM ledgerTransactions ORDER BY ledgerTransactionId')
      .all(),
  ).toEqual(
    buildLedgerFromSourceFacts().transactions.map((row) => ({
      ledgerTransactionId: row.ledgerTransactionId,
    })),
  );
});

test('merchant inbox counts and filters the full search before paginating decisions', async () => {
  const accountId = Number(insertRow('accounts', { name: 'Inbox', type: 'checking' }));
  const first = Number(insertRow('categories', { name: 'Inbox A', type: 'expense' }));
  const second = Number(insertRow('categories', { name: 'Inbox B', type: 'expense' }));
  for (let i = 0; i < 29; i++) {
    const merchant =
      i >= 27
        ? 'Split merchant'
        : 'Merchant ' +
          String.fromCharCode(65 + (i % 26)) +
          String.fromCharCode(65 + Math.floor(i / 26)) +
          ' store';
    const id = 'inbox-' + i;
    insertRow('ledgerTransactions', {
      ledgerTransactionId: id,
      accountId,
      date: '2026-04-01',
      merchant,
      description: merchant,
      amountCents: -1000,
      transactionKind: 'activity',
    });
    if (i >= 27) upsertTransactionAnnotation(id, { categoryId: i === 27 ? first : second });
  }
  const queue = await caller.categories.merchantQueue({ filter: 'conflict' });
  expect(queue.counts).toEqual({ all: 28, uncategorized: 27, conflict: 1, movement: 0 });
  expect(queue.groups.map((g) => g.name)).toEqual(['Split merchant']);
  expect(
    (await caller.categories.merchantQueue({ filter: 'uncategorized', offset: 25 })).groups,
  ).toHaveLength(2);
  expect(
    (await caller.categories.merchantQueue({ filter: 'uncategorized', search: 'split' })).counts,
  ).toMatchObject({ all: 1, uncategorized: 0, conflict: 1 });
});

test('budget spending without income stays unplanned until an explicit target and links to the same transactions', async () => {
  const accountId = Number(insertRow('accounts', { name: 'Budget tests', type: 'checking' }));
  for (const [ledgerTransactionId, amountCents, transactionKind] of [
    ['meal', -2001, 'activity'],
    ['snack', -299, 'activity'],
    ['transfer', -1000, 'internal_transfer'],
  ] as const) {
    insertRow('ledgerTransactions', {
      accountId,
      ledgerTransactionId,
      date: '2031-01-14',
      description: ledgerTransactionId,
      transactionKind,
      amountCents,
    });
  }
  const categoryId = Number(insertRow('categories', { name: 'Test meals', type: 'expense' }));
  upsertTransactionAnnotation('meal', { categoryId });
  const month = '2031-01';
  const empty = await caller.budgets.report({ month });
  expect(empty.summary).toMatchObject({
    income: 0,
    expenses: 23,
    budgetRemaining: null,
    unplannedCount: 2,
  });
  expect(empty.pace?.status).toBe('unset');
  const planning = {
    globalBudgets: {},
    dreamBudget: { globalBudget: 0, categoryPercents: {} },
    periodTargets: { 'month:2031-01': { [categoryId]: 20 } },
  };
  const planned = await caller.budgets.report({ month, planning });
  expect(planned.summary).toMatchObject({ overCount: 1, unplannedCount: 1, budgetRemaining: -3 });
  expect(planned.rows.find((r) => r.category.id === categoryId)).toMatchObject({
    status: 'over',
    variance: 0.01,
  });
  const tx = await caller.transactions.list({
    flowType: 'expense',
    startDate: '2031-01-01',
    endDate: '2031-01-31',
    categoryId,
  });
  expect(tx.transactions.map((t) => t.ledgerTransactionId)).toEqual(['meal']);
  expect(
    (await caller.budgets.report({ month: '2031-02', planning })).summary.budgetRemaining,
  ).toBeNull();
});
