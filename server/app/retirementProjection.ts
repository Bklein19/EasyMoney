import { z } from 'zod';

export const lastAge = 95;
export const trials = 1000;
const monthly = z.number().finite().min(0).max(10_000_000);
export const assumptionsSchema = z.object({
  mode: z.enum(['earliest', 'target']),
  targetAge: z.number().int().min(18).max(lastAge),
  confidence: z.number().int().min(50).max(99),
  expectedReturn: z.number().min(-10).max(20),
  volatility: z.number().min(0).max(40),
  inflation: z.number().min(0).max(12),
  raise: z.number().min(-10).max(20),
  benefit: monthly,
  benefitAge: z.number().int().min(18).max(lastAge),
});
export const projectionSchema = assumptionsSchema.extend({
  age: z.number().int().min(18).max(lastAge),
  portfolio: z.number().finite().min(0).max(1e12),
  savings: monthly,
  spending: monthly.positive(),
});
export type ProjectionInput = z.infer<typeof projectionSchema>;
export const defaultAssumptions: z.infer<typeof assumptionsSchema> = {
  mode: 'earliest',
  targetAge: 65,
  confidence: 90,
  expectedReturn: 6,
  volatility: 12,
  inflation: 2.5,
  raise: 2.5,
  benefit: 0,
  benefitAge: 67,
};

// Common random numbers keep slider comparisons reproducible. Draw once, then
// reuse each path across every candidate retirement age and spending level.
function samples() {
  let state = 0x9e3779b9;
  function uniform() {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return ((state >>> 0) + 0.5) / 4294967296;
  }
  return Float64Array.from(
    { length: trials * (lastAge - 17) },
    () => Math.sqrt(-2 * Math.log(uniform())) * Math.cos(2 * Math.PI * uniform()),
  );
}
const draws = samples();

export function projectRetirement(input: ProjectionInput) {
  const p = projectionSchema.parse(input);
  const years = lastAge - p.age + 1;
  const needed = Math.ceil((trials * p.confidence) / 100);
  const growth = (1 + p.raise / 100) / (1 + p.inflation / 100);
  const returns = new Float64Array(years * trials);
  const required = new Float64Array(years * trials);
  const successes = new Int32Array(years);
  const offsets = new Int32Array(years);
  for (let i = 0; i < years; i++) offsets[i] = i * trials;
  for (let trial = 0; trial < trials; trial++) {
    // At each birthday, cover that year's spending before earning returns.
    // Discount the remaining real withdrawals back to the same birthday.
    let cost = 0;
    for (let year = years - 1; year >= 0; year--) {
      const index = offsets[year] + trial;
      const factor =
        Math.max(0.001, 1 + (p.expectedReturn + p.volatility * draws[index]) / 100) /
        (1 + p.inflation / 100);
      returns[index] = factor;
      const benefit = p.age + year >= p.benefitAge ? p.benefit : 0;
      cost = 12 * Math.max(0, p.spending - benefit) + cost / factor;
      required[index] = cost;
    }
    let balance = p.portfolio;
    let deposit = 12 * p.savings;
    for (let year = 0; year < years; year++) {
      const index = offsets[year] + trial;
      if (balance + 1e-6 >= required[index]) successes[year]++;
      balance = balance * returns[index] + deposit;
      deposit *= growth;
    }
  }
  const earliest = successes.findIndex((value) => value >= needed);
  const target = Math.max(0, p.targetAge - p.age);
  const chosen = p.mode === 'earliest' && earliest >= 0 ? earliest : target;
  // In earliest mode show how to move the date forward. For a fixed date,
  // solve directly for the change needed to reach the chosen confidence.
  const compare = p.mode === 'earliest' && earliest > 0 ? Math.max(0, earliest - 2) : chosen;
  const requiredSavings: number[] = [];
  const affordableSpending: number[] = [];
  const balances = Array.from({ length: years + 1 }, () => [] as number[]);
  for (let trial = 0; trial < trials; trial++) {
    let balance = p.portfolio;
    let base = p.portfolio;
    let savingFactor = 0;
    let depositFactor = 12;
    let before = 0,
      after = 0,
      discount = 1;
    for (let year = 0; year < years; year++) {
      const index = offsets[year] + trial;
      const factor = returns[index];
      if (year === compare && savingFactor > 0) {
        requiredSavings.push(Math.max(0, (required[index] - base) / savingFactor));
      }
      // Value of a $1/month spending stream before and after benefits start.
      if (year >= compare) {
        if (p.age + year < p.benefitAge) before += 12 * discount;
        else after += 12 * discount;
        discount /= factor;
      } else {
        base *= factor;
        savingFactor = savingFactor * factor + depositFactor;
      }
      balances[year].push(balance);
      if (year < chosen) balance = balance * factor + p.savings * depositFactor;
      else {
        const benefit = p.age + year >= p.benefitAge ? p.benefit : 0;
        balance = Math.max(0, balance - 12 * Math.max(0, p.spending - benefit)) * factor;
      }
      depositFactor *= growth;
    }
    const available = base + p.savings * savingFactor;
    affordableSpending.push(
      available < before * p.benefit
        ? available / before
        : (available + after * p.benefit) / (before + after),
    );
    balances[years].push(balance);
  }
  const ascending = (a: number, b: number) => a - b;
  const points = balances.map((values, index) => {
    values.sort(ascending);
    const at = (q: number) => values[Math.round(q * (trials - 1))];
    return { age: p.age + index, low: at(0.05), median: at(0.5), high: at(0.95) };
  });
  const requiredMonthly = requiredSavings.sort(ascending)[needed - 1];
  return {
    earliestAge: earliest < 0 ? null : p.age + earliest,
    retirementAge: p.age + chosen,
    successCount: successes[chosen],
    trials,
    meetsGoal: successes[chosen] >= needed,
    comparisonAge: p.age + compare,
    requiredMonthly: requiredMonthly === undefined ? null : Math.ceil(requiredMonthly - 1e-7),
    affordableMonthly: Math.floor(affordableSpending.sort(ascending)[trials - needed] + 1e-7),
    medianAtRetirement: points[chosen].median,
    points,
  };
}
