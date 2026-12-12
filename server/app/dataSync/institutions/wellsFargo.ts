import { mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, extname, resolve } from 'node:path';

import { wellsFargoActivityParser } from '../../importParsers/wellsFargoActivity.ts';
import { wellsFargoStatementParser } from '../../importParsers/wellsFargoStatement.ts';
import {
  decodeInstitutionBrowserProgramResult,
  deliverHeadedBrowserWindow,
  runInstitutionBrowserProgram,
} from '../browserSession.ts';
import {
  browserNativeResponseBody,
  browserNativeResponseOk,
  runBrowserNativeRequest,
  safeBrowserRequestHeaders,
  type BrowserNativeResponse,
} from '../browserRequest.ts';
import type { Download, Frame, Locator, Page, Request, Response, Route } from 'playwright';
import { runAuthenticatedHttpRequest } from '../authenticatedHttp.ts';

const LOGIN_URL = 'https://connect.secure.wellsfargo.com/auth/login/present';
const ACCOUNT_SUMMARY_URL = 'https://connect.secure.wellsfargo.com/accounts/start';
const accountSummaryOrigin = new URL(ACCOUNT_SUMMARY_URL).origin;
const accountSummaryUrls = new WeakMap<Page, string>();
const DEFAULT_SESSION = 'wells-fargo-catchup';
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const ACTIVITY_FILENAME =
  /^wells-fargo-(checking|savings|credit-card)-(\d{4})-(\d{4}-\d{2}-\d{2})-to-(\d{4}-\d{2}-\d{2})\.csv$/i;
const STATEMENT_FILENAME =
  /^wells-fargo-(checking|savings|credit-card)-(\d{4})-(\d{4}-\d{2}-\d{2})\.pdf$/i;
const STATEMENT_PATH_PREFIX = '/edocs/documents/retrieve/';
const statementDialogSelector = '[role="dialog"], [aria-modal="true"], dialog[open]';
const visibleStatementDialog = `:is(${statementDialogSelector}):visible`;
const MAX_STATEMENT_BYTES = 25_000_000;
const AUTHENTICATION_PROBE_TIMEOUT_MS = 10_000;

export type WellsFargoAccountKind = 'checking' | 'savings' | 'credit-card';
export type WellsFargoArtifactKind = 'activity' | 'statement';
export type WellsFargoProgressStatus = 'started' | 'waiting' | 'completed' | 'skipped' | 'failed';
type WellsFargoDownloadTransport = 'authenticated-http' | 'browser-http' | 'browser-capture';

export interface WellsFargoAccountIdentity {
  kind: WellsFargoAccountKind;
  last4: string;
}

export interface WellsFargoRemoteAccount extends WellsFargoAccountIdentity {
  detailUrl?: string;
}

export interface WellsFargoSyncAccount extends WellsFargoAccountIdentity {
  accountId: number;
  activityFrom: string;
  activityThrough: string;
  statementFrom: string;
  statementThrough: string;
}

export interface WellsFargoMappedAccount {
  remote: WellsFargoRemoteAccount;
  planned: WellsFargoSyncAccount;
}

export interface WellsFargoAccountCandidate {
  label: string;
  destination?: string;
  observedKind?: WellsFargoAccountKind;
  detailUrl?: string;
}

export interface WellsFargoStatementCandidate {
  date: string;
  request: WellsFargoApiRequest;
  capturedResponse?: BrowserNativeResponse;
  verification?: 'observed-document-response';
}

export interface WellsFargoFormSnapshot {
  action: string;
  method: string;
  fields: Array<[string, string]>;
}

export interface WellsFargoApiRequest {
  url: string;
  method: 'GET' | 'POST';
  headers?: Record<string, string>;
  bodyBase64?: string;
  body?: string;
}

export interface WellsFargoValidatedArtifact {
  statementTotalsValidation?: 'passed' | 'unavailable';
  fileName: string;
  path: string;
  kind: WellsFargoArtifactKind;
  account: WellsFargoAccountIdentity;
  coveredFrom: string;
  coveredThrough: string;
  byteLength: number;
  transactionCount: number;
  balanceCount: number;
}

export interface WellsFargoDownloadedArtifact extends WellsFargoValidatedArtifact {
  accountId: number;
}

export interface WellsFargoUnavailableArtifact {
  accountId: number;
  kind: WellsFargoArtifactKind;
  account: WellsFargoAccountIdentity;
}

export interface WellsFargoSyncResult {
  accounts: WellsFargoAccountIdentity[];
  artifacts: WellsFargoDownloadedArtifact[];
  unavailable: WellsFargoUnavailableArtifact[];
}

export interface WellsFargoSyncConfig {
  outputDir: string;
  accounts: WellsFargoSyncAccount[];
  session?: string;
  profilePath?: string;
  headless?: boolean;
}

export interface WellsFargoProgressEvent {
  step:
    | 'sync'
    | 'authentication'
    | 'browser-window'
    | 'account-discovery'
    | 'capability-discovery'
    | 'activity-metadata'
    | 'activity-download'
    | 'activity-validation'
    | 'statement-metadata'
    | 'statement-download'
    | 'statement-validation';
  status: WellsFargoProgressStatus;
  timestamp: string;
  message: string;
  elapsedMs?: number;
  accountIndex?: number;
  accountCount?: number;
  discoveredAccountCount?: number;
  artifactIndex?: number;
  artifactCount?: number;
  accountKind?: WellsFargoAccountKind;
  artifactKind?: WellsFargoArtifactKind;
  transport?: WellsFargoDownloadTransport;
  byteLength?: number;
  transactionCount?: number;
  balanceCount?: number;
  parserValidated?: boolean;
  statementTotalsValidation?: 'passed' | 'unavailable';
  diagnostic?: string;
  unavailableArtifactCount?: number;
}

export type WellsFargoProgressReporter = (event: WellsFargoProgressEvent) => void;
export type WellsFargoProgressInput = Omit<WellsFargoProgressEvent, 'timestamp' | 'elapsedMs'>;

export function createWellsFargoProgress(
  onProgress: WellsFargoProgressReporter,
  clock: () => number = () => performance.now(),
  timestamp: () => string = () => new Date().toISOString(),
) {
  const started = new Map<string, number>();
  return (event: WellsFargoProgressInput): void => {
    const key = [event.step, event.accountIndex ?? 0, event.artifactIndex ?? 0].join(':');
    const now = clock();
    if (event.status === 'started') started.set(key, now);
    const began = started.get(key);
    onProgress({
      ...event,
      timestamp: timestamp(),
      ...(event.status !== 'started' && began !== undefined
        ? { elapsedMs: Math.round(now - began) }
        : {}),
    });
    if (event.status !== 'started') started.delete(key);
  };
}

type ArtifactIdentityPlan = {
  fileName: string;
  path: string;
  kind: WellsFargoArtifactKind;
  account: WellsFargoAccountIdentity;
  coveredFrom: string;
  coveredThrough: string;
};

type ArtifactPlan = ArtifactIdentityPlan & {
  accountId: number;
};

type ArtifactDownload = ArtifactPlan & {
  byteLength: number;
  transport?: WellsFargoDownloadTransport;
};

type AccountCapabilities = {
  activity: boolean;
  statements: boolean;
};

type BrowserResult = {
  accounts: WellsFargoAccountIdentity[];
  artifacts: WellsFargoDownloadedArtifact[];
  unavailable: WellsFargoUnavailableArtifact[];
};

function wellsFargoBrowserBindings(
  outputDir: string,
  onProgress: WellsFargoProgressReporter,
  headless = true,
) {
  return {
    accountCapabilities: wellsFargoAccountCapabilities,
    discoverAccounts: discoverWellsFargoAccounts,
    openStatements: openWellsFargoStatements,
    discoverStatements: (
      page: Page,
      account: WellsFargoAccountIdentity,
      from: string,
      through: string,
    ) =>
      discoverWellsFargoStatements(
        page,
        account,
        from,
        through,
        headless
          ? undefined
          : async (blockedPage) => {
              await deliverHeadedBrowserWindow(blockedPage, blockedPage.context(), {
                headless: false,
              });
              onProgress({
                step: 'statement-metadata',
                status: 'waiting',
                timestamp: new Date().toISOString(),
                message:
                  'Dismiss the dialog blocking statements in Wells Fargo’s Chrome window. The update will continue automatically.',
              });
            },
      ),
    downloadArtifact: (
      page: Page,
      plan: ArtifactPlan,
      request: WellsFargoApiRequest,
      capturedResponse?: BrowserNativeResponse,
    ) => downloadWellsFargoArtifact(page, outputDir, plan, request, capturedResponse),
    needsFreshLogin: (error: unknown) => headless && error instanceof WellsFargoSessionExpired,
    isAuthenticated: isWellsFargoAuthenticatedPage,
    mapAccounts: mapWellsFargoAccounts,
    openAccount: openWellsFargoAccount,
    prepareActivityRequest: prepareWellsFargoActivityRequest,
    report: createWellsFargoProgress(onProgress),
    safeError: safeWellsFargoDiagnostic,
    validateArtifact: validateDownloadedWellsFargoArtifact,
  };
}

function assertDate(value: string, label: string): void {
  if (!DATE.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) {
    throw new Error(`${label} must use YYYY-MM-DD`);
  }
}

function assertDateRange(from: string, through: string): void {
  assertDate(from, 'Wells Fargo start date');
  assertDate(through, 'Wells Fargo end date');
  if (from > through) throw new Error('Wells Fargo start date must not follow its end date');
}

function asWellsFargoUrl(value: string, base?: string): URL {
  const url = new URL(value, base);
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    !/(?:^|\.)wellsfargo\.com$/i.test(url.hostname)
  ) {
    throw new Error('Wells Fargo supplied an invalid API destination');
  }
  return url;
}

export function wellsFargoStatementDocumentUrl(value: string, pageUrl: string): string | null {
  try {
    const pageOrigin = asWellsFargoUrl(pageUrl).origin;
    const destination = asWellsFargoUrl(value, pageUrl);
    return destination.origin === pageOrigin &&
      destination.pathname.startsWith(STATEMENT_PATH_PREFIX)
      ? destination.toString()
      : null;
  } catch {
    return null;
  }
}

export async function restoreWellsFargoStatementPage(
  page: Pick<Page, 'goBack' | 'goto' | 'isClosed' | 'url'>,
  statementPageUrl: string,
): Promise<boolean> {
  const expected = asWellsFargoUrl(statementPageUrl);
  const isExpectedPage = () => {
    try {
      const current = asWellsFargoUrl(page.url());
      return current.origin === expected.origin && current.pathname === expected.pathname;
    } catch {
      return false;
    }
  };
  if (page.isClosed()) return false;
  if (isExpectedPage()) return true;
  await page.goBack({ waitUntil: 'domcontentloaded', timeout: 10_000 }).catch(() => null);
  if (page.isClosed()) return false;
  if (isExpectedPage()) return true;
  await page
    .goto(expected.toString(), { waitUntil: 'domcontentloaded', timeout: 30_000 })
    .catch(() => null);
  return !page.isClosed() && isExpectedPage();
}

function accountKindFromLabel(label: string): WellsFargoAccountKind | null {
  if (/\b(?:savings|money market)\b/i.test(label)) return 'savings';
  if (/\bchecking\b/i.test(label)) return 'checking';
  if (/\b(?:credit\s*card|card|visa|mastercard|american express|amex)\b/i.test(label))
    return 'credit-card';
  return null;
}

export function wellsFargoAccountLast4FromLabel(label: string): string | null {
  return (
    label.match(
      /(?:account(?: number)? ending in|ending in|[x*\u2022.\u2026-]{2,})[\s.\u2026\u2022*x-]*(\d{4})(?!\d)/i,
    )?.[1] ?? null
  );
}

export function parseWellsFargoAccountCandidates(
  candidates: WellsFargoAccountCandidate[],
  baseUrl = LOGIN_URL,
): WellsFargoRemoteAccount[] {
  const accounts = new Map<string, WellsFargoRemoteAccount>();
  for (const candidate of candidates) {
    const kind = candidate.observedKind ?? accountKindFromLabel(candidate.label);
    if (!kind) continue;
    const last4 = wellsFargoAccountLast4FromLabel(candidate.label);
    if (!last4)
      throw new Error('A supported Wells Fargo account did not expose its last four digits');
    if (candidate.destination) asWellsFargoUrl(candidate.destination, baseUrl);
    const identity = `${kind}:${last4}`;
    if (accounts.has(identity)) {
      throw new Error(`Multiple Wells Fargo ${kind} accounts have an ambiguous routing identity`);
    }
    accounts.set(identity, {
      kind,
      last4,
      ...(candidate.detailUrl && { detailUrl: candidate.detailUrl }),
    });
  }
  if (accounts.size === 0)
    throw new Error('Wells Fargo did not expose a supported checking, savings, or card account');
  return [...accounts.values()];
}

export function validateWellsFargoSyncAccounts(plannedAccounts: WellsFargoSyncAccount[]): void {
  const identities = new Set<string>();
  const accountIds = new Set<number>();
  for (const account of plannedAccounts) {
    if (!Number.isInteger(account.accountId) || account.accountId <= 0) {
      throw new Error('A planned Wells Fargo account has an invalid local identity');
    }
    if (accountIds.has(account.accountId)) {
      throw new Error('Multiple planned Wells Fargo accounts use the same local identity');
    }
    accountIds.add(account.accountId);
    assertDateRange(account.activityFrom, account.activityThrough);
    assertDateRange(account.statementFrom, account.statementThrough);
    const identity = `${account.kind}:${account.last4}`;
    if (identities.has(identity)) {
      throw new Error('Multiple planned Wells Fargo accounts have an ambiguous routing identity');
    }
    identities.add(identity);
  }
}

export function mapWellsFargoAccounts(
  remoteAccounts: WellsFargoRemoteAccount[],
  plannedAccounts: WellsFargoSyncAccount[],
): WellsFargoMappedAccount[] {
  validateWellsFargoSyncAccounts(plannedAccounts);
  return plannedAccounts.map((planned) => {
    const matches = remoteAccounts.filter(
      (remote) => remote.kind === planned.kind && remote.last4 === planned.last4,
    );
    if (matches.length !== 1) {
      throw new Error('A planned Wells Fargo account is unavailable in the authenticated login');
    }
    return { remote: matches[0]!, planned };
  });
}

export function wellsFargoActivityRequestFromForm(
  snapshot: WellsFargoFormSnapshot,
  baseUrl: string,
): WellsFargoApiRequest {
  const url = asWellsFargoUrl(snapshot.action, baseUrl);
  const method = snapshot.method.toUpperCase();
  if (method !== 'GET' && method !== 'POST') {
    throw new Error('Wells Fargo activity form did not use a supported HTTP method');
  }
  const params = new URLSearchParams();
  for (const [name, value] of snapshot.fields) {
    if (!name) throw new Error('Wells Fargo activity form contained an unnamed field');
    params.append(name, value);
  }
  if (method === 'GET') {
    for (const [name, value] of params) url.searchParams.append(name, value);
    return { url: url.toString(), method };
  }
  return { url: url.toString(), method, body: params.toString() };
}

export function isWellsFargoActivityDownloadRequest(
  request: Pick<Request, 'method' | 'postData' | 'resourceType' | 'url'>,
): boolean {
  if (
    request.method().toUpperCase() !== 'POST' ||
    !['fetch', 'xhr'].includes(request.resourceType())
  )
    return false;
  try {
    asWellsFargoUrl(request.url());
  } catch {
    return false;
  }
  return /\bdownloadAccountData\b/.test(request.postData() ?? '');
}

