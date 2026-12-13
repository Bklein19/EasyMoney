import { expect, test } from 'bun:test';
import { resolveBudget, budgetPace, monthlyTemplate } from './budgetPeriod';
import { budgetAmounts } from './budgetAllocation';
const empty = { globalBudgets: {}, dreamBudget: { globalBudget: 0, categoryPercents: {} } };
test('daily pace includes today and handles leap days, cents and boundary dates', () => {
  const check = (today: string, spent: number) =>
    budgetPace('2028-02-01', '2028-02-29', today, 290, spent);
  expect(check('2028-01-01', 0)).toMatchObject({ status: 'future', daysLeft: 29, elapsed: 0 });
  expect(check('2028-02-01', 0)).toMatchObject({ status: 'empty', daysLeft: 29, daily: 10 });
  expect(check('2028-02-15', 150)).toMatchObject({
    status: 'on-track',
    daysLeft: 15,
    expected: 150,
    daily: 9.33,
  });
  expect(check('2028-02-15', 150.01).status).toBe('fast');
  expect(check('2028-02-29', 290.01)).toMatchObject({
    status: 'over',
    remaining: -0.01,
    daily: null,
  });
  expect(check('2028-03-01', 280)).toMatchObject({ status: 'finished', daysLeft: 0, daily: null });
  expect(() => budgetPace('2026-02-02', '2026-02-01', '2026-01-30', 3, 1)).toThrow();
});
test('different monthly targets aggregate by calendar days without borrowing another month', () => {
  const monthly = { '2028-01': { a: 310 }, '2028-02': { a: 580 }, '2027-02': { a: 9000 } };
  expect(resolveBudget('custom', '2028-01-31', '2028-02-02', empty, monthly)).toMatchObject({
    targets: { a: 50 },
    globalBudget: 50,
    partial: false,
  });
  expect(resolveBudget('year', '2028-01-01', '2028-12-31', empty, monthly)).toMatchObject({
    planned: 2,
    partial: true,
    globalBudget: 0,
    targets: { a: 890 },
  });
  expect(resolveBudget('month', '2028-03-01', '2028-03-31', empty, monthly).targets).toEqual({});
});
test('monthly overrides and a yearly edit preserve default limits and precise template amounts', () => {
  const plans = {
    globalBudgets: { 'month:2026-03': 1500 },
    dreamBudget: { globalBudget: 1000, categoryPercents: { food: 25 } },
    periodTargets: { 'month:2026-03': { food: 300 } },
  };
  const year = resolveBudget('year', '2026-01-01', '2026-12-31', plans, {});
  expect(year).toMatchObject({ scale: 12, globalBudget: 12500, targets: { food: 3050 } });
  const changed = resolveBudget(
    'year',
    '2026-01-01',
    '2026-12-31',
    { ...plans, periodTargets: { ...plans.periodTargets, 'year:2026': { food: 4500 } } },
    {},
  );
  expect(changed).toMatchObject({ globalBudget: 12500, targets: { food: 4500 } });
  expect(budgetAmounts(monthlyTemplate(12000, { food: 3601.2 }, 12))).toEqual({ food: 300.1 });
});
