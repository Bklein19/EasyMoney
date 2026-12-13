import { useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { addMonths, endOfMonth, format, isValid, parseISO } from 'date-fns';
import { useLoadBudgetPlans, useSaveBudgetPlans } from '../../hooks/useBudgetPlans';
import type { BudgetPlans } from '../../../server/app/budgetPlans';
import type { BudgetReport } from '../../../server/app/budgetingReport';
import {
  monthlyTemplate,
  periodKey,
  roundMoney,
  type PeriodMode,
} from '../../../server/app/budgetPeriod';
import { budgetAmounts } from '../../../server/app/budgetAllocation';
import { trpc } from '../../api/trpc';
import { formatCurrency as money } from '../../utils/formatters';
import DataCompleteness from '../shared/DataCompleteness';
import BudgetTemplates from './BudgetTemplates';
import './BudgetingPage.css';

type Period = { mode: PeriodMode; startDate: string; endDate: string; label: string; key: string };
type Update = (change: (plans: BudgetPlans) => BudgetPlans) => void;
const asDate = (date: Date) => format(date, 'yyyy-MM-dd');
const asMonth = (date: Date) => format(date, 'yyyy-MM');
const today = () => new Date();

export default function BudgetingPage() {
  const { data, error } = useLoadBudgetPlans();
  if (error)
    return (
      <p role="alert">
        Unable to load budget plans. {error}{' '}
        <button onClick={() => window.location.reload()}>Retry</button>
      </p>
    );
  if (!data) return <p role="status">Loading budget plans…</p>;
  return <BudgetEditor initialPlans={data.plans} revision={data.revision} />;
}

function BudgetEditor({ initialPlans, revision }: { initialPlans: BudgetPlans; revision: number }) {
  const [plans, update] = useState(initialPlans);
  const save = useSaveBudgetPlans(plans, revision);
  const [params, setParams] = useSearchParams();
  const mode =
    params.get('period') === 'custom'
      ? 'custom'
      : params.get('period') === 'year'
        ? 'year'
        : 'month';
  const month = params.get('month') ?? asMonth(today());
  const year = params.get('year') ?? String(today().getFullYear());
  const customStart = params.get('start') ?? asMonth(today()) + '-01';
  const customEnd = params.get('end') ?? asDate(endOfMonth(today()));
  function change(values: Record<string, string>) {
    setParams({ ...Object.fromEntries(params), ...values }, { replace: true });
  }
  const monthDate = parseISO(month + '-01');
  const validMonth = /^\d{4}-\d{2}$/.test(month) && isValid(monthDate);
  const startDate =
    mode === 'month' ? month + '-01' : mode === 'year' ? year + '-01-01' : customStart;
  const endDate =
    mode === 'month'
      ? validMonth
        ? asDate(endOfMonth(monthDate))
        : ''
      : mode === 'year'
        ? year + '-12-31'
        : customEnd;
  const valid =
    [startDate, endDate].every((s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && isValid(parseISO(s))) &&
    startDate <= endDate;
  const label =
    mode === 'month' && valid
      ? format(monthDate, 'MMMM yyyy')
      : mode === 'year'
        ? year
        : startDate + ' – ' + endDate;
  const key = periodKey(mode, startDate, endDate);
  const shift = (delta: number) =>
    mode === 'month'
      ? change({ month: asMonth(addMonths(validMonth ? monthDate : today(), delta)) })
      : change({ year: String((Number(year) || today().getFullYear()) + delta) });
  return (
    <div className="page budgeting-page">
      <header className="page__header">
        <div>
          <h1 className="page__title">Budgeting</h1>
          {save.error ? (
            <p role="alert">
              Changes are unsaved. {save.error}{' '}
              <button className="btn btn--ghost" onClick={save.retry}>
                Retry save
              </button>
            </p>
          ) : (
            <small role="status">{save.pending ? 'Saving…' : 'Budget saved locally'}</small>
          )}
        </div>
        <div className="budget-toolbar">
          <div className="segmented-control" aria-label="Budget period">
            {(['month', 'year', 'custom'] as const).map((value) => (
              <button
                key={value}
                className={mode === value ? 'active' : ''}
                aria-pressed={mode === value}
                onClick={() => change({ period: value })}
              >
                {value[0].toUpperCase() + value.slice(1)}
              </button>
            ))}
          </div>
          {mode === 'custom' ? (
            <>
              <input
                aria-label="Start date"
                className="input input--sm"
                type="date"
                value={customStart}
                onChange={(e) => change({ start: e.target.value })}
              />{' '}
              to
              <input
                aria-label="End date"
                className="input input--sm"
                type="date"
                value={customEnd}
                onChange={(e) => change({ end: e.target.value })}
              />
            </>
          ) : (
            <div className="budget-toolbar">
              <button
                className="btn btn--ghost btn--icon"
                aria-label={'Previous ' + mode}
                onClick={() => shift(-1)}
              >
                <ChevronLeft size={16} />
              </button>
              {mode === 'month' ? (
                <input
                  aria-label="Budget month"
                  className="input input--sm"
                  type="month"
                  value={month}
                  onChange={(e) => change({ month: e.target.value })}
                />
              ) : (
                <input
                  aria-label="Budget year"
                  className="input input--sm"
                  type="number"
                  min={1}
                  max={9999}
                  value={year}
                  onChange={(e) => change({ year: e.target.value })}
                />
              )}
              <button
                className="btn btn--ghost btn--icon"
                aria-label={'Next ' + mode}
                onClick={() => shift(1)}
              >
                <ChevronRight size={16} />
              </button>
            </div>
          )}
        </div>
      </header>
      {valid ? (
        <PeriodPlan
          key={key}
          period={{ startDate, endDate, key, label, mode }}
          plans={plans}
          update={update}
        />
      ) : (
        <p role="alert">Enter valid dates with the start on or before the end.</p>
      )}
    </div>
  );
}

function Amount({
  label,
  amount,
  onCommit,
}: {
  label: string;
  amount: number;
  onCommit: (n: number) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <label className="budget-amount">
      $
      <input
        type="number"
        min={0}
        step="0.01"
        aria-label={label}
        placeholder="Set"
        value={draft ?? (amount || '')}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur();
          if (e.key === 'Escape') setDraft(null);
        }}
        onBlur={(e) => {
          if (!e.target.validity.valid) {
            e.target.reportValidity();
            return;
          }
          if (draft !== null && Number(draft) !== amount) onCommit(Number(draft));
          setDraft(null);
        }}
      />
    </label>
  );
}

