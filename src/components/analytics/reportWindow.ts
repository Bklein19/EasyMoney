import {
  addDays,
  addMonths,
  differenceInCalendarDays,
  differenceInCalendarMonths,
  endOfMonth,
  endOfWeek,
  endOfYear,
  format,
  isLastDayOfMonth,
  parseISO,
  startOfMonth,
  startOfWeek,
  startOfYear,
  subMonths,
  subWeeks,
} from 'date-fns';

export const presets = ['All time', 'This month', 'Last month', 'Last week', 'This year'] as const;
export type ReportWindow = { startDate: string | null; endDate: string | null };
const day = (value: Date) => format(value, 'yyyy-MM-dd');
function bounds(start: Date, end: Date) {
  return { startDate: day(start), endDate: day(end) };
}

export function presetWindow(preset: (typeof presets)[number], today = new Date()): ReportWindow {
  switch (preset) {
    case 'All time':
      return { startDate: null, endDate: null };
    case 'This month':
      return bounds(startOfMonth(today), endOfMonth(today));
    case 'Last month': {
      const month = subMonths(today, 1);
      return bounds(startOfMonth(month), endOfMonth(month));
    }
    case 'Last week': {
      const week = subWeeks(today, 1);
      return bounds(startOfWeek(week), endOfWeek(week));
    }
    case 'This year':
      return bounds(startOfYear(today), endOfYear(today));
  }
}

// The ledger stores calendar dates. Keep inclusive bounds independent of UTC offsets.
export function shiftWindow(range: ReportWindow, direction: -1 | 1): ReportWindow {
  if (!range.startDate || !range.endDate) return range;
  const start = parseISO(range.startDate);
  const end = parseISO(range.endDate);
  if (start.getDate() === 1 && isLastDayOfMonth(end)) {
    const months = (differenceInCalendarMonths(end, start) + 1) * direction;
    return bounds(addMonths(start, months), endOfMonth(addMonths(end, months)));
  }
  const days = (differenceInCalendarDays(end, start) + 1) * direction;
  return bounds(addDays(start, days), addDays(end, days));
}

export function windowLabel({ startDate, endDate }: ReportWindow) {
  if (!startDate && !endDate) return 'All time';
  if (!endDate) return 'From ' + format(parseISO(startDate!), 'MMM d, yyyy');
  const end = parseISO(endDate);
  if (!startDate) return 'Through ' + format(end, 'MMM d, yyyy');
  const start = parseISO(startDate);
  if (startDate === endDate) return format(start, 'MMM d, yyyy');
  const sameYear = start.getFullYear() === end.getFullYear();
  if (sameYear && start.getDate() === 1 && isLastDayOfMonth(end)) {
    if (start.getMonth() === end.getMonth()) return format(start, 'MMMM yyyy');
    if (start.getMonth() === 0 && end.getMonth() === 11) return format(start, 'yyyy');
  }
  return format(start, sameYear ? 'MMM d' : 'MMM d, yyyy') + ' – ' + format(end, 'MMM d, yyyy');
}

export function zoomWindow(range: ReportWindow, start: string, end: string) {
  // Partial weeks and months at either edge must never widen a filtered report.
  return {
    startDate: range.startDate && range.startDate > start ? range.startDate : start,
    endDate: range.endDate && range.endDate < end ? range.endDate : end,
  };
}
