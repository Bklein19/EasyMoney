import type { RetirementHistory } from './retirement';
export function portfolioFor(accounts: RetirementHistory['accounts'], ids: number[] | null) {
  const selected = accounts.filter((a) => ids === null || ids.includes(a.id));
  const priced = selected.filter((a) => a.balanceCents !== null);
  return {
    selected,
    priced: priced.length,
    total: priced.reduce((sum, a) => sum + a.balanceCents!, 0) / 100,
  };
}
