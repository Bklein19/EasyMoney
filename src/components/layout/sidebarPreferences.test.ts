import { expect, test } from 'bun:test';
import {
  readSidebarPreferences,
  moveSidebarPath,
  insertSidebarPath,
  SIDEBAR_PATHS,
  DEFAULT_PRIMARY_PATHS,
} from './sidebarPreferences';

test('sidebar defaults and corrupt saved settings remain usable', () => {
  expect(readSidebarPreferences(null).visible).toEqual(DEFAULT_PRIMARY_PATHS);
  expect(readSidebarPreferences('oops').order).toEqual(SIDEBAR_PATHS);
});

test('previous default navigation gains Categories without resetting customized navigation', () => {
  const legacy = ['/', '/transactions', '/net-worth', '/import'];
  expect(
    readSidebarPreferences(JSON.stringify({ order: SIDEBAR_PATHS, visible: legacy })).visible,
  ).toEqual(DEFAULT_PRIMARY_PATHS);
  const customized = ['/', '/import'];
  expect(
    readSidebarPreferences(JSON.stringify({ order: SIDEBAR_PATHS, visible: customized })).visible,
  ).toEqual(customized);
});
test('sidebar preserves custom order and all-overflow choice while recovering missing routes', () => {
  const result = readSidebarPreferences(
    JSON.stringify({ order: ['/import', '/import', '/missing'], visible: [] }),
  );
  expect(result.order[0]).toBe('/import');
  expect(new Set(result.order)).toEqual(new Set(SIDEBAR_PATHS));
  expect(result.visible).toEqual([]);
});
test('sidebar reordering works in both directions without losing pages', () => {
  expect(moveSidebarPath(['a', 'b', 'c'], 'a', 'c')).toEqual(['b', 'c', 'a']);
  expect(moveSidebarPath(['a', 'b', 'c'], 'c', 'a')).toEqual(['c', 'a', 'b']);
  expect(moveSidebarPath(['a', 'b'], 'missing', 'a')).toEqual(['a', 'b']);
});

test('drop insertion matches the indicated edge in either direction', () => {
  expect(insertSidebarPath(['a', 'b', 'c'], 'a', 'c', 'before')).toEqual(['b', 'a', 'c']);
  expect(insertSidebarPath(['a', 'b', 'c'], 'a', 'c', 'after')).toEqual(['b', 'c', 'a']);
  expect(insertSidebarPath(['a', 'b', 'c'], 'c', 'a', 'after')).toEqual(['a', 'c', 'b']);
  expect(insertSidebarPath(['a', 'b', 'c'], 'b', 'b', 'after')).toEqual(['a', 'b', 'c']);
});

test('retired savings shortcut disappears without resetting other sidebar choices', () => {
  const old = ['/import', '/savings-rate', '/'];
  const settings = readSidebarPreferences(JSON.stringify({ order: old, visible: old }));
  expect(settings.visible).toEqual(['/import', '/']);
  expect(settings.order).not.toContain('/savings-rate');
  expect(settings.order.slice(0, 2)).toEqual(['/import', '/']);
});
test('a pinned Performance view moves to Net Worth once', () => {
  const paths = ['/performance', '/transactions', '/net-worth'];
  const prefs = readSidebarPreferences(
    JSON.stringify({ order: paths, visible: paths.slice(0, 2) }),
  );
  expect(prefs.visible).toEqual(['/net-worth', '/transactions']);
  expect(prefs.order.filter((path) => path === '/net-worth')).toHaveLength(1);
  expect(prefs.order).not.toContain('/performance');
});
