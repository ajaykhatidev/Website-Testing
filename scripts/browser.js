const { chromium } = require('playwright');

/**
 * Launch a Playwright Chromium browser instance with sensible automation defaults.
 * @param {object} options
 * @param {boolean} [options.headless=true]
 * @returns {Promise<import('playwright').Browser>}
 */
async function launchBrowser({ headless = true, slowMo = 0 } = {}) {
  return chromium.launch({
    headless,
    slowMo,
    args: [
      '--disable-dev-shm-usage',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-extensions',
      '--disable-background-networking',
    ],
  });
}

/**
 * Create an isolated BrowserContext and Page on an existing Browser instance.
 * Isolating contexts prevents cookies/storage from leaking across websites/forms
 * while still reusing the underlying browser process.
 * @param {import('playwright').Browser} browser
 * @param {object} options
 * @param {number} [options.pageTimeoutMs=30000]
 * @param {number} [options.actionTimeoutMs=10000]
 * @returns {Promise<{ context: import('playwright').BrowserContext, page: import('playwright').Page }>}
 */
async function createIsolatedPage(browser, { pageTimeoutMs = 30000, actionTimeoutMs = 10000 } = {}) {
  const context = await browser.newContext({
    viewport: { width: 1366, height: 864 },
    ignoreHTTPSErrors: false,
  });

  const page = await context.newPage();
  page.setDefaultNavigationTimeout(pageTimeoutMs);
  page.setDefaultTimeout(actionTimeoutMs);

  if (process.env.BLOCK_MEDIA === 'true') {
    await page.route('**/*', (route) => {
      if (route.request().resourceType() === 'media') {
        return route.abort();
      }
      return route.continue();
    });
  }

  return { context, page };
}

/**
 * Resolve either a CSS/Playwright selector string or a structured Playwright locator object.
 * Supports:
 *  - string: "input[name='email']", "text=Submit", "xpath=//..."
 *  - object: { by: 'label'|'placeholder'|'role'|'text'|'testId'|'title'|'altText'|'css', value, role, name, exact }
 * @param {import('playwright').Page} page
 * @param {string|object} target
 * @returns {import('playwright').Locator}
 */
function resolveLocator(page, target) {
  if (!target) {
    throw new Error('Locator target cannot be empty.');
  }

  if (typeof target === 'string') {
    return page.locator(target);
  }

  if (typeof target === 'object') {
    if (target.selector) {
      return page.locator(target.selector);
    }

    const by = (target.by || 'css').toLowerCase();
    const exact = Boolean(target.exact);

    switch (by) {
      case 'css':
      case 'locator':
        return page.locator(target.value);
      case 'label':
        return page.getByLabel(target.value, { exact });
      case 'placeholder':
        return page.getByPlaceholder(target.value, { exact });
      case 'text':
        return page.getByText(target.value, { exact });
      case 'testid':
      case 'test_id':
        return page.getByTestId(target.value);
      case 'title':
        return page.getByTitle(target.value, { exact });
      case 'alttext':
      case 'alt_text':
        return page.getByAltText(target.value, { exact });
      case 'role':
        return page.getByRole(target.role, {
          name: target.name,
          exact,
        });
      default:
        throw new Error(`Unsupported locator strategy "${target.by}".`);
    }
  }

  throw new Error(`Invalid locator target type: ${typeof target}`);
}

/**
 * Resolve the first visible (or first attached) locator from a single target or array of fallback targets.
 * @param {import('playwright').Page} page
 * @param {string|object|Array<string|object>} targets
 * @param {object} [options]
 * @param {boolean} [options.visibleOnly=true]
 * @returns {Promise<{ locator: import('playwright').Locator | null, matchedTarget: string|object|null }>}
 */
async function resolveFirstMatchingLocator(page, targets, { visibleOnly = true } = {}) {
  const list = Array.isArray(targets) ? targets : [targets];

  for (const target of list) {
    if (!target) continue;
    const locator = resolveLocator(page, target).first();
    try {
      const count = await locator.count();
      if (count === 0) continue;
      if (!visibleOnly) {
        return { locator, matchedTarget: target };
      }
      if (await locator.isVisible()) {
        return { locator, matchedTarget: target };
      }
    } catch {
      // Try next fallback selector
    }
  }

  return { locator: null, matchedTarget: null };
}

/**
 * Attach listeners to capture browser console errors, uncaught page errors,
 * failed network requests, and HTTP 4xx/5xx responses.
 * @param {import('playwright').Page} page
 * @param {object} [options]
 * @param {string[]} [options.ignoredNetworkPatterns=[]]
 * @param {string} [options.baseOrigin='']
 */