function Progress({ report }: { report: BudgetReport }) {
  const { pace, period, globalBudget, summary } = report;
  if (!pace) return null;
  const title = {
    unset: period.partial ? 'Some months need a plan' : 'Set a spending limit',
    future: 'Planned for a future period',
    over: 'Spending exceeded the limit',
    finished: pace.remaining ? 'Finished under budget' : 'Finished on budget',
    empty: 'No spending recorded',
    fast: 'Spending ahead of pace',
    'on-track': 'On track at this pace',
  }[pace.status];
  return (
    <div className="budget-progress" data-status={pace.status}>
      <h2>{title}</h2>
      {globalBudget > 0 ? (
        <div
          className="budget-track"
          role="img"
          aria-label={Math.round(summary.actualSpendPercent) + '% of budget spent'}
        >
          <span style={{ width: Math.min(100, summary.actualSpendPercent) + '%' }} />
          {pace.elapsed > 0 && pace.elapsed < pace.totalDays && (
            <i style={{ left: (pace.elapsed / pace.totalDays) * 100 + '%' }} />
          )}
        </div>
      ) : null}
      <p>
        {pace.status === 'unset' ? (
          period.partial ? (
            period.planned +
            ' of ' +
            period.months +
            ' months have plans. Add the missing months or set a limit here.'
          ) : (
            'Enter a limit, set category targets, or apply a template.'
          )
        ) : pace.status === 'future' ? (
          'Spending pace will appear when this period begins.'
        ) : pace.status === 'finished' || pace.status === 'over' ? (
          Math.round(summary.actualSpendPercent) +
          '% of the limit spent. ' +
          (summary.overCount + summary.unplannedCount > 0
            ? 'Review the categories below with overages or no target.'
            : '')
        ) : (
          <>
            At an even pace, spending through today would be {money(pace.expected)}.{' '}
            {pace.daily !== null && (
              <strong>
                {money(pace.daily)}/day left for {pace.daysLeft}{' '}
                {pace.daysLeft === 1 ? 'day' : 'days'}, including today.
              </strong>
            )}
          </>
        )}
      </p>
    </div>
  );
}

