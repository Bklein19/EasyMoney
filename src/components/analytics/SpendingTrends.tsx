import { CHART_SERIES_COLORS } from '../../styles/chartColors';
import {
  LineChart,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Legend,
  Tooltip,
  ResponsiveContainer,
} from 'recharts';
import PeriodClickOverlay, { type AnalyticsPeriodRow } from './PeriodClickOverlay';

const COLORS = CHART_SERIES_COLORS;
const TOTAL_SPEND_KEY = 'Total Spend';
const TOTAL_SPEND_COLOR = 'var(--chart-total)';

interface SpendingTrendRow {
  key: string;
  label: string;
  expenses: number;
  categoryAmounts?: Record<string, number>;
}

interface SpendingTrendChartRow extends SpendingTrendRow, AnalyticsPeriodRow {
  displayLabel: string;
  [TOTAL_SPEND_KEY]: number;
}

interface SpendingTrendsProps {
  rows?: SpendingTrendRow[];
  showTotalSpend?: boolean;
  comparedCategory?: string;
  onSelectPeriod?: (period: AnalyticsPeriodRow) => void;
}

export function spendingTrendCategories(rows: SpendingTrendRow[], comparedCategory?: string) {
  return comparedCategory &&
    rows.some((row) => Object.hasOwn(row.categoryAmounts ?? {}, comparedCategory))
    ? [comparedCategory]
    : [];
}

interface TooltipPayloadEntry {
  color?: string;
  dataKey?: string;
  name?: string;
  value: number;
  payload: SpendingTrendChartRow;
}

interface TooltipProps {
  active?: boolean;
  payload?: TooltipPayloadEntry[];
  showTotalSpend?: boolean;
}

export function getActivePeriodPayload(state: unknown, data: AnalyticsPeriodRow[]) {
  if (!state || typeof state !== 'object') return null;
  const { activeTooltipIndex, activeIndex, activePayload } = state as {
    activeTooltipIndex?: number | string;
    activeIndex?: number | string;
    activePayload?: Array<{ payload?: AnalyticsPeriodRow }>;
  };
  const rawIndex = activeTooltipIndex ?? activeIndex;
  const index = typeof rawIndex === 'number' ? rawIndex : Number(rawIndex);

  if (Number.isInteger(index) && index >= 0 && index < data.length) {
    return data[index] ?? null;
  }

  return activePayload?.[0]?.payload ?? null;
}

const formatCurrency = (val: number) =>
  new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    maximumFractionDigits: 0,
  }).format(val);

const CustomTooltip = ({ active, payload, showTotalSpend }: TooltipProps) => {
  if (active && payload && payload.length) {
    const totalPayload = payload.find((p) => p.dataKey === TOTAL_SPEND_KEY);
    const activePayloads = payload
      .filter((p) => p.value > 0 && p.dataKey !== TOTAL_SPEND_KEY)
      .sort((a, b) => b.value - a.value);

    return (
      <div className="custom-tooltip">
        <div className="label">{payload[0].payload.displayLabel}</div>
        {showTotalSpend && totalPayload && (
          <div className="value-row" style={{ color: totalPayload.color }}>
            <span>Total Spend:</span>
            <span className="amount amount--negative">{formatCurrency(totalPayload.value)}</span>
          </div>
        )}
        {activePayloads.map((entry, index) => (
          <div key={index} className="value-row" style={{ color: entry.color }}>
            <span>{entry.name}:</span>
            <span className="amount amount--negative">{formatCurrency(entry.value)}</span>
          </div>
        ))}
      </div>
    );
  }
  return null;
};

export default function SpendingTrends({
  rows = [],
  showTotalSpend = true,
  comparedCategory,
  onSelectPeriod,
}: SpendingTrendsProps) {
  const activeCategories = spendingTrendCategories(rows, comparedCategory);
  const data = rows.map((row) => {
    const item: SpendingTrendChartRow = {
      ...row,
      timeKey: row.key,
      displayLabel: row.label,
      [TOTAL_SPEND_KEY]: row.expenses,
    };
    activeCategories.forEach((category) => {
      item[category] = row.categoryAmounts?.[category] ?? 0;
    });
    return item;
  });

  if (data.length === 0) {
    return (
      <div className="empty-state">
        <div className="empty-state__icon">📈</div>
        <p className="empty-state__description">No expense data to display for this period.</p>
      </div>
    );
  }

  return (
    <div className="chart-container">
      <ResponsiveContainer width="100%" height="100%">
        <LineChart
          data={data}
          margin={{ top: 10, right: 18, left: 0, bottom: 0 }}
          style={{ cursor: 'pointer' }}
          onClick={(state: unknown) => {
            const period = getActivePeriodPayload(state, data);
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
          <Tooltip content={<CustomTooltip showTotalSpend={showTotalSpend} />} />
          <Legend
            verticalAlign="top"
            align="left"
            iconType="plainline"
            wrapperStyle={{
              color: 'var(--text-secondary)',
              fontSize: '12px',
              paddingBottom: '8px',
            }}
          />
          {showTotalSpend && (
            <Line
              key={TOTAL_SPEND_KEY}
              type="monotone"
              dataKey={TOTAL_SPEND_KEY}
              name="Total Spend"
              stroke={TOTAL_SPEND_COLOR}
              strokeWidth={3}
              dot={data.length === 1}
              isAnimationActive={false}
              activeDot={{ r: 5, strokeWidth: 0 }}
            />
          )}
          {activeCategories.map((cat, index) => (
            <Line
              key={cat}
              type="monotone"
              dataKey={cat}
              stroke={COLORS[index % COLORS.length]}
              strokeWidth={1.8}
              dot={data.length === 1}
              isAnimationActive={false}
              activeDot={{ r: 4, strokeWidth: 0 }}
            />
          ))}
          <PeriodClickOverlay data={data} onSelectPeriod={onSelectPeriod} />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}
