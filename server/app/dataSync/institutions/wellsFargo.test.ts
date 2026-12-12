import { afterEach, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';

import { wellsFargoActivityParser } from '../../importParsers/wellsFargoActivity.ts';
import { parseWellsFargoStatementText } from '../../importParsers/moneyParsers/wells-fargo-statement-pdf.ts';
import {
  buildWellsFargoBrowserProgram,
  captureWellsFargoStatementRequest,
  clickWellsFargoAccountControl,
  createWellsFargoProgress,
  discoverWellsFargoAccounts,
  ensureWellsFargoAccountSummary,
  isWellsFargoAuthenticatedPage,
  isWellsFargoActivityDownloadRequest,
  isWellsFargoStatementDownloadRequest,
  locateWellsFargoStatementControls,
  mapWellsFargoAccounts,
  openWellsFargoAccount,
  openWellsFargoStatementAccounts,
  parseWellsFargoAccountCandidates,
  restoreWellsFargoStatementPage,
  safeWellsFargoDiagnostic,
  setWellsFargoActivityDates,
  selectWellsFargoStatements,
  validateWellsFargoArtifact,
  waitUntilWellsFargoAuthenticated,
  wellsFargoAccountsFromSummary,
  wellsFargoAccountLast4FromLabel,
  wellsFargoActivityBodyFromApiResponse,
  wellsFargoActivityRequestFromForm,
  wellsFargoArtifactResponse,
  wellsFargoArtifactPlanFromFilename,
  wellsFargoDateFromText,
  wellsFargoBrowserWindowProgress,
  wellsFargoCapturedStatementResponse,
  wellsFargoStatementBodyFromApiResponse,
  wellsFargoStatementDateTextVariants,
  wellsFargoStatementDocumentUrl,
  type WellsFargoProgressEvent,
} from './wellsFargo.ts';

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

test('clicks the discovered statement action even when the date is not an anchor', async () => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="statement-row"><span>September 3, 2026</span><button>View</button></div>
      <div class="statement-row"><span>Sep. 13, 2026</span><button data-fixture="download"
        onclick="this.dataset.clicked = 'yes'">Download PDF</button></div>
      <div class="statement-row" hidden><span>Sep. 13, 2026</span><button>Download PDF</button></div>
      <div class="statement-list"><span>Sep. 13, 2026 – Sep. 30, 2026</span><button>View</button></div>
      <a role="link" tabindex="0">Sep. 13, 2026</a>`);
    const matches = await locateWellsFargoStatementControls(page.mainFrame(), '2026-09-13');
    expect(matches).toHaveLength(1);
    await matches[0]!.click();
    expect(await page.locator('[data-fixture="download"]').getAttribute('data-clicked')).toBe(
      'yes',
    );
    await page
      .locator('.statement-row')
      .first()
      .evaluate((row) => {
        row.innerHTML = '<span>Sep. 13, 2026</span><button>View</button>';
      });
    expect(await locateWellsFargoStatementControls(page.mainFrame(), '2026-09-13')).toHaveLength(2);
  } finally {
    await browser.close();
  }
}, 15_000);

test.each([
  ['/edocs/documents/retrieve/fixture-preview', 'Preview', 0],
  ['/edocs/fixture-viewer', 'Statement 08/13/26 (588K, PDF)', 0],
  ['/edocs/fixture-prompt', 'Please review this notice', 1],
  ['https://external.invalid/edocs/fixture-viewer', 'Statement 08/13/26 (588K, PDF)', 1],
] as const)(
  'resumes a click blocked by %s with title "%s" (%i prompts)',
  async (previewSource, title, expectedPrompts) => {
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    try {
      const page = await browser.newPage();
      const origin = 'https://connect.secure.wellsfargo.com';
      const pdf = '%PDF-1.4\n% Synthetic statement bytes\n%%EOF\n';
      await page.route('**/*', async (route) => {
        const path = new URL(route.request().url()).pathname;
        if (path === '/fixture-download')
          return route.fulfill({ contentType: 'application/pdf', body: pdf });
        if (path !== '/fixture-statements')
          return route.fulfill({ contentType: 'text/html', body: 'Preview' });
        return route.fulfill({
          contentType: 'text/html',
          body: `
          <div class="statement-row"><span>Sep. 13, 2026</span>
            <button onclick="fetch('/fixture-download')">Download PDF</button>
          </div>
          <div id="backdrop" style="position:fixed;inset:0;background:white"></div>
          <div role="dialog" style="position:fixed;inset:25%;background:white">
            <h2>${title}</h2>
            <button onclick="this.parentElement.remove();document.getElementById('backdrop').remove()">Close statement</button>
            <iframe src="${previewSource}"></iframe>
          </div>`,
        });
      });
      await page.goto(origin + '/fixture-statements');
      let prompts = 0;
      const capture = await captureWellsFargoStatementRequest(
        page,
        '2026-09-13',
        'fixture',
        async () => {
          prompts += 1;
          expect(await page.getByRole('dialog').isVisible()).toBe(true);
          // Simulate the user dismissing the unidentified dialog.
          await page.getByRole('button', { name: 'Close statement' }).click();
        },
      );
      expect(capture.request.url).toBe(origin + '/fixture-download');
      expect(wellsFargoStatementBodyFromApiResponse(capture.capturedResponse).toString()).toBe(pdf);
      expect(prompts).toBe(expectedPrompts);
    } finally {
      await browser.close();
    }
  },
  20_000,
);

test('closes a PDF preview after capture before moving on to the next statement', async () => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const page = await browser.newPage();
    const origin = 'https://connect.secure.wellsfargo.com';
    const pdf = '%PDF-1.4\n% Synthetic statement bytes\n%%EOF\n';
    await page.route('**/*', async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path.startsWith('/fixture-download/')) {
        return route.fulfill({ contentType: 'application/pdf', body: pdf });
      }
      return route.fulfill({
        contentType: 'text/html',
        body: `
          <div class="statement-row"><span>Sep. 13, 2026</span>
            <button onclick="openStatement('09/13/26', 'september')">View PDF</button>
          </div>
          <div class="statement-row"><span>Oct. 13, 2026</span>
            <button onclick="openStatement('10/13/26', 'october')">View PDF</button>
          </div>
          <script>
            function openStatement(date, key) {
              const viewer = document.createElement('dialog');
              const preview = URL.createObjectURL(new Blob([${JSON.stringify(pdf)}], { type: 'application/pdf' }));
              viewer.innerHTML = '<h2>Statement ' + date + ' (588K, PDF)</h2><button aria-label="Close PDF">×</button><embed src="' + preview + '" type="application/pdf">';
              viewer.querySelector('button').onclick = () => { viewer.remove(); URL.revokeObjectURL(preview); };
              document.body.append(viewer);
              viewer.showModal();
              fetch('/fixture-download/' + key);
            }
          </script>`,
      });
    });
    await page.goto(origin + '/fixture-statements');
    for (const [date, key] of [
      ['2026-09-13', 'september'],
      ['2026-10-13', 'october'],
    ] as const) {
      const capture = await captureWellsFargoStatementRequest(page, date, 'fixture');
      expect(capture.request.url).toBe(`${origin}/fixture-download/${key}`);
      expect(wellsFargoStatementBodyFromApiResponse(capture.capturedResponse).toString()).toBe(pdf);
      expect(await page.getByRole('dialog').count()).toBe(0);
    }
  } finally {
    await browser.close();
  }
}, 20_000);

test('Wells Fargo progress reports PII-free elapsed phase timing', () => {
  const events: WellsFargoProgressEvent[] = [];
  let now = 100;
  const report = createWellsFargoProgress(
    (event) => events.push(event),
    () => now,
    () => '2026-08-24T00:00:00.000Z',
  );

  report({
    step: 'activity-validation',
    status: 'started',
    message: 'Validating Wells Fargo activity with EasyMoney',
    accountIndex: 1,
    accountCount: 2,
    accountKind: 'checking',
    artifactKind: 'activity',
  });
  now = 142;
  report({
    step: 'activity-validation',
    status: 'completed',
    message: 'Wells Fargo activity validation complete',
    accountIndex: 1,
    accountCount: 2,
    accountKind: 'checking',
    artifactKind: 'activity',
    byteLength: 512,
    transactionCount: 3,
    balanceCount: 0,
    parserValidated: true,
  });

  expect(events).toEqual([
    expect.objectContaining({
      status: 'started',
      timestamp: '2026-08-24T00:00:00.000Z',
    }),
    expect.objectContaining({
      status: 'completed',
      elapsedMs: 42,
      parserValidated: true,
      transactionCount: 3,
    }),
  ]);
  expect(JSON.stringify(events)).not.toMatch(/\b\d{4}\b(?!-)/);
});

test('Wells Fargo diagnostics redact URLs, account digits, email, amounts, and secrets', () => {
  const diagnostic = safeWellsFargoDiagnostic(
    new Error(
      'Account 1234 5678 user@example.test $1,234.56 token=secret https://example.test/private',
    ),
  );

  expect(diagnostic).not.toContain('1234');
  expect(diagnostic).not.toContain('user@example.test');
  expect(diagnostic).not.toContain('$1,234.56');
  expect(diagnostic).not.toContain('token=secret');
  expect(diagnostic).toContain('<redacted-secret>');
  expect(diagnostic).not.toContain('https://');
});

test('Wells Fargo statement failures show actionable copy and retain bounded counters after large DOM diagnostics', () => {
  const diagnostic = safeWellsFargoDiagnostic(
    new Error(
      'Wells Fargo statement API request was not observed ' +
        `(activation=click-failed click-blocker=intercepted post-click=${'a.DocumentDetails>div.container>'.repeat(50)} ` +
        'control-shape=token=private operations=PrivateOperation ' +
        'path-shapes=https://example.test/private same-origin=2 other-wells-origin=1 ' +
        'statement-endpoints=1 http-errors=0 dialogs=2 embedded-documents=0 ' +
        'pdf-responses=0 json-document-urls=0 download-events=0 direct-links=0 ' +
        'rejected-direct-links=0 new-pages=1)',
    ),
  );

  expect(diagnostic).toContain('could not open a statement download');
  expect(diagnostic).toContain('Try updating this connection again');
  expect(diagnostic).toContain('Your existing data has not changed');
  expect(diagnostic).toContain('statement-request-not-observed');
  expect(diagnostic).toContain('activation=click-failed');
  expect(diagnostic).toContain('click-blocker=intercepted');
  expect(diagnostic).toContain('statement-endpoints=1');
  expect(diagnostic).toContain('dialogs=2');
  expect(diagnostic).toContain('same-origin=2');
  expect(diagnostic).toContain('new-pages=1');
  expect(diagnostic).not.toContain('DocumentDetails');
  expect(diagnostic).not.toContain('PrivateOperation');
  expect(diagnostic).not.toContain('private');
  expect(diagnostic.length).toBeLessThanOrEqual(500);
});

test('Wells Fargo statement failure diagnostics reject arbitrary counter contents and bound numeric values', () => {
  const diagnostic = safeWellsFargoDiagnostic(
    new Error(
      'Wells Fargo statement API request was not observed ' +
        '(activation=clicked-secret click-blocker=intercepted-secret same-origin=999999999 other-wells-origin=secret pdf-responses=1234567890 ' +
        'download-events=1secret direct-links=-1 new-pages=3)',
    ),
  );
  expect(diagnostic).toContain('same-origin=999');
  expect(diagnostic).not.toContain('activation=');
  expect(diagnostic).not.toContain('click-blocker=');
  expect(diagnostic).toContain('new-pages=3');
  expect(diagnostic).not.toContain('other-wells-origin=');
  expect(diagnostic).not.toContain('pdf-responses=');
  expect(diagnostic).not.toContain('download-events=');
  expect(diagnostic).not.toContain('direct-links=');
  expect(diagnostic).not.toContain('secret');
});

test('Wells Fargo forwards the shared headed-window proof through safe progress', () => {
  const message =
    'Authentication browser delivered: headed=true nativeWindow=true windowState=normal onScreen=true activation=macos-requested';
  expect(wellsFargoBrowserWindowProgress(message)).toMatchObject({
    step: 'browser-window',
    status: 'completed',
    message,
  });
  expect(
    wellsFargoBrowserWindowProgress('Waiting for account 1234 at https://example.test'),
  ).toMatchObject({
    step: 'browser-window',
    status: 'waiting',
    message: 'Waiting for account <redacted-digits> at <redacted-url>',
  });
});

test('Wells Fargo authentication probe waits for a delayed account marker', async () => {
  let disposed = false;
  let observedTimeout = 0;
  const page = {
    url: () => 'https://connect.secure.wellsfargo.com/accounts/start',
    waitForFunction: async (
      _predicate: unknown,
      _argument: unknown,
      options: { timeout: number },
    ) => {
      observedTimeout = options.timeout;
      return {
        jsonValue: async () => 'authenticated',
        dispose: async () => {
          disposed = true;
        },
      };
    },
  } as unknown as Parameters<typeof isWellsFargoAuthenticatedPage>[0];

  await expect(isWellsFargoAuthenticatedPage(page, 250)).resolves.toBe(true);
  expect(observedTimeout).toBeGreaterThan(0);
  expect(observedTimeout).toBeLessThanOrEqual(250);
  expect(disposed).toBe(true);
});

test('Wells Fargo authentication probe rejects a rendered login page', async () => {
  const page = {
    url: () => 'https://connect.secure.wellsfargo.com/auth/login/present',
    waitForFunction: async () => ({
      jsonValue: async () => 'login-required',
      dispose: async () => {},
    }),
  } as unknown as Parameters<typeof isWellsFargoAuthenticatedPage>[0];

  await expect(isWellsFargoAuthenticatedPage(page, 250)).resolves.toBe(false);
});

test('Wells Fargo authentication probe retries an authentication redirect race', async () => {
  let attempts = 0;
  let loadStateWaits = 0;
  const page = {
    url: () => 'https://connect.secure.wellsfargo.com/accounts/start',
    isClosed: () => false,
    waitForLoadState: async () => {
      loadStateWaits += 1;
    },
    waitForFunction: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('Execution context was destroyed during navigation');
      return {
        jsonValue: async () => 'authenticated',
        dispose: async () => {},
      };
    },
  } as unknown as Parameters<typeof isWellsFargoAuthenticatedPage>[0];

  await expect(isWellsFargoAuthenticatedPage(page, 250)).resolves.toBe(true);
  expect(attempts).toBe(2);
  expect(loadStateWaits).toBe(1);
});

test('Wells Fargo authentication probe rejects an off-origin page without inspecting it', async () => {
  let inspected = false;
  const page = {
    url: () => 'https://example.test/accounts/start',
    waitForFunction: async () => {
      inspected = true;
      throw new Error('unexpected inspection');
    },
  } as unknown as Parameters<typeof isWellsFargoAuthenticatedPage>[0];

  await expect(isWellsFargoAuthenticatedPage(page, 250)).resolves.toBe(false);
  expect(inspected).toBe(false);
});

test('Wells Fargo discovery covers every supported account without a fixed count or product name', () => {
  const accounts = parseWellsFargoAccountCandidates(
    [
      {
        label: 'Everyday Checking Account number ending in 1001',
        destination: '/accounts/deposit/one',
      },
      {
        label: 'Preferred Checking Account number ending in 1002',
        destination: '/accounts/deposit/two',
      },
      {
        label: 'Goal Savings Account number ending in 2001',
        destination: '/accounts/deposit/three',
      },
      {
        label: 'Rewards Visa Card Account number ending in 3001',
        destination: '/accounts/card/four',
      },
      {
        label: 'Cash Mastercard Account number ending in 3002',
        destination: '/accounts/card/five',
      },
      {
        label: 'Home Mortgage Account number ending in 9001',
        destination: '/accounts/mortgage/six',
      },
    ],
    'https://connect.secure.wellsfargo.com/account-summary',
  );

  expect(accounts.map((account) => ({ kind: account.kind, last4: account.last4 }))).toEqual([
    { kind: 'checking', last4: '1001' },
    { kind: 'checking', last4: '1002' },
    { kind: 'savings', last4: '2001' },
    { kind: 'credit-card', last4: '3001' },
    { kind: 'credit-card', last4: '3002' },
  ]);
});

test('Wells Fargo discovery accepts the live button label ellipsis and detail-page kind', () => {
  expect(wellsFargoAccountLast4FromLabel('Synthetic Product Account number ending in...1234')).toBe(
    '1234',
  );
  expect(
    parseWellsFargoAccountCandidates([
      {
        label: 'Synthetic Product Account number ending in...1234',
        observedKind: 'checking',
      },
    ]),
  ).toEqual([{ kind: 'checking', last4: '1234' }]);
});

test('Wells Fargo account navigation waits for detail controls instead of URL change', async () => {
  let clicked = false;
  let waitForUrlCount = 0;
  const waitedRoles: string[] = [];
  const page = {
    url: () => 'https://connect.secure.wellsfargo.com/accounts/inquiry/summary/home/default',
    on() {},
    off() {},
    waitForURL: async () => {
      waitForUrlCount += 1;
    },
    getByRole: (role: string) => ({
      first() {
        return this;
      },
      waitFor: async () => {
        waitedRoles.push(role);
      },
    }),
  } as unknown as Parameters<typeof clickWellsFargoAccountControl>[0];
  const control = {
    getAttribute: async () => '/accounts/detail',
    click: async () => {
      clicked = true;
    },
  } as unknown as Parameters<typeof clickWellsFargoAccountControl>[1];

  expect(await clickWellsFargoAccountControl(page, control)).toBe(true);

  expect(clicked).toBe(true);
  expect(waitForUrlCount).toBe(0);
  expect(waitedRoles).toContain('button');
  expect(waitedRoles).toContain('link');
});

test('Wells Fargo account navigation accepts authenticated detail controls without a summary marker', async () => {
  let currentUrl = 'https://connect.secure.wellsfargo.com/accounts/start';
  const accountControl = {
    textContent: async () => 'Checking Account number ending in 1234',
    getAttribute: async () => '/accounts/detail',
    click: async () => {
      currentUrl = 'https://connect.secure.wellsfargo.com/accounts/detail';
    },
  };
  const summaryHeading = {
    first() {
      return this;
    },
    isVisible: async () => true,
  };
  const detailControl = {
    first() {
      return this;
    },
    waitFor: async () => {},
  };
  const accountControls = {
    filter() {
      return this;
    },
    first: () => detailControl,
    evaluateAll: async () => [
      { label: 'Checking Account number ending in 1234', href: '/accounts/detail' },
    ],
    nth: () => accountControl,
  };
  const page = {
    url: () => currentUrl,
    on() {},
    off() {},
    getByRole: (role: string, options?: { name?: RegExp }) => {
      if (role === 'heading' && options?.name) return summaryHeading;
      if (role === 'heading') return { allTextContents: async () => ['Everyday Checking'] };
      if (role === 'link' && !options) return accountControls;
      return detailControl;
    },
  } as unknown as Parameters<typeof openWellsFargoAccount>[0];

  await expect(
    openWellsFargoAccount(page, {
      kind: 'checking',
      last4: '1234',
    }),
  ).resolves.toBeUndefined();
  expect(currentUrl).toBe('https://connect.secure.wellsfargo.com/accounts/detail');
});

test.each([[true], [false]] as const)(
  'Wells Fargo verifies the account on a directly opened detail page (identity matches=%s)',
  async (identityMatches) => {
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    try {
      const page = await browser.newPage();
      const origin = 'https://connect.secure.wellsfargo.com';
      const details = '/accounts/checking/fixture';
      const visits: string[] = [];
      let detailVisits = 0;
      await page.route('**/*', async (route) => {
        const path = new URL(route.request().url()).pathname;
        visits.push(path);
        const wrongAccount = path === details && ++detailVisits === 2 && !identityMatches;
        const markup = new Map([
          [
            '/accounts/start',
            `<h1>Account Summary</h1><a href="${details}">Checking Account number ending in 1234</a><a href="/accounts/not-planned">Account ending in 5555</a><a href="/sso/rewards">Account ending in 1234</a>`,
          ],
          [
            details,
            wrongAccount
              ? '<h1>Everyday Checking ••9999</h1><a href="/accounts/start">Account Summary</a>'
              : '<h1>Everyday Checking ••1234</h1><button>Download Account Activity</button><a href="/edocs/fixture">View Statements</a>',
          ],
          ['/edocs/fixture', '<h1>Statements and Documents</h1>'],
        ]);
        await route.fulfill({
          contentType: 'text/html; charset=utf-8',
          body: markup.get(path) ?? '',
        });
      });
      await page.goto(`${origin}/accounts/start`);
      const [account] = await discoverWellsFargoAccounts(page, [
        {
          accountId: 1,
          kind: 'checking',
          last4: '1234',
          activityFrom: '2026-01-01',
          activityThrough: '2026-02-01',
          statementFrom: '2026-01-01',
          statementThrough: '2026-02-01',
        },
      ]);
      expect(visits).toEqual(['/accounts/start']);
      await openWellsFargoAccount(page, account!);
      expect(visits).toEqual(['/accounts/start', details]);
      expect(account?.detailUrl).toBe(origin + details);
      await page.getByRole('link', { name: 'View Statements' }).click();

      const visitsBeforeReopen = visits.length;
      await openWellsFargoAccount(page, account!);

      expect(visits.slice(visitsBeforeReopen)).toEqual(
        identityMatches ? [details] : [details, '/accounts/start', details],
      );
      expect(page.url()).toBe(origin + details);
      expect(
        await page.getByRole('heading', { name: 'Everyday Checking ••1234' }).isVisible(),
      ).toBe(true);
    } finally {
      await browser.close();
    }
  },
  15_000,
);

test('Wells Fargo discovery skips rewards SSO links before opening them', async () => {
  let clicked = false;
  const page = {
    url: () => 'https://connect.secure.wellsfargo.com/accounts/inquiry/summary/home/default',
    getByRole: () => ({
      first() {
        return this;
      },
      waitFor: async () => {
        throw new Error('account details unavailable');
      },
    }),
  } as unknown as Parameters<typeof clickWellsFargoAccountControl>[0];
  const control = {
    getAttribute: async () => 'https://idp.wellsfargo.com/sso/initiate?synthetic=true',
    click: async () => {
      clicked = true;
    },
  } as unknown as Parameters<typeof clickWellsFargoAccountControl>[1];

  expect(
    await clickWellsFargoAccountControl(page, control, {
      allowUnsupportedDestination: true,
    }),
  ).toBe(false);
  expect(clicked).toBe(false);
});

test('Wells Fargo discovery rejects ambiguous routing identities', () => {
  expect(() =>
    parseWellsFargoAccountCandidates(
      [
        {
          label: 'First Checking Account number ending in 1234',
          destination: '/accounts/deposit/first',
        },
        {
          label: 'Second Checking Account number ending in 1234',
          destination: '/accounts/deposit/second',
        },
      ],
      'https://connect.secure.wellsfargo.com/account-summary',
    ),
  ).toThrow('ambiguous routing identity');
});

test('Wells Fargo discovery rejects cross-origin account destinations', () => {
  expect(() =>
    parseWellsFargoAccountCandidates([
      {
        label: 'Checking Account number ending in 1234',
        destination: 'https://example.test/accounts/one',
      },
    ]),
  ).toThrow('invalid API destination');
});

test('Wells Fargo returns through same-document account history before using the login fallback', async () => {
  let historyIndex = 2;
  let linkClickCount = 0;
  let gotoCount = 0;
  const heading = {
    first() {
      return this;
    },
    isVisible: async () => historyIndex === 0,
    waitFor: async () => {
      if (historyIndex !== 0) throw new Error('not visible');
    },
  };
  const link = {
    first() {
      return this;
    },
    isVisible: async () => false,
    click: async () => {
      linkClickCount += 1;
    },
  };
  const page = {
    url: () => 'https://connect.secure.wellsfargo.com/accounts',
    goBack: async () => {
      if (historyIndex > 0) historyIndex -= 1;
      return null;
    },
    goto: async () => {
      gotoCount += 1;
    },
    getByRole: (role: string) => (role === 'heading' ? heading : link),
  } as unknown as Parameters<typeof ensureWellsFargoAccountSummary>[0];

  await ensureWellsFargoAccountSummary(page);

  expect(historyIndex).toBe(0);
  expect(linkClickCount).toBe(0);
  expect(gotoCount).toBe(0);
});

test('Wells Fargo uses a visible account-summary link without walking back into login history', async () => {
  let summaryVisible = false;
  let goBackCount = 0;
  let gotoCount = 0;
  const heading = {
    first() {
      return this;
    },
    isVisible: async () => summaryVisible,
    waitFor: async () => {
      if (!summaryVisible) throw new Error('not visible');
    },
  };
  const link = {
    first() {
      return this;
    },
    isVisible: async () => true,
    click: async () => {
      summaryVisible = true;
    },
  };
  const page = {
    url: () => 'https://connect.secure.wellsfargo.com/accounts/detail',
    goBack: async () => {
      goBackCount += 1;
      return null;
    },
    goto: async () => {
      gotoCount += 1;
    },
    getByRole: (role: string) => (role === 'heading' ? heading : link),
  } as unknown as Parameters<typeof ensureWellsFargoAccountSummary>[0];

  await ensureWellsFargoAccountSummary(page);

  expect(goBackCount).toBe(0);
  expect(gotoCount).toBe(0);
});

test.each(['stuck', 'click-failed'] as const)(
  'Wells Fargo reopens the previously verified account summary when the statements link is %s',
  async (navigation) => {
    const origin = 'https://connect.secure.wellsfargo.com';
    const summary = `${origin}/accounts/inquiry/summary/home/default`;
    const statements = `${origin}/edocs/statements`;
    let currentUrl = `${summary}?session=fixture`;
    let linkClicks = 0;
    let goBackCount = 0;
    const navigations: string[] = [];
    const heading = {
      first() {
        return this;
      },
      isVisible: async () => currentUrl.startsWith(summary),
      waitFor: async () => {
        if (!currentUrl.startsWith(summary)) throw new Error('Heading is absent');
      },
    };
    const link = {
      first() {
        return this;
      },
      isVisible: async () => currentUrl === statements,
      click: async () => {
        linkClicks += 1;
        if (navigation === 'click-failed') throw new Error('Link click was interrupted');
      },
    };
    const page = {
      url: () => currentUrl,
      getByRole: (role: string) => (role === 'heading' ? heading : link),
      goBack: async () => {
        goBackCount += 1;
        currentUrl = 'https://example.test/before-sign-in';
        return null;
      },
      goto: async (url: string) => {
        navigations.push(url);
        currentUrl = url;
      },
    } as unknown as Parameters<typeof ensureWellsFargoAccountSummary>[0];

    await ensureWellsFargoAccountSummary(page);
    currentUrl = statements;
    await ensureWellsFargoAccountSummary(page);

    expect(linkClicks).toBe(1);
    expect(goBackCount).toBe(1);
    expect(navigations).toEqual([summary]);
    expect(currentUrl).toBe(summary);
  },
);

test('Wells Fargo gets back to the accounts after an unresponsive statements-page link', async () => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const page = await browser.newPage();
    const origin = 'https://connect.secure.wellsfargo.com';
    const summary = `${origin}/accounts/inquiry/summary/home/default`;
    const statements = `${origin}/edocs/statements`;
    await page.route('**/*', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body:
          route.request().url() === summary
            ? '<h1>Account Summary</h1><a href="/edocs/statements">View Statements</a>'
            : `<h1>Statements and Documents</h1><a href="/accounts/start" onclick="event.preventDefault()">Account Summary</a>`,
      }),
    );
    await page.goto(summary);
    await ensureWellsFargoAccountSummary(page);
    await page.getByRole('link', { name: 'View Statements' }).click();
    expect(page.url()).toBe(statements);

    await ensureWellsFargoAccountSummary(page);

    expect(page.url()).toBe(summary);
    expect(await page.getByRole('heading', { name: 'Account Summary' }).isVisible()).toBe(true);
  } finally {
    await browser.close();
  }
}, 15_000);

test('Wells Fargo stops history traversal at a cross-origin page and opens account summary directly', async () => {
  let currentUrl = 'https://connect.secure.wellsfargo.com/accounts/detail';
  let summaryVisible = false;
  let goBackCount = 0;
  let gotoCount = 0;
  const heading = {
    first() {
      return this;
    },
    isVisible: async () => summaryVisible,
    waitFor: async () => {
      if (!summaryVisible) throw new Error('not visible');
    },
  };
  const link = {
    first() {
      return this;
    },
    isVisible: async () => false,
    click: async () => {},
  };
  const page = {
    url: () => currentUrl,
    goBack: async () => {
      goBackCount += 1;
      currentUrl = 'https://example.test/outside';
      return null;
    },
    goto: async (url: string) => {
      gotoCount += 1;
      currentUrl = url;
      summaryVisible = true;
    },
    getByRole: (role: string) => (role === 'heading' ? heading : link),
  } as unknown as Parameters<typeof ensureWellsFargoAccountSummary>[0];

  await ensureWellsFargoAccountSummary(page);

  expect(goBackCount).toBe(1);
  expect(gotoCount).toBe(1);
  expect(currentUrl).toBe('https://connect.secure.wellsfargo.com/accounts/start');
});

test('Wells Fargo opens account summary directly after bounded document history is exhausted', async () => {
  let summaryVisible = false;
  let goBackCount = 0;
  let gotoUrl = '';
  const heading = {
    first() {
      return this;
    },
    isVisible: async () => summaryVisible,
    waitFor: async () => {
      if (!summaryVisible) throw new Error('not visible');
    },
  };
  const link = {
    first() {
      return this;
    },
    isVisible: async () => false,
    click: async () => {},
  };
  const page = {
    url: () =>
      gotoUrl || 'https://connect.secure.wellsfargo.com/edocs/documents/retrieve/synthetic',
    goBack: async () => {
      goBackCount += 1;
      return null;
    },
    goto: async (url: string) => {
      gotoUrl = url;
      summaryVisible = true;
    },
    getByRole: (role: string) => (role === 'heading' ? heading : link),
  } as unknown as Parameters<typeof ensureWellsFargoAccountSummary>[0];

  await ensureWellsFargoAccountSummary(page);

  expect(goBackCount).toBe(3);
  expect(gotoUrl).toBe('https://connect.secure.wellsfargo.com/accounts/start');
});

test('Wells Fargo maps every planned local account while ignoring unrelated remote accounts', () => {
  const checking = {
    kind: 'checking' as const,
    last4: '1001',
  };
  const mapped = mapWellsFargoAccounts(
    [
      checking,
      {
        kind: 'credit-card',
        last4: '9001',
      },
    ],
    [
      {
        accountId: 42,
        kind: 'checking',
        last4: '1001',
        activityFrom: '2026-07-01',
        activityThrough: '2026-08-01',
        statementFrom: '2026-06-30',
        statementThrough: '2026-08-01',
      },
    ],
  );

  expect(mapped).toEqual([
    {
      remote: checking,
      planned: {
        accountId: 42,
        kind: 'checking',
        last4: '1001',
        activityFrom: '2026-07-01',
        activityThrough: '2026-08-01',
        statementFrom: '2026-06-30',
        statementThrough: '2026-08-01',
      },
    },
  ]);
});

test('Wells Fargo rejects missing and ambiguous planned identities before downloading', () => {
  const plan = {
    accountId: 42,
    kind: 'checking' as const,
    last4: '1001',
    activityFrom: '2026-07-01',
    activityThrough: '2026-08-01',
    statementFrom: '2026-06-30',
    statementThrough: '2026-08-01',
  };
  expect(() => mapWellsFargoAccounts([], [plan])).toThrow('unavailable');
  expect(() =>
    mapWellsFargoAccounts(
      [
        {
          kind: 'checking',
          last4: '1001',
        },
      ],
      [plan, { ...plan, accountId: 43 }],
    ),
  ).toThrow('ambiguous routing identity');
});

test('Wells Fargo activity form metadata becomes a same-origin direct HTTP request', () => {
  const request = wellsFargoActivityRequestFromForm(
    {
      action: '/activity/download',
      method: 'post',
      fields: [
        ['fromDate', '07/01/2026'],
        ['toDate', '08/01/2026'],
        ['format', 'csv'],
        ['csrf', 'synthetic-token'],
      ],
    },
    'https://connect.secure.wellsfargo.com/accounts/activity',
  );

  expect(request).toEqual({
    url: 'https://connect.secure.wellsfargo.com/activity/download',
    method: 'POST',
    body: 'fromDate=07%2F01%2F2026&toDate=08%2F01%2F2026&format=csv&csrf=synthetic-token',
  });
  expect(() =>
    wellsFargoActivityRequestFromForm(
      {
        action: 'https://example.test/activity/download',
        method: 'post',
        fields: [],
      },
      'https://connect.secure.wellsfargo.com/accounts/activity',
    ),
  ).toThrow('invalid API destination');
});

test('Wells Fargo identifies only its authenticated activity download XHR', () => {
  const request = (
    overrides: Partial<{
      method: string;
      postData: string | null;
      resourceType: string;
      url: string;
    }> = {},
  ) => ({
    method: () => overrides.method ?? 'POST',
    postData: () => overrides.postData ?? '{"query":"mutation downloadAccountData"}',
    resourceType: () => overrides.resourceType ?? 'xhr',
    url: () => overrides.url ?? 'https://connect.secure.wellsfargo.com/web/oapi/graphql',
  });

  expect(isWellsFargoActivityDownloadRequest(request())).toBe(true);
  expect(isWellsFargoActivityDownloadRequest(request({ method: 'GET' }))).toBe(false);
  expect(
    isWellsFargoActivityDownloadRequest(request({ postData: '{"query":"accountSummary"}' })),
  ).toBe(false);
  expect(
    isWellsFargoActivityDownloadRequest(request({ url: 'https://example.test/web/oapi/graphql' })),
  ).toBe(false);
});

test('Wells Fargo identifies only same-origin statement document requests', () => {
  const pageUrl = 'https://connect.secure.wellsfargo.com/statements';
  const request = (
    overrides: Partial<{
      method: string;
      resourceType: string;
      url: string;
    }> = {},
  ) => ({
    method: () => overrides.method ?? 'GET',
    resourceType: () => overrides.resourceType ?? 'document',
    url: () =>
      overrides.url ?? 'https://connect.secure.wellsfargo.com/edocs/documents/retrieve/synthetic',
  });

  expect(isWellsFargoStatementDownloadRequest(request(), pageUrl)).toBe(true);
  expect(
    isWellsFargoStatementDownloadRequest(request({ method: 'POST', resourceType: 'xhr' }), pageUrl),
  ).toBe(true);
  expect(isWellsFargoStatementDownloadRequest(request({ method: 'DELETE' }), pageUrl)).toBe(false);
  expect(isWellsFargoStatementDownloadRequest(request({ resourceType: 'image' }), pageUrl)).toBe(
    false,
  );
  expect(
    isWellsFargoStatementDownloadRequest(
      request({
        url: 'https://connect.secure.wellsfargo.com/edocs/documents/preview/synthetic',
      }),
      pageUrl,
    ),
  ).toBe(false);
  expect(
    isWellsFargoStatementDownloadRequest(
      request({
        url: 'https://example.test/edocs/documents/retrieve/synthetic',
      }),
      pageUrl,
    ),
  ).toBe(false);
  expect(
    isWellsFargoStatementDownloadRequest(
      request({
        url: 'https://other.wellsfargo.com/edocs/documents/retrieve/synthetic',
      }),
      pageUrl,
    ),
  ).toBe(false);
});

test('Wells Fargo accepts only verified same-origin statement document links', () => {
  const pageUrl = 'https://connect.secure.wellsfargo.com/statements';
  expect(wellsFargoStatementDocumentUrl('/edocs/documents/retrieve/synthetic', pageUrl)).toBe(
    'https://connect.secure.wellsfargo.com/edocs/documents/retrieve/synthetic',
  );
  expect(
    wellsFargoStatementDocumentUrl(
      'https://other.wellsfargo.com/edocs/documents/retrieve/synthetic',
      pageUrl,
    ),
  ).toBeNull();
  expect(
    wellsFargoStatementDocumentUrl(
      'https://example.test/edocs/documents/retrieve/synthetic',
      pageUrl,
    ),
  ).toBeNull();
  expect(wellsFargoStatementDocumentUrl('javascript:void(0)', pageUrl)).toBeNull();
  expect(wellsFargoStatementDocumentUrl('/contact-us', pageUrl)).toBeNull();
});

test('Wells Fargo restores its statement list after an intercepted document navigation', async () => {
  const statementPageUrl = 'https://connect.secure.wellsfargo.com/edocs/statements?synthetic=true';
  let currentUrl = 'chrome-error://chromewebdata/';
  let gotoCount = 0;
  const page = {
    isClosed: () => false,
    url: () => currentUrl,
    goBack: async () => {
      currentUrl = statementPageUrl;
      return null;
    },
    goto: async () => {
      gotoCount += 1;
      return null;
    },
  } as unknown as Parameters<typeof restoreWellsFargoStatementPage>[0];

  expect(await restoreWellsFargoStatementPage(page, statementPageUrl)).toBe(true);
  expect(gotoCount).toBe(0);
});

test('Wells Fargo reloads its verified statement list when browser history cannot restore it', async () => {
  const statementPageUrl = 'https://connect.secure.wellsfargo.com/edocs/statements';
  let currentUrl = 'about:blank';
  let gotoUrl = '';
  const page = {
    isClosed: () => false,
    url: () => currentUrl,
    goBack: async () => null,
    goto: async (url: string) => {
      gotoUrl = url;
      currentUrl = url;
      return null;
    },
  } as unknown as Parameters<typeof restoreWellsFargoStatementPage>[0];

  expect(await restoreWellsFargoStatementPage(page, statementPageUrl)).toBe(true);
  expect(gotoUrl).toBe(statementPageUrl);
});

test.each([200, 403])(
  'Wells Fargo tries direct HTTP for activity with status %i',
  async (status) => {
    const origin = 'https://connect.secure.wellsfargo.com';
    const url = `${origin}/web/oapi/graphql`;
    const payload = Buffer.from('{"operationName":"downloadAccountData"}');
    const csv = 'Date,Amount,Description\n09/01/2026,-12.34,Synthetic\n';
    const responseBody = Buffer.from(
      JSON.stringify({
        data: { downloadAccountData: { status: true, activities: csv } },
      }),
    );
    const contentType = 'application/json';
    let httpRequests = 0;
    let browserRequests = 0;
    const page = {
      url: () => `${origin}/accounts/detail`,
      request: {
        async fetch(
          destination: string,
          options: { method: string; data: Buffer; headers: Record<string, string> },
        ) {
          httpRequests += 1;
          expect(destination).toBe(url);
          expect(options.method).toBe('POST');
          expect(options.data).toEqual(payload);
          expect(options.headers).toMatchObject({
            'content-type': contentType,
            'x-csrf-token': 'fixture',
            origin,
          });
          return {
            url: () => url,
            status: () => status,
            statusText: () => '',
            headersArray: () => [{ name: 'content-type', value: contentType }],
            body: async () => responseBody,
            dispose: async () => {},
          };
        },
      },
      evaluate: async () => {
        browserRequests += 1;
        return {
          url,
          status: 200,
          headers: { 'content-type': contentType },
          bodyBase64: responseBody.toString('base64'),
          redirected: false,
        };
      },
    } as unknown as Parameters<typeof wellsFargoArtifactResponse>[0];

    const response = await wellsFargoArtifactResponse(page, 'activity', {
      url,
      method: 'POST',
      bodyBase64: payload.toString('base64'),
      headers: { 'content-type': contentType, 'x-csrf-token': 'fixture' },
    });
    expect(wellsFargoActivityBodyFromApiResponse(response).toString()).toBe(csv);
    expect(response.transport).toBe(status === 200 ? 'authenticated-http' : 'browser-http');
    expect(httpRequests).toBe(1);
    expect(browserRequests).toBe(status === 200 ? 0 : 1);
  },
);

test('Wells Fargo decodes the authenticated activity API JSON into CSV bytes', () => {
  const csv = Buffer.from('Date,Amount,Description\n09/01/2026,-12.34,Synthetic\n');
  const response = {
    status: 200,
    url: 'https://connect.secure.wellsfargo.com/web/oapi/graphql',
    headers: { 'content-type': 'application/json;charset=UTF-8' },
    bodyBase64: Buffer.from(
      JSON.stringify({
        data: {
          downloadAccountData: {
            status: true,
            fileName: 'activity.csv',
            activities: csv.toString('base64'),
          },
        },
      }),
    ).toString('base64'),
    redirected: false,
  };

  expect(wellsFargoActivityBodyFromApiResponse(response)).toEqual(csv);
  expect(
    wellsFargoActivityBodyFromApiResponse({
      ...response,
      bodyBase64: Buffer.from(
        JSON.stringify({
          data: { downloadAccountData: { status: true, activities: csv.toString('utf8') } },
        }),
      ).toString('base64'),
    }),
  ).toEqual(csv);
  expect(
    wellsFargoActivityBodyFromApiResponse({
      ...response,
      bodyBase64: Buffer.from(
        JSON.stringify({
          data: {
            downloadAccountData: {
              status: true,
              activities: encodeURIComponent(csv.toString('utf8')),
            },
          },
        }),
      ).toString('base64'),
    }),
  ).toEqual(csv);
  expect(
    wellsFargoActivityBodyFromApiResponse({
      ...response,
      bodyBase64: Buffer.from(
        JSON.stringify({
          data: {
            downloadAccountData: {
              status: true,
              activities: `data:text/csv;charset=utf-8;base64,${csv.toString('base64')}`,
            },
          },
        }),
      ).toString('base64'),
    }),
  ).toEqual(csv);
  expect(
    wellsFargoActivityBodyFromApiResponse({
      ...response,
      bodyBase64: Buffer.from(
        JSON.stringify({
          data: {
            downloadAccountData: {
              status: true,
              activities: Buffer.from([251, 255]).toString('base64url').replace(/=+$/, ''),
            },
          },
        }),
      ).toString('base64'),
    }),
  ).toEqual(Buffer.from([251, 255]));
  expect(() =>
    wellsFargoActivityBodyFromApiResponse({
      ...response,
      bodyBase64: Buffer.from(
        JSON.stringify({
          data: { downloadAccountData: { status: false, activities: csv.toString('base64') } },
        }),
      ).toString('base64'),
    }),
  ).toThrow('omitted a completed download');
  expect(() =>
    wellsFargoActivityBodyFromApiResponse({
      ...response,
      bodyBase64: Buffer.from(
        JSON.stringify({
          data: { downloadAccountData: { status: true, activities: 'not base64!' } },
        }),
      ).toString('base64'),
    }),
  ).toThrow('invalid base64');
});

test('Wells Fargo accepts raw and JSON-embedded statement PDF bytes', () => {
  const pdf = Buffer.from('%PDF-1.7\nsynthetic statement bytes'.padEnd(128, 'x'));
  const response = {
    status: 200,
    url: 'https://connect.secure.wellsfargo.com/documents/synthetic',
    headers: { 'content-type': 'application/pdf' },
    bodyBase64: pdf.toString('base64'),
    redirected: false,
  };

  expect(wellsFargoStatementBodyFromApiResponse(response)).toEqual(pdf);
  expect(
    wellsFargoStatementBodyFromApiResponse({
      ...response,
      headers: { 'content-type': 'application/json' },
      bodyBase64: Buffer.from(
        JSON.stringify({
          data: { document: pdf.toString('base64') },
        }),
      ).toString('base64'),
    }),
  ).toEqual(pdf);
  expect(
    wellsFargoStatementBodyFromApiResponse({
      ...response,
      headers: { 'content-type': 'application/json' },
      bodyBase64: Buffer.from(
        JSON.stringify({
          data: { document: `data:application/pdf;base64,${pdf.toString('base64')}` },
        }),
      ).toString('base64'),
    }),
  ).toEqual(pdf);
  expect(() =>
    wellsFargoStatementBodyFromApiResponse({
      ...response,
      bodyBase64: Buffer.from('{}').toString('base64'),
    }),
  ).toThrow('did not contain one PDF');
});

test('Wells Fargo retains only validated same-origin statement response bytes', () => {
  const pageUrl = 'https://connect.secure.wellsfargo.com/edocs/statements';
  const pdf = Buffer.from('%PDF-1.7\nsynthetic statement bytes'.padEnd(128, 'x'));
  const response = {
    status: 200,
    url: 'https://connect.secure.wellsfargo.com/edocs/documents/retrieve/synthetic',
    headers: {
      'Content-Type': 'application/pdf',
      'Set-Cookie': 'must-not-be-forwarded',
    },
    redirected: false,
  };

  expect(wellsFargoCapturedStatementResponse(response, pdf, pageUrl)).toEqual({
    status: 200,
    url: response.url,
    headers: { 'content-type': 'application/pdf' },
    bodyBase64: pdf.toString('base64'),
    redirected: false,
  });
  expect(
    wellsFargoCapturedStatementResponse(
      { ...response, url: 'https://example.test/document.pdf' },
      pdf,
      pageUrl,
    ),
  ).toBeNull();
  expect(
    wellsFargoCapturedStatementResponse(response, Buffer.from('not a PDF'), pageUrl),
  ).toBeNull();
  expect(
    wellsFargoCapturedStatementResponse({ ...response, status: 400 }, pdf, pageUrl),
  ).toBeNull();
});

test('Wells Fargo reuses a captured statement response without replaying its one-time request', async () => {
  const request = {
    url: 'https://connect.secure.wellsfargo.com/web/oapi/graphql',
    method: 'POST' as const,
    body: '{"operationName":"SyntheticDocument"}',
  };
  const capturedResponse = {
    status: 200,
    url: request.url,
    headers: { 'content-type': 'application/pdf' },
    bodyBase64: Buffer.from('%PDF-1.7\nsynthetic').toString('base64'),
    redirected: false,
  };
  expect(
    await wellsFargoArtifactResponse({} as never, 'statement', request, capturedResponse),
  ).toBe(capturedResponse);
  await expect(
    wellsFargoArtifactResponse({} as never, 'activity', request, capturedResponse),
  ).rejects.toThrow('did not belong to a statement');
  await expect(
    wellsFargoArtifactResponse({} as never, 'statement', request, {
      ...capturedResponse,
      url: 'https://example.test/document',
    }),
  ).rejects.toThrow('invalid API destination');
});

test('Wells Fargo updates controlled activity dates without Playwright fill', async () => {
  const values: string[] = [];
  const fields = {
    nth: (index: number) => ({
      waitFor: async () => {},
      evaluate: async (_callback: unknown, value: string) => {
        values[index] = value;
      },
    }),
    count: async () => 2,
  };
  const page = {
    getByRole: () => fields,
  } as unknown as Parameters<typeof setWellsFargoActivityDates>[0];

  await setWellsFargoActivityDates(page, '2026-04-05', '2026-09-07');

  expect(values).toEqual(['04/05/2026', '09/07/2026']);
});

test('Wells Fargo GET activity forms preserve every discovered field', () => {
  const request = wellsFargoActivityRequestFromForm(
    {
      action: '/activity/download?channel=online',
      method: 'get',
      fields: [
        ['account', 'synthetic'],
        ['format', 'csv'],
      ],
    },
    'https://connect.secure.wellsfargo.com/accounts/activity',
  );

  expect(request.method).toBe('GET');
  expect(new URL(request.url).searchParams.get('channel')).toBe('online');
  expect(new URL(request.url).searchParams.get('account')).toBe('synthetic');
  expect(new URL(request.url).searchParams.get('format')).toBe('csv');
});

test('Wells Fargo statement selection includes the latest opening anchor and every in-range document', () => {
  const statements = selectWellsFargoStatements(
    [
      {
        date: '2026-05-31',
        request: {
          url: 'https://connect.secure.wellsfargo.com/edocs/documents/retrieve/opening',
          method: 'GET',
        },
      },
      {
        date: '2026-06-30',
        request: {
          url: 'https://connect.secure.wellsfargo.com/edocs/documents/retrieve/june',
          method: 'GET',
        },
      },
      {
        date: '2026-07-31',
        request: {
          url: 'https://connect.secure.wellsfargo.com/edocs/documents/retrieve/july',
          method: 'GET',
        },
      },
      {
        date: '2026-08-31',
        request: {
          url: 'https://connect.secure.wellsfargo.com/edocs/documents/retrieve/august',
          method: 'GET',
        },
      },
    ],
    '2026-06-15',
    '2026-08-01',
  );

  expect(statements.map((statement) => statement.date)).toEqual([
    '2026-05-31',
    '2026-06-30',
    '2026-07-31',
  ]);
});

test('Wells Fargo statement selection rejects ambiguous same-date documents', () => {
  expect(() =>
    selectWellsFargoStatements(
      [
        {
          date: '2026-07-31',
          request: {
            url: 'https://connect.secure.wellsfargo.com/edocs/documents/retrieve/first',
            method: 'GET',
          },
        },
        {
          date: '2026-07-31',
          request: {
            url: 'https://connect.secure.wellsfargo.com/edocs/documents/retrieve/second',
            method: 'GET',
          },
        },
      ],
      '2026-07-01',
      '2026-08-01',
    ),
  ).toThrow('multiple statement documents');
});

test('Wells Fargo accepts a non-legacy request path only after observing a document response', () => {
  const candidate = {
    date: '2026-07-31',
    request: {
      url: 'https://connect.secure.wellsfargo.com/web/oapi/graphql',
      method: 'POST' as const,
      body: '{"operationName":"SyntheticDocument"}',
    },
  };
  expect(() => selectWellsFargoStatements([candidate], '2026-07-01', '2026-08-01')).toThrow(
    'did not expose the verified document API',
  );

  expect(
    selectWellsFargoStatements(
      [{ ...candidate, verification: 'observed-document-response' }],
      '2026-07-01',
      '2026-08-01',
    ),
  ).toEqual([{ ...candidate, verification: 'observed-document-response' }]);
});

test('Wells Fargo statement dates normalize observed numeric, named, and ISO forms', () => {
  expect(wellsFargoDateFromText('Statement 8/1/2026')).toBe('2026-08-01');
  expect(wellsFargoDateFromText('August 1, 2026 statement')).toBe('2026-08-01');
  expect(wellsFargoDateFromText('/retrieve/2026-08-01')).toBe('2026-08-01');
  expect(wellsFargoDateFromText('Statement available')).toBeNull();
});

test('Wells Fargo statement date variants survive client-side display-format changes', () => {
  expect(wellsFargoStatementDateTextVariants('2026-08-05')).toEqual(
    expect.arrayContaining([
      '2026-08-05',
      '08/05/2026',
      '8/5/2026',
      'august 5, 2026',
      'aug 5, 2026',
    ]),
  );
  expect(() => wellsFargoStatementDateTextVariants('08/05/2026')).toThrow('must use YYYY-MM-DD');
});

test('Wells Fargo artifact filenames identify account kind, last four, and coverage', () => {
  expect(
    wellsFargoArtifactPlanFromFilename(
      '/private/tmp/wells-fargo-savings-2468-2026-07-01-to-2026-08-01.csv',
    ),
  ).toMatchObject({
    fileName: 'wells-fargo-savings-2468-2026-07-01-to-2026-08-01.csv',
    kind: 'activity',
    account: { kind: 'savings', last4: '2468' },
    coveredFrom: '2026-07-01',
    coveredThrough: '2026-08-01',
  });
  expect(
    wellsFargoArtifactPlanFromFilename('/private/tmp/wells-fargo-credit-card-8642-2026-07-31.pdf'),
  ).toMatchObject({
    kind: 'statement',
    account: { kind: 'credit-card', last4: '8642' },
    coveredFrom: '2026-07-31',
    coveredThrough: '2026-07-31',
  });
  expect(wellsFargoArtifactPlanFromFilename('/private/tmp/wells-fargo-activity.csv')).toBeNull();
});

test('Wells Fargo activity validation runs the normalized EasyMoney parser', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wells-fargo-module-test-'));
  temporaryDirectories.push(directory);
  const fileName = 'wells-fargo-savings-2468-2026-07-01-to-2026-08-01.csv';
  const filePath = join(directory, fileName);
  const text = [
    'Date,Description,Amount,CHECK #,Status',
    '07/15/2026,Interest payment,1.25,,Posted',
  ].join('\n');
  await writeFile(filePath, text);

  const parser = wellsFargoActivityParser;
  expect(parser.matches({ fileName, headers: [], sample: text })).toBe(true);
  const parsed = await parser.parse({ fileName, filePath, headers: [], rows: [], text });
  expect(parsed.transactions[0]).toMatchObject({
    account: 'Savings - 2468',
    amountCents: 125,
    institution: 'Wells Fargo',
  });
  await expect(validateWellsFargoArtifact(filePath)).resolves.toMatchObject({
    fileName,
    kind: 'activity',
    account: { kind: 'savings', last4: '2468' },
    transactionCount: 1,
    balanceCount: 0,
  });
});

test('Wells Fargo activity validation rejects a file that the parser cannot parse', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wells-fargo-module-test-'));
  temporaryDirectories.push(directory);
  const filePath = join(directory, 'wells-fargo-checking-1357-2026-07-01-to-2026-08-01.csv');
  await writeFile(filePath, 'Not,A,Wells,Fargo,Export\nsynthetic,row,with,enough,data');

  await expect(validateWellsFargoArtifact(filePath)).rejects.toThrow('transaction header');
});

test('Wells Fargo statement parser supports generic savings and card identities', () => {
  const savings = parseWellsFargoStatementText(
    [
      'Wells Fargo Goal Savings',
      'Account number: 0000002468',
      'Beginning balance on 7/1 $900.00',
      'Ending balance on 8/1 $1,000.00',
      'Transaction history',
    ].join('\n'),
    'wells-fargo-savings-2468-2026-08-01.pdf',
  );
  expect(savings.balances[0]).toMatchObject({
    account: 'Savings - 2468',
    balance_cents: 100000,
  });

  const card = parseWellsFargoStatementText(
    [
      'WELLS FARGO CREDIT CARD',
      'Account ending in 8642',
      'Statement Period 07/02/2026 to 08/01/2026',
      'New Balance $100.00',
    ].join('\n'),
    'wells-fargo-credit-card-8642-2026-08-01.pdf',
  );
  expect(card.balances[0]).toMatchObject({
    account: 'Wells Fargo Credit Card - 8642',
    balance_cents: -10000,
  });
});

test('Wells Fargo statement parser rejects a filename account mismatch', () => {
  expect(() =>
    parseWellsFargoStatementText(
      [
        'Wells Fargo Goal Savings',
        'Account number: 0000002468',
        'Beginning balance on 7/1 $900.00',
        'Ending balance on 8/1 $1,000.00',
        'Transaction history',
      ].join('\n'),
      'wells-fargo-savings-9999-2026-08-01.pdf',
    ),
  ).toThrow('does not match its filename');
});

test('Wells Fargo browser program uses dependency waits and direct request bindings', () => {
  const program = buildWellsFargoBrowserProgram({
    accounts: [
      {
        accountId: 42,
        kind: 'checking',
        last4: '1001',
        activityFrom: '2026-07-01',
        activityThrough: '2026-08-01',
        statementFrom: '2026-06-30',
        statementThrough: '2026-08-01',
      },
    ],
  });

  expect(program).toContain('bindings.mapAccounts');
  expect(program).toContain('bindings.prepareActivityRequest');
  expect(program).toContain('bindings.downloadArtifact');
  expect(program).toContain('statement.capturedResponse');
  expect(program).not.toContain('waitForTimeout');
  expect(program).not.toContain('setTimeout');
  expect(program).not.toContain("waitForEvent('download'");
  expect(program).not.toContain('.saveAs(');
  for (const step of [
    'sync',
    'authentication',
    'account-discovery',
    'capability-discovery',
    'activity-metadata',
    'activity-download',
    'activity-validation',
    'statement-metadata',
    'statement-download',
    'statement-validation',
  ]) {
    expect(program).toContain(`step: '${step}'`);
  }
});

test('Wells Fargo finishes activity before opening one statement session for all accounts', async () => {
  const planned = [
    { accountId: 1, kind: 'checking', last4: '1001' },
    { accountId: 2, kind: 'credit-card', last4: '1002' },
    { accountId: 3, kind: 'savings', last4: '1003' },
  ].map((account) => ({
    ...account,
    kind: account.kind as 'checking' | 'credit-card' | 'savings',
    activityFrom: '2026-07-01',
    activityThrough: '2026-08-01',
    statementFrom: '2026-06-30',
    statementThrough: '2026-08-01',
  }));
  const program = Function(`return (${buildWellsFargoBrowserProgram({ accounts: planned })})`)();
  const steps: string[] = [];
  let selected = '';
  const result = JSON.parse(
    await program({}, () => {}, {
      report() {},
      safeError: (error: Error) => error.message,
      isAuthenticated: async () => true,
      discoverAccounts: async () => planned,
      mapAccounts: mapWellsFargoAccounts,
      openAccount: async (_page: unknown, account: { last4: string }) => {
        selected = account.last4;
        steps.push(`account ${selected}`);
      },
      accountCapabilities: async () => ({ activity: true, statements: selected !== '1003' }),
      prepareActivityRequest: async () => ({}),
      downloadArtifact: async (_page: unknown, plan: { accountId: number; kind: string }) => {
        steps.push(`${plan.kind} ${plan.accountId}`);
        return plan;
      },
      validateArtifact: async (artifact: unknown) => artifact,
      statementsValidated: () => {
        steps.push('checkpoint ready');
      },
      openStatements: async () => {
        steps.push('open statements');
      },
      discoverStatements: async () => [{ date: '2026-07-31', request: {} }],
    }),
  );

  expect(result.status).toBe('complete');
  expect(steps).toEqual([
    'account 1001',
    'activity 1',
    'account 1002',
    'activity 2',
    'account 1003',
    'activity 3',
    'account 1002',
    'open statements',
    'statement 1',
    'statement 2',
    'checkpoint ready',
  ]);
  expect(result.unavailable).toEqual([
    { accountId: 3, kind: 'statement', account: { kind: 'savings', last4: '1003' } },
  ]);
});

test.each(['pdf', 'login', 'timeout'] as const)(
  'a verified Wells Fargo statement link is consumed once via authenticated HTTP (%s)',
  async (scenario) => {
    const origin = 'https://connect.secure.wellsfargo.com';
    const url = origin + '/edocs/documents/retrieve/synthetic';
    let calls = 0;
    const pdf = '%PDF-1.7\nSynthetic statement\n%%EOF\n';
    const page = {
      url: () => origin + '/edocs/statements',
      request: {
        fetch: async (destination: string, options: { method: string; maxRedirects: number }) => {
          calls++;
          expect(destination).toBe(url);
          expect(options.method).toBe('GET');
          expect(options.maxRedirects).toBe(0);
          if (scenario === 'timeout') throw new Error('synthetic private URL');
          return {
            status: () => 200,
            statusText: () => '',
            url: () => url,
            headersArray: () => [
              { name: 'content-type', value: scenario === 'pdf' ? 'application/pdf' : 'text/html' },
            ],
            body: async () => Buffer.from(scenario === 'pdf' ? pdf : '<html>Sign in</html>'),
            dispose: async () => {},
          };
        },
      },
    } as unknown as Parameters<typeof wellsFargoArtifactResponse>[0];
    for (const invalid of [
      'https://example.test/edocs/documents/retrieve/test',
      origin + '/edocs/settings',
    ]) {
      await expect(
        wellsFargoArtifactResponse(page, 'statement', { url: invalid, method: 'GET' }),
      ).rejects.toThrow('verified document');
    }
    expect(calls).toBe(0);
    const result = wellsFargoArtifactResponse(page, 'statement', { url, method: 'GET' });
    if (scenario === 'pdf') {
      const response = await result;
      expect(response.transport).toBe('authenticated-http');
      expect(wellsFargoStatementBodyFromApiResponse(response).toString()).toBe(pdf);
    } else
      await expect(result).rejects.toThrow(
        scenario === 'timeout' ? 'could not retrieve' : 'valid statement',
      );
    expect(calls).toBe(1);
  },
);

test('intercepted Wells Fargo document POST keeps the exact body with the shared HTTP client', async () => {
  const origin = 'https://connect.secure.wellsfargo.com';
  const url = origin + '/edocs/documents/retrieve/synthetic';
  const body = Buffer.from([0, 17, 204, 236, 255]);
  let posted: { method: string; data: Buffer; headers: Record<string, string> } | undefined;
  const page = {
    url: () => origin + '/edocs/statements',
    request: {
      fetch: async (_destination: string, options: typeof posted) => {
        posted = options;
        return {
          status: () => 200,
          statusText: () => '',
          url: () => url,
          headersArray: () => [{ name: 'content-type', value: 'application/pdf' }],
          body: async () => Buffer.from('%PDF-1.7\nSynthetic statement\n%%EOF\n'),
          dispose: async () => {},
        };
      },
    },
  } as unknown as Parameters<typeof wellsFargoArtifactResponse>[0];
  const response = await wellsFargoArtifactResponse(page, 'statement', {
    url,
    method: 'POST',
    bodyBase64: body.toString('base64'),
    headers: { 'content-type': 'application/octet-stream', cookie: 'fixture' },
  });
  expect(response.transport).toBe('authenticated-http');
  expect(posted).toMatchObject({
    method: 'POST',
    data: body,
    headers: { 'content-type': 'application/octet-stream', origin },
  });
  expect(posted?.headers.cookie).toBeUndefined();
});

test('Wells Fargo rejects reuse of a one-time document link across dates before downloading', () => {
  const url = 'https://connect.secure.wellsfargo.com/edocs/documents/retrieve/fixture';
  const statement = { date: '2026-02-28', request: { url, method: 'GET' as const } };
  expect(
    selectWellsFargoStatements([statement, statement], '2026-01-01', '2026-02-28'),
  ).toHaveLength(1);
  expect(() =>
    selectWellsFargoStatements(
      [statement, { date: '2026-01-31', request: { url: url + '#page=2', method: 'GET' } }],
      '2026-01-01',
      '2026-02-28',
    ),
  ).toThrow('different statement dates');
});

test('Wells Fargo can switch statement accounts after an expanded selector survives a preview', async () => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`<button role="combobox" aria-label="Account" aria-expanded="true"
 onclick="this.setAttribute('aria-expanded',String(list.hidden)); list.hidden=!list.hidden">Account</button>
 <div role="option" hidden>Old account ending in 1234</div>
 <div id="list"><div role="option">Checking ending in 1234</div><div role="option">Savings ending in 5555</div></div>`);
    const first = await openWellsFargoStatementAccounts(page);
    expect(await first.accountOptions.count()).toBe(2);
    await first.accountCombobox.click();
    expect(await first.accountOptions.count()).toBe(0);
    const second = await openWellsFargoStatementAccounts(page);
    expect(await second.accountOptions.count()).toBe(2);
  } finally {
    await browser.close();
  }
}, 15000);

const summaryPlan = [
  {
    accountId: 1,
    kind: 'credit-card' as const,
    last4: '1234',
    activityFrom: '2026-01-01',
    activityThrough: '2026-02-01',
    statementFrom: '2026-01-01',
    statementThrough: '2026-02-01',
  },
];
const summaryCard = {
  type: 'credit',
  maskedNumber: '...1234',
  accountProfile: { accountProductName: 'Example Visa' },
  accountId: 'opaque-fixture',
};
function summaryDocument(accounts: unknown[]) {
  const payload = { applicationData: { accountSummary: { accounts } } };
  return `<script>window._wfPayload = ${JSON.stringify(payload)};
  window.otherData = {example:true};</script>`;
}

test('Wells Fargo discovery reads the signed-in response without requiring rendered tiles or another request', async () => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const page = await browser.newPage();
    const visits: string[] = [];
    await page.route('**/*', async (route) => {
      visits.push(route.request().url());
      await route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: summaryDocument([{ type: 'other', maskedNumber: '...5000' }, summaryCard]),
      });
    });
    const start = 'https://connect.secure.wellsfargo.com/accounts/start';
    await page.goto(start);
    expect(await discoverWellsFargoAccounts(page, summaryPlan)).toEqual([
      { kind: 'credit-card', last4: '1234' },
    ]);
    expect(visits).toEqual([start]);
  } finally {
    await browser.close();
  }
}, 10000);

test('Wells Fargo summary fails closed for missing, conflicting or duplicated accounts', () => {
  expect(wellsFargoAccountsFromSummary('<h1>Account Summary</h1>', summaryPlan)).toBeUndefined();
  for (const accounts of [
    [],
    [summaryCard, summaryCard],
    [{ ...summaryCard, type: 'checking' }],
    [{ ...summaryCard, accountProfile: { accountProductName: 'Savings' } }],
  ]) {
    expect(() => wellsFargoAccountsFromSummary(summaryDocument(accounts), summaryPlan)).toThrow(
      'Wells Fargo summary account',
    );
  }
});

test('Wells Fargo stops waiting on a detail timeout even when the account summary stays visible', async () => {
  const origin = 'https://connect.secure.wellsfargo.com';
  const events = new EventEmitter();
  const page = Object.assign(events, {
    url: () => origin + '/accounts/start',
    waitForFunction: async () => ({
      jsonValue: async () => 'authenticated',
      dispose: async () => {},
    }),
    getByRole: () => ({ first: () => ({ waitFor: () => new Promise(() => {}) }) }),
  }) as unknown as Parameters<typeof clickWellsFargoAccountControl>[0];
  const control = {
    getAttribute: async () => '/accounts/start',
    click: async () => {
      events.emit('response', {
        url: () => origin + '/accounts/inquiry/accountdetails/home/fixture',
        status: () => 302,
        headers: () => ({ location: '/accounts/inquiry/error/session_timeout?private=fixture' }),
      });
    },
  } as unknown as Parameters<typeof clickWellsFargoAccountControl>[1];
  await expect(clickWellsFargoAccountControl(page, control)).rejects.toThrow(
    'Your Wells Fargo session expired',
  );
  expect(events.listenerCount('response')).toBe(0);
  expect(page.url()).toBe(origin + '/accounts/start');
  expect(await isWellsFargoAuthenticatedPage(page, 250)).toBe(false);
});

test('Wells Fargo returns an expired saved session to the interactive sign-in flow once', async () => {
  const program = Function(
    `return (${buildWellsFargoBrowserProgram({ accounts: summaryPlan })})`,
  )();
  const events: WellsFargoProgressEvent[] = [];
  const expiry = new Error('expired');
  const bindings = {
    report: (event: WellsFargoProgressEvent) => events.push(event),
    isAuthenticated: async () => true,
    discoverAccounts: async () => summaryPlan,
    mapAccounts: mapWellsFargoAccounts,
    openAccount: async () => {
      throw expiry;
    },
    needsFreshLogin: (error: unknown) => error === expiry,
    safeError: () => 'Expired in interactive session',
  };
  const result = JSON.parse(await program({}, () => {}, bindings));
  expect(result.status).toBe('login-required');
  expect(events.at(-1)).toMatchObject({ step: 'authentication', status: 'waiting' });
  const interactive = JSON.parse(
    await program({}, () => {}, { ...bindings, needsFreshLogin: () => false }),
  );
  expect(interactive).toEqual({ status: 'error', message: 'Expired in interactive session' });
});

test('Wells Fargo ignores stale signed-in navigation on logout and waits for a fresh sign-in', async () => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const page = await browser.newPage();
    const origin = 'https://connect.secure.wellsfargo.com';
    await page.route('**/*', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<h1>Account Summary</h1><a href="/auth/signoff">Sign Off</a>',
      }),
    );
    for (const path of [
      '/auth/logout',
      '/auth/signoff',
      '/accounts/inquiry/error/session_timeout',
    ]) {
      await page.goto(origin + path);
      expect(await isWellsFargoAuthenticatedPage(page, 500)).toBe(false);
    }
    await page.goto(origin + '/accounts/start');
    expect(await isWellsFargoAuthenticatedPage(page, 500)).toBe(true);
    await page.setContent('<h1>You have been signed off</h1><a href="#">Account Summary</a>');
    expect(await isWellsFargoAuthenticatedPage(page, 500)).toBe(false);
    await page.setContent(
      '<h1>Account Summary</h1><div role="alert">Your session has timed out.</div>',
    );
    expect(await isWellsFargoAuthenticatedPage(page, 500)).toBe(false);
    await expect(waitUntilWellsFargoAuthenticated(page, 200)).rejects.toThrow(/timeout/i);
    await page.goto(origin + '/accounts/start');
    await waitUntilWellsFargoAuthenticated(page, 1000);
  } finally {
    await browser.close();
  }
}, 10000);

test('Wells Fargo saves the final statement session only after verified downloads on the bank statement page', async () => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const page = await browser.newPage();
    const origin = 'https://connect.secure.wellsfargo.com';
    const body = '<button role="combobox" aria-label="Account">Checking ending in 1234</button>';
    await page.route('**/*', (route) => route.fulfill({ contentType: 'text/html', body }));
    const checkpoint = () => isWellsFargoAuthenticatedPage(page, 300, 'statement-checkpoint');
    for (const path of ['/edocs/start', '/edocs/home/statements']) {
      await page.goto(origin + path);
      expect(await isWellsFargoAuthenticatedPage(page, 200)).toBe(false);
      expect(await checkpoint()).toBe(true);
      await page.setContent('<select aria-label="Year"><option>2026</option></select>');
      expect(await checkpoint()).toBe(false);
      await page.setContent(body + '<h1>You have been signed off</h1>');
      expect(await checkpoint()).toBe(false);
      await page.setContent(body + '<input type="password">');
      expect(await checkpoint()).toBe(false);
    }
    for (const url of [
      origin + '/accounts/start',
      'https://other.wellsfargo.com/edocs/home',
      origin + '/edocs/start/logout',
    ]) {
      await page.goto(url);
      expect(await checkpoint()).toBe(false);
    }
  } finally {
    await browser.close();
  }
}, 10000);
