import { useState, useDeferredValue } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import {
  Area,
  CartesianGrid,
  ComposedChart,
  Line,
  ReferenceLine,
  ReferenceArea,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { Bookmark, RotateCcw } from 'lucide-react';
import { trpc } from '../../api/trpc';
import type { Planner, RetirementHistory, Scenario } from '../../../server/app/retirement';
import type { ProjectionInput, projectRetirement } from '../../../server/app/retirementProjection';
import { portfolioFor } from '../../../server/app/retirementInputs';
import { useRetirementPlan } from './useRetirementPlan';
import { formatCurrencyCompact } from '../../utils/formatters';
import DataCompleteness from '../shared/DataCompleteness';
import './ReportPages.css';
import './Retirement.css';

type Result = ReturnType<typeof projectRetirement>;
const money = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  maximumFractionDigits: 0,
}).format;
const percent = new Intl.NumberFormat('en-US', { style: 'percent', maximumFractionDigits: 1 })
  .format;

function NumberField({
  label,
  value,
  min,
  max,
  step = 1,
  change,
}: {
  label: string;
  value: number | null;
  min: number;
  max: number;
  step?: number;
  change: (value: number) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const valid =
    draft === null ||
    (draft !== '' &&
      Number(draft) >= min &&
      Number(draft) <= max &&
      (step !== 1 || Number.isInteger(Number(draft))));
  return (
    <label className="plan-field">
      <span>{label}</span>
      <input
        className="input input--sm"
        type="number"
        min={min}
        max={max}
        step={step}
        value={draft ?? value ?? ''}
        aria-invalid={!valid}
        onChange={(event) => {
          setDraft(event.target.value);
          if (event.target.value && event.target.validity.valid) change(event.target.valueAsNumber);
        }}
        onBlur={() => setDraft(null)}
      />
    </label>
  );
}

function Slider({
  label,
  value,
  max,
  change,
  age = false,
  min = 0,
  hint,
}: {
  label: string;
  value: number | null;
  max: number;
  change: (value: number) => void;
  age?: boolean;
  min?: number;
  hint?: string;
}) {
  return (
    <div className="plan-slider">
      <NumberField
        label={label}
        value={value}
        change={change}
        min={min}
        max={age ? 95 : 10000000}
      />
      <input
        type="range"
        aria-label={label + ' slider'}
        min={age ? min : 0}
        max={max}
        step={age ? 1 : 50}
        value={value ?? min}
        onChange={(e) => change(Math.max(min, e.target.valueAsNumber))}
      />
      {hint && <small>{hint}</small>}
    </div>
  );
}

function Projection({ input }: { input: ProjectionInput }) {
  const deferred = useDeferredValue(input);
  const query = useQuery({
    ...trpc.reports.projection.queryOptions(deferred),
    gcTime: 30000,
    staleTime: Infinity,
    placeholderData: (previous) => previous,
  });
  if (query.error)
    return (
      <p role="alert">
        Unable to calculate.{' '}
        <button className="btn btn--secondary" onClick={() => void query.refetch()}>
          Retry
        </button>
      </p>
    );
  if (!query.data) return <p role="status">Calculating your projection…</p>;
  const result = query.data;
  const finding = result.assumptions.mode === 'earliest';
  const title = finding
    ? result.earliestAge === null
      ? 'No age meets your goal through 95'
      : result.earliestAge === result.assumptions.age
        ? 'Your plan meets the goal today'
        : 'You could retire at ' + result.earliestAge
    : 'Retiring at ' +
      result.retirementAge +
      (result.meetsGoal ? ' meets your goal' : ' falls short of your goal');
  const extra =
    result.requiredMonthly === null ? null : result.requiredMonthly - result.assumptions.savings;
  const cut = result.assumptions.spending - result.affordableMonthly;
  return (
    <div className="plan-results" aria-busy={query.isFetching}>
      <div className="plan-answer">
        <div aria-live="polite">
          <h2>{title}</h2>
          <p>
            At {result.retirementAge},{' '}
            <strong>{percent(result.successCount / result.trials)}</strong> of simulations cover
            spending through age 95. Your goal is {result.assumptions.confidence}%.
          </p>
        </div>
        <div className="plan-median">
          <span>Median at retirement</span>
          <strong>{money(result.medianAtRetirement)}</strong>
        </div>
      </div>
      <div className="plan-advice">
        {result.comparisonAge < result.retirementAge
          ? 'To retire at ' + result.comparisonAge + ','
          : result.meetsGoal
            ? 'At this age, the model supports'
            : 'To reach your goal at ' + result.comparisonAge + ','}
        {result.meetsGoal && result.comparisonAge === result.retirementAge ? (
          <strong> {money(result.affordableMonthly)}/month in spending.</strong>
        ) : (
          <>
            {' '}
            {extra !== null && extra > 0 && (
              <>
                save <strong>{money(extra)} more each month</strong>
                {cut > 0 && result.affordableMonthly > 0 ? ' or ' : '. '}
              </>
            )}
            {cut > 0 && result.affordableMonthly > 0 && (
              <>
                spend <strong>{money(cut)} less each month</strong>.{' '}
              </>
            )}
            {!result.meetsGoal && result.earliestAge !== null && (
              <>
                {' '}
                Your current plan reaches the goal at <strong>{result.earliestAge}</strong>.
              </>
            )}
            {extra === null && result.affordableMonthly === 0 && 'you need more starting assets.'}
          </>
        )}
      </div>
      <ProjectionChart key={result.assumptions.age} result={result} />
    </div>
  );
}

function ProjectionChart({ result }: { result: Result }) {
  const [start, setStart] = useState<number | null>(null);
  const [end, setEnd] = useState<number | null>(null);
  const [zoom, setZoom] = useState<[number, number] | null>(null);
  const data = result.points
    .filter((point) => !zoom || (point.age >= zoom[0] && point.age <= zoom[1]))
    .map((point) => ({ ...point, range: [point.low, point.high] }));
  function finish() {
    if (start !== null && end !== null && start !== end)
      setZoom([Math.min(start, end), Math.max(start, end)]);
    setStart(null);
    setEnd(null);
  }
  return (
    <>
      <section className="plan-chart" aria-label="Projected portfolio">
        <header>
          <strong>Portfolio in today’s dollars</strong>
          {zoom && (
            <button className="btn btn--secondary btn--sm" onClick={() => setZoom(null)}>
              Reset zoom
            </button>
          )}
        </header>
        <p>Median and middle 90% of outcomes · Drag to zoom</p>
        <ResponsiveContainer width="100%" height={300}>
          <ComposedChart
            data={data}
            margin={{ right: 15, top: 22, left: 0, bottom: 4 }}
            onMouseDown={(e) => {
              if (e.activeLabel != null) setStart(Number(e.activeLabel));
            }}
            onMouseMove={(e) => {
              if (start !== null && e.activeLabel != null) setEnd(Number(e.activeLabel));
            }}
            onMouseUp={finish}
            onMouseLeave={finish}
          >
            <CartesianGrid vertical={false} stroke="var(--chart-grid)" strokeDasharray="3 3" />
            <XAxis
              dataKey="age"
              type="number"
              domain={['dataMin', 'dataMax']}
              allowDecimals={false}
              fontSize={11}
              stroke="var(--chart-axis)"
              tickLine={false}
            />
            <YAxis
              tickFormatter={formatCurrencyCompact}
              fontSize={11}
              stroke="var(--chart-axis)"
              axisLine={false}
              tickLine={false}
              width="auto"
            />
            <Tooltip
              contentStyle={{ background: 'var(--bg-elevated)', borderColor: 'var(--hairline)' }}
              labelFormatter={(age) => 'Age ' + age}
              formatter={(value) =>
                Array.isArray(value)
                  ? value.map(Number).map(money).join(' – ')
                  : money(Number(value))
              }
            />
            <Area
              dataKey="range"
              name="Middle 90%"
              stroke="none"
              fill="var(--series-retirement-band)"
              fillOpacity={0.22}
              isAnimationActive={false}
            />
            <Line
              dataKey="median"
              name="Median"
              strokeWidth={2.5}
              dot={false}
              stroke="var(--series-retirement-median)"
              isAnimationActive={false}
            />
            <ReferenceLine
              x={result.retirementAge}
              stroke="var(--chart-axis)"
              strokeDasharray="4 3"
              label={{
                value: 'Retire',
                position: 'insideTopRight',
                fill: 'var(--text-secondary)',
                fontSize: 12,
              }}
            />
            {start !== null && end !== null && (
              <ReferenceArea x1={start} x2={end} fill="var(--chart-selection)" />
            )}
          </ComposedChart>
        </ResponsiveContainer>
      </section>
      <details>
        <summary>Year-by-year projections</summary>
        <div className="returns-table-wrap">
          <table className="returns-table">
            <thead>
              <tr>
                <th>Age</th>
                <th className="num">5th percentile</th>
                <th className="num">Median</th>
                <th className="num">95th percentile</th>
              </tr>
            </thead>
            <tbody>
              {result.points.map((row) => (
                <tr key={row.age}>
                  <td>
                    {row.age}
                    {row.age === result.retirementAge ? ' · Retire' : ''}
                  </td>
                  <td className="num">{money(row.low)}</td>
                  <td className="num">{money(row.median)}</td>
                  <td className="num">{money(row.high)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </>
  );
}

function PlannerView({
  plan,
  history,
  update,
}: {
  plan: Planner;
  history: RetirementHistory;
  update: (plan: Planner) => void;
}) {
  const [name, setName] = useState('');
  const [ageInput, setAgeInput] = useState('');
  const current = plan.current;
  const set = (values: Partial<Scenario>) =>
    update({ ...plan, current: { ...current, ...values } });
  const age = plan.birthYear === null ? null : history.year - plan.birthYear;
  const portfolio = portfolioFor(history.accounts, current.accountIds);
  const savings = current.savings ?? history.monthlySavings;
  const spending = current.spending ?? history.monthlySpending;
  const targetAge = Math.max(age ?? 18, current.targetAge);
  const rangeMax = (value: number | null, baseline: number | null) =>
    Math.ceil(Math.max(10000, (baseline ?? 0) * 2, value ?? 0) / 1000) * 1000;
  const amountHint = (baseline: number | null, custom: number | null) =>
    baseline === null
      ? 'Enter your own estimate'
      : (custom === null ? 'From history · ' : 'History · ') + money(baseline) + '/month';
  const setAge = (n: number) => update({ ...plan, birthYear: history.year - n });
  const hasAge = age !== null && age >= 18 && age <= 95;
  const noBalance = portfolio.priced === 0 || portfolio.total < 0;
  return (
    <>
      <div className="plan-history">
        <div>
          <span>Starting portfolio</span>
          <strong>{portfolio.priced ? money(portfolio.total) : '—'}</strong>
          <small>
            {portfolio.priced} of {portfolio.selected.length} accounts with balances
          </small>
        </div>
        <div>
          <span>Monthly savings</span>
          <strong>{history.monthlySavings === null ? '—' : money(history.monthlySavings)}</strong>
          <small>From household activity</small>
        </div>
        <div>
          <span>Monthly spending</span>
          <strong>{history.monthlySpending === null ? '—' : money(history.monthlySpending)}</strong>
          <small>{history.months} of 12 months with records</small>
        </div>
      </div>
      <div className="plan-coverage">
        <DataCompleteness
          label="Household activity"
          startDate={history.startDate}
          endDate={history.endDate}
        />
        <DataCompleteness
          label="Portfolio balances"
          mode="balances"
          accountIds={portfolio.selected.map((a) => a.id)}
        />
      </div>
      {history.months < 12 && (
        <p className="plan-warning">
          Only {history.months} of the last 12 completed months have records. Check your imports or
          enter monthly estimates.
        </p>
      )}
      {history.retained < 0 && (
        <p className="plan-warning">
          Recorded savings were negative. Enter a sustainable monthly amount, including zero, to
          model future savings.
        </p>
      )}
      {!hasAge ? (
        <form
          className="plan-onboarding glass-card"
          onSubmit={(e) => {
            e.preventDefault();
            setAge(Number(ageInput));
          }}
        >
          <h2>When could you retire?</h2>
          <p>Start with your age. You can adjust the estimates from your history at any time.</p>
          <label>
            Current age
            <input
              className="input"
              type="number"
              min="18"
              max="95"
              required
              value={ageInput}
              onChange={(e) => setAgeInput(e.target.value)}
            />
          </label>
          <button className="btn btn--primary">Show my plan</button>
        </form>
      ) : (
        <>
          <div className="plan-toolbar">
            <div className="segmented-control" role="group" aria-label="Planning question">
              {(['earliest', 'target'] as const).map((mode) => (
                <button
                  key={mode}
                  className={current.mode === mode ? 'active' : ''}
                  aria-pressed={current.mode === mode}
                  onClick={() => set({ mode })}
                >
                  {mode === 'earliest' ? 'When can I retire?' : 'Test an age'}
                </button>
              ))}
            </div>
            <button
              className="btn btn--ghost btn--sm"
              onClick={() => set({ savings: null, spending: null })}
            >
              <RotateCcw size={14} />
              Use actual savings and spending
            </button>
          </div>
          <div className="plan-grid">
            <section className="plan-controls glass-card">
              <h2>What if…</h2>
              {current.mode === 'target' && (
                <Slider
                  age
                  label="Retire at age"
                  value={targetAge}
                  min={age}
                  max={95}
                  change={(targetAge) => set({ targetAge })}
                />
              )}
              <Slider
                label="Save per month ($)"
                value={savings}
                max={rangeMax(savings, history.monthlySavings)}
                change={(savings) => set({ savings })}
                hint={amountHint(history.monthlySavings, current.savings)}
              />
              <Slider
                label="Spend per month in retirement ($)"
                value={spending}
                max={rangeMax(spending, history.monthlySpending)}
                min={1}
                change={(spending) => set({ spending })}
                hint={amountHint(history.monthlySpending, current.spending)}
              />
              <details open={noBalance || undefined}>
                <summary>Portfolio accounts · {portfolio.selected.length}</summary>
                <p>
                  Choose the cash and investments available for retirement. Spending and saving use
                  all active household accounts.
                </p>
                <button
                  className="btn btn--ghost btn--sm"
                  onClick={() => set({ accountIds: null })}
                >
                  Include all
                </button>
                {history.accounts.map((a) => (
                  <label className="plan-account" key={a.id}>
                    <input
                      type="checkbox"
                      checked={portfolio.selected.includes(a)}
                      onChange={(event) => {
                        const ids = new Set(portfolio.selected.map((item) => item.id));
                        if (event.target.checked) ids.add(a.id);
                        else ids.delete(a.id);
                        set({ accountIds: [...ids] });
                      }}
                    />
                    <span>
                      {a.name}
                      <small>{[a.institution, a.asOf].filter(Boolean).join(' · ')}</small>
                    </span>
                    {a.balanceCents === null ? 'No balance' : money(a.balanceCents / 100)}
                  </label>
                ))}
              </details>
              <details>
                <summary>Advanced assumptions</summary>
                <NumberField label="Current age" min={18} max={95} value={age} change={setAge} />
                {(
                  [
                    ['confidence', 'Target success (%)', 50, 99, 1],
                    ['expectedReturn', 'Annual return (%)', -10, 20, 0.1],
                    ['volatility', 'Volatility (%)', 0, 40, 0.1],
                    ['inflation', 'Inflation (%)', 0, 12, 0.1],
                    ['raise', 'Annual savings increase (%)', -10, 20, 0.1],
                    ['benefit', 'Monthly Social Security ($)', 0, 10000000, 1],
                    ['benefitAge', 'Benefits start at age', 18, 95, 1],
                  ] as const
                ).map(([field, label, min, max, step]) => (
                  <NumberField
                    key={field}
                    label={label}
                    min={min}
                    max={max}
                    step={step}
                    value={current[field]}
                    change={(value) => set({ [field]: value })}
                  />
                ))}
                <p>
                  Returns and increases are before inflation. Benefits are in today’s dollars. Set
                  them to zero to leave them out.
                </p>
              </details>
            </section>
            <section className="plan-output glass-card">
              {noBalance ? (
                <p>
                  Select an account with an imported balance and a nonnegative portfolio.{' '}
                  <Link to="/import">Import statements</Link>
                </p>
              ) : savings === null || spending === null ? (
                <p>Enter monthly savings and retirement spending to see a projection.</p>
              ) : (
                <Projection
                  input={{
                    ...current,
                    age,
                    targetAge,
                    portfolio: portfolio.total,
                    savings,
                    spending,
                  }}
                />
              )}
            </section>
          </div>
          <details className="plan-explanation">
            <summary>How we calculated this</summary>
            <p>
              We average household cash retained plus net investment contributions and household
              spending over {history.months} recorded months from {history.startDate} to{' '}
              {history.endDate}. Months with no records are omitted. Transfers across missing
              accounts can distort savings. <Link to="/">Review Analytics</Link>
            </p>
            <p>
              The portfolio uses each selected account’s most recent balance. Missing balances,
              debts and nonfinancial assets are excluded.{' '}
              <Link to="/net-worth">Check balances</Link>
            </p>
            <p>
              We test every retirement age from {age} to 95 against the same 1,000 simulated return
              paths. The first age that covers spending through age 95 in at least{' '}
              {current.confidence}% of paths meets your goal. If none qualify the chart uses age{' '}
              {targetAge}.
            </p>
            <p>
              Contributions occur at year end until retirement. Each retirement year starts with a
              withdrawal for spending after benefits. Age 96 shows the balance after the final year.
              Returns are sampled independently from a normal distribution and adjusted for
              inflation. Taxes, fees and withdrawal restrictions are not modeled separately. Results
              illustrate assumptions and cannot guarantee an outcome.
            </p>
          </details>
          <section className="plan-scenarios glass-card">
            <h2>Saved scenarios</h2>
            <p>
              Save these monthly amounts, accounts and assumptions. Your age and imported balances
              stay current.
            </p>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (!name.trim() || savings === null || spending === null) return;
                update({
                  ...plan,
                  scenarios: [
                    ...plan.scenarios,
                    {
                      name: name.trim(),
                      id: crypto.randomUUID(),
                      settings: {
                        ...current,
                        accountIds: portfolio.selected.map((a) => a.id),
                        savings,
                        spending,
                        targetAge,
                      },
                    },
                  ],
                });
                setName('');
              }}
            >
              <input
                className="input input--sm"
                placeholder="Scenario name"
                aria-label="Scenario name"
                maxLength={80}
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
              <button
                className="btn btn--secondary btn--sm"
                disabled={
                  noBalance ||
                  savings === null ||
                  spending === null ||
                  !name.trim() ||
                  plan.scenarios.length >= 50
                }
              >
                <Bookmark size={14} />
                Save scenario
              </button>
            </form>
            {plan.scenarios.map((row) => (
              <div key={row.id}>
                <strong>{row.name}</strong>
                <span>
                  {row.settings.mode === 'target'
                    ? 'Age ' + row.settings.targetAge
                    : 'Earliest age'}{' '}
                  · Save {money(row.settings.savings!)}, spend {money(row.settings.spending!)}/month
                </span>
                <button className="btn btn--secondary btn--sm" onClick={() => set(row.settings)}>
                  Load
                </button>
                <button
                  className="btn btn--ghost btn--sm"
                  onClick={() => {
                    if (window.confirm('Delete this saved scenario?'))
                      update({ ...plan, scenarios: plan.scenarios.filter((s) => s.id !== row.id) });
                  }}
                >
                  Delete
                </button>
              </div>
            ))}
          </section>
        </>
      )}
    </>
  );
}

export function RetirementPage() {
  const { plan, error, pending, update, retry } = useRetirementPlan();
  const history = useQuery(trpc.reports.retirementHistory.queryOptions());
  return (
    <div className="page page-retirement">
      <header className="page__header report-page__header">
        <h1 className="page__title">Retirement</h1>
        {plan && !error && (
          <small role="status">{pending ? 'Saving…' : 'Plan saved locally'}</small>
        )}
      </header>
      {error && (
        <p role="alert">
          {error}{' '}
          <button
            className="btn btn--secondary"
            onClick={() => (plan ? retry() : window.location.reload())}
          >
            Retry
          </button>
        </p>
      )}
      {history.error ? (
        <p role="alert">
          Unable to read retirement history.{' '}
          <button onClick={() => void history.refetch()}>Retry</button>
        </p>
      ) : history.data && plan ? (
        <PlannerView history={history.data} plan={plan} update={update} />
      ) : (
        !error && <p role="status">Loading plan…</p>
      )}
    </div>
  );
}
