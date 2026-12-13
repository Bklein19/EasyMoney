import {
  addMonths,
  differenceInCalendarDays,
  endOfMonth,
  format,
  getDaysInMonth,
  parseISO,
  startOfMonth,
} from 'date-fns';
import type { BudgetPlans } from './budgetPlans';
import { budgetAmounts, budgetPercentages } from './budgetAllocation';
type Targets = Record<string, number>;
type Planning = Omit<BudgetPlans, 'savedBudgets'>;
export type PeriodMode = 'month' | 'year' | 'custom';
export const roundMoney = (amount: number) => Math.round(amount * 100) / 100;
export const sumTargets = (values: Targets) =>
  roundMoney(Object.values(values).reduce((sum, v) => sum + v, 0));
export function periodKey(mode: PeriodMode, start: string, end: string) {
  if (mode === 'year') return 'year:' + start.slice(0, 4);
  if (mode === 'custom') return 'custom:' + start + ':' + end;
  return 'month:' + start.slice(0, 7);
}

// Each covered month contributes only the fraction of its days in range.
// Round once after summing. A year or custom edit never changes a monthly plan.
export function resolveBudget(
  mode: PeriodMode,
  start: string,
  end: string,
  plans: Planning,
  monthly: Record<string, Targets>,
) {
  const from = parseISO(start),
    to = parseISO(end);
  if (!(from <= to)) throw Error('Choose a valid date range.');
  const key = periodKey(mode, start, end);
  const totals: Targets = {};
  let scale = 0,
    planned = 0,
    total = 0,
    months = 0;
  for (let date = startOfMonth(from); date <= to; date = addMonths(date, 1)) {
    const month = format(date, 'yyyy-MM');
    const id = 'month:' + month;
    const last = endOfMonth(date);
    const fraction =
      (differenceInCalendarDays(last < to ? last : to, date > from ? date : from) + 1) /
      getDaysInMonth(date);
    scale += fraction;
    months++;
    const limit = plans.globalBudgets[id] || plans.dreamBudget.globalBudget;
    const useTemplate =
      limit > 0 && Object.values(plans.dreamBudget.categoryPercents).some((p) => p > 0);
    const targets =
      plans.periodTargets?.[id] ??
      (useTemplate
        ? budgetAmounts({ ...plans.dreamBudget, globalBudget: limit })
        : (monthly[month] ?? {}));
    const amount = limit || sumTargets(targets);
    if (amount > 0) planned++;
    total += amount * fraction;
    for (const [category, amount] of Object.entries(targets))
      totals[category] = (totals[category] ?? 0) + amount * fraction;
  }
  const override = plans.periodTargets?.[key];
  const limit = plans.globalBudgets[key];
  const inherited = Object.fromEntries(Object.entries(totals).map(([k, v]) => [k, roundMoney(v)]));
  const targets = override ?? inherited;
  const partial = mode !== 'month' && !limit && !override && planned > 0 && planned < months;
  // A partial set of monthly plans cannot stand in for a full-period limit.
  const globalBudget = partial
    ? 0
    : roundMoney(
        limit || (mode !== 'month' && override && planned < months ? sumTargets(override) : total),
      );
  return {
    key,
    scale,
    globalBudget,
    targets,
    partial,
    months,
    planned,
    overridden: !!limit || !!override,
  };
}

export function monthlyTemplate(limit: number, targets: Targets, scale: number) {
  return {
    globalBudget: roundMoney(limit / scale),
    categoryPercents: budgetPercentages(targets, limit),
  };
}
export function budgetPace(
  start: string,
  end: string,
  today: string,
  limit: number,
  spent: number,
) {
  const totalDays = differenceInCalendarDays(parseISO(end), parseISO(start)) + 1;
  if (!(totalDays > 0)) throw Error('Choose a valid date range.');
  const elapsed = Math.max(
    0,
    Math.min(totalDays, differenceInCalendarDays(parseISO(today), parseISO(start)) + 1),
  );
  const daysLeft = today > end ? 0 : Math.min(totalDays, totalDays - elapsed + 1);
  const expected = roundMoney((limit * elapsed) / totalDays);
  const remaining = roundMoney(limit - spent);
  const status = !limit
    ? 'unset'
    : today < start
      ? 'future'
      : remaining < 0
        ? 'over'
        : today > end
          ? 'finished'
          : spent === 0
            ? 'empty'
            : spent > expected
              ? 'fast'
              : 'on-track';
  return {
    status,
    totalDays,
    elapsed,
    daysLeft,
    expected,
    remaining,
    daily:
      daysLeft && remaining > 0 ? Math.floor(Math.round(remaining * 100) / daysLeft) / 100 : null,
  };
}