function isWellsFargoReplayableStatementRequest(
  request: Pick<Request, 'method' | 'resourceType' | 'url'>,
  pageUrl: string,
): boolean {
  const method = request.method().toUpperCase();
  if (
    (method !== 'GET' && method !== 'POST') ||
    !['document', 'fetch', 'xhr'].includes(request.resourceType())
  )
    return false;
  try {
    const destination = asWellsFargoUrl(request.url());
    return destination.origin === asWellsFargoUrl(pageUrl).origin;
  } catch {
    return false;
  }
}

export function isWellsFargoStatementDownloadRequest(
  request: Pick<Request, 'method' | 'resourceType' | 'url'>,
  pageUrl: string,
): boolean {
  return (
    isWellsFargoReplayableStatementRequest(request, pageUrl) &&
    wellsFargoStatementDocumentUrl(request.url(), pageUrl) !== null
  );
}

function wellsFargoDocumentUrlsFromJson(body: Buffer, pageUrl: string): string[] {
  let payload: unknown;
  try {
    payload = JSON.parse(body.toString('utf8'));
  } catch {
    return [];
  }
  const pageOrigin = asWellsFargoUrl(pageUrl).origin;
  const urls = new Set<string>();
  let visited = 0;
  const inspect = (value: unknown, depth: number): void => {
    if (depth > 12 || visited >= 10_000) return;
    visited += 1;
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (!/^https:\/\/|^\//i.test(trimmed)) return;
      try {
        const destination = asWellsFargoUrl(trimmed, pageUrl);
        if (
          destination.origin === pageOrigin &&
          /statement|document|edocs|retrieve|download|pdf/i.test(destination.pathname)
        ) {
          urls.add(destination.toString());
        }
      } catch {
        // Ignore values that are not same-institution document URLs.
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) inspect(item, depth + 1);
      return;
    }
    if (value && typeof value === 'object') {
      for (const item of Object.values(value)) inspect(item, depth + 1);
    }
  };
  inspect(payload, 0);
  return [...urls];
}

function monthNumber(value: string): string | null {
  const month = value.slice(0, 3).toLowerCase();
  return (
    (
      {
        jan: '01',
        feb: '02',
        mar: '03',
        apr: '04',
        may: '05',
        jun: '06',
        jul: '07',
        aug: '08',
        sep: '09',
        oct: '10',
        nov: '11',
        dec: '12',
      } as Record<string, string>
    )[month] ?? null
  );
}

