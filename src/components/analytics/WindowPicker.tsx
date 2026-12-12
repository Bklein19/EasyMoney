import { CalendarDays, ChevronDown, ChevronLeft, ChevronRight } from 'lucide-react';
import FilterMenu from '../shared/FilterMenu';
import { presetWindow, presets, shiftWindow, windowLabel, type ReportWindow } from './reportWindow';
import { useState } from 'react';

export function WindowPicker({
  range,
  onChange,
}: {
  range: ReportWindow;
  onChange: (next: ReportWindow, shift?: boolean) => void;
}) {
  const [start, setStart] = useState(range.startDate ?? '');
  const [end, setEnd] = useState(range.endDate ?? '');
  const invalid = Boolean(start && end && start > end);
  const canShift = range.startDate && range.endDate;
  const apply = (target: HTMLElement, next: ReportWindow) => {
    const details = target.closest('details');
    if (details) {
      details.open = false;
      details.querySelector('summary')?.focus();
    }
    onChange(next);
  };
  return (
    <div className="window-picker">
      {canShift && (
        <button
          className="btn btn--ghost btn--icon"
          aria-label="Previous period"
          onClick={() => onChange(shiftWindow(range, -1), true)}
        >
          <ChevronLeft size={16} />
        </button>
      )}
      <FilterMenu
        className="window-menu"
        label={
          <>
            <CalendarDays size={16} />
            {windowLabel(range)}
            <ChevronDown size={14} />
          </>
        }
      >
        <div className="window-panel">
          <div className="window-presets">
            {presets.map((label) => {
              const preset = presetWindow(label);
              return (
                <button
                  key={label}
                  className="btn btn--ghost btn--sm"
                  aria-pressed={
                    range.startDate === preset.startDate && range.endDate === preset.endDate
                  }
                  onClick={(event) => apply(event.currentTarget, preset)}
                >
                  {label}
                </button>
              );
            })}
          </div>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (!invalid)
                apply(event.currentTarget, { startDate: start || null, endDate: end || null });
            }}
          >
            <label>
              Start date
              <input
                className="input"
                type="date"
                value={start}
                onChange={(e) => setStart(e.target.value)}
              />
            </label>
            <label>
              End date
              <input
                className="input"
                type="date"
                value={end}
                onChange={(e) => setEnd(e.target.value)}
              />
            </label>
            {invalid && <p role="alert">End date must be on or after the start date.</p>}
            <button className="btn btn--primary btn--sm" disabled={invalid || (!start && !end)}>
              Apply dates
            </button>
          </form>
        </div>
      </FilterMenu>
      {canShift && (
        <button
          className="btn btn--ghost btn--icon"
          aria-label="Next period"
          onClick={() => onChange(shiftWindow(range, 1), true)}
        >
          <ChevronRight size={16} />
        </button>
      )}
    </div>
  );
}
