import { expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { formatRate, SavingsBreakdown, SavingsChart } from './Savings';

const savings = {
  rate: null,
  cash: -300,
  contributions: 200,
  retained: -100,
  difference: 50,
  otherCash: -300,
  nonCashAdjustment: 150,
  statementAdjustment: 0,
};

test('no income leaves the rate undefined while genuine zero and negative rates remain visible', () => {
  expect(formatRate(null)).toBe('—');
  expect(formatRate(0)).toBe('0.0%');
  expect(formatRate(-0.125)).toBe('-12.5%');
  expect(formatRate(1.1)).toBe('110.0%');
  const html = renderToStaticMarkup(
    createElement(SavingsChart, {
      rows: [{ key: '2026', label: '2026', income: 0, savings }],
      onSelectPeriod: () => {},
    }),
  );
  expect(html).toContain('No income in this selection');
});

test('the breakdown explains signed savings and partial category selections', () => {
  const html = renderToStaticMarkup(
    createElement(SavingsBreakdown, { savings, categoryFiltered: true }),
  );
  expect(html).toContain('-$300.00');
  expect(html).toContain('+$200.00');
  expect(html).toContain('-$100.00');
  expect(html).toContain('+$50.00');
  expect(html).toContain('Category filters omit statement adjustments');
});
