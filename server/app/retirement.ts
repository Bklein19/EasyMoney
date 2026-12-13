import { z } from 'zod';
import { endOfMonth, format, parseISO, subMonths } from 'date-fns';
import { getDb } from '../database';
import { getAnalyticsReport } from './analytics';
import { localCalendarDate } from './calendarDate';
import {
  assumptionsSchema,
  defaultAssumptions,
  lastAge,
  projectionSchema,
} from './retirementProjection';

const scenarioSchema = assumptionsSchema.extend({
  savings: projectionSchema.shape.savings.nullable(),
  spending: projectionSchema.shape.spending.nullable(),
  accountIds: z.array(z.number().int().positive()).nullable(),
});
export const plannerSchema = z.object({
  birthYear: z.number().int().min(1900).max(9999).nullable(),
  current: scenarioSchema,
  scenarios: z
    .array(
      z.object({
        id: z.string().uuid(),
        name: z.string().trim().min(1).max(80),
        settings: scenarioSchema,
      }),
    )
    .max(50),
});
export type Planner = z.infer<typeof plannerSchema>;
export type Scenario = Planner['current'];
export const savePlannerSchema = z.object({
  revision: z.number().int().nonnegative(),
  plan: plannerSchema,
});
const empty: Planner = {
  birthYear: null,
  current: { ...defaultAssumptions, savings: null, spending: null, accountIds: null },
  scenarios: [],
};
export function getPlanner() {
  const row = getDb().prepare('SELECT revision,payloadJson FROM retirementPlans WHERE id=1').get();
  return {
    plan: row ? plannerSchema.parse(JSON.parse(row.payloadJson)) : empty,
    revision: Number(row?.revision ?? 0),
  };
}
export function savePlanner(input: z.infer<typeof savePlannerSchema>) {
  const { revision, plan } = savePlannerSchema.parse(input);
  const year = Number(localCalendarDate().slice(0, 4));
  if (plan.birthYear !== null && (year - plan.birthYear < 18 || year - plan.birthYear > lastAge))
    throw Error('Check your current age.');
  const db = getDb();
  const json = JSON.stringify(plan);
  const result =
    revision === 0
      ? db
          .prepare('INSERT OR IGNORE INTO retirementPlans (id,payloadJson,revision) VALUES (1,?,1)')
          .run(json)
      : db
          .prepare(
            'UPDATE retirementPlans SET payloadJson=?,revision=revision+1 WHERE id=1 AND revision=?',
          )
          .run(json, revision);
  if (!result.changes)
    throw Error('This plan changed in another window. Reload the saved plan before continuing.');
  return { revision: revision + 1 };
}

// Use complete calendar months. A missing month cannot silently turn into a
// month of zero spending. Keep household activity separate from portfolio scope.
export async function retirementHistory(today = localCalendarDate()) {
  const current = parseISO(today);
  const startDate = format(subMonths(current, 12), 'yyyy-MM-01');
  const endDate = format(endOfMonth(subMonths(current, 1)), 'yyyy-MM-dd');
  const accounts = getDb()
    .prepare(
      `SELECT a.id,a.name,a.institution,a.type,b.balanceCents,COALESCE(substr(b.capturedAt,1,10),b.month) AS asOf
    FROM accounts a LEFT JOIN ledgerBalances b ON b.id=(
      SELECT id FROM ledgerBalances WHERE accountId=a.id AND COALESCE(substr(capturedAt,1,10),month||'-01')<=?
      ORDER BY month DESC,capturedAt DESC,id DESC LIMIT 1)
    WHERE COALESCE(a.status,'active') != 'archived' AND a.type IN ('cash','checking','savings','investment','brokerage','retirement')
    ORDER BY a.institution,a.name,a.id`,
    )
    .all(today) as Array<{
    id: number;
    name: string;
    institution: string | null;
    type: string;
    balanceCents: number | null;
    asOf: string | null;
  }>;
  const report = await getAnalyticsReport({ startDate, endDate, groupMode: 'Monthly' }, false);
  const months = report.cashFlow.length;
  const retained = report.summary.savings.retained;
  const spending = report.summary.expenses;
  return {
    today,
    year: current.getFullYear(),
    startDate,
    endDate,
    accounts,
    months,
    retained,
    spending,
    monthlySavings: months && retained >= 0 ? Math.round(retained / months) : null,
    monthlySpending: months && spending > 0 ? Math.max(1, Math.round(spending / months)) : null,
  };
}

export type RetirementHistory = Awaited<ReturnType<typeof retirementHistory>>;
