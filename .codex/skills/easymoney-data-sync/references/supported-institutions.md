# Supported Institutions

This reference tracks what EasyMoney can currently import. Exact website click paths should be updated as real download runs happen.

## Registered Sync Connectors

The production registry currently includes Bank of America, Fidelity, Vanguard,
Wells Fargo, Sequoia Fund, TIAA, Marcus, and Robinhood mobile exports. Their
authoritative implementations live under `server/app/dataSync/institutions/`
and use shared `server/app/dataSync/` infrastructure. Run them from the Import
page, or use `bun run connector:develop` as described in
`connector-development.md` for authenticated iteration. This skill deliberately
contains no per-institution executable implementations.

The remaining sections describe file-import parser support as well as useful
manual download formats. Parser support does not by itself mean an institution
has a registered live connector, and a registered connector is not proven end
to end until its current app-button run is confirmed and persisted.

## General Catch-Up Order

1. Checking and savings activity CSVs.
2. Credit-card activity CSVs.
3. Brokerage and retirement activity exports.
4. Latest missing monthly or quarterly statements for balances.
5. Import all staged files into EasyMoney, then run `/transactions/review`.

## Bank of America

Supported:
- Activity CSV for checking/savings.
- Statement PDF for checking/savings/credit card.

Useful parser filenames:
- `bofa-checking-1234-2026-01-01-to-2026-06-30.csv`
- `bofa-savings-1234-2026-01-01-to-2026-06-30.csv`
- `bofa-checking-1234-2026-june-statement.pdf`
- `bofa-savings-1234-2026-june-statement.pdf`
- `bofa-credit-card-1234-2026-june-statement.pdf`

Notes:
- Activity CSVs can also be recognized by content when they start with Bank of America export headers.
- Prefer activity CSV for transaction detail.
- Statements provide balance anchors and may include statement-summary rows when exact transaction detail is unavailable.

## Chase

Supported:
- Credit-card activity CSV.

Expected headers:
- `Transaction Date`
- `Post Date`
- `Description`
- `Category`
- `Type`
- `Amount`

Notes:
- Download activity CSV over the desired catch-up window.
- Account mapping may be manual because the parser does not infer a specific account from the CSV alone.

## Wells Fargo

Supported:
- Activity CSV.
- Statement PDF for checking and credit cards.

Useful parser filenames:
- `wells-fargo-checking-1234-2026-01-01-to-2026-06-30.csv`
- `wells-fargo-autograph-visa-1234-2026-01-01-to-2026-06-30.csv`
- `wells-fargo-platinum-card-1234-2026-01-01-to-2026-06-30.csv`
- `wells-fargo-checking-1234-2026-06-30.pdf`
- `wells-fargo-autograph-visa-1234-2026-06-30.pdf`
- `wells-fargo-platinum-card-1234-2026-06-30.pdf`

Generic CSV recognition:
- Headers like `Date, Description, Amount, CHECK #, Status` are supported even without a normalized filename.

Notes:
- If the normalized filename is available, use it to improve account inference.
- Activity exports should overlap safely.
- The connector is hybrid. On sign-in it reads the account inventory from the
  original authenticated `/accounts/start` response when available. A fresh GET
  can redirect without that inventory. Use the rendered tiles only as a fallback
  for discovery. Verify the selected product again on the detail page.
- A visible summary does not prove the session is still valid. A detail request
  can redirect to a session timeout while the heading remains visible. Allow
  interactive sign-in if the retained session fails before any download.
- Account-summary cards can expose rewards SSO links whose accessible text also
  contains an account ending. Those links are not account-detail destinations and
  must be skipped during account discovery.
- On 2026-09-11, a clean production-backed development run reused retained
  authentication headlessly, discovered all three planned accounts, downloaded
  three activity CSVs and eighteen statement PDFs, and parser-validated all
  twenty-one artifacts (530 transactions and 18 balances) with no failed or
  skipped event. This is live-harness evidence, not final app-button evidence.
