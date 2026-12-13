export const SIDEBAR_PATHS = [
  '/',
  '/transactions',
  '/accounts',
  '/categories',
  '/budgeting',
  '/backups',
  '/net-worth',
  '/retirement',
  '/import',
  '/debug/palette',
];
export const DEFAULT_PRIMARY_PATHS = ['/', '/transactions', '/categories', '/net-worth', '/import'];
export const SIDEBAR_PREFERENCES_KEY = 'easymoney:sidebar-navigation';
export interface SidebarPreferences {
  order: string[];
  visible: string[];
}

export function readSidebarPreferences(raw: string | null): SidebarPreferences {
  try {
    const value = JSON.parse(raw || 'null');
    if (!Array.isArray(value?.order) || !Array.isArray(value?.visible))
      throw new Error('Invalid preferences');
    // Keep the combined report pinned if Performance was the only pinned view.
    const mergeViews = (path: unknown) => (path === '/performance' ? '/net-worth' : path);
    const previousDefaults = ['/', '/transactions', '/net-worth', '/import'];
    const usesPreviousDefaults =
      value.visible.length === previousDefaults.length &&
      previousDefaults.every((path, index) => value.visible[index] === path);
    return {
      order: [
        ...new Set<string>(
          value.order
            .map(mergeViews)
            .filter((path: unknown) => typeof path === 'string' && SIDEBAR_PATHS.includes(path))
            .concat(SIDEBAR_PATHS),
        ),
      ],
      visible: [
        ...new Set<string>(
          (usesPreviousDefaults ? DEFAULT_PRIMARY_PATHS : value.visible.map(mergeViews)).filter(
            (path: unknown) => typeof path === 'string' && SIDEBAR_PATHS.includes(path),
          ),
        ),
      ],
    };
  } catch {
    return { order: [...SIDEBAR_PATHS], visible: [...DEFAULT_PRIMARY_PATHS] };
  }
}

export function moveSidebarPath(order: string[], source: string, target: string) {
  if (!order.includes(source) || !order.includes(target) || source === target) return order;
  const next = order.filter((path) => path !== source);
  next.splice(order.indexOf(target), 0, source);
  return next;
}

export function insertSidebarPath(
  order: string[],
  source: string,
  target: string,
  edge: 'before' | 'after',
) {
  if (!order.includes(source) || !order.includes(target) || source === target) return order;
  const next = order.filter((path) => path !== source);
  next.splice(next.indexOf(target) + (edge === 'after' ? 1 : 0), 0, source);
  return next;
}
