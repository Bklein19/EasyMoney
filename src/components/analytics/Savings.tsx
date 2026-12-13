import {
  Bar,
  BarChart,
  CartesianGrid,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import type { AnalyticsSavings } from '../../../server/app/analyticsSavings';
import { formatCurrency } from '../../utils/formatters';
import PeriodClickOverlay, { type AnalyticsPeriodRow } from './PeriodClickOverlay';

const percent = new Intl.NumberFormat('en-US', {
  style: 'percent',
  maximumFractionDigits: 1,
  minimumFractionDigits: 1,
});
const axisPercent = new Intl.NumberFormat('en-US', { style: 'percent', maximumFractionDigits: 1 });
export const formatRate = (rate: number | null) => (rate === null ? '—' : percent.format(rate));

export function SavingsBreakdown({
  savings,
  categoryFiltered,
}: {
  savings: AnalyticsSavings;
  categoryFiltered: boolean;
}) {
  return (
    <div className="savings-breakdown" id="savings-breakdown">
      <dl>
        <div>
          <dt>Cash retained</dt>
          <dd>{formatCurrency(savings.cash)}</dd>
        </div>
        <div>
          <dt>Net investment contributions</dt>
          <dd>{formatCurrency(savings.contributions, true)}</dd>
        </div>
        <div>
          <dt>Total saved</dt>
          <dd>{formatCurrency(savings.retained)}</dd>
        </div>
      </dl>
      <div>
        <p>
          {savings.rate === null
            ? 'A savings rate needs positive income.'
            : 'Savings rate is total saved divided by income.'}{' '}
          Cash retained sums deposits and withdrawals in checking, savings and cash accounts. Net
          contributions exclude market gains and subtract investment withdrawals.
        </p>
        {savings.difference !== 0 ? (
          <details>
            <summary>
              Why savings differ from net cash flow by {formatCurrency(savings.difference, true)}
            </summary>
            <dl>
              <div>
                <dt>Transfers, payments and other cash activity</dt>
                <dd>{formatCurrency(savings.otherCash, true)}</dd>
              </div>
              <div>
                <dt>Spending minus income in non-cash accounts</dt>
                <dd>{formatCurrency(savings.nonCashAdjustment, true)}</dd>
              </div>
              <div>
                <dt>Net investment contributions</dt>
                <dd>{formatCurrency(savings.contributions, true)}</dd>
              </div>
              <div>
                <dt>Difference</dt>
                <dd>{formatCurrency(savings.difference, true)}</dd>
              </div>
            </dl>
            <p>
              Card purchases count as spending when charged. Cash changes when you pay the bill.
              Transfers can also cross dates or accounts outside this selection.
            </p>
          </details>
        ) : (
          <p>Total saved matches net cash flow.</p>
        )}
        {savings.statementAdjustment !== 0 && (
          <p>
            Contributions include {formatCurrency(savings.statementAdjustment, true)} in statement
            adjustments on closing dates.
          </p>
        )}
        {categoryFiltered && (
          <p>
            Only matching transactions count. Category filters omit statement adjustments and can
            hide one side of a transfer.
          </p>
        )}
      </div>
    </div>
  );
}

interface SavingsRow {
  key: string;
  label: string;
  income: number;
  savings: AnalyticsSavings;
}

function SavingsTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: Array<{ payload: SavingsRow }>;
}) {
  const row = payload?.[0]?.payload;
  if (!active || !row) return null;
  const { savings } = row;
  return (
    <div className="custom-tooltip">
      <div className="label">{row.label}</div>
      <div className="value-row">
        Savings rate <strong>{formatRate(savings.rate)}</strong>
      </div>
      <div className="value-row">
        Income <span>{formatCurrency(row.income)}</span>
      </div>
      <div className="value-row">
        Cash retained <span>{formatCurrency(savings.cash)}</span>
      </div>
      <div className="value-row">
        Net contributions <span>{formatCurrency(savings.contributions)}</span>
      </div>
      <div className="value-row">
        Total saved <strong>{formatCurrency(savings.retained)}</strong>
      </div>
    </div>
  );
}

export function SavingsChart({
  rows,
  onSelectPeriod,
}: {
  rows: SavingsRow[];
  onSelectPeriod: (period: AnalyticsPeriodRow) => void;
}) {
  if (rows.every((row) => row.savings.rate === null))
    return (
      <div className="report-placeholder">
        No income in this selection. Choose a wider date range or include income to see the savings
        rate.
      </div>
    );
  const data = rows.map((row) => ({
    ...row,
    timeKey: row.key,
    displayLabel: row.label,
    rate: row.savings.rate,
  }));
  return (
    <div className="chart-container">
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={data} margin={{ top: 10, right: 10, left: 0, bottom: 0 }}>
          <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="var(--chart-grid)" />
          <XAxis
            dataKey="displayLabel"
            stroke="var(--chart-axis)"
            fontSize={12}
            tickLine={false}
            axisLine={false}
            dy={10}
          />
          <YAxis
            tickFormatter={(value) => axisPercent.format(value)}
            stroke="var(--chart-axis)"
            fontSize={12}
            tickLine={false}
            axisLine={false}
            width="auto"
          />
          <ReferenceLine pointerEvents="none" y={0} stroke="var(--chart-axis)" />
          <Tooltip
            content={<SavingsTooltip />}
            filterNull={false}
            cursor={{ fill: 'var(--chart-cursor)' }}
          />
          <Bar
            dataKey="rate"
            pointerEvents="none"
            name="Savings rate"
            fill="var(--series-retained)"
            radius={[4, 4, 0, 0]}
            maxBarSize={68}
            isAnimationActive={false}
          />
          <PeriodClickOverlay data={data} onSelectPeriod={onSelectPeriod} />
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}
