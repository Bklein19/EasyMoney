import { getDb } from '../database';
import type { AnalyticsReportInput } from './analytics';
import { classifyFlow } from './flowClassification';
import { getStatementCashFlows } from './statementCashFlows';
import type { TransactionFlow } from './transactionSemantics';
import type { AccountSummary, TransactionListItem } from './types';

const cashTypes = new Set(['cash', 'checking', 'savings']);
const investmentTypes = new Set(['investment', 'brokerage', 'retirement']);

// Accumulate signed activity in cents. An opening balance is never new savings.
// Cash includes the bank side of card payments and transfers. Investment
// contributions include withdrawals, but exclude trading and valuation changes.
export function emptyFlow() {
  return {
    income: 0,
    expenses: 0,
    cash: 0,
    investments: 0,
    otherCash: 0,
    nonCashNet: 0,
    adjustment: 0,
  };
}
type Flow = ReturnType<typeof emptyFlow>;

export function addActivity(totals: Flow, transaction: TransactionListItem, flow: TransactionFlow) {
  const cents = Math.round(transaction.amount * 100);
  const type = transaction.account?.type ?? 'other';
  if (flow === 'income') totals.income += cents;
  if (flow === 'expense') totals.expenses += Math.abs(cents);
  const inNet = flow === 'income' || flow === 'expense';
  if (cashTypes.has(type)) {
    totals.cash += cents;
    if (!inNet) totals.otherCash += cents;
  } else {
    if (inNet) totals.nonCashNet += cents;
    if (investmentTypes.has(type) && classifyFlow(transaction.description ?? '') === 'contribution')
      totals.investments += cents;
  }
}

export function summarizeFlow(totals: Flow) {
  const net = totals.income - totals.expenses;
  const contributions = totals.investments + totals.adjustment;
  const retained = totals.cash + contributions;
  return {
    income: totals.income / 100,
    expenses: totals.expenses / 100,
    net: net / 100,
    savings: {
      rate: totals.income > 0 ? retained / totals.income : null,
      retained: retained / 100,
      cash: totals.cash / 100,
      contributions: contributions / 100,
      statementAdjustment: totals.adjustment / 100,
      difference: (retained - net) / 100,
      otherCash: totals.otherCash / 100,
      nonCashAdjustment: -totals.nonCashNet / 100,
    },
  };
}

export type AnalyticsSavings = ReturnType<typeof summarizeFlow>['savings'];

// As in Net Worth, recognize only the residual on the statement closing date.
// Always subtract activity for the whole statement, even when zoomed to one day.
// Category filters cannot attribute a statement total to a transaction category.
export function statementAdjustments(input: AnalyticsReportInput, accounts: AccountSummary[]) {
  if (input.categoryFilterIds?.length) return [];
  const selected = input.accountIds ?? (input.accountId ? [Number(input.accountId)] : undefined);
  const investments = accounts.filter(
    (account) =>
      investmentTypes.has(account.type) &&
      (selected ? selected.includes(account.id) : account.status !== 'archived'),
  );
  if (!investments.length) return [];
  const db = getDb();
  const statements = getStatementCashFlows(db);
  const activity = db.prepare(`SELECT description, amountCents FROM ledgerTransactions
    WHERE accountId = ? AND date >= ? AND date <= ?`);
  const adjustments: { date: string; cents: number }[] = [];
  for (const account of investments) {
    for (const period of statements.get(account.id) ?? []) {
      if (
        (input.startDate && period.to < input.startDate) ||
        (input.endDate && period.to > input.endDate)
      )
        continue;
      const represented = activity
        .all(account.id, period.from, period.to)
        .reduce(
          (sum, row) =>
            sum + (classifyFlow(row.description ?? '') === 'contribution' ? row.amountCents : 0),
          0,
        );
      const cents = period.netContributionsCents - represented;
      if (cents) adjustments.push({ date: period.to, cents });
    }
  }
  return adjustments;
}
