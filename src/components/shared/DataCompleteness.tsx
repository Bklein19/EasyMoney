import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { CalendarCheck, CalendarSearch } from 'lucide-react';
import { trpc } from '../../api/trpc';
import './DataCompleteness.css';

export default function DataCompleteness({
  accountIds,
  startDate,
  endDate,
  label = 'Data coverage',
  mode = 'activity',
}: {
  accountIds?: number[];
  startDate?: string | null;
  endDate?: string | null;
  label?: string;
  mode?: 'activity' | 'balances' | 'both';
}) {
  const query = useQuery(
    trpc.dataFreshness.completeness.queryOptions({
      accountIds,
      startDate: startDate || null,
      endDate: endDate || null,
    }),
  );
  if (query.error)
    return (
      <p role="alert">
        Coverage unavailable.{' '}
        <button className="btn btn--ghost btn--sm" onClick={() => void query.refetch()}>
          Retry
        </button>
      </p>
    );
  if (!query.data)
    return (
      <p className="data-completeness" role="status">
        Checking coverage…
      </p>
    );
  if (!query.data.accounts.length) return null;
  const activity = mode !== 'balances';
  const balances = mode !== 'activity';
  const rows = query.data.accounts
    .map((account) => ({
      ...account,
      review:
        (activity && account.gaps.length > 0) ||
        (balances && !account.closed && account.balanceStatus !== 'current'),
    }))
    .sort((a, b) => Number(b.review) - Number(a.review));
  const affected = rows.filter((row) => row.review).length;
  const future = rows.every((row) => row.transactionCoverage === 'future');
  const Icon = affected ? CalendarSearch : CalendarCheck;
  return (
    <details className="data-completeness">
      <summary>
        <Icon size={15} aria-hidden="true" />
        <strong>{label}</strong>
        <span>
          {future
            ? 'Future dates'
            : affected
              ? `${affected} of ${rows.length} accounts to check`
              : 'No gaps flagged'}
        </span>
        <span>
          {startDate ? startDate + ' – ' : 'Through '}
          {future ? endDate : query.data.asOf}
        </span>
      </summary>
      <div className="coverage-list">
        {activity && (
          <p>
            Only explicit date ranges from single-account files verify activity. Unverified dates
            may include quiet periods.
            {!startDate &&
              ' Each account starts at its earliest recorded activity or stated coverage.'}
          </p>
        )}
        {balances && (
          <p>
            Balance dates are checked separately. Balances over 30 days old are due for an update.
          </p>
        )}
        {rows.map((row) => (
          <div className="coverage-row" key={row.accountId}>
            <div>
              <strong>{[row.institution, row.accountName].filter(Boolean).join(' · ')}</strong>
              {row.archived
                ? ' · Archived'
                : row.closed
                  ? ' · Closed'
                  : row.onDemand
                    ? ' · On demand'
                    : ''}
              {activity && (
                <p>Latest activity {row.latestTransactionDate?.slice(0, 10) || 'unavailable'}</p>
              )}
              {balances && (
                <p>
                  Balance {row.latestBalanceDate?.slice(0, 10) || 'unavailable'}
                  {!row.closed && row.latestBalanceDate && ' · ' + row.balanceStatus}
                </p>
              )}
            </div>
            {activity &&
              (row.gaps.length ? (
                <details>
                  <summary>
                    {row.gaps.length} unverified {row.gaps.length === 1 ? 'range' : 'ranges'}
                  </summary>
                  {row.gaps.map((gap) => (
                    <div key={gap.start}>
                      {gap.start} – {gap.end}
                    </div>
                  ))}
                </details>
              ) : (
                <span>
                  {future
                    ? 'Period ahead'
                    : row.transactionCoverage === 'closed'
                      ? 'After closure'
                      : 'Activity covered'}
                </span>
              ))}
            {row.review &&
              !future &&
              (row.archived ? (
                <Link to="/accounts">Manage account</Link>
              ) : (
                <Link
                  to={`/import?accountId=${row.accountId}`}
                  aria-label={`Update ${row.accountName}`}
                >
                  Update account
                </Link>
              ))}
          </div>
        ))}
      </div>
    </details>
  );
}