export function wellsFargoDateFromText(value: string): string | null {
  const iso = value.match(/\b(20\d{2})-(\d{2})-(\d{2})\b/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const numeric = value.match(/\b(\d{1,2})[/-](\d{1,2})[/-](\d{2}|\d{4})\b/);
  if (numeric) {
    const year = numeric[3]!.length === 2 ? `20${numeric[3]}` : numeric[3]!;
    return `${year}-${numeric[1]!.padStart(2, '0')}-${numeric[2]!.padStart(2, '0')}`;
  }
  const named = value.match(
    /\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+(\d{1,2}),?\s+(20\d{2})\b/i,
  );
  const month = named ? monthNumber(named[1]!) : null;
  return named && month ? `${named[3]}-${month}-${named[2]!.padStart(2, '0')}` : null;
}

export function wellsFargoStatementDateTextVariants(value: string): string[] {
  assertDate(value, 'Wells Fargo statement date');
  const [year, month, day] = value.split('-') as [string, string, string];
  const monthIndex = Number(month) - 1;
  const dayNumber = Number(day);
  const fullMonth = [
    'January',
    'February',
    'March',
    'April',
    'May',
    'June',
    'July',
    'August',
    'September',
    'October',
    'November',
    'December',
  ][monthIndex]!;
  const shortMonth = fullMonth.slice(0, 3);
  return [
    ...new Set(
      [
        value,
        `${month}/${day}/${year}`,
        `${Number(month)}/${dayNumber}/${year}`,
        `${month}/${day}/${year.slice(-2)}`,
        `${Number(month)}/${dayNumber}/${year.slice(-2)}`,
        `${fullMonth} ${dayNumber}, ${year}`,
        `${fullMonth} ${dayNumber} ${year}`,
        `${shortMonth} ${dayNumber}, ${year}`,
        `${shortMonth} ${dayNumber} ${year}`,
      ].map((variant) => variant.toLowerCase()),
    ),
  ];
}

export function selectWellsFargoStatements(
  candidates: WellsFargoStatementCandidate[],
  from: string,
  through: string,
): WellsFargoStatementCandidate[] {
  assertDateRange(from, through);
  const byDate = new Map<string, WellsFargoStatementCandidate>();
  const dateByLink = new Map<string, string>();
  const requestIdentity = (request: WellsFargoApiRequest) =>
    JSON.stringify({
      url: request.url,
      method: request.method,
      headers: Object.entries(request.headers ?? {})
        .map(([name, value]) => [name.toLowerCase(), value] as const)
        .sort(([left], [right]) => left.localeCompare(right)),
      bodyBase64: request.bodyBase64 ?? null,
      body: request.body ?? null,
    });
  for (const candidate of candidates) {
    assertDate(candidate.date, 'Wells Fargo statement date');
    const destination = asWellsFargoUrl(candidate.request.url);
    if (
      !destination.pathname.startsWith(STATEMENT_PATH_PREFIX) &&
      candidate.verification !== 'observed-document-response'
    ) {
      throw new Error('Wells Fargo statement metadata did not expose the verified document API');
    }
    if (candidate.request.method !== 'GET' && candidate.request.method !== 'POST') {
      throw new Error('Wells Fargo statement metadata used an unsupported document method');
    }
    if (!candidate.capturedResponse && candidate.request.method === 'GET') {
      destination.hash = '';
      const prior = dateByLink.get(destination.href);
      if (prior && prior !== candidate.date)
        throw new Error('Wells Fargo assigned a single document link to different statement dates');
      dateByLink.set(destination.href, candidate.date);
    }
    const normalized = {
      ...candidate,
      request: { ...candidate.request, url: destination.toString() },
    };
    const existing = byDate.get(candidate.date);
    if (existing && requestIdentity(existing.request) !== requestIdentity(normalized.request)) {
      throw new Error('Wells Fargo exposed multiple statement documents for one account and date');
    }
    byDate.set(candidate.date, existing ?? normalized);
  }
  return selectWellsFargoStatementWindow([...byDate.values()], from, through);
}

function selectWellsFargoStatementWindow<T extends { date: string }>(
  candidates: T[],
  from: string,
  through: string,
): T[] {
  assertDateRange(from, through);
  for (const candidate of candidates) assertDate(candidate.date, 'Wells Fargo statement date');
  const all = [...candidates].sort((left, right) => left.date.localeCompare(right.date));
  const selected = all.filter((candidate) => candidate.date >= from && candidate.date <= through);
  const opening = all.filter((candidate) => candidate.date < from).at(-1);
  if (opening) selected.unshift(opening);
  return selected;
}

export function wellsFargoArtifactPlanFromFilename(path: string): ArtifactIdentityPlan | null {
  const fileName = basename(path);
  const activity = fileName.match(ACTIVITY_FILENAME);
  if (activity) {
    return {
      fileName,
      path: resolve(path),
      kind: 'activity',
      account: { kind: activity[1]!.toLowerCase() as WellsFargoAccountKind, last4: activity[2]! },
      coveredFrom: activity[3]!,
      coveredThrough: activity[4]!,
    };
  }
  const statement = fileName.match(STATEMENT_FILENAME);
  if (statement) {
    return {
      fileName,
      path: resolve(path),
      kind: 'statement',
      account: { kind: statement[1]!.toLowerCase() as WellsFargoAccountKind, last4: statement[2]! },
      coveredFrom: statement[3]!,
      coveredThrough: statement[3]!,
    };
  }
  return null;
}

function parsedAccountLast4(account?: string | null): string | null {
  return account?.match(/(\d{4})(?!.*\d)/)?.[1] ?? null;
}

function assertParsedAccount(
  expected: WellsFargoAccountIdentity,
  records: Array<{ account?: string | null }>,
): void {
  const last4s = [
    ...new Set(
      records
        .map((record) => parsedAccountLast4(record.account))
        .filter((value): value is string => Boolean(value)),
    ),
  ];
  if (records.length > 0 && (last4s.length !== 1 || last4s[0] !== expected.last4)) {
    throw new Error('Wells Fargo parser output did not match the artifact routing identity');
  }
}

export async function validateWellsFargoArtifact(
  path: string,
): Promise<WellsFargoValidatedArtifact> {
  const plan = wellsFargoArtifactPlanFromFilename(path);
  if (!plan) throw new Error('Wells Fargo artifact filename is not account-identifiable');
  if (extname(path).toLowerCase() !== (plan.kind === 'activity' ? '.csv' : '.pdf')) {
    throw new Error('Wells Fargo artifact extension does not match its artifact type');
  }
  const metadata = await stat(path);
  const minimumBytes = plan.kind === 'activity' ? 32 : 100;
  if (!metadata.isFile() || metadata.size < minimumBytes) {
    throw new Error('Wells Fargo artifact is empty or too small');
  }
  const bytes = await readFile(path);
  if (plan.kind === 'activity') {
    if (bytes.includes(0)) throw new Error('Wells Fargo activity contains binary data');
    const text = new TextDecoder().decode(bytes);
    if (!text.includes(',') || !/[\r\n]/.test(text))
      throw new Error('Wells Fargo activity does not have CSV text magic');
    if (
      !wellsFargoActivityParser.matches({
        fileName: plan.fileName,
        headers: [],
        sample: text.slice(0, 4096),
      })
    ) {
      throw new Error('Wells Fargo activity did not match the EasyMoney parser');
    }
    const parsed = await wellsFargoActivityParser.parse({
      fileName: plan.fileName,
      filePath: path,
      headers: [],
      rows: [],
      text,
    });
    const transactions = parsed.transactions.filter((value): value is NonNullable<typeof value> =>
      Boolean(value),
    );
    assertParsedAccount(plan.account, transactions);
    return {
      ...plan,
      byteLength: metadata.size,
      transactionCount: transactions.length,
      balanceCount: parsed.balances.length,
    };
  }

  if (bytes.subarray(0, 5).toString('ascii') !== '%PDF-') {
    throw new Error('Wells Fargo statement does not have PDF magic');
  }
  if (!wellsFargoStatementParser.matches({ fileName: plan.fileName, headers: [], sample: '' })) {
    throw new Error('Wells Fargo statement did not match the EasyMoney parser');
  }
  const parsed = await wellsFargoStatementParser.parse({
    fileName: plan.fileName,
    filePath: path,
    headers: [],
    rows: [],
    text: '',
  });
  const transactions = parsed.transactions.filter((value): value is NonNullable<typeof value> =>
    Boolean(value),
  );
  const records = [...transactions, ...parsed.balances];
  assertParsedAccount(plan.account, records);
  if (parsed.balances.length === 0)
    throw new Error('Wells Fargo statement parser returned no balance anchor');
  const totalsPassed = parsed.balances.every((balance) => {
    const evidence = balance.raw?.statementValidation;
    return (
      typeof evidence === 'object' &&
      evidence !== null &&
      'status' in evidence &&
      evidence.status === 'passed'
    );
  });
  return {
    ...plan,
    statementTotalsValidation: totalsPassed ? 'passed' : 'unavailable',
    byteLength: metadata.size,
    transactionCount: transactions.length,
    balanceCount: parsed.balances.length,
  };
}

// The SPA can keep its signed-in header after the server has ended the
// session. Do not let a final checkpoint overwrite the pre-sync snapshot.
const expiredWellsFargoPages = new WeakSet<Page>();

// Runs in Chrome. Probes return immediately on sign-out, while the interactive
// login waiter keeps waiting for a new authenticated page.
function wellsFargoAuthenticationState(mode: 'interactive' | 'probe' | 'statement-checkpoint') {
  const signedOut = mode === 'interactive' ? null : 'login-required';
  if (
    !/(?:^|\.)wellsfargo\.com$/i.test(location.hostname) ||
    /\/(?:sign[-_]?(?:off|out)|log[-_]?(?:off|out)|session[-_]?(?:timeout|expired))(?:\/|$)/i.test(
      location.pathname,
    )
  )
    return signedOut;
  const visible = (element: Element) => {
    const style = getComputedStyle(element);
    return (
      style.display !== 'none' &&
      style.visibility !== 'hidden' &&
      element.getClientRects().length > 0
    );
  };
  if (
    Array.from(
      document.querySelectorAll('input[type="password"], input[autocomplete="username"]'),
    ).some(visible)
  )
    return signedOut;
  const labels = (selector: string) =>
    Array.from(document.querySelectorAll(selector))
      .filter(visible)
      .map((element) => element.textContent?.replace(/\s+/g, ' ').trim() ?? '');
  if (
    labels('h1, h2, [role="alert"], [role="dialog"]').some((text) =>
      /\b(?:you(?:'ve|\u2019ve| have| are| were) (?:been )?(?:successfully )?(?:signed|logged) (?:off|out)|your session (?:has )?(?:expired|ended|timed out))\b/i.test(
        text,
      ),
    )
  )
    return signedOut;
  // The statement center lacks the summary header. Only the final checkpoint
  // after successful statement validation can use its visible account selector.
  if (
    mode === 'statement-checkpoint' &&
    location.origin === 'https://connect.secure.wellsfargo.com' &&
    /^\/edocs\/(?:start|home)(?:\/|$)/.test(location.pathname)
  )
    return 'statement-page';
  return labels('h1, h2, a').some((text) => /^(?:Account Summary|Sign Off|Sign Out)$/i.test(text))
    ? 'authenticated'
    : null;
}

export async function isWellsFargoAuthenticatedPage(
  page: Page,
  timeoutMs = AUTHENTICATION_PROBE_TIMEOUT_MS,
  mode: 'probe' | 'statement-checkpoint' = 'probe',
): Promise<boolean> {
  if (expiredWellsFargoPages.has(page) || !isWellsFargoOrigin(page.url())) return false;

  const deadline = Date.now() + Math.max(1, timeoutMs);
  for (let attempt = 0; ; attempt += 1) {
    try {
      const state = await page.waitForFunction(wellsFargoAuthenticationState, mode, {
        timeout: Math.max(1, deadline - Date.now()),
      });
      try {
        const result = await state.jsonValue();
        if (result === 'statement-page') {
          return (await wellsFargoStatementAccountSelector(page).count()) === 1;
        }
        return result === 'authenticated';
      } finally {
        await state.dispose();
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const navigationRace =
        /execution context was destroyed|cannot find context with specified id/i.test(message);
      if (!navigationRace || attempt >= 4 || Date.now() >= deadline || page.isClosed())
        return false;
      await page
        .waitForLoadState('domcontentloaded', {
          timeout: Math.max(1, deadline - Date.now()),
        })
        .catch(() => {});
    }
  }
}

export async function waitUntilWellsFargoAuthenticated(
  page: Page,
  timeoutMs: number,
): Promise<void> {
  const state = await page.waitForFunction(wellsFargoAuthenticationState, 'interactive' as const, {
    timeout: timeoutMs,
  });
  await state.dispose();
  expiredWellsFargoPages.delete(page);
}

export async function ensureWellsFargoAccountSummary(page: Page): Promise<void> {
  const heading = page.getByRole('heading', { name: /^Account Summary$/i }).first();
  const link = page.getByRole('link', { name: /^Account Summary$/i }).first();
  const currentAccountsPage = () => {
    const current = URL.parse(page.url());
    return current?.origin === accountSummaryOrigin && /^\/accounts(?:\/|$)/.test(current.pathname)
      ? current
      : null;
  };
  const summaryIsVisible = async (timeout?: number) => {
    const visible = timeout
      ? await heading.waitFor({ state: 'visible', timeout }).then(
          () => true,
          () => false,
        )
      : await heading.isVisible().catch(() => false);
    const current = currentAccountsPage();
    if (!visible || !current) return false;
    accountSummaryUrls.set(page, `${current.origin}${current.pathname}`);
    return true;
  };
  let followedLink = false;
  const followSummaryLink = async () => {
    if (followedLink || URL.parse(page.url())?.origin !== accountSummaryOrigin) return false;
    if (!(await link.isVisible().catch(() => false))) return false;
    followedLink = true;
    const clicked = await link.click({ timeout: 5_000 }).then(
      () => true,
      () => false,
    );
    return clicked && (await summaryIsVisible(5_000));
  };

  if ((await summaryIsVisible()) || (await followSummaryLink())) return;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (URL.parse(page.url())?.origin !== accountSummaryOrigin) break;
    await page.goBack({ waitUntil: 'domcontentloaded', timeout: 10_000 }).catch(() => null);
    if (URL.parse(page.url())?.origin !== accountSummaryOrigin) break;
    if ((await summaryIsVisible(5_000)) || (await followSummaryLink())) return;
  }
  const destinations = new Set([
    accountSummaryUrls.get(page) ?? ACCOUNT_SUMMARY_URL,
    ACCOUNT_SUMMARY_URL,
  ]);
  for (const destination of destinations) {
    await page
      .goto(destination, { waitUntil: 'domcontentloaded', timeout: 30_000 })
      .catch(() => null);
    if (await summaryIsVisible(15_000)) return;
  }
  throw new Error('Wells Fargo account summary did not load');
}

// The product name on a summary tile may be a nickname. Use the unique
// ending only to choose a tile, then verify the product on the detail page
// before requesting any data. Never visit unplanned products or rewards SSO.
async function wellsFargoSummaryLinks(page: Page) {
  const controls = wellsFargoAccountControls(page);
  await controls
    .first()
    .waitFor({ state: 'attached', timeout: 15_000 })
    .catch(() => {
      throw new Error('Wells Fargo account metadata did not load');
    });
  const links = await controls.evaluateAll((items) =>
    items.map((item) => ({ label: item.textContent ?? '', href: item.getAttribute('href') })),
  );
  return links.flatMap(({ label, href }, index) => {
    const last4 = wellsFargoAccountLast4FromLabel(label);
    if (!last4) return [];
    if (href) {
      const url = URL.parse(href, page.url());
      if (
        !url ||
        url.origin !== accountSummaryOrigin ||
        url.username ||
        url.password ||
        /^\/sso(?:\/|$)/i.test(url.pathname)
      )
        return [];
    }
    return [{ index, last4 }];
  });
}

// The landing document contains the authenticated account inventory. A second
// GET can redirect to a shell without it, so use only the current navigation.
// Do not evaluate bank scripts or retain opaque account IDs or detail URLs.
async function currentWellsFargoSummary(page: Page): Promise<string | undefined> {
  const current = URL.parse(page.url());
  if (
    current?.origin !== accountSummaryOrigin ||
    !/^\/accounts\/(?:start|inquiry\/summary\/home\/default)$/.test(current.pathname)
  )
    return;
  try {
    const document = (await page.requests()).findLast(
      (request) => request.resourceType() === 'document' && request.frame() === page.mainFrame(),
    );
    if (!document || document.method() !== 'GET') return;
    const url = new URL(document.url());
    if (url.origin !== current.origin || url.pathname !== '/accounts/start') return;
    const response = await document.response();
    if (
      !response ||
      response.status() !== 200 ||
      !/^text\/html\b/i.test(response.headers()['content-type'] ?? '')
    )
      return;
    const html = await response.text();
    if (current.href === page.url()) return html;
  } catch {
    // Playwright can evict earlier responses before interactive login finishes.
    return;
  }
}

export function wellsFargoAccountsFromSummary(
  html: string,
  planned: WellsFargoSyncAccount[],
): WellsFargoRemoteAccount[] | undefined {
  const assignment =
    /\bwindow\._wfPayload\s*=\s*(\{[\s\S]*?\})\s*;?\s*(?=window\.|<\/script\s*>)/i.exec(html);
  if (!assignment) return;
  let accounts: unknown;
  try {
    accounts = JSON.parse(assignment[1]!).applicationData?.accountSummary?.accounts;
  } catch {
    throw new Error('Wells Fargo account summary data was unreadable');
  }
  if (accounts === undefined) return;
  if (!Array.isArray(accounts)) throw new Error('Wells Fargo account list was invalid');
  return planned.map(({ kind, last4 }) => {
    const matches = accounts.filter(
      (item) => typeof item?.maskedNumber === 'string' && item.maskedNumber.slice(-4) === last4,
    );
    if (matches.length !== 1 || planned.filter((item) => item.last4 === last4).length !== 1)
      throw new Error('A Wells Fargo summary account was missing or ambiguous');
    const item = matches[0];
    const product = item.accountProfile?.accountProductName;
    const observed = item.type === 'credit' ? 'credit-card' : item.type;
    if (observed !== kind || typeof product !== 'string' || accountKindFromLabel(product) !== kind)
      throw new Error('A Wells Fargo summary account did not match its routing identity');
    return { kind, last4 };
  });
}

export async function discoverWellsFargoAccounts(
  page: Page,
  planned: WellsFargoSyncAccount[],
): Promise<WellsFargoRemoteAccount[]> {
  validateWellsFargoSyncAccounts(planned);
  const html = await currentWellsFargoSummary(page);
  const accounts = html && wellsFargoAccountsFromSummary(html, planned);
  if (accounts) return accounts;
  await ensureWellsFargoAccountSummary(page);
  const links = await wellsFargoSummaryLinks(page);
  return planned.map(({ kind, last4 }) => {
    if (
      links.filter((link) => link.last4 === last4).length !== 1 ||
      planned.filter((item) => item.last4 === last4).length !== 1
    )
      throw new Error('A Wells Fargo account control was missing or ambiguous');
    return { kind, last4 };
  });
}

function wellsFargoAccountDetailUrl(value: string): string | undefined {
  const url = URL.parse(value);
  if (!url || url.origin !== accountSummaryOrigin || url.username || url.password) return;
  if (!url.pathname.startsWith('/accounts/')) return;
  return url.href;
}

async function reopenWellsFargoAccount(
  page: Page,
  account: WellsFargoRemoteAccount,
): Promise<boolean> {
  const destination = account.detailUrl && wellsFargoAccountDetailUrl(account.detailUrl);
  if (!destination || !/^\d{4}$/.test(account.last4)) return false;
  const response = await page
    .goto(destination, { waitUntil: 'domcontentloaded', timeout: 10_000 })
    .catch(() => null);
  if (!response?.ok() || page.url() !== destination) return false;
  const accountHeading = page.getByRole('heading', {
    name: new RegExp(`(?:ending in|[x*•.…-]{2,})[\\s.…•*x-]*${account.last4}(?!\\d)`, 'i'),
  });
  const identityVisible = await accountHeading
    .first()
    .waitFor({ state: 'visible', timeout: 5_000 })
    .then(
      () => true,
      () => false,
    );
  if (!identityVisible || page.url() !== destination) return false;
  return (
    (await wellsFargoAccountKindFromDetailPage(page).catch(() => null)) === account.kind &&
    (await waitForWellsFargoAccountDetail(page, 5_000)) &&
    page.url() === destination
  );
}

export async function openWellsFargoAccount(
  page: Page,
  account: WellsFargoRemoteAccount,
): Promise<void> {
  if (await reopenWellsFargoAccount(page, account)) return;
  await ensureWellsFargoAccountSummary(page);
  const summaryUrl = page.url();
  const controls = wellsFargoAccountControls(page);
  const matches = (await wellsFargoSummaryLinks(page)).filter(
    (link) => link.last4 === account.last4,
  );
  if (matches.length !== 1)
    throw new Error('A Wells Fargo account control was missing or ambiguous');
  const control = controls.nth(matches[0]!.index);
  if (wellsFargoAccountLast4FromLabel((await control.textContent()) ?? '') !== account.last4)
    throw new Error('Wells Fargo account selection changed');
  await clickWellsFargoAccountControl(page, control);
  if (!isWellsFargoOrigin(page.url())) {
    throw new Error('Wells Fargo authentication expired while opening an account');
  }
  const observedKind = await wellsFargoAccountKindFromDetailPage(page);
  const endings = (await page.getByRole('heading').allTextContents())
    .map(wellsFargoAccountLast4FromLabel)
    .filter(Boolean);
  if (observedKind !== account.kind || endings.some((ending) => ending !== account.last4)) {
    throw new Error('A Wells Fargo account detail page did not match its routing identity');
  }
  // Only reuse a detail URL after a successful visit. The reopen path
  // independently checks the account ending, product and available controls.
  if (page.url() !== summaryUrl) account.detailUrl = wellsFargoAccountDetailUrl(page.url());
}

function isWellsFargoOrigin(value: string): boolean {
  return /(?:^|\.)wellsfargo\.com$/i.test(new URL(value).hostname);
}

function wellsFargoAccountControls(page: Page) {
  return page.getByRole('link').filter({ hasText: /Account(?: number)? ending in/i });
}

class WellsFargoSessionExpired extends Error {
  constructor() {
    super('Your Wells Fargo session expired. Start the update again and sign in.');
  }
}

function isWellsFargoDetailTimeout(response: Response): boolean {
  const source = URL.parse(response.url());
  if (
    source?.origin !== accountSummaryOrigin ||
    !source.pathname.startsWith('/accounts/inquiry/accountdetails/home/')
  )
    return false;
  if (response.status() === 401) return true;
  if (response.status() < 300 || response.status() >= 400) return false;
  const location = response.headers().location;
  const redirect = location && URL.parse(location, source);
  return (
    !!redirect &&
    redirect.origin === accountSummaryOrigin &&
    /^\/accounts\/[^/]+\/error\/session_timeout\/?$/i.test(redirect.pathname)
  );
}

export async function clickWellsFargoAccountControl(
  page: Page,
  control: ReturnType<Page['getByRole']>,
  options: { allowUnsupportedDestination?: boolean } = {},
): Promise<boolean> {
  const destinationAttribute = await control.getAttribute('href');
  if (destinationAttribute) {
    const destination = asWellsFargoUrl(destinationAttribute, page.url());
    const loginOrigin = new URL(LOGIN_URL).origin;
    const isPrimaryAccountDestination =
      destination.origin === loginOrigin && !/^\/sso(?:\/|$)/i.test(destination.pathname);
    if (!isPrimaryAccountDestination) {
      if (options.allowUnsupportedDestination) return false;
      throw new Error('A Wells Fargo account control did not target an account detail page');
    }
  }
  // The summary can remain visible while its detail XHR redirects to a
  // timeout page. Arm the listener before the click, including fast redirects.
  let notifyExpired: () => void;
  const expired = new Promise<'expired'>((resolve) => {
    notifyExpired = () => resolve('expired');
  });
  const checkSession = (response: Response) => {
    if (isWellsFargoDetailTimeout(response)) {
      expiredWellsFargoPages.add(page);
      notifyExpired();
    }
  };
  page.on('response', checkSession);
  try {
    await control.click();
    const result = await Promise.race([expired, waitForWellsFargoAccountDetail(page, 30_000)]);
    if (result === 'expired') throw new WellsFargoSessionExpired();
    if (!result) {
      if (options.allowUnsupportedDestination) return false;
      throw new Error('A Wells Fargo account control did not reveal account details');
    }
    return true;
  } finally {
    page.off('response', checkSession);
  }
}

function waitForWellsFargoAccountDetail(page: Page, timeout: number): Promise<boolean> {
  return Promise.any([
    page
      .getByRole('button', { name: /^Download Account Activity$/i })
      .first()
      .waitFor({ state: 'visible', timeout }),
    page
      .getByRole('link', { name: /^View Statements$/i })
      .first()
      .waitFor({ state: 'visible', timeout }),
  ])
    .then(() => true)
    .catch(() => false);
}

async function wellsFargoAccountKindFromDetailPage(
  page: Page,
): Promise<WellsFargoAccountKind | null> {
  const headings = await page.getByRole('heading').allTextContents();
  const kinds = new Set(
    headings
      .map(accountKindFromLabel)
      .filter((kind): kind is WellsFargoAccountKind => kind !== null),
  );
  if (kinds.size > 1) throw new Error('Wells Fargo exposed an ambiguous account kind');
  return [...kinds][0] ?? null;
}

async function probeWellsFargoAccountCapabilities(page: Page): Promise<AccountCapabilities> {
  const activity = page.getByRole('button', { name: /^Download Account Activity$/i }).first();
  const statements = page.getByRole('link', { name: /^View Statements$/i }).first();
  const [hasActivity, hasStatements] = await Promise.all([
    activity
      .waitFor({ state: 'visible', timeout: 12_000 })
      .then(() => true)
      .catch(() => false),
    statements
      .waitFor({ state: 'visible', timeout: 12_000 })
      .then(() => true)
      .catch(() => false),
  ]);
  return { activity: hasActivity, statements: hasStatements };
}

async function wellsFargoAccountCapabilities(page: Page): Promise<AccountCapabilities> {
  const capabilities = await probeWellsFargoAccountCapabilities(page);
  if (!capabilities.activity && !capabilities.statements) {
    throw new Error('Wells Fargo account exposed no supported artifact controls');
  }
  return capabilities;
}

async function prepareWellsFargoActivityRequest(
  page: Page,
  from: string,
  through: string,
): Promise<WellsFargoApiRequest> {
  const control = page.getByRole('button', { name: /^Download Account Activity$/i }).first();
  await control.click();
  await setWellsFargoActivityDates(page, from, through);
  const csv = page.getByRole('radio', { name: /CSV/i }).first();
  await csv.waitFor({ state: 'visible', timeout: 30_000 }).catch(() => {
    throw new Error('Wells Fargo CSV activity option did not load');
  });
  if (!(await csv.isChecked())) await csv.check();
  const download = page.getByTestId('download-button').first();
  await download.waitFor({ state: 'visible', timeout: 30_000 });
  await page.waitForFunction(
    () => {
      const button = document.querySelector('[data-testid="download-button"]');
      return (
        button instanceof HTMLButtonElement &&
        !button.disabled &&
        button.getAttribute('aria-disabled') !== 'true'
      );
    },
    undefined,
    { timeout: 30_000 },
  );
  let settleRequest: ((request: WellsFargoApiRequest) => void) | undefined;
  let rejectRequest: ((error: Error) => void) | undefined;
  const observedRequest = new Promise<WellsFargoApiRequest>((resolve, reject) => {
    settleRequest = resolve;
    rejectRequest = reject;
  });
  const routeHandler = async (route: Route): Promise<void> => {
    const request = route.request();
    if (!isWellsFargoActivityDownloadRequest(request) || !settleRequest) {
      await route.continue();
      return;
    }
    const resolve = settleRequest;
    settleRequest = undefined;
    const reject = rejectRequest;
    rejectRequest = undefined;
    try {
      const body = request.postDataBuffer();
      if (!body?.length) throw new Error('Wells Fargo activity API request omitted its body');
      const headers = safeBrowserRequestHeaders(await request.allHeaders());
      const capturedRequest: WellsFargoApiRequest = {
        url: asWellsFargoUrl(request.url()).toString(),
        method: 'POST',
        headers,
        bodyBase64: body.toString('base64'),
      };
      await route.abort('blockedbyclient');
      resolve(capturedRequest);
    } catch (error) {
      reject?.(error instanceof Error ? error : new Error(String(error)));
      await route.abort('failed').catch(() => {});
    }
  };
  await page.route('**/*', routeHandler);
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await download.click();
    return await Promise.race([
      observedRequest,
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(
          () => reject(new Error('Wells Fargo activity API request was not observed')),
          30_000,
        );
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
    await page.unroute('**/*', routeHandler);
  }
}

export async function setWellsFargoActivityDates(
  page: Page,
  from: string,
  through: string,
): Promise<void> {
  const fields = page.getByRole('textbox', { name: /MM\/DD\/YYYY/i });
  await fields
    .nth(1)
    .waitFor({ state: 'visible', timeout: 30_000 })
    .catch(() => {
      throw new Error('Wells Fargo activity date controls did not load');
    });
  if ((await fields.count()) !== 2)
    throw new Error('Wells Fargo activity date controls are ambiguous');
  const displayDate = (value: string) => {
    const [year, month, day] = value.split('-');
    return `${month}/${day}/${year}`;
  };
  const setValue = (element: Element, value: string) => {
    if (!(element instanceof HTMLInputElement)) {
      throw new Error('Wells Fargo activity date control was not an input');
    }
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    if (!setter) throw new Error('Wells Fargo activity date input setter was unavailable');
    setter.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
  };
  await fields.nth(0).evaluate(setValue, displayDate(from));
  await fields.nth(1).evaluate(setValue, displayDate(through));
}

type WellsFargoStatementRequestCapture = {
  request: WellsFargoApiRequest;
  capturedResponse: BrowserNativeResponse;
};

function inspectWellsFargoStatementControls(body: HTMLElement, mark: boolean) {
  const datePattern =
    /\b(?:20\d{2}-\d{2}-\d{2}|\d{1,2}[/-]\d{1,2}[/-](?:\d{4}|\d{2})|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{1,2},?\s+20\d{2})\b/gi;
  const statementIdentity = (element: Element) =>
    [
      element.getAttribute('class') ?? '',
      element.getAttribute('data-testid') ?? '',
      element.getAttribute('id') ?? '',
    ].join(' ');
  const visible = (element: Element) => {
    if (!(element instanceof HTMLElement)) return false;
    const style = getComputedStyle(element);
    const box = element.getBoundingClientRect();
    return (
      style.display !== 'none' && style.visibility !== 'hidden' && box.width > 0 && box.height > 0
    );
  };
  const results: Array<{ dateTexts: string[]; shape: string; marker?: number }> = [];
  if (mark) {
    for (const control of body.querySelectorAll('[data-easymoney-wf-statement]')) {
      control.removeAttribute('data-easymoney-wf-statement');
    }
  }
  const datesByControl = new Map<Element, string[]>();
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();
  while (node) {
    const dateTexts = node.nodeValue?.match(datePattern);
    const origin = node.parentElement;
    if (dateTexts && origin && visible(origin)) {
      let container: Element | null = origin;
      let distance = 0;
      while (
        container &&
        distance <= 6 &&
        !/statement|document/i.test(statementIdentity(container))
      ) {
        container = container.parentElement;
        distance += 1;
      }
      if (container && distance <= 6) {
        const nearest = origin.closest('a, button, [role="button"], [tabindex="0"]');
        const controls = [
          ...container.querySelectorAll('a, button, [role="button"], [tabindex="0"]'),
        ].filter(
          (element) =>
            visible(element) &&
            !/contact|support|customer service/i.test(element.textContent ?? ''),
        );
        const documentControls = controls.filter((element) =>
          /download|view|statement|document|pdf/i.test(
            [
              element.textContent ?? '',
              element.getAttribute('aria-label') ?? '',
              element.getAttribute('title') ?? '',
            ].join(' '),
          ),
        );
        const target =
          documentControls.length === 1
            ? documentControls[0]
            : nearest &&
                container.contains(nearest) &&
                visible(nearest) &&
                !/contact|support|customer service/i.test(nearest.textContent ?? '')
              ? nearest
              : controls.length === 1
                ? controls[0]
                : null;
        const observedDates = target && datesByControl.get(target);
        if (observedDates) {
          observedDates.push(...dateTexts);
        } else if (target) {
          datesByControl.set(target, dateTexts);
          const classShape = (element: Element) =>
            [...element.classList]
              .filter((value) => /^[A-Za-z_-]{1,40}$/.test(value))
              .slice(0, 4)
              .join('.') || 'none';
          const inputTypes = [...container.querySelectorAll('input')].map(
            (input) => input.type || 'text',
          );
          const ownPropertyNames = Object.getOwnPropertyNames(target);
          const frameworkPropsKey = ownPropertyNames.find(
            (name) => name.startsWith('__reactProps$') || name.startsWith('__vueParentComponent'),
          );
          const frameworkProps = frameworkPropsKey
            ? (target as unknown as Record<string, unknown>)[frameworkPropsKey]
            : undefined;
          const frameworkRecord =
            frameworkProps && typeof frameworkProps === 'object'
              ? (frameworkProps as Record<string, unknown>)
              : undefined;
          const targetStyle = getComputedStyle(target);
          const targetBox = target.getBoundingClientRect();
          if (mark) target.setAttribute('data-easymoney-wf-statement', String(results.length));
          results.push({
            dateTexts,
            ...(mark ? { marker: results.length } : {}),
            shape: [
              `target=${target.tagName.toLowerCase()}`,
              `role=${target.getAttribute('role') ?? 'none'}`,
              `href=${target.hasAttribute('href')}`,
              `tabindex=${target.hasAttribute('tabindex')}`,
              `attrs=${target.getAttributeNames().sort().slice(0, 8).join('.') || 'none'}`,
              `classes=${classShape(target)}`,
              `container=${container.tagName.toLowerCase()}.${classShape(container)}`,
              `distance=${distance}`,
              `controls=${controls.length}`,
              `inputs=${inputTypes.length}`,
              `checkboxes=${inputTypes.filter((value) => value === 'checkbox').length}`,
              `radios=${inputTypes.filter((value) => value === 'radio').length}`,
              `native-click=${target instanceof HTMLElement && typeof target.onclick === 'function'}`,
              `framework-click=${typeof frameworkRecord?.onClick === 'function'}`,
              `framework-keydown=${typeof frameworkRecord?.onKeyDown === 'function'}`,
              `pointer=${targetStyle.pointerEvents}`,
              `cursor=${targetStyle.cursor}`,
              `box=${targetBox.width > 0 && targetBox.height > 0}`,
            ].join(':'),
          });
        }
      }
    }
    node = walker.nextNode();
  }
  return results;
}

function uniqueWellsFargoStatementDate(dateTexts: string[]): string | undefined {
  const dates = new Set(dateTexts.map(wellsFargoDateFromText));
  return dates.size === 1 ? ([...dates][0] ?? undefined) : undefined;
}

export async function locateWellsFargoStatementControls(frame: Frame, statementDate: string) {
  const controls = await frame.locator('body').evaluate(inspectWellsFargoStatementControls, true);
  return controls.flatMap((control) =>
    control.marker !== undefined &&
    uniqueWellsFargoStatementDate(control.dateTexts) === statementDate
      ? [frame.locator(`[data-easymoney-wf-statement="${control.marker}"]`)]
      : [],
  );
}

async function closeWellsFargoStatementViewer(
  frame: Frame,
  pageUrl: string,
  statementDate?: string,
): Promise<boolean> {
  const pageOrigin = new URL(pageUrl).origin;
  if (!URL.canParse(frame.url()) || new URL(frame.url()).origin !== pageOrigin) return false;

  const viewer = frame.locator(visibleStatementDialog);
  try {
    if ((await viewer.count()) !== 1) return false;
    const documents = await viewer
      .locator(':is(iframe[src], embed[src], object[data]):visible')
      .evaluateAll(
        (elements, origin) =>
          elements.flatMap((element) => {
            if (location.origin !== origin) return [];
            const source = element.getAttribute('src') ?? element.getAttribute('data');
            if (!source || !URL.canParse(source, document.baseURI)) return [];
            const url = new URL(source, document.baseURI);
            return url.origin === origin && !url.username && !url.password ? [url.href] : [];
          }),
        pageOrigin,
      );
    const title = viewer
      .getByText(/^Statement \d{1,2}\/\d{1,2}\/\d{2,4} \([^()]*\bPDF\)$/i)
      .filter({ visible: true });
    const statementTitle =
      (await title.count()) === 1 ? await title.textContent({ timeout: 1_000 }) : null;
    if (statementDate && statementTitle && wellsFargoDateFromText(statementTitle) !== statementDate)
      return false;
    const knownDocument = documents.some((url) => wellsFargoStatementDocumentUrl(url, pageUrl));
    const titledPreview =
      statementTitle &&
      documents.some((source) => {
        const url = new URL(source);
        return (
          url.protocol === 'blob:' ||
          (url.protocol === 'https:' && url.pathname.startsWith('/edocs/'))
        );
      });
    if (!knownDocument && !titledPreview) return false;

    const close = viewer
      .getByRole('button', {
        name: /^(?:close(?: (?:the )?(?:statement(?: preview)?|document|dialog|modal|preview|PDF))?|[×✕])$/i,
      })
      .filter({ visible: true });
    if ((await close.count()) !== 1) return false;
    await close.click({ timeout: 1_000 });
    return true;
  } catch {
    return false;
  }
}

export async function captureWellsFargoStatementRequest(
  page: Page,
  statementDate: string,
  statementControlShape: string,
  onBlocked?: (page: Page) => Promise<void>,
): Promise<WellsFargoStatementRequestCapture> {
  const context = page.context();
  const pageUrl = page.url();
  const pageOrigin = asWellsFargoUrl(pageUrl).origin;
  const existingPages = new Set(context.pages());
  let sameOriginRequestCount = 0;
  let otherWellsOriginRequestCount = 0;
  let documentRequestCount = 0;
  let fetchRequestCount = 0;
  let xhrRequestCount = 0;
  let pdfResponseCount = 0;
  let jsonResponseCount = 0;
  let jsonDocumentMarkerCount = 0;
  let jsonDocumentUrlCount = 0;
  let htmlResponseCount = 0;
  let binaryResponseCount = 0;
  let downloadEventCount = 0;
  let documentMarkerRequestCount = 0;
  let dateMatchedRequestCount = 0;
  const operationNames = new Set<string>();
  const requestPathShapes = new Set<string>();
  let directLinkCount = 0;
  let rejectedDirectLinkCount = 0;
  let httpErrorCount = 0;
  let statementEndpointCount = 0;
  let popupsOpened = 0;
  let postClickDialogs = 0;
  let postClickDocuments = 0;
  let postClickShape = 'not-inspected';
  let activation = 'pending';
  let clickBlocker: string | undefined;
  let settleRequest: ((capture: WellsFargoStatementRequestCapture) => void) | undefined;
  let rejectRequest: ((error: Error) => void) | undefined;
  const observedRequests = new Map<string, Request>();
  const observedRequest = new Promise<WellsFargoStatementRequestCapture>((resolve, reject) => {
    settleRequest = resolve;
    rejectRequest = reject;
  });
  const claimRequest = () => {
    if (!settleRequest || !rejectRequest) return null;
    const claim = { resolve: settleRequest, reject: rejectRequest };
    settleRequest = undefined;
    rejectRequest = undefined;
    return claim;
  };
  const captureRequest = async (request: Request): Promise<WellsFargoApiRequest> => {
    const method = request.method().toUpperCase() as 'GET' | 'POST';
    const body = request.postDataBuffer();
    const headers = safeBrowserRequestHeaders(await request.allHeaders());
    return {
      url: asWellsFargoUrl(request.url()).toString(),
      method,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      ...(body?.length ? { bodyBase64: body.toString('base64') } : {}),
    };
  };
  const requestHandler = (request: Request): void => {
    const method = request.method().toUpperCase();
    const resourceType = request.resourceType();
    if (
      (method !== 'GET' && method !== 'POST') ||
      !['document', 'fetch', 'xhr'].includes(resourceType)
    )
      return;
    try {
      const destination = asWellsFargoUrl(request.url());
      const allowedPathSegments = new Set([
        'account',
        'accounts',
        'activity',
        'api',
        'auth',
        'connect',
        'credit-card',
        'document',
        'documents',
        'download',
        'edocs',
        'graphql',
        'index',
        'login',
        'oapi',
        'online',
        'pdf',
        'present',
        'retrieve',
        'secure',
        'statement',
        'statements',
        'summary',
        'view',
        'web',
      ]);
      const pathShape = destination.pathname
        .split('/')
        .map((segment) => {
          const normalized = segment.toLowerCase();
          return !segment ||
            allowedPathSegments.has(normalized) ||
            /^[a-z][a-z-]{0,39}$/i.test(segment)
            ? normalized
            : '*';
        })
        .join('/');
      requestPathShapes.add(`${method}:${resourceType}:${pathShape}`);
      if (destination.origin === pageOrigin) {
        sameOriginRequestCount += 1;
        if (/(?:^|\/)(?:edocs|statements?|documents?)(?:\/|$)/i.test(destination.pathname)) {
          statementEndpointCount += 1;
        }
        observedRequests.set(destination.toString(), request);
        const postData = request.postData() ?? '';
        if (/statement|document|download|pdf/i.test(postData)) {
          documentMarkerRequestCount += 1;
        }
        const [year, month, day] = statementDate.split('-');
        const dateForms = [
          statementDate,
          `${month}/${day}/${year}`,
          `${month}/${day}/${year?.slice(-2)}`,
        ];
        if (
          dateForms.some(
            (value) =>
              value && (postData.includes(value) || postData.includes(encodeURIComponent(value))),
          )
        ) {
          dateMatchedRequestCount += 1;
        }
        try {
          const payload = JSON.parse(postData) as { operationName?: unknown };
          if (
            typeof payload.operationName === 'string' &&
            /^[A-Za-z][A-Za-z0-9]{0,79}$/.test(payload.operationName)
          ) {
            operationNames.add(payload.operationName);
          }
        } catch {
          // Non-JSON request bodies do not expose GraphQL operation metadata.
        }
      } else {
        otherWellsOriginRequestCount += 1;
      }
      if (resourceType === 'document') documentRequestCount += 1;
      if (resourceType === 'fetch') fetchRequestCount += 1;
      if (resourceType === 'xhr') xhrRequestCount += 1;
    } catch {
      // Ignore unrelated third-party requests.
    }
  };
  const pendingResponses = new Set<Promise<void>>();
  const inspectResponse = async (response: Response): Promise<void> => {
    if (!settleRequest) return;
    const request = response.request();
    if (response.status() >= 400 && observedRequests.has(request.url())) httpErrorCount += 1;
    if (response.status() < 200 || response.status() >= 300) return;
    if (!isWellsFargoReplayableStatementRequest(request, pageUrl)) return;
    const headers: Record<string, string> = await response.allHeaders().catch(() => ({}));
    const contentType = headers['content-type']?.toLowerCase() ?? '';
    const disposition = headers['content-disposition']?.toLowerCase() ?? '';
    if (contentType.includes('json')) jsonResponseCount += 1;
    if (contentType.includes('html')) htmlResponseCount += 1;
    if (contentType.includes('octet-stream')) binaryResponseCount += 1;
    const body = await response.body().catch(() => null);
    if (
      body &&
      contentType.includes('json') &&
      /statement|document|download|pdf/i.test(body.toString('utf8'))
    ) {
      jsonDocumentMarkerCount += 1;
    }
    const documentUrls =
      body && contentType.includes('json') ? wellsFargoDocumentUrlsFromJson(body, pageUrl) : [];
    jsonDocumentUrlCount += documentUrls.length;
    const capturedResponse = body
      ? wellsFargoCapturedStatementResponse(
          {
            status: response.status(),
            url: response.url(),
            headers,
            redirected: request.redirectedFrom() !== null,
          },
          body,
          pageUrl,
        )
      : null;
    const hasPdf =
      Boolean(capturedResponse) ||
      contentType.includes('pdf') ||
      /\.pdf(?:"|;|$)/i.test(disposition);
    if (!capturedResponse) return;
    if (hasPdf) pdfResponseCount += 1;
    const claim = claimRequest();
    if (!claim) return;
    try {
      claim.resolve({
        request: await captureRequest(request),
        capturedResponse,
      });
    } catch (error) {
      claim.reject(error instanceof Error ? error : new Error(String(error)));
    }
  };
  const responseHandler = (response: Response): void => {
    const task = inspectResponse(response);
    pendingResponses.add(task);
    void task.finally(() => pendingResponses.delete(task));
  };
  const pendingDownloads = new Set<Promise<void>>();
  const inspectDownload = async (download: Download): Promise<void> => {
    downloadEventCount += 1;
    const url = download.url();
    const observed = observedRequests.get(url);
    let captured: WellsFargoApiRequest | undefined;
    let capturedResponse: BrowserNativeResponse | null = null;
    try {
      if (observed && isWellsFargoReplayableStatementRequest(observed, pageUrl)) {
        captured = await captureRequest(observed);
      } else {
        const destination = asWellsFargoUrl(url);
        if (destination.origin === pageOrigin) {
          captured = { url: destination.toString(), method: 'GET' };
        }
      }
      const stream = await download.createReadStream();
      if (stream) {
        const chunks: Buffer[] = [];
        let byteLength = 0;
        for await (const chunk of stream) {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          byteLength += bytes.length;
          if (byteLength > MAX_STATEMENT_BYTES) {
            throw new Error('Wells Fargo statement download exceeded the supported size');
          }
          chunks.push(bytes);
        }
        const body = Buffer.concat(chunks);
        capturedResponse = wellsFargoCapturedStatementResponse(
          {
            status: 200,
            url,
            headers: { 'content-type': 'application/pdf' },
            redirected: false,
          },
          body,
          pageUrl,
        );
      }
    } catch {
      // Fail closed below if this is not a same-origin Wells document download.
    }
    await download.cancel().catch(() => {});
    await download.delete().catch(() => {});
    if (!captured || !capturedResponse) return;
    claimRequest()?.resolve({ request: captured, capturedResponse });
  };
  const downloadHandler = (download: Download): void => {
    const task = inspectDownload(download);
    pendingDownloads.add(task);
    void task.finally(() => pendingDownloads.delete(task));
  };
  const downloadPages = new Set<Page>();
  const attachDownloadHandler = (candidatePage: Page): void => {
    if (downloadPages.has(candidatePage)) return;
    downloadPages.add(candidatePage);
    candidatePage.on('download', downloadHandler);
  };
  const pageHandler = (candidatePage: Page): void => {
    popupsOpened += 1;
    attachDownloadHandler(candidatePage);
  };
  for (const candidatePage of context.pages()) attachDownloadHandler(candidatePage);
  context.on('page', pageHandler);
  const routeHandler = async (route: Route): Promise<void> => {
    const request = route.request();
    if (!isWellsFargoStatementDownloadRequest(request, pageUrl)) {
      await route.continue();
      return;
    }
    const claim = claimRequest();
    if (!claim) {
      await route.abort('blockedbyclient');
      return;
    }
    try {
      const capturedRequest = await captureRequest(request);
      // This route has not been sent yet. Consume it exactly once using the
      // shared authenticated client, preserving any server-generated POST bytes.
      const capturedResponse = await fetchWellsFargoStatement(page, capturedRequest);
      await route.abort('blockedbyclient');
      claim.resolve({ request: capturedRequest, capturedResponse });
    } catch (error) {
      claim.reject(error instanceof Error ? error : new Error(String(error)));
      await route.abort('failed').catch(() => {});
    }
  };
  context.on('request', requestHandler);
  context.on('response', responseHandler);
  await context.route('**/edocs/documents/retrieve/**', routeHandler);
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let captureFinished = false;
  const awaitingRequest = () => !captureFinished && Boolean(settleRequest);
  const click = (async () => {
    let resolutionDeadline = Date.now() + 5_000;
    let lastMatchingControlCount = 0;
    let triedViewer = false;
    let requestedHelp = false;
    while (awaitingRequest() && Date.now() < resolutionDeadline) {
      const matchingControls: Array<{ frame: Frame; control: Locator }> = [];
      for (const candidatePage of context.pages().filter((item) => !item.isClosed())) {
        for (const frame of candidatePage.frames()) {
          if (!URL.canParse(frame.url()) || new URL(frame.url()).origin !== pageOrigin) continue;
          const controls = await locateWellsFargoStatementControls(frame, statementDate).catch(
            () => [],
          );
          matchingControls.push(...controls.map((control) => ({ frame, control })));
        }
      }
      lastMatchingControlCount = matchingControls.length;
      if (lastMatchingControlCount > 1) {
        throw new Error(
          `Wells Fargo statement control could not be resolved (matches=${lastMatchingControlCount})`,
        );
      }
      const match = matchingControls[0];
      if (match && awaitingRequest()) {
        const clicked = await match.control
          .click({
            noWaitAfter: true,
            timeout: 1_000,
          })
          .then(() => true)
          .catch((error: unknown) => {
            const message = error instanceof Error ? error.message : '';
            clickBlocker = /intercepts pointer events/i.test(message)
              ? 'intercepted'
              : /not visible|hidden/i.test(message)
                ? 'hidden'
                : /not enabled|disabled/i.test(message)
                  ? 'disabled'
                  : /detached|not attached/i.test(message)
                    ? 'detached'
                    : /not stable/i.test(message)
                      ? 'moving'
                      : /outside of the viewport/i.test(message)
                        ? 'outside-viewport'
                        : 'unknown';
            return false;
          });
        if (clicked) {
          activation = 'clicked';
          return;
        }
        if (clickBlocker === 'intercepted' && awaitingRequest()) {
          if (!triedViewer) {
            triedViewer = true;
            if (await closeWellsFargoStatementViewer(match.frame, pageUrl)) {
              resolutionDeadline = Math.max(resolutionDeadline, Date.now() + 5_000);
              continue;
            }
          }
          if (onBlocked && !requestedHelp) {
            const blockedPage = match.frame.page();
            const dialogs = await Promise.all(
              blockedPage.frames().map((frame) =>
                frame
                  .locator(visibleStatementDialog)
                  .count()
                  .catch(() => 0),
              ),
            );
            if (dialogs.some((count) => count > 0)) {
              requestedHelp = true;
              const delivered = await onBlocked(blockedPage)
                .then(() => true)
                .catch(() => false);
              if (delivered) resolutionDeadline = Date.now() + 90_000;
            }
          }
        }
      }
      await page.waitForTimeout(100).catch(() => {});
    }
    throw new Error(
      `Wells Fargo statement control could not be resolved (matches=${lastMatchingControlCount})`,
    );
  })().catch((error) => {
    const errorMessage = error instanceof Error ? error.message : '';
    const safeResolution = errorMessage.match(/\(matches=(\d+)\)$/)?.[1];
    activation =
      safeResolution !== undefined
        ? safeResolution === '1'
          ? 'click-failed'
          : `match-count-${safeResolution}`
        : error instanceof Error && error.name === 'TimeoutError'
          ? 'timeout'
          : 'rejected';
  });
  let directLinkActivated = false;
  const postClickProbe = (async () => {
    await click;
    await page.waitForTimeout(250).catch(() => {});
    const localShapes: string[] = [];
    let matchingDateControlCount = 0;
    let dialogCount = 0;
    let embeddedDocumentCount = 0;
    for (const candidatePage of context.pages().filter((item) => !item.isClosed())) {
      for (const frame of candidatePage.frames()) {
        const dateControls = frame.locator('a[role="link"][tabindex]');
        const dateControlTexts = await dateControls.allTextContents().catch(() => []);
        for (let index = 0; index < dateControlTexts.length; index += 1) {
          if (wellsFargoDateFromText(dateControlTexts[index] ?? '') !== statementDate) continue;
          matchingDateControlCount += 1;
          const localShape = await dateControls
            .nth(index)
            .evaluate((target) => {
              const visible = (element: Element) => {
                if (!(element instanceof HTMLElement)) return false;
                const style = getComputedStyle(element);
                const box = element.getBoundingClientRect();
                return (
                  style.display !== 'none' &&
                  style.visibility !== 'hidden' &&
                  box.width > 0 &&
                  box.height > 0
                );
              };
              const classShape = (element: Element) =>
                [...element.classList]
                  .filter((value) => /^[A-Za-z_-]{1,40}$/.test(value))
                  .slice(0, 3)
                  .join('.') || 'none';
              const controlShape = (element: Element) => {
                const label = [
                  element.textContent ?? '',
                  element.getAttribute('aria-label') ?? '',
                  element.getAttribute('title') ?? '',
                ].join(' ');
                const kind = /download/i.test(label)
                  ? 'download'
                  : /\bview\b/i.test(label)
                    ? 'view'
                    : /pdf/i.test(label)
                      ? 'pdf'
                      : /statement|document/i.test(label)
                        ? 'document'
                        : 'other';
                return [
                  element.tagName.toLowerCase(),
                  element.getAttribute('role') ?? 'none',
                  element instanceof HTMLInputElement ? element.type || 'text' : 'none',
                  kind,
                  classShape(element),
                ].join('.');
              };
              const ancestorShapes: string[] = [];
              let ancestor: Element | null = target;
              for (let depth = 0; ancestor && depth <= 6; depth += 1) {
                const controls = [
                  ...(ancestor.matches(
                    'a, button, input, [role="button"], [role="link"], [tabindex]',
                  )
                    ? [ancestor]
                    : []),
                  ...ancestor.querySelectorAll(
                    'a, button, input, [role="button"], [role="link"], [tabindex]',
                  ),
                ].filter(
                  (element, controlIndex, all) =>
                    all.indexOf(element) === controlIndex && visible(element),
                );
                ancestorShapes.push(
                  `${depth}-${ancestor.tagName.toLowerCase()}.${classShape(ancestor)}` +
                    `[${controls.slice(0, 6).map(controlShape).join('+') || 'none'}]`,
                );
                ancestor = ancestor.parentElement;
              }
              return [
                `expanded=${target.getAttribute('aria-expanded') ?? 'none'}`,
                `selected=${target.getAttribute('aria-selected') ?? 'none'}`,
                `ancestors=${ancestorShapes.join('>')}`,
              ].join(':');
            })
            .catch(() => 'resolved=false');
          localShapes.push(localShape);
        }
        dialogCount += await frame
          .locator(visibleStatementDialog)
          .count()
          .catch(() => 0);
        embeddedDocumentCount += await frame
          .locator(':is(iframe[src*="/edocs/"], embed[type*="pdf"], object[type*="pdf"]):visible')
          .count()
          .catch(() => 0);
      }
    }
    postClickShape =
      `matches=${matchingDateControlCount}:` +
      `${localShapes.join('|') || 'none'}:dialogs=${dialogCount}:embedded=${embeddedDocumentCount}`;
    postClickDialogs = dialogCount;
    postClickDocuments = embeddedDocumentCount;
    const probeDeadline = Date.now() + 12_000;
    while (settleRequest && Date.now() < probeDeadline) {
      const observedLinks: Array<{
        value: string;
        destination: string;
        control: ReturnType<Page['locator']>;
      }> = [];
      for (const candidatePage of context.pages().filter((item) => !item.isClosed())) {
        for (const frame of candidatePage.frames()) {
          const links = frame.locator('a[href*="' + STATEMENT_PATH_PREFIX + '"]');
          const linkMetadata = await links
            .evaluateAll((elements) =>
              elements.map((element) => {
                const destination = element instanceof HTMLAnchorElement ? element.href : '';
                const parentText = element.parentElement?.textContent ?? '';
                return {
                  value: (element.textContent ?? '') + ' ' + parentText + ' ' + destination,
                  destination,
                };
              }),
            )
            .catch(() => []);
          observedLinks.push(
            ...linkMetadata.map((metadata, index) => ({
              ...metadata,
              control: links.nth(index),
            })),
          );
        }
      }
      directLinkCount = observedLinks.length;
      const dateMatchedLinks = observedLinks.filter(
        (candidate) => wellsFargoDateFromText(candidate.value) === statementDate,
      );
      const selectedLink =
        dateMatchedLinks.length === 1
          ? dateMatchedLinks[0]
          : observedLinks.length === 1
            ? observedLinks[0]
            : undefined;
      if (selectedLink) {
        const destination = wellsFargoStatementDocumentUrl(selectedLink.destination, pageUrl);
        if (destination && !directLinkActivated) {
          directLinkActivated = true;
          const activated = await selectedLink.control
            .click({
              force: true,
              noWaitAfter: true,
              timeout: 1_000,
            })
            .then(() => true)
            .catch(() => false);
          if (!activated) activation = 'direct-link-rejected';
          continue;
        }
        if (!destination) rejectedDirectLinkCount += 1;
      }
      await page.waitForTimeout(250).catch(() => {});
    }
  })();
  let captured = false;
  try {
    const result = await Promise.race([
      observedRequest,
      click.then(
        () =>
          new Promise<never>((_resolve, reject) => {
            if (captureFinished) return;
            timeout = setTimeout(
              () =>
                reject(
                  new Error(
                    'Wells Fargo statement API request was not observed ' +
                      `(activation=${activation} click-blocker=${clickBlocker ?? 'none'} post-click=${postClickShape} ` +
                      `control-shape=${statementControlShape} ` +
                      `statement-endpoints=${statementEndpointCount} http-errors=${httpErrorCount} ` +
                      `dialogs=${postClickDialogs} embedded-documents=${postClickDocuments} ` +
                      `same-origin=${sameOriginRequestCount} other-wells-origin=${otherWellsOriginRequestCount} ` +
                      `operations=${[...operationNames].sort().join(',') || 'none'} ` +
                      `path-shapes=${[...requestPathShapes].sort().join(',') || 'none'} ` +
                      `request-document-markers=${documentMarkerRequestCount} date-matched-requests=${dateMatchedRequestCount} ` +
                      `document=${documentRequestCount} fetch=${fetchRequestCount} xhr=${xhrRequestCount} ` +
                      `pdf-responses=${pdfResponseCount} json-responses=${jsonResponseCount} ` +
                      `json-document-markers=${jsonDocumentMarkerCount} json-document-urls=${jsonDocumentUrlCount} ` +
                      `html-responses=${htmlResponseCount} ` +
                      `binary-responses=${binaryResponseCount} download-events=${downloadEventCount} ` +
                      `direct-links=${directLinkCount} rejected-direct-links=${rejectedDirectLinkCount} ` +
                      `new-pages=${popupsOpened})`,
                  ),
                ),
              12_000,
            );
          }),
      ),
    ]);
    captured = true;
    return result;
  } finally {
    captureFinished = true;
    if (timeout) clearTimeout(timeout);
    settleRequest = undefined;
    rejectRequest = undefined;
    context.off('request', requestHandler);
    context.off('response', responseHandler);
    context.off('page', pageHandler);
    for (const candidatePage of downloadPages) candidatePage.off('download', downloadHandler);
    await context.unroute('**/edocs/documents/retrieve/**', routeHandler);
    await Promise.allSettled([...pendingResponses]);
    await Promise.allSettled([...pendingDownloads]);
    await Promise.race([
      click,
      new Promise<void>((resolveTimeout) => setTimeout(resolveTimeout, 2_000)),
    ]);
    await Promise.race([
      postClickProbe,
      new Promise<void>((resolveTimeout) => setTimeout(resolveTimeout, 2_000)),
    ]);
    await Promise.allSettled(
      context
        .pages()
        .filter((candidatePage) => !existingPages.has(candidatePage) && !candidatePage.isClosed())
        .map((candidatePage) =>
          Promise.race([
            candidatePage.close({ runBeforeUnload: false }),
            new Promise<void>((resolveTimeout) => setTimeout(resolveTimeout, 2_000)),
          ]),
        ),
    );
    if (captured && !page.isClosed()) {
      for (const frame of page.frames()) {
        if (await closeWellsFargoStatementViewer(frame, pageUrl, statementDate)) break;
      }
    }
    if (!(await restoreWellsFargoStatementPage(page, pageUrl))) {
      throw new Error('Wells Fargo statement page could not be restored after request capture');
    }
  }
}

async function openWellsFargoStatements(page: Page): Promise<void> {
  const control = page.getByRole('link', { name: /^View Statements$/i }).first();
  await control.click();
}

function wellsFargoStatementAccountSelector(page: Page) {
  return page.getByRole('combobox', { name: /account/i }).filter({ visible: true });
}

export async function openWellsFargoStatementAccounts(page: Page) {
  const accountCombobox = wellsFargoStatementAccountSelector(page).first();
  await accountCombobox.waitFor({ state: 'visible', timeout: 15_000 }).catch(() => {
    throw new Error('Wells Fargo statement account selector did not load');
  });
  // Some returns from a PDF leave the list expanded. Clicking an open
  // selector collapses it, and hidden options can remain in the document.
  const accountOptions = page.getByRole('option').filter({ visible: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    if ((await accountCombobox.getAttribute('aria-expanded')) !== 'true')
      await accountCombobox.click({ timeout: 5000 });
    if (
      await accountOptions
        .first()
        .waitFor({ state: 'visible', timeout: 5000 })
        .then(
          () => true,
          () => false,
        )
    )
      return { accountCombobox, accountOptions };
    await accountCombobox.press('Escape', { timeout: 2000 });
  }
  throw new Error('Wells Fargo statement account options did not load');
}

async function discoverWellsFargoStatements(
  page: Page,
  account: WellsFargoAccountIdentity,
  from: string,
  through: string,
  onBlocked?: (page: Page) => Promise<void>,
): Promise<WellsFargoStatementCandidate[]> {
  const { accountCombobox, accountOptions } = await openWellsFargoStatementAccounts(page);
  const matchingAccountOptions = (await accountOptions.allTextContents())
    .map((label, index) => ({ label, index }))
    .filter(({ label }) => wellsFargoAccountLast4FromLabel(label) === account.last4);
  if (matchingAccountOptions.length !== 1) {
    throw new Error('Wells Fargo statement account selection was missing or ambiguous');
  }
  const accountOptionCount = await accountOptions.count();
  await accountOptions.nth(matchingAccountOptions[0]!.index).click();
  const accountSelectionConfirmed = (
    (await accountCombobox.textContent().catch(() => '')) ?? ''
  ).includes(account.last4);
  let periodOptionCount = 0;
  let periodChoice = 'not-selected';
  let periodSelectionConfirmed = false;
  const periodCombobox = page.getByRole('combobox', { name: /year|period|date|month/i }).first();
  if (await periodCombobox.isVisible()) {
    await periodCombobox.click();
    const periodOptions = page.getByRole('option');
    await periodOptions
      .first()
      .waitFor({ state: 'visible', timeout: 10_000 })
      .catch(() => {});
    periodOptionCount = await periodOptions.count();
    const throughYear = through.slice(0, 4);
    const ranked = (await periodOptions.allTextContents())
      .map((label, index) => {
        const normalized = label.replace(/\s+/g, ' ').trim();
        const months = normalized.match(/\b(?:last\s+)?(\d{1,2})\s+months?\b/i);
        const years = normalized.match(/\b(?:last\s+)?(\d{1,2})\s+years?\b/i);
        const score = /\ball\b/i.test(normalized)
          ? 10_000
          : months
            ? Number(months[1])
            : years
              ? Number(years[1]) * 12
              : new RegExp(`^${throughYear}$`).test(normalized)
                ? 12
                : 0;
        const kind = /\ball\b/i.test(normalized)
          ? 'all'
          : months
            ? 'months'
            : years
              ? 'years'
              : new RegExp(`^${throughYear}$`).test(normalized)
                ? 'year'
                : 'none';
        return { index, score, kind };
      })
      .filter((option) => option.score > 0)
      .sort((left, right) => right.score - left.score);
    if (ranked[0]) {
      await periodOptions.nth(ranked[0].index).click();
      periodChoice = ranked[0].kind;
      const selectedPeriodText = (await periodCombobox.textContent().catch(() => '')) ?? '';
      periodSelectionConfirmed =
        periodChoice === 'year'
          ? selectedPeriodText.includes(throughYear)
          : selectedPeriodText.trim().length > 0;
    } else {
      await page.keyboard.press('Escape');
    }
  }
  const applyControls = page.getByRole('button', { name: /^(?:Go|Apply|Search|View)$/i });
  const applyControlCount = await applyControls.count();
  if (applyControlCount === 1 && (await applyControls.first().isVisible())) {
    await applyControls.first().click();
  }
  const deadline = Date.now() + 30_000;
  const pageOrigin = asWellsFargoUrl(page.url()).origin;
  let candidates: Array<{ value: string; destination: string }> = [];
  let statementControls: Array<{ date: string; shape: string }> = [];
  let stableFingerprint = '';
  let stableSince = 0;
  while (Date.now() < deadline) {
    const observedCandidates: typeof candidates = [];
    const observedControls: typeof statementControls = [];
    for (const candidatePage of page
      .context()
      .pages()
      .filter((item) => !item.isClosed())) {
      for (const frame of candidatePage.frames()) {
        if (!URL.canParse(frame.url()) || new URL(frame.url()).origin !== pageOrigin) continue;
        const links = frame.locator(`a[href*="${STATEMENT_PATH_PREFIX}"]`);
        const frameCandidates = await links
          .evaluateAll((elements) =>
            elements.map((element) => {
              const destination = element instanceof HTMLAnchorElement ? element.href : '';
              const value = `${element.textContent ?? ''} ${destination}`;
              return { value, destination };
            }),
          )
          .catch(() => []);
        observedCandidates.push(
          ...frameCandidates.flatMap((candidate) => {
            const destination = wellsFargoStatementDocumentUrl(candidate.destination, page.url());
            return destination ? [{ ...candidate, destination }] : [];
          }),
        );
        const markedControls = await frame
          .locator('body')
          .evaluate(inspectWellsFargoStatementControls, false)
          .catch(() => []);
        for (const markedControl of markedControls) {
          const date = uniqueWellsFargoStatementDate(markedControl.dateTexts);
          if (date) {
            observedControls.push({
              date,
              shape: markedControl.shape,
            });
          }
        }
      }
    }
    const fingerprint = JSON.stringify({
      directDates: observedCandidates
        .map((candidate) => wellsFargoDateFromText(candidate.value))
        .sort(),
      controlDates: observedControls.map((control) => control.date).sort(),
    });
    if (observedCandidates.length === 0 && observedControls.length === 0) {
      stableFingerprint = '';
      stableSince = 0;
    } else if (fingerprint !== stableFingerprint) {
      stableFingerprint = fingerprint;
      stableSince = Date.now();
    } else if (Date.now() - stableSince >= 2_000) {
      candidates = observedCandidates;
      statementControls = observedControls;
      break;
    }
    await page.waitForTimeout(250);
  }
  if (candidates.length === 0 && statementControls.length === 0) {
    let frameCount = 0;
    let linkCount = 0;
    let statementLikeLinkCount = 0;
    let buttonCount = 0;
    let statementControlCount = 0;
    let downloadControlCount = 0;
    let dateControlCount = 0;
    let comboboxCount = 0;
    let accountComboboxCount = 0;
    let periodComboboxCount = 0;
    const comboboxShapes: string[] = [];
    let dateBearingElementCount = 0;
    let statementDataElementCount = 0;
    let bodyDateCount = 0;
    let bodyHasNoDocuments = false;
    let bodyHasPdf = false;
    let bodyHasSelectionPrompt = false;
    let dateRowCount = 0;
    let dateRowButtonCount = 0;
    let dateRowLinkCount = 0;
    let dateRowClickableCount = 0;
    const openPages = page
      .context()
      .pages()
      .filter((item) => !item.isClosed());
    for (const candidatePage of openPages) {
      for (const frame of candidatePage.frames()) {
        frameCount += 1;
        const counts = await frame
          .locator('a[href]')
          .evaluateAll((elements) => ({
            linkCount: elements.length,
            statementLikeLinkCount: elements.filter((element) => {
              if (!(element instanceof HTMLAnchorElement)) return false;
              try {
                return /statement|document|edocs|\.pdf(?:$|[?#])/i.test(
                  new URL(element.href).pathname,
                );
              } catch {
                return false;
              }
            }).length,
          }))
          .catch(() => ({ linkCount: 0, statementLikeLinkCount: 0 }));
        linkCount += counts.linkCount;
        statementLikeLinkCount += counts.statementLikeLinkCount;
        const controls = await frame
          .locator('button, [role="button"], input, select, [role="combobox"]')
          .evaluateAll((elements) => {
            const labels = elements.map((element) =>
              [
                element.textContent ?? '',
                element.getAttribute('aria-label') ?? '',
                element.getAttribute('title') ?? '',
                element instanceof HTMLInputElement ? element.value : '',
              ]
                .join(' ')
                .replace(/\s+/g, ' ')
                .trim(),
            );
            return {
              buttonCount: elements.filter(
                (element) =>
                  element instanceof HTMLButtonElement || element.getAttribute('role') === 'button',
              ).length,
              statementControlCount: labels.filter((label) => /statement|document/i.test(label))
                .length,
              downloadControlCount: labels.filter((label) => /download|view|pdf/i.test(label))
                .length,
              dateControlCount: labels.filter((label) =>
                /\b20\d{2}\b|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b/i.test(
                  label,
                ),
              ).length,
              comboboxCount: elements.filter(
                (element) =>
                  element instanceof HTMLSelectElement ||
                  element.getAttribute('role') === 'combobox',
              ).length,
            };
          })
          .catch(() => ({
            buttonCount: 0,
            statementControlCount: 0,
            downloadControlCount: 0,
            dateControlCount: 0,
            comboboxCount: 0,
          }));
        buttonCount += controls.buttonCount;
        statementControlCount += controls.statementControlCount;
        downloadControlCount += controls.downloadControlCount;
        dateControlCount += controls.dateControlCount;
        comboboxCount += controls.comboboxCount;
        accountComboboxCount += await frame.getByRole('combobox', { name: /account/i }).count();
        periodComboboxCount += await frame
          .getByRole('combobox', {
            name: /year|period|date|month/i,
          })
          .count();
        const shapes = await frame
          .locator('select, [role="combobox"]')
          .evaluateAll((elements) =>
            elements.map((element) => {
              const options =
                element instanceof HTMLSelectElement
                  ? [...element.options].map((option) => option.textContent ?? '')
                  : [];
              return [
                element instanceof HTMLSelectElement ? 'select' : 'custom',
                options.length,
                options.filter((value) => /\b20\d{2}\b/.test(value)).length,
                options.filter((value) => /\b\d{4}\b/.test(value)).length,
              ].join(':');
            }),
          )
          .catch(() => []);
        comboboxShapes.push(...shapes);
        const bodyText = await frame
          .locator('body')
          .innerText()
          .catch(() => '');
        bodyDateCount +=
          bodyText.match(
            /\b(?:20\d{2}-\d{2}-\d{2}|\d{1,2}[/-]\d{1,2}[/-](?:\d{2}|\d{4})|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d{1,2},?\s+20\d{2})\b/gi,
          )?.length ?? 0;
        bodyHasNoDocuments ||= /\bno\b.{0,40}\b(?:statement|document)s?\b/i.test(bodyText);
        bodyHasPdf ||= /\bpdf\b/i.test(bodyText);
        bodyHasSelectionPrompt ||=
          /\b(?:choose|select)\b.{0,40}\b(?:account|year|period|date)\b/i.test(bodyText);
        dateBearingElementCount += await frame
          .locator('button, a, [role="button"], [role="row"], tr, li')
          .evaluateAll(
            (elements) =>
              elements.filter((element) => {
                const text = element.textContent?.replace(/\s+/g, ' ').trim() ?? '';
                return /\b(?:20\d{2}-\d{2}-\d{2}|\d{1,2}[/-]\d{1,2}[/-](?:\d{2}|\d{4})|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d{1,2},?\s+20\d{2})\b/i.test(
                  text,
                );
              }).length,
          )
          .catch(() => 0);
        statementDataElementCount += await frame
          .locator(
            '[data-testid*="statement" i], [data-testid*="document" i], [class*="statement" i], [class*="document" i]',
          )
          .count()
          .catch(() => 0);
        const dateRows = await frame
          .locator('[role="row"], tr, li')
          .evaluateAll((elements) => {
            const datePattern =
              /\b(?:20\d{2}-\d{2}-\d{2}|\d{1,2}[/-]\d{1,2}[/-](?:\d{2}|\d{4})|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d{1,2},?\s+20\d{2})\b/i;
            const rows = elements.filter((element) =>
              datePattern.test(element.textContent?.replace(/\s+/g, ' ').trim() ?? ''),
            );
            return {
              rowCount: rows.length,
              buttonCount: rows.reduce(
                (count, row) => count + row.querySelectorAll('button, [role="button"]').length,
                0,
              ),
              linkCount: rows.reduce(
                (count, row) => count + row.querySelectorAll('a[href]').length,
                0,
              ),
              clickableCount: rows.reduce(
                (count, row) =>
                  count +
                  row.querySelectorAll('button, [role="button"], a[href], [tabindex="0"]').length,
                0,
              ),
            };
          })
          .catch(() => ({ rowCount: 0, buttonCount: 0, linkCount: 0, clickableCount: 0 }));
        dateRowCount += dateRows.rowCount;
        dateRowButtonCount += dateRows.buttonCount;
        dateRowLinkCount += dateRows.linkCount;
        dateRowClickableCount += dateRows.clickableCount;
      }
    }
    throw new Error(
      'Wells Fargo statement metadata did not expose direct document links ' +
        `(pages=${openPages.length} frames=${frameCount} links=${linkCount} statement-like=${statementLikeLinkCount} ` +
        `buttons=${buttonCount} statement-controls=${statementControlCount} download-controls=${downloadControlCount} ` +
        `date-controls=${dateControlCount} comboboxes=${comboboxCount} account-comboboxes=${accountComboboxCount} ` +
        `period-comboboxes=${periodComboboxCount} account-options=${accountOptionCount} ` +
        `period-options=${periodOptionCount} period-choice=${periodChoice} apply-controls=${applyControlCount} ` +
        `account-selected=${accountSelectionConfirmed} period-selected=${periodSelectionConfirmed} ` +
        `body-dates=${bodyDateCount} date-elements=${dateBearingElementCount} statement-elements=${statementDataElementCount} ` +
        `date-rows=${dateRowCount} date-row-buttons=${dateRowButtonCount} date-row-links=${dateRowLinkCount} ` +
        `date-row-clickables=${dateRowClickableCount} ` +
        `no-documents=${bodyHasNoDocuments} pdf=${bodyHasPdf} selection-prompt=${bodyHasSelectionPrompt} ` +
        `combobox-shapes=${comboboxShapes.join(',') || 'none'})`,
    );
  }
  const directStatements = candidates.map((candidate) => {
    const date = wellsFargoDateFromText(candidate.value);
    if (!date) throw new Error('Wells Fargo statement metadata omitted its date');
    return {
      date,
      destination: candidate.destination,
    };
  });
  const directDates = new Set(directStatements.map((candidate) => candidate.date));

  const controlsByDate = new Map<string, { date: string; shape: string }>();
  for (const statementControl of statementControls) {
    if (directDates.has(statementControl.date)) continue;
    if (controlsByDate.has(statementControl.date)) {
      throw new Error('Wells Fargo exposed multiple statement controls for one account and date');
    }
    controlsByDate.set(statementControl.date, statementControl);
  }
  const selectedSources = selectWellsFargoStatementWindow(
    [
      ...directStatements.map((statement) => ({ date: statement.date, statement })),
      ...[...controlsByDate.values()].map((statementControl) => ({
        date: statementControl.date,
        statementControl,
      })),
    ],
    from,
    through,
  );
  const capturedStatements: WellsFargoStatementCandidate[] = [];
  for (const source of selectedSources) {
    // A dated document link already provides the request. Select and deduplicate
    // it before consuming the one-time URL. Only controls without a URL need a click.
    if ('statement' in source) {
      capturedStatements.push({
        date: source.date,
        request: { url: source.statement.destination, method: 'GET' },
      });
      continue;
    }
    const statementDate = source.date;
    const capture = await captureWellsFargoStatementRequest(
      page,
      statementDate,
      source.statementControl.shape,
      onBlocked,
    );
    capturedStatements.push({
      date: statementDate,
      request: capture.request,
      capturedResponse: capture.capturedResponse,
      verification: 'observed-document-response',
    });
  }
  return selectWellsFargoStatements(capturedStatements, from, through);
}

async function executeWellsFargoApiRequest(
  page: Page,
  request: WellsFargoApiRequest,
): Promise<BrowserNativeResponse> {
  asWellsFargoUrl(request.url);
  const encodedBody =
    request.bodyBase64 ??
    (request.method === 'POST' && request.body !== undefined
      ? Buffer.from(request.body, 'utf8').toString('base64')
      : undefined);
  const response = await runBrowserNativeRequest(page, {
    url: request.url,
    method: request.method,
    ...(request.headers || request.body !== undefined
      ? {
          headers: {
            ...(request.body !== undefined
              ? { 'content-type': 'application/x-www-form-urlencoded' }
              : {}),
            ...request.headers,
          },
        }
      : {}),
    ...(encodedBody !== undefined ? { bodyBase64: encodedBody } : {}),
  });
  asWellsFargoUrl(response.url);
  return response;
}

export function wellsFargoActivityBodyFromApiResponse(response: BrowserNativeResponse): Buffer {
  if (!browserNativeResponseOk(response)) {
    throw new Error(`Wells Fargo activity API returned status ${response.status}`);
  }
  const contentType = response.headers['content-type']?.toLowerCase() ?? '';
  if (!contentType.includes('json')) {
    throw new Error('Wells Fargo activity API did not return JSON');
  }
  let payload: unknown;
  try {
    payload = JSON.parse(browserNativeResponseBody(response).toString('utf8'));
  } catch {
    throw new Error('Wells Fargo activity API returned invalid JSON');
  }
  const download =
    payload &&
    typeof payload === 'object' &&
    'data' in payload &&
    payload.data &&
    typeof payload.data === 'object' &&
    'downloadAccountData' in payload.data
      ? payload.data.downloadAccountData
      : null;
  if (
    !download ||
    typeof download !== 'object' ||
    !('status' in download) ||
    download.status !== true ||
    !('activities' in download) ||
    typeof download.activities !== 'string'
  ) {
    throw new Error('Wells Fargo activity API response omitted a completed download');
  }
  const raw = download.activities;
  const csvBody = (value: string): Buffer | null => {
    const body = Buffer.from(value, 'utf8');
    const sample = body.subarray(0, Math.min(body.length, 4096));
    return !sample.includes(0) && sample.includes(44) && /[\r\n]/.test(sample.toString('utf8'))
      ? body
      : null;
  };
  const directCsv = csvBody(raw);
  if (directCsv) return directCsv;
  if (/%[0-9a-f]{2}/i.test(raw)) {
    try {
      const percentEncodedCsv = csvBody(decodeURIComponent(raw));
      if (percentEncodedCsv) return percentEncodedCsv;
    } catch {
      // Continue to the strict encoded-body validation below.
    }
  }
  const trimmed = raw.trim();
  const dataUri =
    /^data:(?:text\/csv|application\/(?:csv|octet-stream|vnd\.ms-excel))(?:;charset=[^;,]+)?;base64,([\s\S]*)$/i.exec(
      trimmed,
    );
  const wrapper = dataUri ? 'data-uri' : /^data:/i.test(trimmed) ? 'other' : 'none';
  const compact = (dataUri?.[1] ?? trimmed).replace(/\s+/g, '');
  const unpadded = compact.replace(/=+$/, '');
  const paddingLength = compact.length - unpadded.length;
  const usesUrlSafeAlphabet = /[-_]/.test(unpadded);
  const hasInvalidPadding = /=/.test(unpadded) || paddingLength > 2;
  const hasInvalidAlphabet = !/^[A-Za-z0-9+/_-]+$/.test(unpadded);
  const remainder = unpadded.length % 4;
  const shape = [
    `wrapper=${wrapper}`,
    `alphabet=${hasInvalidAlphabet ? 'other' : usesUrlSafeAlphabet ? 'url-safe' : 'standard'}`,
    `padding=${compact.endsWith('=') ? 'present' : 'none'}`,
    `length-mod-4=${remainder}`,
  ].join(' ');
  if (
    wrapper === 'other' ||
    !unpadded ||
    hasInvalidPadding ||
    hasInvalidAlphabet ||
    remainder === 1
  ) {
    throw new Error(`Wells Fargo activity API response contained invalid base64 (${shape})`);
  }
  const normalized = unpadded
    .replace(/-/g, '+')
    .replace(/_/g, '/')
    .padEnd(unpadded.length + ((4 - remainder) % 4), '=');
  const body = Buffer.from(normalized, 'base64');
  if (body.toString('base64').replace(/=+$/, '') !== normalized.replace(/=+$/, '')) {
    throw new Error(`Wells Fargo activity API response contained invalid base64 (${shape})`);
  }
  return body;
}

function wellsFargoPdfBodyFromBytes(body: Buffer): Buffer | null {
  if (body.subarray(0, 5).toString('ascii') === '%PDF-') return body;
  let payload: unknown;
  try {
    payload = JSON.parse(body.toString('utf8'));
  } catch {
    return null;
  }
  const found: Buffer[] = [];
  let visited = 0;
  const inspect = (value: unknown, depth: number): void => {
    if (depth > 12 || visited >= 10_000) return;
    visited += 1;
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (Buffer.byteLength(trimmed) > 25_000_000) return;
      if (trimmed.startsWith('%PDF-')) {
        found.push(Buffer.from(trimmed, 'binary'));
        return;
      }
      const dataUri = /^data:application\/pdf(?:;charset=[^;,]+)?;base64,([\s\S]*)$/i.exec(trimmed);
      const compact = (dataUri?.[1] ?? trimmed).replace(/\s+/g, '');
      const unpadded = compact.replace(/=+$/, '');
      const paddingLength = compact.length - unpadded.length;
      if (
        unpadded.length < 64 ||
        /=/.test(unpadded) ||
        paddingLength > 2 ||
        !/^[A-Za-z0-9+/_-]+$/.test(unpadded) ||
        unpadded.length % 4 === 1
      )
        return;
      const normalized = unpadded
        .replace(/-/g, '+')
        .replace(/_/g, '/')
        .padEnd(unpadded.length + ((4 - (unpadded.length % 4)) % 4), '=');
      const decoded = Buffer.from(normalized, 'base64');
      if (decoded.subarray(0, 5).toString('ascii') === '%PDF-') found.push(decoded);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) inspect(item, depth + 1);
      return;
    }
    if (value && typeof value === 'object') {
      for (const item of Object.values(value)) inspect(item, depth + 1);
    }
  };
  inspect(payload, 0);
  const unique = found.filter(
    (candidate, index) => found.findIndex((other) => other.equals(candidate)) === index,
  );
  return unique.length === 1 ? unique[0]! : null;
}

export function wellsFargoCapturedStatementResponse(
  response: Pick<BrowserNativeResponse, 'status' | 'url' | 'headers' | 'redirected'>,
  body: Buffer,
  statementPageUrl: string,
): BrowserNativeResponse | null {
  if (response.status < 200 || response.status >= 300 || body.length > MAX_STATEMENT_BYTES) {
    return null;
  }
  let destination: URL;
  try {
    destination = asWellsFargoUrl(response.url);
    if (destination.origin !== asWellsFargoUrl(statementPageUrl).origin) return null;
  } catch {
    return null;
  }
  if (!wellsFargoPdfBodyFromBytes(body)) return null;
  const headers = Object.fromEntries(
    Object.entries(response.headers)
      .map(([name, value]) => [name.toLowerCase(), value] as const)
      .filter(([name]) => name === 'content-type' || name === 'content-disposition'),
  );
  return {
    status: response.status,
    url: destination.toString(),
    headers,
    bodyBase64: body.toString('base64'),
    redirected: response.redirected,
  };
}

export function wellsFargoStatementBodyFromApiResponse(response: BrowserNativeResponse): Buffer {
  if (!browserNativeResponseOk(response)) {
    throw new Error(`Wells Fargo statement API returned status ${response.status}`);
  }
  const body = browserNativeResponseBody(response);
  const pdf = wellsFargoPdfBodyFromBytes(body);
  if (!pdf) throw new Error('Wells Fargo statement API response did not contain one PDF document');
  return pdf;
}

function assertArtifactResponse(
  response: BrowserNativeResponse,
  body: Buffer,
  kind: WellsFargoArtifactKind,
): void {
  if (!browserNativeResponseOk(response)) {
    throw new Error(`Wells Fargo ${kind} API returned status ${response.status}`);
  }
  if (kind === 'statement') {
    if (body.subarray(0, 5).toString('ascii') !== '%PDF-') {
      throw new Error('Wells Fargo statement API response did not have PDF magic');
    }
    return;
  }
  const sample = body.subarray(0, Math.min(body.length, 4096));
  if (sample.includes(0) || !sample.includes(44) || !/[\r\n]/.test(sample.toString('utf8'))) {
    throw new Error('Wells Fargo activity API response did not have CSV text magic');
  }
}

async function fetchWellsFargoStatement(page: Page, request: WellsFargoApiRequest) {
  const url = wellsFargoStatementDocumentUrl(request.url, page.url());
  if (
    !url ||
    !['GET', 'POST'].includes(request.method) ||
    request.body !== undefined ||
    (request.method === 'GET' && request.bodyBase64 !== undefined)
  ) {
    throw new Error('Wells Fargo statement link was not a verified document request');
  }
  // Statement links are single-use. A transport failure must never cause a replay.
  const direct = await runAuthenticatedHttpRequest(page, {
    url,
    method: request.method,
    maxRedirects: 0,
    timeoutMs: 30_000,
    headers: {
      accept: 'application/pdf, application/octet-stream, application/json',
      referer: page.url(),
      ...request.headers,
    },
    ...(request.bodyBase64 !== undefined
      ? { body: Buffer.from(request.bodyBase64, 'base64') }
      : {}),
  }).catch(() => {
    throw new Error(
      'Wells Fargo could not retrieve the statement. Refresh the connection to get a new link.',
    );
  });
  const response = wellsFargoCapturedStatementResponse(
    { url: direct.finalUrl, status: direct.status, headers: direct.headers, redirected: false },
    direct.body,
    page.url(),
  );
  if (
    !response ||
    !/^(?:application\/(?:pdf|octet-stream|json))(?:;|$)/i.test(
      response.headers['content-type'] ?? '',
    )
  )
    throw new Error('Wells Fargo did not return a valid statement document');
  return { ...response, transport: 'authenticated-http' as const };
}

export async function wellsFargoArtifactResponse(
  page: Page,
  kind: WellsFargoArtifactKind,
  request: WellsFargoApiRequest,
  capturedResponse?: BrowserNativeResponse,
): Promise<BrowserNativeResponse & { transport?: WellsFargoDownloadTransport }> {
  if (!capturedResponse) {
    if (kind === 'activity') {
      try {
        const direct = await runAuthenticatedHttpRequest(page, {
          url: asWellsFargoUrl(request.url).toString(),
          method: request.method,
          headers: {
            ...(request.body !== undefined && {
              'content-type': 'application/x-www-form-urlencoded',
            }),
            ...request.headers,
          },
          body:
            request.bodyBase64 === undefined
              ? request.body
              : Buffer.from(request.bodyBase64, 'base64'),
          maxRedirects: 0,
          timeoutMs: 10_000,
        });
        const response = {
          status: direct.status,
          url: direct.finalUrl,
          headers: direct.headers,
          bodyBase64: direct.body.toString('base64'),
          redirected: false,
          transport: 'authenticated-http' as const,
        };
        assertArtifactResponse(
          response,
          wellsFargoActivityBodyFromApiResponse(response),
          'activity',
        );
        return response;
      } catch {
        // This is a read-only export. The same request can run inside Chrome if
        // the bank rejects the HTTP client or responds with an authentication page.
      }
      return { ...(await executeWellsFargoApiRequest(page, request)), transport: 'browser-http' };
    }
    return fetchWellsFargoStatement(page, request);
  }
  if (kind !== 'statement') {
    throw new Error('Wells Fargo captured response did not belong to a statement');
  }
  const requestDestination = asWellsFargoUrl(request.url);
  const responseDestination = asWellsFargoUrl(capturedResponse.url);
  if (requestDestination.origin !== responseDestination.origin) {
    throw new Error('Wells Fargo captured statement response changed origin');
  }
  return capturedResponse;
}

async function downloadWellsFargoArtifact(
  page: Page,
  outputDir: string,
  plan: ArtifactPlan,
  request: WellsFargoApiRequest,
  capturedResponse?: BrowserNativeResponse,
): Promise<ArtifactDownload> {
  if (
    basename(plan.fileName) !== plan.fileName ||
    wellsFargoArtifactPlanFromFilename(plan.fileName) === null
  ) {
    throw new Error('Wells Fargo artifact filename is invalid');
  }
  const response = await wellsFargoArtifactResponse(page, plan.kind, request, capturedResponse);
  const body =
    plan.kind === 'activity'
      ? wellsFargoActivityBodyFromApiResponse(response)
      : wellsFargoStatementBodyFromApiResponse(response);
  assertArtifactResponse(response, body, plan.kind);
  const path = resolve(outputDir, plan.fileName);
  await writeFile(path, body, { mode: 0o600 });
  return {
    ...plan,
    path,
    byteLength: body.length,
    transport: response.transport ?? 'browser-capture',
  };
}

async function validateDownloadedWellsFargoArtifact(
  download: ArtifactDownload,
): Promise<WellsFargoDownloadedArtifact> {
  try {
    const validated = await validateWellsFargoArtifact(download.path);
    if (
      validated.kind !== download.kind ||
      validated.account.kind !== download.account.kind ||
      validated.account.last4 !== download.account.last4
    ) {
      throw new Error('Wells Fargo artifact validation changed its routing identity');
    }
    return { ...validated, accountId: download.accountId };
  } catch (error) {
    await unlink(download.path).catch(() => {});
    throw error;
  }
}

export function safeWellsFargoDiagnostic(error: unknown): string {
  const sourceLines =
    error instanceof Error ? [...(error.stack?.matchAll(/wellsFargo\.ts:(\d+):\d+/g) ?? [])] : [];
  const sourceLine = sourceLines[1]?.[1] ?? sourceLines[0]?.[1];
  const rawMessage = String(error instanceof Error ? error.message : error);
  const activation = rawMessage.match(
    /\(activation=(pending|clicked|click-failed|match-count-[0-9]{1,3}|timeout|rejected|direct-link-rejected)(?=[ )])/,
  )?.[1];
  const clickBlocker = rawMessage.match(
    / click-blocker=(intercepted|hidden|disabled|detached|moving|outside-viewport|unknown)(?=[ )])/,
  )?.[1];
  // Keep actionable copy and a bounded set of safe counters. DOM shapes and
  // arbitrary operation/path names must not consume the diagnostic budget or
  // become the import page's error message.
  const message = rawMessage.startsWith('Wells Fargo statement API request was not observed')
    ? 'Wells Fargo could not open a statement download. Try updating this connection again. ' +
      'Your existing data has not changed. (statement-request-not-observed' +
      (activation ? ` activation=${activation}` : '') +
      (clickBlocker ? ` click-blocker=${clickBlocker}` : '') +
      [
        'same-origin',
        'other-wells-origin',
        'statement-endpoints',
        'http-errors',
        'dialogs',
        'embedded-documents',
        'pdf-responses',
        'json-document-urls',
        'download-events',
        'direct-links',
        'rejected-direct-links',
        'new-pages',
      ]
        .flatMap((key) => {
          const match = rawMessage.match(new RegExp(`(?:[ (])${key}=(\\d{1,9})(?=[ )])`));
          return match ? [`${key}=${Math.min(Number(match[1]), 999)}`] : [];
        })
        .map((counter) => ` ${counter}`)
        .join('') +
      ')'
    : rawMessage;
  return `${message}${sourceLine ? ` (source-line=${sourceLine})` : ''}`
    .split('\n')[0]!
    .replace(/https?:\/\/\S+/gi, '<redacted-url>')
    .replace(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi, '<redacted-email>')
    .replace(/\$[\d,]+(?:\.\d{2})?/g, '<redacted-amount>')
    .replace(/\b\d(?:[ -]?\d){3,}\b/g, '<redacted-digits>')
    .replace(/\b(?:bearer|cookie|csrf|session|token)\s*[:=]\s*\S+/gi, '<redacted-secret>')
    .slice(0, 500);
}

export function wellsFargoBrowserWindowProgress(message: string): WellsFargoProgressEvent {
  return {
    step: 'browser-window',
    status: message.startsWith('Authentication browser delivered:') ? 'completed' : 'waiting',
    timestamp: new Date().toISOString(),
    message: safeWellsFargoDiagnostic(message),
  };
}

export function buildWellsFargoBrowserProgram(
  config: Pick<WellsFargoSyncConfig, 'accounts'>,
): string {
  return `async (page, _reportProgress, bindings) => {
    const config = ${JSON.stringify({ accounts: config.accounts })};
    const artifacts = [];
    const unavailable = [];
    const statementAccounts = [];
    const report = event => bindings.report(event);
    try {
      report({ step: 'sync', status: 'started', message: 'Starting Wells Fargo sync' });
      report({ step: 'authentication', status: 'started', message: 'Checking Wells Fargo authentication' });
      if (!await bindings.isAuthenticated(page)) {
        report({ step: 'authentication', status: 'waiting', message: 'Wells Fargo authentication is required' });
        return JSON.stringify({
          status: 'login-required',
          action: 'Sign in to Wells Fargo and complete MFA. EasyMoney will continue automatically.',
        });
      }
      report({ step: 'authentication', status: 'completed', message: 'Wells Fargo authentication is ready' });

      report({ step: 'account-discovery', status: 'started', message: 'Discovering Wells Fargo accounts' });
      const discoveredAccounts = await bindings.discoverAccounts(page, config.accounts);
      const accounts = await bindings.mapAccounts(discoveredAccounts, config.accounts);
      report({
        step: 'account-discovery', status: 'completed', message: 'Wells Fargo account discovery complete',
        accountCount: accounts.length, discoveredAccountCount: discoveredAccounts.length,
      });

      for (let accountIndex = 0; accountIndex < accounts.length; accountIndex += 1) {
        const account = accounts[accountIndex].remote;
        const planned = accounts[accountIndex].planned;
        const accountDetails = {
          accountIndex: accountIndex + 1,
          accountCount: accounts.length,
          accountKind: account.kind,
        };
        report({
          step: 'capability-discovery', status: 'started',
          message: 'Checking activity and statements for account ' + (accountIndex + 1) + ' of ' + accounts.length, ...accountDetails,
        });
        await bindings.openAccount(page, account);
        const capabilities = await bindings.accountCapabilities(page);
        report({
          step: 'capability-discovery', status: 'completed',
          message: 'Wells Fargo account artifact discovery complete', ...accountDetails,
        });

        if (capabilities.activity) {
          report({
            step: 'activity-metadata', status: 'started', message: 'Reading Wells Fargo activity request metadata',
            artifactKind: 'activity', ...accountDetails,
          });
          const request = await bindings.prepareActivityRequest(
            page,
            planned.activityFrom,
            planned.activityThrough,
          );
          report({
            step: 'activity-metadata', status: 'completed', message: 'Wells Fargo activity request metadata is ready',
            artifactKind: 'activity', ...accountDetails,
          });
          const fileName = 'wells-fargo-' + account.kind + '-' + account.last4 + '-' +
            planned.activityFrom + '-to-' + planned.activityThrough + '.csv';
          const plan = {
            accountId: planned.accountId,
            fileName,
            kind: 'activity',
            account: { kind: account.kind, last4: account.last4 },
            coveredFrom: planned.activityFrom,
            coveredThrough: planned.activityThrough,
          };
          report({
            step: 'activity-download', status: 'started', message: 'Downloading Wells Fargo activity through the authenticated API',
            artifactKind: 'activity', ...accountDetails,
          });
          const downloaded = await bindings.downloadArtifact(page, plan, request);
          report({
            step: 'activity-download', status: 'completed', message: 'Wells Fargo activity API download complete',
            artifactKind: 'activity', transport: downloaded.transport, ...accountDetails,
          });
          report({
            step: 'activity-validation', status: 'started', message: 'Validating Wells Fargo activity with EasyMoney',
            artifactKind: 'activity', ...accountDetails,
          });
          const validated = await bindings.validateArtifact(downloaded);
          artifacts.push(validated);
          report({
            step: 'activity-validation', status: 'completed', message: 'Wells Fargo activity validation complete',
            artifactKind: 'activity',
            byteLength: validated.byteLength,
            transactionCount: validated.transactionCount,
            balanceCount: validated.balanceCount,
            parserValidated: true,
            ...accountDetails,
          });
        } else {
          unavailable.push({
            accountId: planned.accountId,
            kind: 'activity',
            account: { kind: account.kind, last4: account.last4 },
          });
          report({
            step: 'activity-metadata', status: 'skipped', message: 'Wells Fargo did not offer activity for this account',
            artifactKind: 'activity', ...accountDetails,
          });
        }

        if (capabilities.statements) {
          statementAccounts.push({ account, planned, accountDetails });
        } else {
          unavailable.push({
            accountId: planned.accountId,
            kind: 'statement',
            account: { kind: account.kind, last4: account.last4 },
          });
          report({
            step: 'statement-metadata', status: 'skipped', message: 'Wells Fargo did not offer statements for this account',
            artifactKind: 'statement', ...accountDetails,
          });
        }
      }

      if (statementAccounts.length > 0) {
        await bindings.openAccount(page, statementAccounts.at(-1).account);
        await bindings.openStatements(page);
      }
      for (const { account, planned, accountDetails } of statementAccounts) {
        report({
          step: 'statement-metadata', status: 'started', message: 'Finding statements for account ' + accountDetails.accountIndex + ' of ' + accounts.length,
          artifactKind: 'statement', ...accountDetails,
        });
        const statements = await bindings.discoverStatements(
          page,
          account,
          planned.statementFrom,
          planned.statementThrough,
        );
        report({
          step: 'statement-metadata', status: 'completed', message: 'Wells Fargo statement metadata discovery complete',
          artifactKind: 'statement', artifactCount: statements.length, ...accountDetails,
        });
        for (let artifactIndex = 0; artifactIndex < statements.length; artifactIndex += 1) {
          const statement = statements[artifactIndex];
          const artifactDetails = {
            artifactKind: 'statement',
            artifactIndex: artifactIndex + 1,
            artifactCount: statements.length,
            ...accountDetails,
          };
          const fileName = 'wells-fargo-' + account.kind + '-' + account.last4 + '-' + statement.date + '.pdf';
          const plan = {
            accountId: planned.accountId,
            fileName,
            kind: 'statement',
            account: { kind: account.kind, last4: account.last4 },
            coveredFrom: statement.date,
            coveredThrough: statement.date,
          };
          report({
            step: 'statement-download', status: 'started', message: 'Downloading a Wells Fargo statement through the authenticated API',
            ...artifactDetails,
          });
          const downloaded = await bindings.downloadArtifact(
            page,
            plan,
            statement.request,
            statement.capturedResponse,
          );
          report({
            step: 'statement-download', status: 'completed', message: 'Wells Fargo statement API download complete', transport: downloaded.transport,
            ...artifactDetails,
          });
          report({
            step: 'statement-validation', status: 'started', message: 'Validating a Wells Fargo statement with EasyMoney',
            ...artifactDetails,
          });
          const validated = await bindings.validateArtifact(downloaded);
          artifacts.push(validated);
          report({
            step: 'statement-validation', status: 'completed', message: 'Wells Fargo statement validation complete',
            byteLength: validated.byteLength,
            transactionCount: validated.transactionCount,
            balanceCount: validated.balanceCount,
            parserValidated: true,
            statementTotalsValidation: validated.statementTotalsValidation ?? 'unavailable',
            ...artifactDetails,
          });
        }
      }
      if (artifacts.some(artifact => artifact.kind === 'statement')) bindings.statementsValidated?.(page);
      report({
        step: 'sync', status: 'completed', message: 'Wells Fargo downloads are ready for review',
        accountCount: accounts.length,
        artifactCount: artifacts.length,
        unavailableArtifactCount: unavailable.length,
      });
      return JSON.stringify({
        status: 'complete',
        accounts: accounts.map(({ remote }) => ({ kind: remote.kind, last4: remote.last4 })),
        artifacts,
        unavailable,
      });
    } catch (error) {
      if (!artifacts.length && bindings.needsFreshLogin?.(error)) {
        report({ step: 'authentication', status: 'waiting', message: 'Sign in again to continue your Wells Fargo update' });
        return JSON.stringify({status: 'login-required', action: 'Your Wells Fargo session expired. Sign in to continue.'});
      }
      const diagnostic = bindings.safeError(error);
      report({ step: 'sync', status: 'failed', message: 'Wells Fargo sync failed', diagnostic });
      return JSON.stringify({ status: 'error', message: diagnostic });
    }
  }`;
}

export async function runWellsFargoSyncInAuthenticatedPage(
  page: Page,
  config: Pick<WellsFargoSyncConfig, 'outputDir' | 'accounts'>,
  onProgress: WellsFargoProgressReporter = () => {},
): Promise<WellsFargoSyncResult> {
  if (config.accounts.length === 0)
    throw new Error('Wells Fargo sync requires at least one planned account');
  validateWellsFargoSyncAccounts(config.accounts);
  const outputDir = resolve(config.outputDir);
  await mkdir(outputDir, { recursive: true, mode: 0o700 });
  await ensureWellsFargoAccountSummary(page);
  const program = Function(
    `"use strict"; return (${buildWellsFargoBrowserProgram(config)});`,
  )() as (
    browserPage: Page,
    reportProgress: (message: string) => void,
    bindings: Record<string, unknown>,
  ) => Promise<unknown>;
  const result = decodeInstitutionBrowserProgramResult<BrowserResult>(
    await program(page, () => {}, wellsFargoBrowserBindings(outputDir, onProgress)),
  );
  if (result.status === 'login-required') {
    throw new Error('Wells Fargo authentication is required');
  }
  if (result.status !== 'complete') {
    throw new Error(result.message ?? 'Wells Fargo sync did not complete');
  }
  return {
    accounts: result.accounts,
    artifacts: result.artifacts,
    unavailable: result.unavailable,
  };
}

export async function runWellsFargoSync(
  config: WellsFargoSyncConfig,
  onProgress: WellsFargoProgressReporter = () => {},
): Promise<WellsFargoSyncResult> {
  if (config.accounts.length === 0)
    throw new Error('Wells Fargo sync requires at least one planned account');
  validateWellsFargoSyncAccounts(config.accounts);
  const outputDir = resolve(config.outputDir);
  await mkdir(outputDir, { recursive: true, mode: 0o700 });
  let completedStatementPage: Page | undefined;
  const result = await runInstitutionBrowserProgram<BrowserResult>(
    {
      name: config.session ?? DEFAULT_SESSION,
      startUrl: LOGIN_URL,
      profilePath: config.profilePath,
      ...(config.headless === undefined
        ? {}
        : {
            contextOptions: { headless: config.headless },
          }),
    },
    buildWellsFargoBrowserProgram(config),
    {
      completionDescription: 'Wells Fargo downloads are ready for review.',
      isAuthenticated: (page) =>
        isWellsFargoAuthenticatedPage(
          page,
          AUTHENTICATION_PROBE_TIMEOUT_MS,
          page === completedStatementPage ? 'statement-checkpoint' : 'probe',
        ),
      waitUntilAuthenticated: waitUntilWellsFargoAuthenticated,
      onProgress: (message) => onProgress(wellsFargoBrowserWindowProgress(message)),
      programBindings: (headless) => ({
        ...wellsFargoBrowserBindings(outputDir, onProgress, headless),
        statementsValidated: (page: Page) => {
          completedStatementPage = page;
        },
      }),
    },
  );
  if (result.status === 'login-required') {
    throw new Error('Wells Fargo authentication is required');
  }
  if (result.status !== 'complete') {
    throw new Error(result.message ?? 'Wells Fargo sync did not complete');
  }
  return {
    accounts: result.accounts,
    artifacts: result.artifacts,
    unavailable: result.unavailable,
  };
}
