import { expect, test } from 'bun:test';
import { chromium, type Page } from 'playwright';

import type { SyncAccountCoverage, SyncConnectorRunContext } from '../connector.ts';
import {
  readRobinhoodCreditSession,
  robinhoodCreditCoverageWindow,
  waitUntilRobinhoodCreditAuthenticated,
} from './robinhoodCredit.ts';
import { createRobinhoodCreditConnector } from './robinhoodCreditConnector.ts';

function account(type: string, institution = 'Robinhood'): SyncAccountCoverage {
  return {
    id: 1,
    name: type,
    type,
    institution,
    latestFactDate: '2026-10-30',
    earliestFactDate: '2026-09-01',
    latestBalanceDate: null,
    earliestBalanceDate: null,
    balanceDates: [],
    sourceAccountName: null,
    sourceAccountNames: [],
    accountAliases: [],
    accountHolder: null,
    artifactFileNames: [],
  };
}

const context: SyncConnectorRunContext = {
  accounts: [],
  today: '2026-11-03',
  goal: { kind: 'current', overlapDays: 7 },
  outputDir: '/tmp/synthetic',
  report: () => {},
};

test('Robinhood card bootstrap target works before any local account exists', async () => {
  let input: SyncConnectorRunContext | undefined;
  const connector = createRobinhoodCreditConnector(async (value) => {
    input = value;
    return [];
  });
  expect(connector.listTargets(context)).toEqual([{ label: 'Robinhood Credit Card' }]);
  await connector.run({
    ...context,
    accounts: [account('credit'), account('checking'), account('credit', 'Other')],
  });
  expect(input?.accounts).toEqual([account('credit')]);
});

test('first card connection requests all available history and later runs overlap coverage', () => {
  expect(robinhoodCreditCoverageWindow(context)).toEqual({ from: '2000-01-01', to: '2026-11-03' });
  expect(robinhoodCreditCoverageWindow({ ...context, accounts: [account('credit')] })).toEqual({
    from: '2026-10-23',
    to: '2026-11-03',
  });
  expect(
    robinhoodCreditCoverageWindow({
      ...context,
      goal: {
        kind: 'range',
        startDate: '2026-10-01',
        endDate: '2026-10-31',
      },
    }),
  ).toEqual({ from: '2026-10-01', to: '2026-10-31' });
});

test('Robinhood session reads retry a replaced document, with a bounded failure if redirects persist', async () => {
  let reads = 0;
  let navigationWaits = 0;
  const evaluate = () => {
    throw new Error('Execution context was destroyed, most likely because of a navigation');
  };
  const read = (persistentlyNavigating: boolean) =>
    readRobinhoodCreditSession({
      url: () => 'https://robinhood.com/banking',
      isClosed: () => false,
      waitForLoadState: async () => {
        navigationWaits += 1;
      },
      evaluate: (async () => {
        reads += 1;
        if (persistentlyNavigating || reads === 1) evaluate();
        return { token: 'synthetic-session', timeZone: 'America/Los_Angeles' };
      }) as Page['evaluate'],
    });

  expect(await read(false)).toEqual({
    token: 'synthetic-session',
    timeZone: 'America/Los_Angeles',
  });
  expect([reads, navigationWaits]).toEqual([2, 1]);
  await expect(read(true)).rejects.toThrow('Robinhood credit page kept navigating after sign in');
  expect([reads, navigationWaits]).toEqual([7, 5]);
});

test('Robinhood waits for a session after redirect and checks the executing document origin', async () => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const page = await browser.newPage({ timezoneId: 'America/Los_Angeles' });
    await page.route('**/*', async (route) => {
      const path = new URL(route.request().url()).pathname;
      const script =
        path === '/login/'
          ? `setTimeout(() => location.assign('/banking'), 100)`
          : `setTimeout(() => localStorage.setItem('web:auth_state', '{"session":{"access_token":"synthetic-session"}}'), 100)`;
      await route.fulfill({ contentType: 'text/html', body: `<script>${script}</script>` });
    });
    await page.goto('https://robinhood.com/login/');
    expect(await readRobinhoodCreditSession(page)).toBeUndefined();
    await waitUntilRobinhoodCreditAuthenticated(page, 4_000);
    expect(await readRobinhoodCreditSession(page)).toEqual({
      token: 'synthetic-session',
      timeZone: 'America/Los_Angeles',
    });

    await page.goto('https://example.test/banking');
    await page.waitForFunction(() => localStorage.getItem('web:auth_state'));
    expect(
      await readRobinhoodCreditSession({
        // Simulate a stale URL observed immediately before a cross-origin navigation.
        url: () => 'https://robinhood.com/banking',
        evaluate: page.evaluate.bind(page),
        waitForLoadState: page.waitForLoadState.bind(page),
        isClosed: page.isClosed.bind(page),
      }),
    ).toBeUndefined();
  } finally {
    await browser.close();
  }
}, 15_000);
