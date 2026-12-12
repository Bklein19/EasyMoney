import { test, expect } from 'bun:test';
import { presetWindow, shiftWindow, zoomWindow, windowLabel } from './reportWindow';
test('week navigation moves seven local days even across daylight saving time', () => {
  const week = presetWindow('Last week', new Date(2026, 2, 17));
  expect(week).toEqual({ startDate: '2026-03-08', endDate: '2026-03-14' });
  expect(shiftWindow(week, 1)).toEqual({ startDate: '2026-03-15', endDate: '2026-03-21' });
});
test('calendar months and years retain full inclusive bounds', () => {
  const jan = presetWindow('This month', new Date(2024, 0, 30));
  expect(shiftWindow(jan, 1)).toEqual({ startDate: '2024-02-01', endDate: '2024-02-29' });
  expect(windowLabel(shiftWindow(jan, -1))).toBe('December 2023');
  expect(windowLabel(shiftWindow(presetWindow('This year', new Date(2024, 3, 1)), 1))).toBe('2025');
});
test('chart selections stay inside custom bounds and arbitrary spans move by their length', () => {
  const selected = zoomWindow(
    { startDate: '2024-02-27', endDate: '2024-03-04' },
    '2024-02-01',
    '2024-02-29',
  );
  expect(selected).toEqual({ startDate: '2024-02-27', endDate: '2024-02-29' });
  expect(shiftWindow(selected, 1)).toEqual({ startDate: '2024-03-01', endDate: '2024-03-03' });
});
