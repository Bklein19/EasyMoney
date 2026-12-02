import { afterEach, describe, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Browser, BrowserContext, Page } from 'playwright';

import {
  checkAuthenticationForCheckpoint,
  chromeBrowserProfileOwner,
  closeBrowserContext,
  createCachedNormalChromeUserAgent,
  decodeInstitutionBrowserProgramResult,
  deriveNormalChromeUserAgent,
  deliverHeadedBrowserWindow,
  institutionAutomationControlledLaunchArgument,
  institutionBrowserIgnoredDefaultArguments,
  institutionBrowserLaunchArguments,
  institutionBrowserContextOptions,
  institutionBrowserLaunchStrategy,
  institutionStartPage,
  launchPersistentContextWithDeadline,
  normalizeHeadlessUserAgent,
  openInstitutionStartPage,
  passwordManagerStatus,
  persistBrowserAuthentication,
  playwrightAuthenticationResumeUrlPath,
  playwrightAuthStatePath,
  playwrightEnableAutomationLaunchArgument,
  playwrightHasSavedAuthentication,
  playwrightProfilePath,
  playwrightSessionStoragePath,
  restoreBrowserAuthentication,
  restoredInstitutionStartUrl,
  savedAuthenticationResumeUrl,
  runInstitutionBrowserProgram,
  setDevelopmentPageInspector,
  runWhileBrowserOpen,
  runWhilePersistentBrowserOpen,
  showAuthenticationChapter,
  showSyncCompletionChapter,
  waitForInteractiveAuthentication,
  withInteractiveBrowserLease,
  withPlaywrightPage,
  withTransientBrowserProfile,
} from './dataSync/browserSession.ts';

const temporaryDirectories: string[] = [];