function attachPageMonitors(page, { ignoredNetworkPatterns = [], baseOrigin = '' } = {}) {
  const consoleErrors = [];
  const pageErrors = [];
  const failedRequests = [];
  const httpErrors = [];
  const apiPostSuccesses = [];

  const isIgnoredUrl = (url) => {
    if (!url) return false;
    return ignoredNetworkPatterns.some((pattern) => pattern && url.includes(pattern));
  };

  const isSameOrigin = (url) => {
    if (!baseOrigin || !url) return false;
    try {
      return new URL(url).origin === baseOrigin;
    } catch {
      return false;
    }
  };

  const onConsole = (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push({
        text: msg.text(),
        location: msg.location(),
        timestamp: new Date().toISOString(),
      });
    }
  };

  const onPageError = (err) => {
    pageErrors.push({
      message: err.message || String(err),
      timestamp: new Date().toISOString(),
    });
  };

  const onRequestFailed = (request) => {
    const url = request.url();
    const errorText = request.failure()?.errorText || 'Request failed';
    if (isIgnoredUrl(url)) return;
    // Ignore benign aborted navigation/media requests and third-party requests canceled/blocked by browser policy
    if (
      (errorText === 'net::ERR_ABORTED' &&
        (request.isNavigationRequest() || request.resourceType() === 'media' || !isSameOrigin(url))) ||
      (errorText === 'net::ERR_BLOCKED_BY_ORB' && !isSameOrigin(url))
    ) {
      return;
    }

    failedRequests.push({
      url,
      method: request.method(),
      resourceType: request.resourceType(),
      sameOrigin: isSameOrigin(url),
      errorText,
      timestamp: new Date().toISOString(),
    });
  };

  const TELEMETRY_POST_PATTERNS = [
    'google-analytics.com',
    'googletagmanager.com',
    'googleadservices.com',
    'doubleclick.net',
    'google.com/ccm/',
    'google.com/rmkt/',
    'google.com/pagead/',
    'maps.googleapis.com',
    'places.googleapis.com',
    'facebook.com/tr',
    'connect.facebook.net',
    'clarity.ms',
    'hotjar.com',
  ];

  const isTelemetryUrl = (url) => {
    if (!url) return false;
    return TELEMETRY_POST_PATTERNS.some((p) => url.includes(p));
  };

  const onResponse = (response) => {
    const status = response.status();
    const url = response.url();
    const request = response.request();

    if (
      status >= 200 &&
      status < 300 &&
      ['POST', 'PUT'].includes(request.method()) &&
      ['xhr', 'fetch', 'document'].includes(request.resourceType()) &&
      !isIgnoredUrl(url) &&
      !isTelemetryUrl(url)
    ) {
      apiPostSuccesses.push({
        url,
        status,
        method: request.method(),
        resourceType: request.resourceType(),
        sameOrigin: isSameOrigin(url),
        timestamp: new Date().toISOString(),
      });
    }

    if (status < 400) return;
    if (isIgnoredUrl(url)) return;

    httpErrors.push({
      url,
      status,
      statusText: response.statusText(),
      method: request.method(),
      resourceType: request.resourceType(),
      sameOrigin: isSameOrigin(url),
      isNavigation: request.isNavigationRequest(),
      timestamp: new Date().toISOString(),
    });
  };

  page.on('console', onConsole);
  page.on('pageerror', onPageError);
  page.on('requestfailed', onRequestFailed);
  page.on('response', onResponse);

  return {
    getSnapshot() {
      return {
        consoleErrors: [...consoleErrors],
        pageErrors: [...pageErrors],
        failedRequests: [...failedRequests],
        httpErrors: [...httpErrors],
        apiPostSuccesses: [...apiPostSuccesses],
      };
    },
    clear() {
      consoleErrors.length = 0;
      pageErrors.length = 0;
      failedRequests.length = 0;
      httpErrors.length = 0;
      apiPostSuccesses.length = 0;
    },
    detach() {
      page.off('console', onConsole);
      page.off('pageerror', onPageError);
      page.off('requestfailed', onRequestFailed);
      page.off('response', onResponse);
    },
  };
}

/**
 * Run an array of tasks using a fixed pool of reusable browser instances.
 * At most `maxConcurrency` browsers exist concurrently.
 * @template T, R
 * @param {T[]} tasks
 * @param {object} options
 * @param {number} [options.maxConcurrency=2]
 * @param {boolean} [options.headless=true]
 * @param {(task: T, browser: import('playwright').Browser, workerId: number) => Promise<R>} workerFn
 * @returns {Promise<R[]>}
 */
async function runWithBrowserPool(tasks, { maxConcurrency = 2, headless = true, slowMo = 0 } = {}, workerFn) {
  if (!tasks.length) return [];

  const workerCount = Math.max(1, Math.min(maxConcurrency, tasks.length));
  const results = new Array(tasks.length);
  const activeBrowsers = new Set();
  let nextIndex = 0;
  let aborted = false;

  const cleanupBrowsers = async () => {
    aborted = true;
    await Promise.allSettled(
      Array.from(activeBrowsers).map((browser) => browser.close().catch(() => {}))
    );
    activeBrowsers.clear();
  };

  const onSignal = async () => {
    await cleanupBrowsers();
    process.exit(130);
  };

  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  const maxTasksPerBrowser = Number(process.env.MAX_TASKS_PER_BROWSER) || 0;

  async function runWorker(workerId) {
    let browser;
    let tasksOnBrowser = 0;
    try {
      browser = await launchBrowser({ headless, slowMo });
      activeBrowsers.add(browser);

      while (!aborted) {
        const currentIndex = nextIndex++;
        if (currentIndex >= tasks.length) break;

        if (maxTasksPerBrowser > 0 && tasksOnBrowser >= maxTasksPerBrowser) {
          activeBrowsers.delete(browser);
          await browser.close().catch(() => {});
          browser = await launchBrowser({ headless, slowMo });
          activeBrowsers.add(browser);
          tasksOnBrowser = 0;
        }

        results[currentIndex] = await workerFn(tasks[currentIndex], browser, workerId);
        tasksOnBrowser += 1;
      }
    } finally {
      if (browser) {
        activeBrowsers.delete(browser);
        await browser.close().catch(() => {});
      }
    }
  }

  try {
    await Promise.all(
      Array.from({ length: workerCount }, (_, idx) => runWorker(idx + 1))
    );
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
  }

  return results;
}

module.exports = {
  launchBrowser,
  createIsolatedPage,
  resolveLocator,
  resolveFirstMatchingLocator,
  attachPageMonitors,
  runWithBrowserPool,
};
