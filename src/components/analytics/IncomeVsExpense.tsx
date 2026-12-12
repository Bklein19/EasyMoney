import {
  BarChart,
  Legend,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
} from 'recharts';
import PeriodClickOverlay, { type AnalyticsPeriodRow } from './PeriodClickOverlay';

interface CashflowRow {
  key: string;
  label: string;
  income: number;
  expenses: number;
}

interface IncomeVsExpenseRow extends CashflowRow, AnalyticsPeriodRow {
  displayLabel: string;
  Income: number;
  Expense: number;
}

interface IncomeVsExpenseProps {
  rows?: CashflowRow[];
  showLegend?: boolean;
  onSelectPeriod?: (period: AnalyticsPeriodRow) => void;
}

interface ChartPayloadEntry {
  color?: string;
  name?: string;
  value: number;
  payload: IncomeVsExpenseRow;
}

interface TooltipProps {
  active?: boolean;
  payload?: ChartPayloadEntry[];
}

function getActivePeriodPayload(state: unknown) {
  if (!state || typeof state !== 'object') return null;
  const activePayload = (state as { activePayload?: Array<{ payload?: AnalyticsPeriodRow }> })
    .activePayload;
  return activePayload?.[0]?.payload ?? null;
}

const formatCurrency = (val: number) =>
  new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    maximumFractionDigits: 0,
  }).format(val);

const CustomTooltip = ({ active, payload }: TooltipProps) => {
  if (active && payload && payload.length) {
    return (
      <div className="custom-tooltip">
        <div className="label">{payload[0].payload.displayLabel}</div>
        {payload.map((entry, index) => (
          <div key={index} className="value-row">
            <span style={{ color: entry.color }}>{entry.name}:</span>
            <span
              className={`amount ${entry.name === 'Income' ? 'amount--positive' : 'amount--negative'}`}
            >
              {formatCurrency(entry.value)}
            </span>
          </div>
        ))}
      </div>
    );
  }
  return null;
};

export default function IncomeVsExpense({
  rows = [],
  onSelectPeriod,
  showLegend,
}: IncomeVsExpenseProps) {
  const data = rows.map((row) => ({
    ...row,
    timeKey: row.key,
    displayLabel: row.label,
    Income: row.income,
    Expense: row.expenses,
  }));

  if (data.length === 0) {
    return (
      <div className="empty-state">
        <div className="empty-state__icon">⚖️</div>
        <p className="empty-state__description">No data to display for this period.</p>
      </div>
    );
  }

  return (
    <div className="chart-container">
      <ResponsiveContainer width="100%" height="100%">
        <BarChart
          data={data}
          barGap={3}
          barCategoryGap="20%"
          margin={{ top: 10, right: 10, left: 0, bottom: 0 }}
          style={{ cursor: 'pointer' }}
          onClick={(state: unknown) => {
            const period = getActivePeriodPayload(state);
            if (period && onSelectPeriod) {
              onSelectPeriod(period);
            }
          }}
        >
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
            tickFormatter={formatCurrency}
            stroke="var(--chart-axis)"
            fontSize={12}
            tickLine={false}
            axisLine={false}
            width="auto"
          />
          {showLegend && <Legend verticalAlign="top" iconType="circle" />}
          <Tooltip content={<CustomTooltip />} cursor={{ fill: 'var(--chart-cursor)' }} />

          <Bar
            dataKey="Income"
            fill="var(--data-income)"
            radius={[4, 4, 0, 0]}
            maxBarSize={68}
            isAnimationActive={false}
            cursor="pointer"
            onClick={(entry: { payload?: AnalyticsPeriodRow }) =>
              entry.payload && onSelectPeriod?.(entry.payload)
            }
          />
          <Bar
            dataKey="Expense"
            name="Spending"
            fill="var(--data-expense)"
            radius={[4, 4, 0, 0]}
            maxBarSize={68}
            isAnimationActive={false}
            cursor="pointer"
            onClick={(entry: { payload?: AnalyticsPeriodRow }) =>
              entry.payload && onSelectPeriod?.(entry.payload)
            }
          />
          <PeriodClickOverlay data={data} onSelectPeriod={onSelectPeriod} />
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}