function PeriodPlan({
  period,
  plans,
  update,
}: {
  period: Period;
  plans: BudgetPlans;
  update: Update;
}) {
  const { key, mode, startDate, endDate } = period;
  const { globalBudgets, dreamBudget, periodTargets } = plans;
  const [filter, setFilter] = useState('active');
  const [search, setSearch] = useState('');
  const [confirmReset, setConfirmReset] = useState(false);
  const [templates, setTemplates] = useState(false);
  const query = useQuery({
    ...trpc.budgets.report.queryOptions({
      period: mode,
      startDate,
      endDate,
      month: mode === 'month' ? startDate.slice(0, 7) : null,
      planning: { globalBudgets, dreamBudget, periodTargets },
    }),
    placeholderData: keepPreviousData,
  });
  const report = query.data;
  if (query.error)
    return (
      <p role="alert">
        Could not load this budget. {query.error.message}{' '}
        <button onClick={() => void query.refetch()}>Retry</button>
      </p>
    );
  if (!report) return <p role="status">Loading budget…</p>;
  const { rows, summary, globalBudget } = report;
  const attention = summary.overCount + summary.unplannedCount;
  const visible = rows.filter((r) => {
    if (search.trim()) return r.category.name.toLowerCase().includes(search.trim().toLowerCase());
    if (filter === 'all') return true;
    if (filter === 'adjust') return r.variance > 0;
    return r.actual > 0 || r.budgetAmount > 0;
  });
  const setLimit = (amount: number) =>
    update((prev) => ({ ...prev, globalBudgets: { ...prev.globalBudgets, [key]: amount } }));
  const reset = () =>
    update((prev) => {
      const targets = { ...prev.periodTargets },
        limits = { ...prev.globalBudgets };
      delete targets[key];
      delete limits[key];
      return { ...prev, periodTargets: targets, globalBudgets: limits };
    });
  const setTarget = (id: string, amount: number) =>
    update((prev) => ({
      ...prev,
      periodTargets: {
        ...prev.periodTargets,
        [key]: { ...(prev.periodTargets?.[key] ?? report.period.targets), [id]: amount },
      },
    }));
  const spendLink = (categoryId?: string) =>
    '/transactions?' +
    new URLSearchParams({
      startDate,
      endDate,
      flowType: 'expense',
      ...(categoryId ? { categoryId } : {}),
    });
  const apply = (template: BudgetPlans['dreamBudget']) => {
    const limit = roundMoney(template.globalBudget * report.period.scale);
    update((prev) => ({
      ...prev,
      globalBudgets: { ...prev.globalBudgets, [key]: limit },
      periodTargets: {
        ...prev.periodTargets,
        [key]: budgetAmounts({ ...template, globalBudget: limit }),
      },
    }));
  };
  return (
    <>
      <DataCompleteness startDate={startDate} endDate={endDate} />
      <section className="budget-overview glass-card" aria-busy={query.isFetching}>
        <div className="budget-numbers">
          <div>
            <span>Spending limit</span>
            <Amount label="Spending limit" amount={globalBudget} onCommit={setLimit} />
          </div>
          <div>
            <span>Spent</span>
            <Link to={spendLink()}>{money(summary.expenses)}</Link>
          </div>
          <div>
            <span>{(summary.budgetRemaining ?? 0) < 0 ? 'Over budget' : 'Remaining'}</span>
            <strong>
              {summary.budgetRemaining === null ? '—' : money(Math.abs(summary.budgetRemaining))}
            </strong>
          </div>
        </div>
        <Progress report={report} />
        <div className="budget-actions">
          <small>
            {report.period.overridden
              ? 'Edited for ' + period.label
              : mode !== 'month'
                ? 'From monthly plans, prorated by calendar days'
                : dreamBudget.globalBudget
                  ? 'From monthly default'
                  : globalBudget
                    ? 'Total of category targets'
                    : 'No limit yet'}
          </small>
          <div className="budget-toolbar">
            {report.period.overridden &&
              (confirmReset ? (
                <>
                  <span>Remove this period’s limit and target edits?</span>
                  <button
                    className="btn btn--secondary btn--sm"
                    onClick={() => setConfirmReset(false)}
                  >
                    Keep edits
                  </button>
                  <button
                    className="btn btn--ghost btn--sm"
                    onClick={() => {
                      reset();
                      setConfirmReset(false);
                    }}
                  >
                    Confirm reset
                  </button>
                </>
              ) : (
                <button className="btn btn--ghost btn--sm" onClick={() => setConfirmReset(true)}>
                  Reset period
                </button>
              ))}
            {!globalBudget && summary.income > 0 && (
              <button
                className="btn btn--secondary btn--sm"
                onClick={() => setLimit(summary.income)}
              >
                Use income of {money(summary.income)}
              </button>
            )}
            <button className="btn btn--secondary btn--sm" onClick={() => setTemplates(true)}>
              Templates
            </button>
          </div>
        </div>
      </section>
      <section className="budget-categories">
        <div className="budget-actions">
          <div>
            <h2>Category targets</h2>
            <p>
              {summary.unassigned === null
                ? 'Enter a dollar amount to plan spending.'
                : summary.unassigned < 0
                  ? money(-summary.unassigned) + ' assigned above the limit'
                  : money(summary.unassigned) + ' of the limit unassigned'}
            </p>
          </div>
          <div className="budget-toolbar">
            <input
              className="input input--sm"
              aria-label="Find a budget category"
              type="search"
              placeholder="Find any category…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <select
              className="input input--sm"
              aria-label="Show categories"
              value={filter}
              onChange={(e) => {
                setSearch('');
                setFilter(e.target.value);
              }}
            >
              <option value="active">Spending and targets</option>
              <option value="adjust">Needs attention ({attention})</option>
              <option value="all">All categories</option>
            </select>
          </div>
        </div>
        <div className="budget-row budget-head">
          <span>Category</span>
          <span>Target</span>
          <span>Spent</span>
          <span>Remaining</span>
        </div>
        {visible.map(({ category, actual, budgetAmount, variance, status }) => (
          <div className="budget-row" data-status={status} key={category.id}>
            <div>
              <strong>{category.name}</strong>
              {status === 'unplanned' && <small>No target</small>}
            </div>
            {category.id === 'uncategorized' ? (
              <Link to="/categories?view=review&filter=uncategorized">Categorize</Link>
            ) : (
              <Amount
                label={category.name + ' target'}
                amount={budgetAmount}
                onCommit={(n) => setTarget(String(category.id), n)}
              />
            )}
            {actual ? (
              <Link
                aria-label={'View ' + category.name + ' spending'}
                to={spendLink(String(category.id))}
              >
                {money(actual)}
              </Link>
            ) : (
              <span>—</span>
            )}
            <strong>
              {!budgetAmount ? '—' : variance > 0 ? money(variance) + ' over' : money(-variance)}
            </strong>
          </div>
        ))}
        {!visible.length && (
          <p className="budget-empty">
            {search
              ? 'No matching categories.'
              : filter === 'adjust'
                ? 'No unplanned spending or overages.'
                : 'No spending or targets yet.'}{' '}
            <button
              className="btn btn--ghost btn--sm"
              onClick={() => {
                setFilter('all');
                setSearch('');
              }}
            >
              Show all categories
            </button>{' '}
            <Link to="/categories?view=manage">Manage categories</Link>
          </p>
        )}
      </section>
      {templates && (
        <BudgetTemplates
          plans={plans}
          update={update}
          report={report}
          label={period.label}
          apply={apply}
          close={() => setTemplates(false)}
          initial={monthlyTemplate(
            globalBudget || summary.assigned,
            report.period.targets,
            report.period.scale,
          )}
        />
      )}
    </>
  );
}