- The retained-auth probe copies the idle canonical Chrome profile into a private,
  short-lived profile, excluding browser and EasyMoney lease markers, then overlays
  the explicit cookie, local/IndexedDB, and session-storage snapshot. The copy is
  removed after the run. The shared browser layer also checkpoints the query-free
  authenticated Account Summary URL privately and accepts it only on the
  institution start origin; expired authentication still falls back to the login
  URL in a headed browser.
- Wells activity download is a JavaScript-generated `downloadAccountData` XHR, not
  the surrounding HTML form action. Capture that request in memory, abort the
  duplicate browser download, replay it through the authenticated HTTP transport,
  and strictly decode the returned JSON/base64 CSV before parser validation.
- Use the shared HTTP transport once for each verified dated document link or
  intercepted retrieval request. Consume an existing browser response as-is.
  Never retry a one-time URL.
- Account-detail navigation and date controls still generate the activity
  request. A direct detail GET did not reproduce the site's JSON response.
  Compare the request order and header names in a fresh authenticated session
  before replacing those controls. Statement account and period selection still
  generate the list requests. Verify how their account, period and document
  keys correspond to the summary and dated PDFs before replacing the picker.
- A December 2026 production harness run validated every planned CSV and PDF
  through authenticated HTTP, including statements across account switches.
  No logout request was observed while closing Chrome. The next browser's
  summary request redirected to session timeout and then logout. The first
  run skipped its final session save because the statement center lacked the
  summary header. Only allow that page's account selector to support a final
  save after successful statement validation. Test immediate reuse separately
  from successful downloads, keeping the initial summary URL for resume.

## Vanguard

Supported:
- Activity CSV.
- Activity PDF.
- Statement PDF.

Useful parser filenames:
- `vanguard-current-brokerage-2026-01-01-to-2026-06-30-activity-1234.csv`
- `vanguard-1234-2026-01-01-to-2026-06-30-transaction-history.pdf`
- `vanguard-1234-2026-06-30-statement.pdf`
- `2026-06-30-Brokerage---Account.pdf`
- `2026-06-30-Roth-IRA---Account.pdf`
- `2026-06-30-Trad-IRA---Account.pdf`

Notes:
- The registered connector downloads parser-validated activity CSVs and
  statement PDFs. In December 2026 the download center moved under
  `/usa/ofu-open-fin-exchange-webapp/`. Its old welcome route redirects,
  but its old accounts endpoint can return an HTML error with status 200.
  Resolve the welcome page, accounts GET and activity POST against the same
  base. Preserve the separate statement API routes.
- A live production connector retry in a manually authenticated session
  validated both activity and statement files using browser-hosted HTTP.
  A fresh browser still required sign-in. The app's Catch up action is a
  separate verification step.
- Manual import also recognizes `customActivityReport.pdf` and transaction
  history PDFs with Vanguard content.
- Download activity for transaction detail and statements for balances.

## Fidelity

Supported:
- Fidelity 401(k) HTML statement.
- Fidelity NetBenefits PDF statement.
- Fidelity portfolio PDF statement.
- Fidelity investment report PDF.

Useful parser filenames:
- `fidelity-401k-examplepayroll-2026-06.html`
- `2026-06-June-ExampleCo-401k-Fidelity-NetBenefits-Statement.pdf`
- `2026-06-Account-Fidelity-Statement.pdf`
- `June-2026-Account-Fidelity-Statement.pdf`
- `fidelity-Z123-2026-06-30.pdf`

Notes:
- Prefer current PDF statements where available.
- The HTML parser exists for a specific 401(k) statement export shape.
- Investment reports may include RSU/ESPP/tax journal activity plus account value.

## Merrill

Supported:
- Activity CSV.
- CMA statement PDF.

Useful parser filenames:
- `merrill-activity-2026.csv`
- `SettledActivity_010126_063026.csv`
- `merrill-statement-2026-STMT_06302026_XXXXX12345_CMAEdge.pdf`

Notes:
- Activity CSV is preferred for transactions.
- Statement PDF can emit net cash flow summaries when detailed activity is not available.

## Morgan Stanley

Supported:
- Activity PDF.
- Statement PDF.

