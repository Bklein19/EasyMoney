function dateOnly(value: unknown): string | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
    ? value
    : null;
}

/** Read Vanguard's existing cash-dividend fields from retained transaction facts. */
export function readVanguardCashDividend(
  parserName: string | null,
  description: string,
  date: string,
  raw: Record<string, unknown>,
): { symbol: string | null; settlementDate: string | null; fundName: string | null } | null {
  if (
    parserName === 'vanguard-activity-csv' &&
    /^Dividend(?:\s*:\s*Dividend Received)?$/i.test(description)
  ) {
    const symbol = typeof raw.symbol === 'string' ? raw.symbol.trim().toUpperCase() : '';
    const settlement = typeof raw.settlementDate === 'string' ? raw.settlementDate.trim() : '';
    const numeric = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(settlement);
    const settlementDate = dateOnly(
      numeric
        ? `${numeric[3]}-${numeric[1]!.padStart(2, '0')}-${numeric[2]!.padStart(2, '0')}`
        : settlement,
    );
    return {
      symbol: /^[A-Z0-9][A-Z0-9.-]{0,7}$/.test(symbol) ? symbol : null,
      settlementDate,
      fundName: typeof raw.investmentName === 'string' ? raw.investmentName : null,
    };
  }
  if (parserName !== 'vanguard-statement-pdf') return null;
  const fields = /^([A-Z0-9][A-Z0-9.-]{0,7}|-)\s+(.+?)\s+Dividend\s+(?:-\s+){3}-(?:\s+(.+))?$/.exec(
    description,
  );
  if (!fields) return null;

  const settlementDate = dateOnly(date);
  return {
    symbol: fields[1] === '-' ? null : fields[1]!,
    fundName: [fields[2], fields[3]].filter(Boolean).join(' '),
    settlementDate:
      settlementDate?.slice(5).replace('-', '/') === raw.settlement ? settlementDate : null,
  };
}