afterEach(async () => {
  setDevelopmentPageInspector(undefined);
  await Promise.all(
    temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

describe('development browser inspection', () => {
  test.each([true, false])('inspects only authenticated pages: %s', async (authenticated) => {
    let inspections = 0;
    setDevelopmentPageInspector(async () => {
      inspections += 1;
    });
    const page = { screencast: { showChapter: async () => {} } } as unknown as Page;
    await runInstitutionBrowserProgram(
      {
        name: 'inspection-test',
        startUrl: 'https://example.test',
        persistAuthentication: false,
      },
      'async () => JSON.stringify({ status: "complete" })',
      {
        completionDescription: 'Done',
        isAuthenticated: async () => authenticated,
      },
      {
        withPlaywrightPage: async (options, operation) => {
          expect(options.contextOptions?.headless).toBe(false);
          return operation(page, {} as BrowserContext);
        },
        withTransientBrowserProfile: async (operation) => operation('/private/tmp/inspection-test'),
      },
    );
    expect(inspections).toBe(authenticated ? 1 : 0);
  });

  test('explicit headless inspection never opens an interactive login window on expired authentication', async () => {
    let attempts = 0;
    let inspections = 0;
    setDevelopmentPageInspector(
      async () => {
        inspections++;
      },
      { headless: true },
    );
    const result = await runInstitutionBrowserProgram(
      {
        name: 'headless-inspection-test',
        startUrl: 'https://example.test',
        persistAuthentication: false,
      },
      'async () => ({ status: "login-required" })',
      { completionDescription: 'Done', isAuthenticated: async () => false },
      {
        withPlaywrightPage: async (options, operation) => {
          attempts++;
          expect(options.contextOptions?.headless).toBe(true);
          return operation({} as Page, {} as BrowserContext);
        },
        withTransientBrowserProfile: async (operation) => operation('/private/tmp/inspection-test'),
      },
    );
    expect(result.status).toBe('login-required');
    expect(attempts).toBe(1);
    expect(inspections).toBe(0);
  });
});

describe('Playwright session helper', () => {
  test('enables shared sign-in once 1Password has Incognito access', async () => {
    const profile = await mkdtemp(join(tmpdir(), 'easymoney-password-manager-'));
    temporaryDirectories.push(profile);
    const defaultProfile = join(profile, 'Default');
    await mkdir(defaultProfile);
    const extensionId = 'aeblfdkhhhdcdjpifhhbdiojplfjncoa';
    const preferences = (registration: object) =>
      JSON.stringify({ extensions: { settings: { [extensionId]: registration } } });
    const securePreferences = join(defaultProfile, 'Secure Preferences');
    const plainPreferences = join(defaultProfile, 'Preferences');

    expect(await passwordManagerStatus(profile)).toBe('not-installed');
    await writeFile(plainPreferences, preferences({ incognito: true, state: 1 }));
    expect(await passwordManagerStatus(profile)).toBe('ready');
    await writeFile(securePreferences, preferences({ from_webstore: true, disable_reasons: [] }));
    expect(await passwordManagerStatus(profile)).toBe('needs-permission');
    await writeFile(securePreferences, preferences({ incognito: true, disable_reasons: [1] }));
    expect(await passwordManagerStatus(profile)).toBe('needs-permission');
    await writeFile(securePreferences, preferences({ incognito: true, disable_reasons: [] }));
    expect(await passwordManagerStatus(profile)).toBe('ready');
    const optOut = join(profile, '.easymoney-shared-login-disabled');
    await writeFile(optOut, 'true');
    expect(await passwordManagerStatus(profile)).toBe('off');
    await rm(optOut);
    expect(await passwordManagerStatus(profile)).toBe('ready');
    await writeFile(securePreferences, preferences({ incognito: false, disable_reasons: [] }));
    expect(await passwordManagerStatus(profile)).toBe('needs-permission');
  });

  test('uses stable platform-specific persistent profile locations', () => {
    expect(
      playwrightProfilePath('tiaa-catchup', {
        home: '/Users/example',
        platform: 'darwin',
        env: {},
      }),
    ).toBe('/Users/example/Library/Application Support/EasyMoney/playwright-profiles/tiaa-catchup');
    expect(
      playwrightProfilePath('tiaa-catchup', {
        home: 'C:\\Users\\example',
        platform: 'win32',
        env: { LOCALAPPDATA: 'C:\\Users\\example\\AppData\\Local' },
      }),
    ).toBe('C:\\Users\\example\\AppData\\Local\\EasyMoney\\playwright-profiles\\tiaa-catchup');
    expect(
      playwrightProfilePath('tiaa-catchup', {
        home: '/home/example',
        platform: 'linux',
        env: { XDG_STATE_HOME: '/state' },
      }),
    ).toBe('/state/easymoney/playwright-profiles/tiaa-catchup');
  });

  test('keeps auth state inside the private institution profile', () => {
    expect(playwrightAuthStatePath('/profiles/tiaa-catchup')).toBe(
      '/profiles/tiaa-catchup/.easymoney-auth-state.json',
    );
    expect(playwrightSessionStoragePath('/profiles/tiaa-catchup')).toBe(
      '/profiles/tiaa-catchup/.easymoney-session-storage.json',
    );
    expect(playwrightAuthenticationResumeUrlPath('/profiles/tiaa-catchup')).toBe(
      '/profiles/tiaa-catchup/.easymoney-auth-resume-url.json',
    );
  });

  test('restores only a query-free private same-origin URL and bypasses it after cached auth expires', async () => {
    const profilePath = await mkdtemp(join(tmpdir(), 'easymoney-playwright-resume-url-'));
    temporaryDirectories.push(profilePath);
    const resumePath = playwrightAuthenticationResumeUrlPath(profilePath);
    await writeFile(
      resumePath,
      JSON.stringify({
        version: 1,
        url: 'https://accounts.example.test/summary?SAMLart=one-time-state#resume',
      }),
    );

    expect(
      await savedAuthenticationResumeUrl(profilePath, 'https://accounts.example.test/login'),
    ).toBe('https://accounts.example.test/summary');
    expect(
      await savedAuthenticationResumeUrl(profilePath, 'https://login.example.test/start'),
    ).toBeNull();
    expect(
      await restoredInstitutionStartUrl(profilePath, 'https://accounts.example.test/login', true),
    ).toBe('https://accounts.example.test/summary');
    expect(
      await restoredInstitutionStartUrl(profilePath, 'https://accounts.example.test/login', false),
    ).toBe('https://accounts.example.test/login');
    expect(
      await restoredInstitutionStartUrl(
        profilePath,
        'https://accounts.example.test/login',
        true,
        true,
      ),
    ).toBe('https://accounts.example.test/login');

    await writeFile(
      resumePath,
      JSON.stringify({
        version: 1,
        url: 'https://user:secret@accounts.example.test/summary',
      }),
    );
    expect(
      await savedAuthenticationResumeUrl(profilePath, 'https://accounts.example.test/login'),
    ).toBeNull();
  });

  test('detects saved authentication independently from the browser profile', async () => {
    const root = await mkdtemp(join(tmpdir(), 'easymoney-playwright-session-'));
    temporaryDirectories.push(root);
    const profilePath = join(root, 'vanguard-catchup');
    await mkdir(profilePath, { recursive: true });

    expect(await playwrightHasSavedAuthentication('vanguard-catchup', profilePath)).toBe(false);
    await writeFile(playwrightAuthStatePath(profilePath), '{}');
    expect(await playwrightHasSavedAuthentication('vanguard-catchup', profilePath)).toBe(true);
  });

  test('reopens the institution start page after restoring cached authentication', async () => {
    const navigations: Array<{ url: string; options: unknown }> = [];
    const page = {
      url: () => 'https://example.test/login',
      goto: async (url: string, options: unknown) => {
        navigations.push({ url, options });
        return null;
      },
    } as unknown as Page;

    await openInstitutionStartPage(page, 'https://example.test/start', true);

    expect(navigations).toEqual([
      {
        url: 'https://example.test/start',
        options: { waitUntil: 'domcontentloaded' },
      },
    ]);
  });

  test('preserves an interactive page when there is no cached authentication to restore', async () => {
    let navigated = false;
    const page = {
      url: () => 'https://example.test/login',
      goto: async () => {
        navigated = true;
        return null;
      },
    } as unknown as Page;

    await openInstitutionStartPage(page, 'https://example.test/start', false);

    expect(navigated).toBe(false);
  });

  test('creates a fresh fallback page before closing restored pages', async () => {
    const events: string[] = [];
    const restoredPage = {
      isClosed: () => false,
      close: async () => {
        events.push('close-restored');
      },
    } as unknown as Page;
    const freshPage = { isClosed: () => false } as unknown as Page;
    const context = {
      pages: () => [restoredPage],
      newPage: async () => {
        events.push('create-fresh');
        return freshPage;
      },
    } as unknown as Pick<BrowserContext, 'newPage' | 'pages'>;

    expect(await institutionStartPage(context, true)).toBe(freshPage);
    expect(events).toEqual(['create-fresh', 'close-restored']);
  });

  test('continues with the fresh page when a restored page never finishes closing', async () => {
    const restoredPage = {
      isClosed: () => false,
      close: () => new Promise<void>(() => {}),
    } as unknown as Page;
    const freshPage = { isClosed: () => false } as unknown as Page;
    const context = {
      pages: () => [restoredPage],
      newPage: async () => freshPage,
    } as unknown as Pick<BrowserContext, 'newPage' | 'pages'>;

    const startedAt = performance.now();
    expect(await institutionStartPage(context, true, 10, 10)).toBe(freshPage);
    expect(performance.now() - startedAt).toBeLessThan(250);
  });

  test('normalizes only the headless Chrome product token', () => {
    expect(
      normalizeHeadlessUserAgent(
        'Mozilla/5.0 AppleWebKit/537.36 HeadlessChrome/151.0.0.0 Safari/537.36',
      ),
    ).toBe('Mozilla/5.0 AppleWebKit/537.36 Chrome/151.0.0.0 Safari/537.36');
    expect(
      normalizeHeadlessUserAgent('Mozilla/5.0 AppleWebKit/537.36 Chrome/151.0.0.0 Safari/537.36'),
    ).toBe('Mozilla/5.0 AppleWebKit/537.36 Chrome/151.0.0.0 Safari/537.36');
  });

  test('suppresses AutomationControlled for every institution browser launch', () => {
    expect(institutionAutomationControlledLaunchArgument).toBe(
      '--disable-blink-features=AutomationControlled',
    );
    expect(institutionBrowserLaunchArguments()).toEqual([
      '--disable-blink-features=AutomationControlled',
    ]);
    expect(
      institutionBrowserLaunchArguments(
        ['--window-size=1200,800', '--disable-blink-features=MediaRouter'],
        ['--disable-blink-features', 'AutomationControlled,Translate', '--start-maximized'],
      ),
    ).toEqual([
      '--disable-blink-features=AutomationControlled,MediaRouter,Translate',
      '--window-size=1200,800',
      '--start-maximized',
    ]);
  });

  test('preserves password-manager extensions and native sign-in UI in institution browsers', () => {
    expect(playwrightEnableAutomationLaunchArgument).toBe('--enable-automation');
    const defaults = ['--enable-automation', '--disable-extensions'];
    expect(institutionBrowserIgnoredDefaultArguments()).toEqual(defaults);
    expect(
      institutionBrowserIgnoredDefaultArguments(['--mute-audio', '--enable-automation']),
    ).toEqual(['--mute-audio', ...defaults]);
    expect(
      institutionBrowserIgnoredDefaultArguments(['--disable-extensions', '--mute-audio']),
    ).toEqual(['--disable-extensions', '--mute-audio', '--enable-automation']);
    expect(institutionBrowserIgnoredDefaultArguments(true)).toBe(true);
    expect(institutionBrowserIgnoredDefaultArguments(false)).toEqual(defaults);
  });

  test('caches one successful normal Chrome user-agent derivation', async () => {
    let calls = 0;
    const normalChromeUserAgent = createCachedNormalChromeUserAgent(async () => {
      calls += 1;
      await Bun.sleep(5);
      return 'Mozilla/5.0 Chrome/151.0.0.0 Safari/537.36';
    });

    expect(
      await Promise.all([
        normalChromeUserAgent(),
        normalChromeUserAgent(),
        normalChromeUserAgent(),
      ]),
    ).toEqual([
      'Mozilla/5.0 Chrome/151.0.0.0 Safari/537.36',
      'Mozilla/5.0 Chrome/151.0.0.0 Safari/537.36',
      'Mozilla/5.0 Chrome/151.0.0.0 Safari/537.36',
    ]);
    expect(await normalChromeUserAgent()).toBe('Mozilla/5.0 Chrome/151.0.0.0 Safari/537.36');
    expect(calls).toBe(1);
  });

  test('bounds the installed Chrome user-agent probe and closes a started browser', async () => {
    let closeCalls = 0;
    const browser = {
      newPage: () => new Promise<Page>(() => {}),
      close: async () => {
        closeCalls += 1;
      },
    } as unknown as Pick<Browser, 'newPage' | 'close'>;

    const startedAt = performance.now();
    await expect(
      deriveNormalChromeUserAgent({
        timeoutMs: 10,
        launch: async () => browser,
      }),
    ).rejects.toThrow('Timed out reading the installed Chrome user agent');
    expect(performance.now() - startedAt).toBeLessThan(250);
    expect(closeCalls).toBe(1);
  });

  test('leaves headed context options and browser identity untouched', async () => {
    let probes = 0;
    const headedOptions = {
      headless: false,
      userAgent: 'Institution-supplied headed browser identity',
      locale: 'en-US',
    };

    expect(
      await institutionBrowserContextOptions(headedOptions, async () => {
        probes += 1;
        return 'Mozilla/5.0 Chrome/151.0.0.0 Safari/537.36';
      }),
    ).toBe(headedOptions);
    expect(probes).toBe(0);
  });

  test('overrides every headless context with the shared normal Chrome identity', async () => {
    expect(
      await institutionBrowserContextOptions(
        {
          headless: true,
          userAgent: 'Institution-specific identity',
          locale: 'en-US',
        },
        async () => 'Mozilla/5.0 Chrome/151.0.0.0 Safari/537.36',
      ),
    ).toEqual({
      headless: true,
      userAgent: 'Mozilla/5.0 Chrome/151.0.0.0 Safari/537.36',
      locale: 'en-US',
    });
  });

  test('sends the shared normal Chrome identity for page and context requests', async () => {
    const root = await mkdtemp(join(tmpdir(), 'easymoney-playwright-user-agent-'));
    temporaryDirectories.push(root);
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: (request) =>
        Response.json({
          userAgent: request.headers.get('user-agent'),
        }),
    });
    const origin = `http://127.0.0.1:${server.port}`;
    let capturedStartNavigation = false;

    try {
      await withPlaywrightPage(
        {
          name: 'user-agent-fixture',
          startUrl: `${origin}/page-navigation`,
          profilePath: join(root, 'profile'),
          persistAuthentication: false,
          browserLaunchTimeoutMs: 30_000,
          contextOptions: { headless: true },
          beforeStartNavigation: (page) => {
            page.once('request', (request) => {
              if (request.url() === `${origin}/page-navigation`) capturedStartNavigation = true;
            });
          },
        },
        async (page, context) => {
          const navigatorUserAgent = await page.evaluate(() => navigator.userAgent);
          const pageRequest = JSON.parse(await page.locator('body').innerText()) as {
            userAgent: string;
          };
          const contextRequest = await context.request.fetch(`${origin}/context-request`);
          const contextRequestBody = (await contextRequest.json()) as { userAgent: string };

          expect(navigatorUserAgent).toContain(' Chrome/');
          expect(navigatorUserAgent).not.toContain('HeadlessChrome/');
          expect(await page.evaluate(() => navigator.webdriver)).toBe(false);
          expect(pageRequest.userAgent).toBe(navigatorUserAgent);
          expect(contextRequestBody.userAgent).toBe(navigatorUserAgent);
          expect(capturedStartNavigation).toBe(true);
        },
      );
    } finally {
      await server.stop(true);
    }
  }, 90_000);

  test('does not hang when opening the first page after browser launch never settles', async () => {
    const context = {
      pages: () => [],
      newPage: () => new Promise<Page>(() => {}),
    } as unknown as Pick<BrowserContext, 'newPage' | 'pages'>;

    const startedAt = performance.now();
    await expect(institutionStartPage(context, false, 10)).rejects.toThrow(
      'Timed out opening an institution browser page',
    );
    expect(performance.now() - startedAt).toBeLessThan(250);
  });

  test('uses saved authentication headlessly with a headed login fallback', () => {
    expect(institutionBrowserLaunchStrategy({ hasSavedAuthentication: true })).toEqual({
      initialHeadless: true,
      allowHeadedAuthenticationFallback: true,
    });
    expect(institutionBrowserLaunchStrategy({ hasSavedAuthentication: false })).toEqual({
      initialHeadless: false,
      allowHeadedAuthenticationFallback: false,
    });
  });

  test.each([0, 2])(
    'delivers a normal on-screen headed browser after %i context replacements',
    async (contextReplacements) => {
      const events: string[] = [];
      let bounds: {
        left: number;
        top: number;
        width: number;
        height: number;
        windowState: 'normal' | 'minimized';
      } = {
        left: -2_000,
        top: -1_500,
        width: 1_400,
        height: 1_000,
        windowState: 'minimized',
      };
      const cdp = {
        send: async (
          method: string,
          parameters?: {
            bounds?: Partial<typeof bounds>;
          },
        ) => {
          events.push(method);
          if (method === 'Browser.getWindowForTarget') return { windowId: 7, bounds };
          if (method === 'Browser.setWindowBounds' && parameters?.bounds) {
            bounds = { ...bounds, ...parameters.bounds };
          }
          return {};
        },
        detach: async () => {
          events.push('detach');
        },
      };
      let evaluations = 0;
      const page = {
        evaluate: async () => {
          if (evaluations++ < contextReplacements)
            throw new Error(
              'evaluate: Execution context was destroyed, most likely because of a navigation',
            );
          return { left: 0, top: 25, width: 1_280, height: 775 };
        },
        isClosed: () => false,
        waitForLoadState: async () => {},
        bringToFront: async () => {
          events.push('foreground');
        },
      } as unknown as Page;
      const context = {
        newCDPSession: async () => cdp,
      } as unknown as BrowserContext;
      const diagnostics: string[] = [];

      const delivery = await deliverHeadedBrowserWindow(page, context, {
        headless: false,
        platform: 'darwin',
        activateApplication: async () => {
          events.push('activate');
        },
        onDiagnostic: (message) => diagnostics.push(message),
      });

      expect(delivery).toEqual({
        headed: true,
        nativeWindow: true,
        windowState: 'normal',
        onScreen: true,
        activation: 'macos-requested',
      });
      expect(evaluations).toBe(contextReplacements + 1);
      expect(bounds).toEqual({
        left: 0,
        top: 25,
        width: 1_280,
        height: 775,
        windowState: 'normal',
      });
      expect(events).toEqual([
        'Browser.getWindowForTarget',
        'Browser.setWindowBounds',
        'Browser.setWindowBounds',
        'foreground',
        'activate',
        'foreground',
        'Browser.getWindowForTarget',
        'detach',
      ]);
      expect(diagnostics).toEqual([
        'Authentication browser delivered: headed=true nativeWindow=true windowState=normal ' +
          'onScreen=true activation=macos-requested',
      ]);
    },
  );

  test.each([
    ['Execution context was destroyed', false, 5],
    ['Execution context was destroyed', true, 1],
    ['Target page, context or browser has been closed', true, 1],
    ['Unexpected evaluation failure', false, 1],
  ] as const)(
    'fails closed for screen-bound error %s (closed=%s)',
    async (message, closed, expectedAttempts) => {
      let attempts = 0;
      let nativeCalls = 0;
      const page = {
        evaluate: async () => {
          attempts += 1;
          throw new Error(message);
        },
        isClosed: () => closed,
        waitForLoadState: async () => {},
      } as unknown as Page;
      const context = {
        newCDPSession: async () => {
          nativeCalls += 1;
        },
      } as unknown as BrowserContext;
      const diagnostics: string[] = [];
      await expect(
        deliverHeadedBrowserWindow(page, context, {
          headless: false,
          onDiagnostic: (message) => diagnostics.push(message),
        }),
      ).rejects.toThrow(message);
      expect(attempts).toBe(expectedAttempts);
      expect(nativeCalls).toBe(0);
      expect(diagnostics).toEqual([]);
    },
  );

  test('rejects headed-window delivery from a headless browser', async () => {
    const page = {} as Page;
    const context = {} as Pick<BrowserContext, 'newCDPSession'>;

    await expect(
      deliverHeadedBrowserWindow(page, context, {
        headless: true,
      }),
    ).rejects.toThrow(
      'Cannot deliver an interactive authentication window from a headless browser',
    );
  });

  test('uses the shared login browser only for headed fallback and keeps authentication per connection', async () => {
    const root = await mkdtemp(join(tmpdir(), 'easymoney-playwright-profile-split-'));
    temporaryDirectories.push(root);
    const canonicalProfilePath = join(root, 'profiles', 'tiaa-catchup');
    const sharedLoginProfilePath = join(root, 'profiles', 'shared-bank-login');
    const transientRoot = join(root, 'transient');
    await mkdir(canonicalProfilePath, { recursive: true });
    await writeFile(
      playwrightAuthStatePath(canonicalProfilePath),
      JSON.stringify({ cookies: [], origins: [] }),
    );

    const attempts: Array<{
      headless: boolean;
      profilePath: string;
      authenticationProfilePath: string;
      interactiveLeaseProfilePath: string;
      sharedLoginProfilePath?: string;
      forceStartUrl: boolean;
    }> = [];
    let transientProfilePath = '';
    let transientProfileMode = 0;
    let transientSeedProfilePath = '';
    const fakeWithPlaywrightPage: typeof withPlaywrightPage = async (sessionOptions, operation) => {
      const headless = sessionOptions.contextOptions?.headless ?? false;
      attempts.push({
        headless,
        profilePath: sessionOptions.profilePath ?? '',
        authenticationProfilePath: sessionOptions.authenticationProfilePath ?? '',
        interactiveLeaseProfilePath: sessionOptions.interactiveLeaseProfilePath ?? '',
        sharedLoginProfilePath: sessionOptions.sharedLoginProfilePath,
        forceStartUrl: sessionOptions.forceStartUrl ?? false,
      });
      const context = new EventEmitter();
      const page = Object.assign(new EventEmitter(), {
        headlessProbe: headless,
        isClosed: () => false,
        context: () => context,
        screencast: { showChapter: async () => {} },
      }) as unknown as Page;
      Object.assign(context, { pages: () => [page] });
      return operation(page, context as unknown as BrowserContext);
    };
    const fakeWithTransientBrowserProfile: typeof withTransientBrowserProfile = async (
      operation,
      options = {},
    ) =>
      withTransientBrowserProfile(
        async (profilePath) => {
          transientProfilePath = profilePath;
          transientProfileMode = (await stat(profilePath)).mode & 0o777;
          transientSeedProfilePath = options.seedProfilePath ?? '';
          return operation(profilePath);
        },
        { ...options, temporaryRoot: transientRoot },
      );

    const result = await runInstitutionBrowserProgram(
      {
        name: 'tiaa-catchup',
        startUrl: 'https://example.test/start',
        profilePath: canonicalProfilePath,
        sharedLoginProfilePath,
      },
      `async page => JSON.stringify({ status: page.headlessProbe ? 'login-required' : 'complete' })`,
      {
        completionDescription: 'Downloads complete.',
        isAuthenticated: async () => false,
      },
      {
        withPlaywrightPage: fakeWithPlaywrightPage,
        withTransientBrowserProfile: fakeWithTransientBrowserProfile,
      },
    );

    expect(result.status).toBe('complete');
    expect(transientProfilePath).not.toBe(canonicalProfilePath);
    expect(transientProfileMode).toBe(0o700);
    expect(transientSeedProfilePath).toBe(canonicalProfilePath);
    expect(attempts).toEqual([
      {
        headless: true,
        profilePath: transientProfilePath,
        authenticationProfilePath: canonicalProfilePath,
        interactiveLeaseProfilePath: canonicalProfilePath,
        sharedLoginProfilePath: undefined,
        forceStartUrl: false,
      },
      {
        headless: false,
        profilePath: canonicalProfilePath,
        authenticationProfilePath: canonicalProfilePath,
        interactiveLeaseProfilePath: canonicalProfilePath,
        sharedLoginProfilePath,
        forceStartUrl: true,
      },
    ]);
    expect(
      await stat(transientProfilePath).then(
        () => true,
        () => false,
      ),
    ).toBe(false);
  });

  test('seeds a private transient profile with browser-owned state and excludes live locks', async () => {
    const root = await mkdtemp(join(tmpdir(), 'easymoney-playwright-profile-seed-'));
    temporaryDirectories.push(root);
    const canonicalProfilePath = join(root, 'canonical');
    const transientRoot = join(root, 'transient');
    await mkdir(join(canonicalProfilePath, 'Default', 'Session Storage'), { recursive: true });
    await writeFile(
      join(canonicalProfilePath, 'Default', 'Session Storage', 'browser-owned-state'),
      'private-test-state',
    );
    for (const lockName of [
      '.interactive-browser.lock',
      'DevToolsActivePort',
      'SingletonCookie',
      'SingletonLock',
      'SingletonSocket',
      'lockfile',
    ]) {
      await writeFile(join(canonicalProfilePath, lockName), 'stale-lock');
    }

    let transientProfilePath = '';
    const copiedState = await withTransientBrowserProfile(
      async (profilePath) => {
        transientProfilePath = profilePath;
        expect((await stat(profilePath)).mode & 0o777).toBe(0o700);
        for (const lockName of [
          '.interactive-browser.lock',
          'DevToolsActivePort',
          'SingletonCookie',
          'SingletonLock',
          'SingletonSocket',
          'lockfile',
        ]) {
          expect(
            await stat(join(profilePath, lockName)).then(
              () => true,
              () => false,
            ),
          ).toBe(false);
        }
        return readFile(
          join(profilePath, 'Default', 'Session Storage', 'browser-owned-state'),
          'utf8',
        );
      },
      {
        temporaryRoot: transientRoot,
        seedProfilePath: canonicalProfilePath,
      },
    );

    expect(copiedState).toBe('private-test-state');
    expect(
      await stat(transientProfilePath).then(
        () => true,
        () => false,
      ),
    ).toBe(false);
    expect(
      await readFile(
        join(canonicalProfilePath, 'Default', 'Session Storage', 'browser-owned-state'),
        'utf8',
      ),
    ).toBe('private-test-state');
  });

  test('continues in the authenticated headed attempt and saves a future headless probe', async () => {
    const root = await mkdtemp(join(tmpdir(), 'easymoney-playwright-auth-resume-'));
    temporaryDirectories.push(root);
    const canonicalProfilePath = join(root, 'profiles', 'fidelity-catchup');
    const transientRoot = join(root, 'transient');
    await mkdir(canonicalProfilePath, { recursive: true });
    await writeFile(
      playwrightAuthStatePath(canonicalProfilePath),
      JSON.stringify({
        cookies: [{ name: 'stale-session', value: 'old', domain: '.example.test', path: '/' }],
        origins: [],
      }),
    );

    const attempts: Array<{
      headless: boolean;
      profilePath: string;
      authenticationProfilePath: string;
      forceStartUrl: boolean;
      restoredFreshAuthentication: boolean;
    }> = [];
    const programCalls: number[] = [];
    let attemptNumber = 0;
    const fakeWithPlaywrightPage: typeof withPlaywrightPage = async (sessionOptions, operation) => {
      const headless = sessionOptions.contextOptions?.headless ?? false;
      attemptNumber += 1;
      const authenticationProfilePath = sessionOptions.authenticationProfilePath ?? '';
      const savedState = JSON.parse(
        await readFile(playwrightAuthStatePath(authenticationProfilePath), 'utf8'),
      ) as { cookies?: Array<{ name?: string }> };
      const restoredFreshAuthentication =
        savedState.cookies?.some((cookie) => cookie.name === 'fresh-session') ?? false;
      attempts.push({
        headless,
        profilePath: sessionOptions.profilePath ?? '',
        authenticationProfilePath,
        forceStartUrl: sessionOptions.forceStartUrl ?? false,
        restoredFreshAuthentication,
      });
      programCalls.push(0);
      const context = new EventEmitter();
      const page = Object.assign(new EventEmitter(), {
        attemptNumber,
        authenticated: headless && restoredFreshAuthentication,
        isClosed: () => false,
        context: () => context,
        url: () => 'https://digital.fidelity.com/ftgw/digital/portfolio/summary',
        bringToFront: async () => {},
        waitForTimeout: async () => {},
        evaluate: async () => ({
          origin: 'https://digital.fidelity.com',
          entries: { authenticated: 'true' },
        }),
        screencast: {
          showChapter: async () => {},
          hideOverlays: async () => {},
        },
      }) as unknown as Page;
      Object.assign(context, {
        pages: () => [page],
        storageState: async () => ({
          cookies: [{ name: 'fresh-session', value: 'new', domain: '.example.test', path: '/' }],
          origins: [],
        }),
      });
      return operation(page, context as unknown as BrowserContext);
    };
    const fakeWithTransientBrowserProfile: typeof withTransientBrowserProfile = async (operation) =>
      withTransientBrowserProfile(operation, { temporaryRoot: transientRoot });

    const run = () =>
      runInstitutionBrowserProgram(
        {
          name: 'fidelity-catchup',
          startUrl: 'https://digital.fidelity.com/ftgw/digital/portfolio/activity',
          profilePath: canonicalProfilePath,
        },
        `async (page, _reportProgress, bindings) => {
        bindings.programCalls[page.attemptNumber - 1] += 1;
        return JSON.stringify({ status: page.authenticated ? 'complete' : 'login-required' });
      }`,
        {
          completionDescription: 'Downloads complete.',
          programBindings: { programCalls },
          isAuthenticated: async (page) =>
            Boolean((page as unknown as { authenticated: boolean }).authenticated),
          waitUntilAuthenticated: async (page) => {
            (page as unknown as { authenticated: boolean }).authenticated = true;
          },
        },
        {
          withPlaywrightPage: fakeWithPlaywrightPage,
          withTransientBrowserProfile: fakeWithTransientBrowserProfile,
        },
      );

    const firstResult = await run();

    expect(firstResult.status).toBe('complete');
    expect(attempts).toHaveLength(2);
    expect(attempts.map((attempt) => attempt.headless)).toEqual([true, false]);
    expect(attempts.map((attempt) => attempt.authenticationProfilePath)).toEqual([
      canonicalProfilePath,
      canonicalProfilePath,
    ]);
    expect(attempts[0]?.profilePath).not.toBe(canonicalProfilePath);
    expect(attempts[1]?.profilePath).toBe(canonicalProfilePath);
    expect(attempts.map((attempt) => attempt.forceStartUrl)).toEqual([false, true]);
    expect(attempts.map((attempt) => attempt.restoredFreshAuthentication)).toEqual([false, false]);
    expect(programCalls).toEqual([1, 2]);

    const secondResult = await run();

    expect(secondResult.status).toBe('complete');
    expect(attempts).toHaveLength(3);
    expect(attempts[2]).toEqual({
      headless: true,
      profilePath: expect.not.stringMatching(canonicalProfilePath),
      authenticationProfilePath: canonicalProfilePath,
      forceStartUrl: false,
      restoredFreshAuthentication: true,
    });
    expect(attempts[2]?.profilePath).not.toBe(attempts[0]?.profilePath);
    expect(programCalls).toEqual([1, 2, 1]);
  });

  test('retains the first authenticated resume URL after connector navigation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'easymoney-playwright-auth-landing-'));
    temporaryDirectories.push(root);
    const canonicalProfilePath = join(root, 'profiles', 'wells-fargo-catchup');
    await mkdir(canonicalProfilePath, { recursive: true });

    const fakeWithPlaywrightPage: typeof withPlaywrightPage = async (
      _sessionOptions,
      operation,
    ) => {
      const context = new EventEmitter();
      const page = Object.assign(new EventEmitter(), {
        authenticated: true,
        currentUrl: 'https://accounts.example.test/account-summary?opaque=landing#resume',
        isClosed: () => false,
        context: () => context,
        url() {
          return this.currentUrl;
        },
        evaluate: async () => ({ origin: 'https://accounts.example.test', entries: {} }),
        screencast: { showChapter: async () => {} },
      }) as unknown as Page;
      Object.assign(context, {
        pages: () => [page],
        storageState: async () => ({ cookies: [], origins: [] }),
      });
      return operation(page, context as unknown as BrowserContext);
    };

    const result = await runInstitutionBrowserProgram(
      {
        name: 'wells-fargo-catchup',
        startUrl: 'https://accounts.example.test/login',
        profilePath: canonicalProfilePath,
        contextOptions: { headless: false },
      },
      `async page => {
        page.currentUrl = 'https://accounts.example.test/activity?opaque=account#download';
        return JSON.stringify({ status: 'complete' });
      }`,
      {
        completionDescription: 'Downloads complete.',
        isAuthenticated: async (page) =>
          Boolean((page as unknown as { authenticated: boolean }).authenticated),
      },
      {
        withPlaywrightPage: fakeWithPlaywrightPage,
        withTransientBrowserProfile: async (operation) =>
          operation(join(root, 'unexpected-transient')),
      },
    );

    expect(result.status).toBe('complete');
    expect(
      JSON.parse(
        await readFile(playwrightAuthenticationResumeUrlPath(canonicalProfilePath), 'utf8'),
      ),
    ).toEqual({
      version: 1,
      url: 'https://accounts.example.test/account-summary',
    });
  });

  test('keeps an explicitly headed session in the authenticated browser', async () => {
    const root = await mkdtemp(join(tmpdir(), 'easymoney-playwright-explicit-headed-'));
    temporaryDirectories.push(root);
    const canonicalProfilePath = join(root, 'profiles', 'headed-catchup');
    await mkdir(canonicalProfilePath, { recursive: true });

    const programCalls = { value: 0 };
    let transientAttempts = 0;
    const fakeWithPlaywrightPage: typeof withPlaywrightPage = async (sessionOptions, operation) => {
      expect(sessionOptions.contextOptions?.headless).toBe(false);
      const context = new EventEmitter();
      const page = Object.assign(new EventEmitter(), {
        authenticated: false,
        isClosed: () => false,
        context: () => context,
        url: () => 'https://example.test/account',
        bringToFront: async () => {},
        waitForTimeout: async () => {},
        evaluate: async () => ({ origin: 'https://example.test', entries: {} }),
        screencast: { showChapter: async () => {}, hideOverlays: async () => {} },
      }) as unknown as Page;
      Object.assign(context, {
        pages: () => [page],
        storageState: async () => ({ cookies: [], origins: [] }),
      });
      return operation(page, context as unknown as BrowserContext);
    };

    const result = await runInstitutionBrowserProgram(
      {
        name: 'headed-catchup',
        startUrl: 'https://example.test/account',
        profilePath: canonicalProfilePath,
        contextOptions: { headless: false },
      },
      `async (page, _reportProgress, bindings) => {
        bindings.programCalls.value += 1;
        return JSON.stringify({ status: page.authenticated ? 'complete' : 'login-required' });
      }`,
      {
        completionDescription: 'Downloads complete.',
        programBindings: { programCalls },
        isAuthenticated: async (page) =>
          Boolean((page as unknown as { authenticated: boolean }).authenticated),
        waitUntilAuthenticated: async (page) => {
          (page as unknown as { authenticated: boolean }).authenticated = true;
        },
      },
      {
        withPlaywrightPage: fakeWithPlaywrightPage,
        withTransientBrowserProfile: async (operation) => {
          transientAttempts += 1;
          return operation(join(root, 'unexpected-transient'));
        },
      },
    );

    expect(result.status).toBe('complete');
    expect(programCalls.value).toBe(2);
    expect(transientAttempts).toBe(0);
  });

  test('returns a headed login requirement without waiting when interactive authentication is disabled', async () => {
    const root = await mkdtemp(join(tmpdir(), 'easymoney-playwright-headed-noninteractive-'));
    temporaryDirectories.push(root);
    const canonicalProfilePath = join(root, 'profiles', 'headed-noninteractive');
    await mkdir(canonicalProfilePath, { recursive: true });

    const programCalls = { value: 0 };
    let authenticationWaits = 0;
    let authenticationChapters = 0;
    const fakeWithPlaywrightPage: typeof withPlaywrightPage = async (sessionOptions, operation) => {
      expect(sessionOptions.contextOptions?.headless).toBe(false);
      const context = new EventEmitter();
      const page = Object.assign(new EventEmitter(), {
        context: () => context,
        isClosed: () => false,
        bringToFront: async () => {
          authenticationChapters += 1;
        },
        waitForTimeout: async () => {},
        screencast: { showChapter: async () => {}, hideOverlays: async () => {} },
      }) as unknown as Page;
      Object.assign(context, { pages: () => [page] });
      return operation(page, context as unknown as BrowserContext);
    };

    const result = await runInstitutionBrowserProgram(
      {
        name: 'headed-noninteractive',
        startUrl: 'https://example.test/account',
        profilePath: canonicalProfilePath,
        contextOptions: { headless: false },
      },
      `async (_page, _reportProgress, bindings) => {
        bindings.programCalls.value += 1;
        return JSON.stringify({ status: 'login-required' });
      }`,
      {
        allowInteractiveAuthentication: false,
        completionDescription: 'Downloads complete.',
        programBindings: { programCalls },
        waitUntilAuthenticated: async () => {
          authenticationWaits += 1;
        },
      },
      {
        withPlaywrightPage: fakeWithPlaywrightPage,
        withTransientBrowserProfile: async (operation) =>
          operation(join(root, 'unexpected-transient')),
      },
    );

    expect(result).toEqual({ status: 'login-required' });
    expect(programCalls.value).toBe(1);
    expect(authenticationWaits).toBe(0);
    expect(authenticationChapters).toBe(0);
  });

  test('does not retry after a failed checkpoint or connector error', async () => {
    const root = await mkdtemp(join(tmpdir(), 'easymoney-playwright-failed-checkpoint-'));
    temporaryDirectories.push(root);
    const canonicalProfilePath = join(root, 'profiles', 'failed-checkpoint');
    await mkdir(canonicalProfilePath, { recursive: true });

    const programCalls = { value: 0 };
    let transientAttempts = 0;
    const fakeWithPlaywrightPage: typeof withPlaywrightPage = async (
      _sessionOptions,
      operation,
    ) => {
      const context = new EventEmitter();
      const page = Object.assign(new EventEmitter(), {
        authenticated: false,
        isClosed: () => false,
        context: () => context,
        url: () => 'https://example.test/account',
        bringToFront: async () => {},
        waitForTimeout: async () => {},
        evaluate: async () => ({ origin: 'https://example.test', entries: {} }),
        screencast: { showChapter: async () => {}, hideOverlays: async () => {} },
      }) as unknown as Page;
      Object.assign(context, {
        pages: () => [page],
        storageState: async () => {
          throw new Error('checkpoint unavailable');
        },
      });
      return operation(page, context as unknown as BrowserContext);
    };

    await expect(
      runInstitutionBrowserProgram(
        {
          name: 'failed-checkpoint',
          startUrl: 'https://example.test/account',
          profilePath: canonicalProfilePath,
        },
        `async (page, _reportProgress, bindings) => {
        bindings.programCalls.value += 1;
        if (page.authenticated) throw new Error('connector failed');
        return JSON.stringify({ status: 'login-required' });
      }`,
        {
          completionDescription: 'Downloads complete.',
          programBindings: { programCalls },
          isAuthenticated: async (page) =>
            Boolean((page as unknown as { authenticated: boolean }).authenticated),
          waitUntilAuthenticated: async (page) => {
            (page as unknown as { authenticated: boolean }).authenticated = true;
          },
        },
        {
          withPlaywrightPage: fakeWithPlaywrightPage,
          withTransientBrowserProfile: async (operation) => {
            transientAttempts += 1;
            return operation(join(root, 'unexpected-transient'));
          },
        },
      ),
    ).rejects.toThrow('connector failed');
    expect(programCalls.value).toBe(2);
    expect(transientAttempts).toBe(0);
  });

  test('checkpoints a successful transient probe to canonical authentication state only', async () => {
    const root = await mkdtemp(join(tmpdir(), 'easymoney-playwright-canonical-auth-'));
    temporaryDirectories.push(root);
    const canonicalProfilePath = join(root, 'profiles', 'vanguard-catchup');
    const transientRoot = join(root, 'transient');
    await mkdir(canonicalProfilePath, { recursive: true });
    await writeFile(playwrightAuthStatePath(canonicalProfilePath), JSON.stringify({ old: true }));
    await writeFile(
      playwrightSessionStoragePath(canonicalProfilePath),
      JSON.stringify({
        'https://stale.example.test': { stale: 'state' },
      }),
    );

    const authenticationState = { cookies: [{ name: 'session', value: 'fresh' }], origins: [] };
    let transientProfilePath = '';
    let transientAuthStateWasWritten = false;
    const fakeWithPlaywrightPage: typeof withPlaywrightPage = async (sessionOptions, operation) => {
      const context = new EventEmitter();
      const page = Object.assign(new EventEmitter(), {
        isClosed: () => false,
        url: () => 'https://example.test/account?state=opaque#resume',
        context: () => context,
        evaluate: async () => ({
          origin: 'https://accounts.example.test',
          entries: { authenticatedFlow: 'fresh-resume-token' },
        }),
        screencast: { showChapter: async () => {} },
      }) as unknown as Page;
      Object.assign(context, {
        pages: () => [page],
        storageState: async (options: unknown) => {
          expect(options).toEqual({ indexedDB: true });
          return authenticationState;
        },
      });
      const result = await operation(page, context as unknown as BrowserContext);
      transientAuthStateWasWritten = await stat(
        playwrightAuthStatePath(sessionOptions.profilePath ?? ''),
      ).then(
        () => true,
        () => false,
      );
      return result;
    };
    const fakeWithTransientBrowserProfile: typeof withTransientBrowserProfile = async (operation) =>
      withTransientBrowserProfile(
        (profilePath) => {
          transientProfilePath = profilePath;
          return operation(profilePath);
        },
        { temporaryRoot: transientRoot },
      );

    const result = await runInstitutionBrowserProgram(
      {
        name: 'vanguard-catchup',
        startUrl: 'https://example.test/start',
        profilePath: canonicalProfilePath,
      },
      `async () => JSON.stringify({ status: 'complete' })`,
      {
        completionDescription: 'Downloads complete.',
        isAuthenticated: async () => true,
      },
      {
        withPlaywrightPage: fakeWithPlaywrightPage,
        withTransientBrowserProfile: fakeWithTransientBrowserProfile,
      },
    );

    expect(result.status).toBe('complete');
    expect(transientAuthStateWasWritten).toBe(false);
    expect(
      JSON.parse(await readFile(playwrightAuthStatePath(canonicalProfilePath), 'utf8')),
    ).toEqual(authenticationState);
    expect(
      JSON.parse(await readFile(playwrightSessionStoragePath(canonicalProfilePath), 'utf8')),
    ).toEqual({
      'https://accounts.example.test': { authenticatedFlow: 'fresh-resume-token' },
    });
    expect(
      JSON.parse(
        await readFile(playwrightAuthenticationResumeUrlPath(canonicalProfilePath), 'utf8'),
      ),
    ).toEqual({
      version: 1,
      url: 'https://example.test/account',
    });
    expect(
      await stat(transientProfilePath).then(
        () => true,
        () => false,
      ),
    ).toBe(false);
  });

  test('uses a transient headed profile and canonical lease identity when authentication caching is disabled', async () => {
    const root = await mkdtemp(join(tmpdir(), 'easymoney-playwright-no-auth-cache-'));
    temporaryDirectories.push(root);
    const canonicalProfilePath = join(root, 'profiles', 'sequoia-fund-catchup');
    const transientRoot = join(root, 'transient');
    const savedAuthentication = JSON.stringify({ existing: 'authentication' });
    const savedSessionStorage = JSON.stringify({
      'https://accounts.example.test': { existing: 'session' },
    });
    await mkdir(canonicalProfilePath, { recursive: true });
    await writeFile(playwrightAuthStatePath(canonicalProfilePath), savedAuthentication);
    await writeFile(playwrightSessionStoragePath(canonicalProfilePath), savedSessionStorage);

    let transientProfilePath = '';
    let storageStateCalls = 0;
    const attempts: Array<{
      headless: boolean;
      profilePath: string;
      authenticationProfilePath: string;
      interactiveLeaseProfilePath: string;
      forceStartUrl: boolean;
    }> = [];
    const fakeWithPlaywrightPage: typeof withPlaywrightPage = async (sessionOptions, operation) => {
      attempts.push({
        headless: sessionOptions.contextOptions?.headless ?? false,
        profilePath: sessionOptions.profilePath ?? '',
        authenticationProfilePath: sessionOptions.authenticationProfilePath ?? '',
        interactiveLeaseProfilePath: sessionOptions.interactiveLeaseProfilePath ?? '',
        forceStartUrl: sessionOptions.forceStartUrl ?? false,
      });
      const context = new EventEmitter();
      const page = Object.assign(new EventEmitter(), {
        isClosed: () => false,
        context: () => context,
        screencast: { showChapter: async () => {} },
      }) as unknown as Page;
      Object.assign(context, {
        pages: () => [page],
        storageState: async () => {
          storageStateCalls += 1;
          return { cookies: [], origins: [] };
        },
      });
      return operation(page, context as unknown as BrowserContext);
    };
    const fakeWithTransientBrowserProfile: typeof withTransientBrowserProfile = async (operation) =>
      withTransientBrowserProfile(
        (profilePath) => {
          transientProfilePath = profilePath;
          return operation(profilePath);
        },
        { temporaryRoot: transientRoot },
      );

    const result = await runInstitutionBrowserProgram(
      {
        name: 'sequoia-fund-catchup',
        startUrl: 'https://example.test/start',
        profilePath: canonicalProfilePath,
        persistAuthentication: false,
      },
      `async () => JSON.stringify({ status: 'complete' })`,
      {
        completionDescription: 'Downloads complete.',
        isAuthenticated: async () => true,
      },
      {
        withPlaywrightPage: fakeWithPlaywrightPage,
        withTransientBrowserProfile: fakeWithTransientBrowserProfile,
      },
    );

    expect(result.status).toBe('complete');
    expect(transientProfilePath).not.toBe(canonicalProfilePath);
    expect(attempts).toEqual([
      {
        headless: false,
        profilePath: transientProfilePath,
        authenticationProfilePath: canonicalProfilePath,
        interactiveLeaseProfilePath: canonicalProfilePath,
        forceStartUrl: false,
      },
    ]);
    expect(storageStateCalls).toBe(0);
    expect(await readFile(playwrightAuthStatePath(canonicalProfilePath), 'utf8')).toBe(
      savedAuthentication,
    );
    expect(await readFile(playwrightSessionStoragePath(canonicalProfilePath), 'utf8')).toBe(
      savedSessionStorage,
    );
    expect(
      await stat(transientProfilePath).then(
        () => true,
        () => false,
      ),
    ).toBe(false);
  });

  test('allows interactive sign-in browsers for different profiles to run concurrently', async () => {
    const root = await mkdtemp(join(tmpdir(), 'easymoney-playwright-lease-'));
    temporaryDirectories.push(root);
    const firstEntered = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    let secondEntered = false;

    const first = withInteractiveBrowserLease(
      {
        profilePath: join(root, 'fidelity-catchup'),
        sessionName: 'fidelity-catchup',
        pollIntervalMs: 5,
      },
      async () => {
        firstEntered.resolve();
        await releaseFirst.promise;
        return 'fidelity';
      },
    );
    await firstEntered.promise;

    const second = withInteractiveBrowserLease(
      {
        profilePath: join(root, 'wells-fargo-catchup'),
        sessionName: 'wells-fargo-catchup',
        pollIntervalMs: 5,
      },
      async () => {
        secondEntered = true;
        return 'wells-fargo';
      },
    );

    expect(await second).toBe('wells-fargo');
    expect(secondEntered).toBe(true);

    releaseFirst.resolve();
    expect(await first).toBe('fidelity');
  });

  test('serializes interactive browsers that share a profile', async () => {
    const root = await mkdtemp(join(tmpdir(), 'easymoney-playwright-lease-'));
    temporaryDirectories.push(root);
    const profilePath = join(root, 'fidelity-catchup');
    const firstEntered = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    const secondWaiting = Promise.withResolvers<void>();
    let secondEntered = false;

    const first = withInteractiveBrowserLease(
      {
        profilePath,
        sessionName: 'fidelity-catchup',
        pollIntervalMs: 5,
      },
      async () => {
        firstEntered.resolve();
        await releaseFirst.promise;
        return 'first';
      },
    );
    await firstEntered.promise;

    const second = withInteractiveBrowserLease(
      {
        profilePath,
        sessionName: 'fidelity-catchup',
        pollIntervalMs: 5,
        onWait: () => secondWaiting.resolve(),
      },
      async () => {
        secondEntered = true;
        return 'second';
      },
    );
    await secondWaiting.promise;
    expect(secondEntered).toBe(false);

    releaseFirst.resolve();
    expect(await first).toBe('first');
    expect(await second).toBe('second');
    expect(secondEntered).toBe(true);
  });

  test('immediately reclaims a browser lease whose worker is dead', async () => {
    const root = await mkdtemp(join(tmpdir(), 'easymoney-playwright-lease-'));
    temporaryDirectories.push(root);
    const profilePath = join(root, 'vanguard-catchup');
    const lockPath = join(profilePath, '.interactive-browser.lock');
    await mkdir(lockPath, { recursive: true });
    await writeFile(
      join(lockPath, 'owner.json'),
      JSON.stringify({
        token: 'dead-worker',
        pid: 12345,
        sessionName: 'vanguard-catchup',
        startedAt: new Date().toISOString(),
      }),
    );

    let entered = false;
    const result = await withInteractiveBrowserLease(
      {
        profilePath,
        sessionName: 'vanguard-catchup',
        staleAfterMs: 60_000,
        processIsAlive: () => false,
      },
      async () => {
        entered = true;
        return 'recovered';
      },
    );

    expect(result).toBe('recovered');
    expect(entered).toBe(true);
  });

  test('does not reclaim a stale browser lease while its worker is alive', async () => {
    const root = await mkdtemp(join(tmpdir(), 'easymoney-playwright-lease-'));
    temporaryDirectories.push(root);
    const profilePath = join(root, 'vanguard-catchup');
    const lockPath = join(profilePath, '.interactive-browser.lock');
    await mkdir(lockPath, { recursive: true });
    await writeFile(
      join(lockPath, 'owner.json'),
      JSON.stringify({
        token: 'live-worker',
        pid: 12345,
        sessionName: 'vanguard-catchup',
        startedAt: new Date(Date.now() - 60_000).toISOString(),
      }),
    );
    const old = new Date(Date.now() - 60_000);
    await utimes(lockPath, old, old);

    await expect(
      withInteractiveBrowserLease(
        {
          profilePath,
          sessionName: 'vanguard-catchup',
          timeoutMs: 20,
          staleAfterMs: 1,
          pollIntervalMs: 5,
          processIsAlive: () => true,
        },
        async () => 'overlapped',
      ),
    ).rejects.toThrow('Timed out waiting');
  });

  test('honors explicit browser visibility choices', () => {
    expect(
      institutionBrowserLaunchStrategy({
        hasSavedAuthentication: true,
        requestedHeadless: false,
      }),
    ).toEqual({
      initialHeadless: false,
      allowHeadedAuthenticationFallback: false,
    });
    expect(
      institutionBrowserLaunchStrategy({
        hasSavedAuthentication: false,
        requestedHeadless: true,
      }),
    ).toEqual({
      initialHeadless: true,
      allowHeadedAuthenticationFallback: false,
    });
    expect(
      institutionBrowserLaunchStrategy({
        hasSavedAuthentication: true,
        persistAuthentication: false,
      }),
    ).toEqual({
      initialHeadless: false,
      allowHeadedAuthenticationFallback: false,
    });
  });

  test('waits on the existing login page instead of refreshing it', async () => {
    let url = 'https://auth.tiaa.org/login';
    const authenticationChanged = Promise.withResolvers<void>();
    const page = {
      isClosed: () => false,
      url: () => url,
      locator: () => ({ count: async () => (url.includes('/login') ? 1 : 0) }),
      waitForFunction: async () => authenticationChanged.promise,
    } as unknown as Page;

    const waiting = waitForInteractiveAuthentication(page, Date.now() + 5_000);
    let completed = false;
    void waiting.then(
      () => {
        completed = true;
      },
      () => {
        completed = true;
      },
    );
    await Promise.resolve();
    expect(completed).toBe(false);
    url = 'https://my.tiaa.org/private/participant/home';
    authenticationChanged.resolve();
    await waiting;

    expect(url).toContain('/private/participant/home');
  });

  test('supports institution authentication on a URL that still looks like a login page', async () => {
    let title = 'Bank of America | Online Banking | Sign In';
    const authenticationChanged = Promise.withResolvers<void>();
    const page = {
      isClosed: () => false,
      url: () => 'https://secure.bankofamerica.com/myaccounts/signin/signIn.go',
      title: async () => title,
      locator: () => ({ count: async () => 0 }),
    } as unknown as Page;

    const waiting = waitForInteractiveAuthentication(page, Date.now() + 5_000, {
      isAuthenticated: async (currentPage) =>
        (await currentPage.title()).includes('Accounts Overview'),
      waitUntilAuthenticated: async () => authenticationChanged.promise,
    });
    let completed = false;
    void waiting.then(
      () => {
        completed = true;
      },
      () => {
        completed = true;
      },
    );
    await Promise.resolve();
    expect(completed).toBe(false);
    title = 'Bank of America | Online Banking | Accounts Overview';
    authenticationChanged.resolve();
    await waiting;

    expect(title).toContain('Accounts Overview');
  });

  test('follows a replacement page when an institution closes its login page', async () => {
    const contextEvents = new EventEmitter();
    const originalEvents = new EventEmitter();
    const replacementEvents = new EventEmitter();
    let originalClosed = false;
    let pages: Page[] = [];
    const originalPage = Object.assign(originalEvents, {
      context: () => context,
      isClosed: () => originalClosed,
      url: () => 'https://login.example.test/',
    }) as unknown as Page;
    const replacementPage = Object.assign(replacementEvents, {
      context: () => context,
      isClosed: () => false,
      url: () => 'https://example.test/accounts',
    }) as unknown as Page;
    const context = Object.assign(contextEvents, {
      pages: () => pages,
    });
    pages = [originalPage];

    const waiting = waitForInteractiveAuthentication(
      originalPage,
      Date.now() + 5_000,
      {
        isAuthenticated: async (currentPage) => currentPage === replacementPage,
        waitUntilAuthenticated: async () => new Promise<void>(() => {}),
      },
      context as never,
    );
    await Promise.resolve();

    pages = [replacementPage];
    contextEvents.emit('page', replacementPage);
    originalClosed = true;
    originalEvents.emit('close');

    expect(await waiting).toBe(replacementPage);
  });

  test('still rejects when the browser context closes during authentication', async () => {
    const contextEvents = new EventEmitter();
    const pageEvents = new EventEmitter();
    const page = Object.assign(pageEvents, {
      context: () => context,
      isClosed: () => false,
      url: () => 'https://login.example.test/',
    }) as unknown as Page;
    const context = Object.assign(contextEvents, {
      pages: () => [page],
    });

    const waiting = waitForInteractiveAuthentication(
      page,
      Date.now() + 5_000,
      {
        isAuthenticated: async () => false,
        waitUntilAuthenticated: async () => new Promise<void>(() => {}),
      },
      context as never,
    );
    await Promise.resolve();
    contextEvents.emit('close');

    await expect(waiting).rejects.toThrow('browser was closed before authentication completed');
  });

  test('reopens the institution page when its only authentication page closes', async () => {
    const contextEvents = new EventEmitter();
    const originalEvents = new EventEmitter();
    let originalClosed = false;
    let recoveryUrl = '';
    let pages: Page[] = [];
    const originalPage = Object.assign(originalEvents, {
      context: () => context,
      isClosed: () => originalClosed,
      url: () => 'https://login.example.test/',
    }) as unknown as Page;
    const recoveryPage = Object.assign(new EventEmitter(), {
      isClosed: () => false,
      url: () => recoveryUrl,
      goto: async (url: string) => {
        const recovered = new URL(url);
        recovered.pathname = '/accounts';
        recoveryUrl = recovered.toString();
        return null;
      },
    }) as unknown as Page;
    const context = Object.assign(contextEvents, {
      pages: () => pages,
      newPage: async () => {
        pages = [recoveryPage];
        return recoveryPage;
      },
    });
    pages = [originalPage];

    const waiting = waitForInteractiveAuthentication(
      originalPage,
      Date.now() + 5_000,
      {
        authenticationRecoveryUrl: 'https://login.example.test/login',
        isAuthenticated: async (currentPage) => currentPage.url().endsWith('/accounts'),
        waitUntilAuthenticated: async () => new Promise<void>(() => {}),
      },
      context as never,
    );
    await Promise.resolve();
    originalClosed = true;
    pages = [];
    originalEvents.emit('close');

    expect(await waiting).toBe(recoveryPage);
    expect(recoveryUrl).toBe('https://login.example.test/accounts');
  });

  test('bounds recovery when Playwright cannot reopen a closed authentication page', async () => {
    const contextEvents = new EventEmitter();
    const pageEvents = new EventEmitter();
    let pageClosed = false;
    let pages: Page[] = [];
    const page = Object.assign(pageEvents, {
      context: () => context,
      isClosed: () => pageClosed,
      url: () => 'https://login.example.test/',
    }) as unknown as Page;
    const context = Object.assign(contextEvents, {
      pages: () => pages,
      newPage: async () => new Promise<Page>(() => {}),
    });
    pages = [page];

    const startedAt = performance.now();
    const waiting = waitForInteractiveAuthentication(
      page,
      Date.now() + 20,
      {
        authenticationRecoveryUrl: 'https://login.example.test/login',
        isAuthenticated: async () => false,
        waitUntilAuthenticated: async () => new Promise<void>(() => {}),
      },
      context as never,
    );
    await Promise.resolve();
    pageClosed = true;
    pages = [];
    pageEvents.emit('close');

    await expect(waiting).rejects.toThrow(
      'Browser stopped responding while reopening authentication',
    );
    expect(performance.now() - startedAt).toBeLessThan(250);
  });

  test('decodes the typed institution browser status contract', () => {
    expect(
      decodeInstitutionBrowserProgramResult(
        JSON.stringify({
          status: 'complete',
          saved: ['activity.csv'],
        }),
      ),
    ).toEqual({ status: 'complete', saved: ['activity.csv'] });
    expect(() => decodeInstitutionBrowserProgramResult('{"status":"unknown"}')).toThrow(
      'unknown status',
    );
  });

  test('shows the shared two-second completion chapter', async () => {
    const chapters: Array<{ title: string; options: unknown }> = [];
    const page = {
      screencast: {
        showChapter: async (title: string, options: unknown) => chapters.push({ title, options }),
      },
    } as unknown as Page;

    await showSyncCompletionChapter(page, { completionDescription: 'Downloads are complete.' });

    expect(chapters).toEqual([
      {
        title: 'Done',
        options: { description: 'Downloads are complete.', duration: 2_000 },
      },
    ]);
  });

  test('clears the shared authentication chapter before credential entry', async () => {
    const events: string[] = [];
    const page = {
      bringToFront: async () => events.push('foreground'),
      screencast: {
        showChapter: async (title: string) => events.push(`show:${title}`),
        hideOverlays: async () => events.push('hide'),
      },
      waitForTimeout: async (duration: number) => events.push(`wait:${duration}`),
    } as unknown as Page;

    await showAuthenticationChapter(page, 'Sign in and complete MFA.');

    expect(events).toEqual(['foreground', 'show:Sign in required', 'wait:2000', 'hide']);
  });

  test('does not hang when Chrome closes without settling context cleanup', async () => {
    const context = {
      close: () => new Promise<void>(() => {}),
    };

    const startedAt = performance.now();
    const closed = await closeBrowserContext(context, 10);

    expect(closed).toBe(false);
    expect(performance.now() - startedAt).toBeLessThan(250);
  });

  test('bounds a browser launch that settles late and closes its eventual context once', async () => {
    const launch = Promise.withResolvers<BrowserContext>();
    const lateContextClosed = Promise.withResolvers<void>();
    let closeCalls = 0;
    const lateContext = {
      close: async () => {
        closeCalls += 1;
        lateContextClosed.resolve();
      },
    } as unknown as BrowserContext;

    const startedAt = performance.now();
    await expect(
      launchPersistentContextWithDeadline(() => launch.promise, {
        sessionName: 'tiaa-catchup',
        timeoutMs: 10,
      }),
    ).rejects.toThrow('Timed out opening the tiaa-catchup browser');
    expect(performance.now() - startedAt).toBeLessThan(250);

    launch.resolve(lateContext);
    await lateContextClosed.promise;
    expect(closeCalls).toBe(1);
  });

  test('does not hang saving authentication after Chrome exits', async () => {
    const context = {
      storageState: () => new Promise<never>(() => {}),
    };

    const startedAt = performance.now();
    const persisted = await persistBrowserAuthentication(
      context as never,
      '/tmp/easymoney-auth-state-that-should-not-be-written.json',
      10,
    );

    expect(persisted).toBe(false);
    expect(performance.now() - startedAt).toBeLessThan(250);
  });

  test('bounds an authentication checkpoint when the page check never settles', async () => {
    const context = new EventEmitter();
    const page = Object.assign(new EventEmitter(), {
      context: () => context,
      isClosed: () => false,
    }) as unknown as Page;

    const startedAt = performance.now();
    const authenticated = await checkAuthenticationForCheckpoint(
      page,
      async () => new Promise<boolean>(() => {}),
      10,
    );

    expect(authenticated).toBe(false);
    expect(performance.now() - startedAt).toBeLessThan(250);
    expect(context.listenerCount('close')).toBe(0);
  });

  test('ends an authentication checkpoint as soon as its browser page closes', async () => {
    const context = new EventEmitter();
    const pageEvents = new EventEmitter();
    const page = Object.assign(pageEvents, {
      context: () => context,
      isClosed: () => false,
    }) as unknown as Page;

    const checking = checkAuthenticationForCheckpoint(
      page,
      async () => new Promise<boolean>(() => {}),
      5_000,
    );
    await Promise.resolve();
    pageEvents.emit('close');

    expect(await checking).toBe(false);
    expect(pageEvents.listenerCount('close')).toBe(0);
    expect(context.listenerCount('close')).toBe(0);
  });

  test('persists session storage that Playwright storage state omits', async () => {
    const profilePath = await mkdtemp(join(tmpdir(), 'easymoney-playwright-session-storage-'));
    temporaryDirectories.push(profilePath);
    const authStatePath = playwrightAuthStatePath(profilePath);
    const authenticationState = { cookies: [], origins: [] };
    const context = {
      storageState: async (options: unknown) => {
        expect(options).toEqual({ indexedDB: true });
        return authenticationState;
      },
      pages: () => [
        {
          isClosed: () => false,
          evaluate: async () => ({
            origin: 'https://accounts.example.test',
            entries: { authenticatedFlow: 'resume-token' },
          }),
        },
      ],
    };

    expect(
      await persistBrowserAuthentication(
        context as never,
        authStatePath,
        5_000,
        'https://accounts.example.test/summary?opaque=state#resume',
      ),
    ).toBe(true);
    expect(JSON.parse(await readFile(authStatePath, 'utf8'))).toEqual(authenticationState);
    expect(JSON.parse(await readFile(playwrightSessionStoragePath(profilePath), 'utf8'))).toEqual({
      'https://accounts.example.test': { authenticatedFlow: 'resume-token' },
    });
    expect(
      JSON.parse(await readFile(playwrightAuthenticationResumeUrlPath(profilePath), 'utf8')),
    ).toEqual({
      version: 1,
      url: 'https://accounts.example.test/summary',
    });
  });

  test('removes stale saved session storage when the browser has none', async () => {
    const profilePath = await mkdtemp(
      join(tmpdir(), 'easymoney-playwright-stale-session-storage-'),
    );
    temporaryDirectories.push(profilePath);
    const authStatePath = playwrightAuthStatePath(profilePath);
    const sessionStoragePath = playwrightSessionStoragePath(profilePath);
    const resumeUrlPath = playwrightAuthenticationResumeUrlPath(profilePath);
    await writeFile(
      sessionStoragePath,
      JSON.stringify({
        'https://stale.example.test': { stale: 'value' },
      }),
    );
    await writeFile(
      resumeUrlPath,
      JSON.stringify({
        version: 1,
        url: 'https://stale.example.test/account',
      }),
    );
    const context = {
      storageState: async () => ({ cookies: [], origins: [] }),
      pages: () => [],
    };

    expect(await persistBrowserAuthentication(context as never, authStatePath)).toBe(true);
    expect(
      await stat(sessionStoragePath).then(
        () => true,
        () => false,
      ),
    ).toBe(false);
    expect(
      await stat(resumeUrlPath).then(
        () => true,
        () => false,
      ),
    ).toBe(false);
  });

  test('restores session storage before reopening the institution page', async () => {
    const profilePath = await mkdtemp(join(tmpdir(), 'easymoney-playwright-session-restore-'));
    temporaryDirectories.push(profilePath);
    await writeFile(
      playwrightAuthStatePath(profilePath),
      JSON.stringify({ cookies: [], origins: [] }),
    );
    const saved = {
      'https://accounts.example.test': { authenticatedFlow: 'resume-token' },
    };
    await writeFile(playwrightSessionStoragePath(profilePath), JSON.stringify(saved));
    let restoredStatePath: string | undefined;
    let restoredSessionStorage: unknown;
    const context = {
      setStorageState: async (path: string) => {
        restoredStatePath = path;
      },
      addInitScript: async (_script: unknown, value: unknown) => {
        restoredSessionStorage = value;
      },
    };

    await restoreBrowserAuthentication(context as never, profilePath);

    expect(restoredStatePath).toBe(playwrightAuthStatePath(profilePath));
    expect(restoredSessionStorage).toEqual(saved);
  });

  test('rejects the active institution step when Chrome exits', async () => {
    let closeListener: (() => void) | undefined;
    const context = {
      once: (event: string, listener: () => void) => {
        expect(event).toBe('close');
        closeListener = listener;
      },
      off: (event: string, listener: () => void) => {
        expect(event).toBe('close');
        if (closeListener === listener) closeListener = undefined;
      },
    };

    const running = runWhileBrowserOpen(context as never, () => new Promise<never>(() => {}));
    closeListener?.();

    await expect(running).rejects.toThrow('Browser closed before the institution sync completed');
    expect(closeListener).toBeUndefined();
  });

  test('rejects when the browser disconnects without a context close', async () => {
    const browser = Object.assign(new EventEmitter(), {
      isConnected: () => true,
    });
    const context = Object.assign(new EventEmitter(), {
      browser: () => browser,
    });
    const running = runWhileBrowserOpen(context as never, () => new Promise<never>(() => {}));
    await Promise.resolve();
    browser.emit('disconnected');

    await expect(running).rejects.toThrow('Browser closed before the institution sync completed');
    expect(browser.listenerCount('disconnected')).toBe(0);
    expect(context.listenerCount('close')).toBe(0);
  });

  test('reads the Chrome process identity from its persistent profile lock', async () => {
    if (process.platform === 'win32') return;
    const profilePath = await mkdtemp(join(tmpdir(), 'easymoney-playwright-profile-owner-'));
    temporaryDirectories.push(profilePath);
    await symlink('example-host-43210', join(profilePath, 'SingletonLock'));

    expect(await chromeBrowserProfileOwner(profilePath)).toEqual({
      kind: 'process',
      lockTarget: 'example-host-43210',
      pid: 43210,
    });
  });

  test('recognizes the locked Chrome profile marker used on Windows', async () => {
    let inspectedPath = '';
    expect(
      await chromeBrowserProfileOwner('C:\\profiles\\fidelity-catchup', {
        platform: 'win32',
        windowsLockIsHeld: (lockPath) => {
          inspectedPath = lockPath;
          return true;
        },
      }),
    ).toEqual({ kind: 'windows-lock' });
    expect(inspectedPath.endsWith('lockfile')).toBe(true);
  });

  test('rejects when Chrome exits without emitting Playwright close events', async () => {
    const browser = Object.assign(new EventEmitter(), {
      isConnected: () => true,
    });
    const context = Object.assign(new EventEmitter(), {
      browser: () => browser,
    });
    let alive = true;
    const firstProcessCheck = Promise.withResolvers<void>();
    let processChecks = 0;
    const running = runWhileBrowserOpen(context as never, () => new Promise<never>(() => {}), {
      isBrowserProcessAlive: () => {
        processChecks += 1;
        firstProcessCheck.resolve();
        return alive;
      },
      processPollIntervalMs: 1,
    });
    await firstProcessCheck.promise;
    alive = false;

    await expect(running).rejects.toThrow('Browser closed before the institution sync completed');
    expect(processChecks).toBeGreaterThanOrEqual(2);
    expect(browser.listenerCount('disconnected')).toBe(0);
    expect(context.listenerCount('close')).toBe(0);
  });

  test('rejects stuck post-launch setup when the real profile owner exits silently', async () => {
    if (process.platform === 'win32') return;
    const profilePath = await mkdtemp(join(tmpdir(), 'easymoney-playwright-profile-process-'));
    temporaryDirectories.push(profilePath);
    const child = Bun.spawn({
      cmd: [process.execPath, '-e', 'setInterval(() => {}, 1000)'],
      stdout: 'ignore',
      stderr: 'ignore',
    });
    await symlink(`example-host-${child.pid}`, join(profilePath, 'SingletonLock'));
    const browser = Object.assign(new EventEmitter(), {
      isConnected: () => true,
    });
    const context = Object.assign(new EventEmitter(), {
      browser: () => browser,
    });
    const enteredSetup = Promise.withResolvers<void>();

    try {
      const running = runWhilePersistentBrowserOpen(
        context as never,
        profilePath,
        () => {
          enteredSetup.resolve();
          return new Promise<never>(() => {});
        },
        { processPollIntervalMs: 1 },
      );
      await enteredSetup.promise;
      child.kill();
      await child.exited;

      await expect(running).rejects.toThrow('Browser closed before the institution sync completed');
      expect(browser.listenerCount('disconnected')).toBe(0);
      expect(context.listenerCount('close')).toBe(0);
    } finally {
      child.kill();
    }
  });
});
