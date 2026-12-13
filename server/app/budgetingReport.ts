import { endOfMonth, format, parseISO } from 'date-fns';
import { budgetAmounts } from './budgetAllocation';
import { listAccounts } from './accounts.ts';
import { listBudgets } from './budgets.ts';
import { listCategories } from './categories.ts';
import { reportTransactions } from './transactions.ts';
import { buildAccountMap, buildCategoryMap, getTransactionFlow } from './transactionSemantics.ts';
import { budgetPace, resolveBudget, roundMoney, sumTargets, type PeriodMode } from './budgetPeriod';
import type { BudgetPlans } from './budgetPlans';
import { localCalendarDate } from './calendarDate';

export interface BudgetingReportInput {
  startDate?: string | null;
  endDate?: string | null;
  month?: string | null;
  globalBudget?: number | null;
  categoryPercents?: Record<string, number> | null;
  periodScale?: number | null;
  planning?: Omit<BudgetPlans, 'savedBudgets'>;
  period?: PeriodMode;
}

export function getBudgetingReport(input: BudgetingReportInput = {}) {
  const startDate = input.startDate ?? (input.month ? input.month + '-01' : null);
  const endDate =
    input.endDate ??
    (input.month ? format(endOfMonth(parseISO(input.month + '-01')), 'yyyy-MM-dd') : null);
  if (startDate && endDate && startDate > endDate) throw Error('Choose a valid date range.');
  const today = localCalendarDate();
  const transactions = reportTransactions({ startDate, endDate });
  const categories = listCategories().categories;
  const accountMap = buildAccountMap(listAccounts({ includeArchived: true }).accounts);
  const categoryMap = buildCategoryMap(categories);
  const spending: Record<string, number> = {};
  let income = 0,
    expenses = 0;
  for (const tx of transactions) {
    const flow = getTransactionFlow(tx, accountMap, categoryMap);
    const cents = Math.round(tx.amount * 100);
    if (flow === 'income') income += cents;
    if (flow !== 'expense') continue;
    const key =
      tx.category && tx.category.name.toLowerCase() !== 'uncategorized'
        ? String(tx.category.id)
        : 'uncategorized';
    expenses += Math.abs(cents);
    spending[key] = (spending[key] ?? 0) + Math.abs(cents);
  }
  const cashFlow = {
    income: income / 100,
    expenses: expenses / 100,
    byCategory: Object.fromEntries(Object.entries(spending).map(([k, v]) => [k, v / 100])),
  };

  const monthly: Record<string, Record<string, number>> = {};
  for (const budget of listBudgets(input.month ? { month: input.month } : {}) as Array<{
    month: string;
    categoryId: number;
    amount: number;
  }>) {
    const month = (monthly[budget.month] ??= {});
    month[budget.categoryId] = budget.amount;
  }
  const planning = input.planning ?? {
    globalBudgets: {},
    dreamBudget: { globalBudget: 0, categoryPercents: {} },
  };
  const first = startDate ?? transactions.at(-1)?.date ?? endDate ?? today;
  const last = endDate ?? transactions[0]?.date ?? startDate ?? today;
  const period = resolveBudget(
    input.period ?? (input.month ? 'month' : 'custom'),
    first,
    last,
    planning,
    monthly,
  );
  // Older callers pass a limit for the entire period, optionally with its own multiplier.
  if (!input.planning && input.globalBudget && input.globalBudget > 0) {
    period.globalBudget = roundMoney(input.globalBudget * (input.periodScale ?? 1));
    period.partial = false;
    if (input.categoryPercents && Object.values(input.categoryPercents).some((p) => p > 0)) {
      period.targets = budgetAmounts({
        globalBudget: period.globalBudget,
        categoryPercents: input.categoryPercents,
      });
    }
  }
  const { globalBudget, targets } = period;
  const pace =
    startDate && endDate
      ? budgetPace(startDate, endDate, today, globalBudget, cashFlow.expenses)
      : null;
  const ids = new Set([
    ...categories
      .filter((c) => c.type === 'expense' && c.name.toLowerCase() !== 'uncategorized')
      .map((c) => String(c.id)),
    ...Object.keys(spending),
    ...Object.keys(targets),
  ]);
  const rows = [...ids]
    .map((id) => {
      const category =
        id === 'uncategorized'
          ? { id, name: 'Uncategorized', color: null, type: 'expense' }
          : categoryMap[id];
      if (!category) return null;
      const actual = cashFlow.byCategory[id] ?? 0;
      const budgetAmount = targets[id] ?? 0;
      const variance = roundMoney(actual - budgetAmount);
      const status =
        actual > 0 && !budgetAmount
          ? 'unplanned'
          : variance > 0
            ? 'over'
            : budgetAmount > 0
              ? 'planned'
              : 'unused';
      return {
        category,
        actual,
        budgetAmount,
        variance,
        status,
        targetPercent: globalBudget ? (budgetAmount / globalBudget) * 100 : 0,
        actualPercent: cashFlow.expenses ? (actual / cashFlow.expenses) * 100 : 0,
      };
    })
    .filter((row) => row !== null)
    .sort(
      (a, b) =>
        Math.max(0, b.variance) - Math.max(0, a.variance) ||
        b.actual - a.actual ||
        b.budgetAmount - a.budgetAmount ||
        a.category.name.localeCompare(b.category.name),
    );
  const assigned = sumTargets(targets);
  return {
    cashFlow,
    globalBudget,
    rows,
    period,
    pace,
    summary: {
      income: cashFlow.income,
      expenses: cashFlow.expenses,
      budgetRemaining: globalBudget ? roundMoney(globalBudget - cashFlow.expenses) : null,
      unassigned: globalBudget ? roundMoney(globalBudget - assigned) : null,
      assigned,
      actualSpendPercent: globalBudget ? (cashFlow.expenses / globalBudget) * 100 : 0,
      overCount: rows.filter((r) => r.status === 'over').length,
      unplannedCount: rows.filter((r) => r.status === 'unplanned').length,
    },
  };
}
export type BudgetReport = ReturnType<typeof getBudgetingReport>;