Useful parser filenames:
- `AllActivity.pdf`
- `morgan-stanley-1234-2026-06-30-statement.pdf`

Notes:
- `AllActivity.pdf` is the activity export parser.
- Statement parser handles monthly statements and intentionally skips annual/consolidated aggregate statements in some cases.

## TIAA

Supported:
- Activity CSV.
- Statement PDF.

Useful parser filenames:
- `tiaa-retirement-annuity-2026.csv`
- `tiaa-retirement-annuity-current-year-2026.csv`
- `tiaa-2026-06-30-retirement-q2-2026-1234.pdf`

Expected activity CSV header:
- `Date,AccountId,Action,Security,Price,Quantity,Amount,Text,Memo,Commission`

Notes:
- Activity CSV is useful for contributions and transfers.
- Statement PDF provides retirement balance anchors.

## Marcus

Supported:
- Online savings statement PDF.

Useful parser filename:
- `marcus-online-savings-1234-2026-06-30-statement.pdf`

Notes:
- Statements include activity and ending balance.

## Robinhood

Supported:
- Brokerage statement PDF.
- Banking activity CSV and monthly statement PDF.
- Robinhood Gold Card activity CSV and monthly statement PDF.
- Online Gold Card activity and current balance through the `robinhood-credit` connector.

Useful parser filenames:
- `robinhood-1234-2026-06-30-statement.pdf`
- UUID-style Robinhood statement PDFs are also recognized.
- UUID-style banking CSVs with `Date,Description,Amount` are recognized.
- Mobile bank statements named `Bank Statement ...pdf` are recognized by content.
- Mobile Gold Card statements named `Credit Statement ...pdf` are recognized by content.

Credit-card CSV expected headers:
- `Date`
- `Time`
- `Cardholder`
- `Amount`
- `Points`
- `Balance`
- `Status`
- `Type`
- `Merchant`
- `Description`

Notes:
- Statement parser recognizes individual investing and consolidated IRA statements by content.
- Online Gold Card sync uses first-party browser login/MFA followed by authenticated HTTP. Its first connection discovers the account before a local account exists; account mapping and import confirmation remain explicit.
- The current online connector supports one discovered card account. Historical PDF downloading is not verified; manual statement imports remain supported. The live harness passed with original-response JSON, but the user app-button/import gate is still pending.
- Robinhood Banking remains a mobile-export workflow. Its connector scans `EASYMONEY_ROBINHOOD_EXPORT_DIR`, or the current user's Downloads folder when unset. Credit-card exports remain available through ordinary file import.
- For manual exports, use activity CSV for transaction detail and monthly statement PDF for its closing balance. The local Banking connector selects the newest banking activity export and statements whose balance dates are missing.
- Gold Card activity imports only rows whose status is `Posted`; pending and declined rows are ignored.
- Banking and credit-card CSVs do not carry account numbers, so each account type must map to one unambiguous local Robinhood account. Statement account suffixes are used when available.

## Sequoia Fund

Supported:
- Activity CSV from History.
- Statement PDF.

Useful parser filename:
- `sequoia-fund-account-<account-token>-activity-YYYY-MM-DD-to-YYYY-MM-DD.csv`
- `sequoia-fund-account-<account-token>-YYYY-MM-DD-statement-<document-token>.pdf`

Notes:
- Each connector run targets one local Sequoia Fund account/login and requires exactly one login-level portfolio group from `portfolioJSON`.
- Activity is requested once at the aggregate portfolio level with direct history JSON and CSV HTTP requests; rendered dropdown entries are not treated as accounts or automation targets.
- The aggregate activity export and all statements retain the selected local account's canonical identity.
- Statements provide balance and purchase activity.

## Other CSV Profiles

Supported by legacy profile shape:
- American Express Credit Card CSV.
- Apple Card CSV.
- Capital One CSV.
- Citi CSV.
- Robinhood Credit Card CSV.

Notes:
- These are header-based parsers. If preview requires mapping, save the custom mapping only when the header shape is stable.
- American Express requires a filename containing `amex` or `american express`.
