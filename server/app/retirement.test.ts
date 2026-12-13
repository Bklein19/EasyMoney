import { expect, test } from 'bun:test';
import os from 'node:os';
import path from 'node:path';
import { defaultAssumptions, projectRetirement, trials } from './retirementProjection';
import { portfolioFor } from './retirementInputs';
process.env.EASYMONEY_DB_PATH ||= path.join(os.tmpdir(), `easymoney-plan-${process.pid}.sqlite`);
const { initDatabase, insertRow, getDb } = await import('../database');
const { getPlanner, savePlanner, retirementHistory } = await import('./retirement');

const flat = {
  ...defaultAssumptions,
  age: 90,
  portfolio: 12000,
  expectedReturn: 0,
  volatility: 0,
  inflation: 0,
  raise: 0,
  savings: 1000,
  spending: 1000,
  targetAge: 92,
};
test('retirement compares every age, including the final withdrawal, and solves both monthly tradeoffs', () => {
  const result = projectRetirement(flat);
  expect(result).toMatchObject({
    earliestAge: 93,
    retirementAge: 93,
    comparisonAge: 91,
    successCount: trials,
    requiredMonthly: 4000,
    affordableMonthly: 400,
  });
  expect(result.points.at(-1)).toMatchObject({ age: 96, median: 12000 });
  const target = projectRetirement({ ...flat, mode: 'target' });
  expect(target).toMatchObject({
    retirementAge: 92,
    successCount: 0,
    requiredMonthly: 1500,
    affordableMonthly: 750,
  });
  expect(
    projectRetirement({ ...flat, mode: 'target', savings: target.requiredMonthly! }).meetsGoal,
  ).toBe(true);
  expect(
    projectRetirement({ ...flat, mode: 'target', spending: target.affordableMonthly }).meetsGoal,
  ).toBe(true);
});
test('benefits start at the specified age and the projection stays in real dollars', () => {
  const input = { ...flat, benefitAge: 91, benefit: 1000 };
  const now = projectRetirement(input);
  expect(now).toMatchObject({ earliestAge: 90, requiredMonthly: null, affordableMonthly: 1000 });
  expect(projectRetirement({ ...input, benefitAge: 92 }).earliestAge).toBe(91);
  expect(projectRetirement({ ...flat, inflation: 4, expectedReturn: 4, raise: 4 })).toEqual(
    projectRetirement(flat),
  );
  expect(projectRetirement({ ...flat, age: 95, portfolio: 0 })).toMatchObject({
    earliestAge: null,
    retirementAge: 95,
    meetsGoal: false,
  });
  expect(() => projectRetirement({ ...flat, spending: 0 })).toThrow();
});
test('seeded comparisons land on the confidence threshold under volatile returns', () => {
  const input = {
    ...defaultAssumptions,
    mode: 'target' as const,
    age: 40,
    targetAge: 60,
    savings: 500,
    spending: 5000,
    portfolio: 120000,
    benefit: 1700,
  };
  const result = projectRetirement(input);
  expect(projectRetirement(input)).toEqual(result);
  expect(projectRetirement({ ...input, savings: result.requiredMonthly! }).meetsGoal).toBe(true);
  expect(projectRetirement({ ...input, savings: result.requiredMonthly! - 1 }).meetsGoal).toBe(
    false,
  );
  expect(projectRetirement({ ...input, spending: result.affordableMonthly }).meetsGoal).toBe(true);
  expect(projectRetirement({ ...input, spending: result.affordableMonthly + 1 }).meetsGoal).toBe(
    false,
  );
});
test('plan choices and named scenarios survive reopening, reject stale edits and never change balances', () => {
  initDatabase();
  const { plan, revision } = getPlanner();
  const next = {
    ...plan,
    birthYear: new Date().getFullYear() - 36,
    scenarios: [
      {
        name: 'Earlier',
        settings: { ...plan.current, targetAge: 48, savings: 1250, spending: 3210, accountIds: [] },
        id: crypto.randomUUID(),
      },
    ],
  };
  const balances = getDb().prepare('SELECT * FROM ledgerBalances').all();
  savePlanner({ plan: next, revision });
  initDatabase();
  expect(getPlanner()).toEqual({ plan: next, revision: revision + 1 });
  expect(() => savePlanner({ plan, revision })).toThrow('changed');
  expect(getDb().prepare('SELECT * FROM ledgerBalances').all()).toEqual(balances);
});
test('household history skips the open month, uses signed savings and excludes initial balances', async () => {
  initDatabase();
  const id = Number(insertRow('accounts', { name: 'Planner cash', type: 'checking' }));
  for (const [date, amountCents] of [
    ['2080-02-03', 100000],
    ['2080-03-04', -50000],
    ['2080-04-05', 900000],
  ] as const) {
    insertRow('ledgerTransactions', {
      ledgerTransactionId: crypto.randomUUID(),
      date,
      accountId: id,
      amountCents,
      description: 'Example',
    });
  }
  insertRow('ledgerBalances', { accountId: id, month: '2080-02', balanceCents: 9000000 });
  insertRow('ledgerBalances', { accountId: id, month: '2080-05', balanceCents: 1000 });
  const history = await retirementHistory('2080-04-12');
  expect(history).toMatchObject({
    months: 2,
    startDate: '2079-04-01',
    endDate: '2080-03-31',
    monthlySpending: 250,
    monthlySavings: 250,
  });
  expect(portfolioFor(history.accounts, [id]).total).toBe(90000);
  expect(portfolioFor(history.accounts, []).priced).toBe(0);
  getDb().prepare('DELETE FROM accounts WHERE id=?').run(id);
});
