const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');

const {
  launchBrowser,
  createIsolatedPage,
  attachPageMonitors,
  runWithBrowserPool,
} = require('./browser');
const { generateTestData, openFormTrigger, fillForm, autoFillForm, submitForm } = require('./form-filler');
const {
  STATUS,
  SUBMISSION_STATUS,
  isTransientFailure,
  detectBlockers,
  checkFormVisibility,
  summarizeMonitorErrors,
  validateSubmission,
} = require('./validator');
const { generateReports, printSummary } = require('./reporter');

const PROJECT_ROOT = path.resolve(__dirname, '..');
dotenv.config({ path: path.join(PROJECT_ROOT, '.env') });

/**
 * Parse CLI arguments supporting:
 *   npm run test:all
 *   npm run test:website -- website1
 *   npm run test:website -- website1 contact
 *   npm run test:headed
 *   npm run test:headless
 *   node scripts/test.js --website website1 --form contact --concurrency 2 --config path/to/file.json
 */
function parseCliArgs(argv) {
  const args = {
    websiteId: null,
    formId: null,
    url: null,
    headless: process.env.HEADLESS ? process.env.HEADLESS.toLowerCase() !== 'false' : true,
    slowMo: Number(process.env.SLOW_MO_MS) || 0,
    watchPauseMs: 0,
    configPath: process.env.CONFIG_PATH || 'config/websites.json',
    concurrency: Number(process.env.MAX_CONCURRENCY) || 2,
    retries: process.env.MAX_RETRIES !== undefined ? Number(process.env.MAX_RETRIES) : 1,
  };

  const positionals = [];
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--headed') {
      args.headless = false;
    } else if (token === '--headless') {
      args.headless = true;
    } else if (token === '--watch') {
      args.headless = false;
      args.concurrency = 1;
      args.slowMo = 200;
      args.watchPauseMs = 1500;
    } else if (token === '--slowmo') {
      args.slowMo = Number(argv[++i]) || 0;
    } else if (token.startsWith('--slowmo=')) {
      args.slowMo = Number(token.split('=')[1]) || 0;
    } else if (token === '--url' || token === '-u') {
      args.url = argv[++i] || null;
    } else if (token.startsWith('--url=')) {
      args.url = token.split('=')[1] || null;
    } else if (token === '--website' || token === '-w') {
      args.websiteId = argv[++i] || null;
    } else if (token.startsWith('--website=')) {
      args.websiteId = token.split('=')[1] || null;
    } else if (token === '--form' || token === '-f') {
      args.formId = argv[++i] || null;
    } else if (token.startsWith('--form=')) {
      args.formId = token.split('=')[1] || null;
    } else if (token === '--config' || token === '-c') {
      args.configPath = argv[++i] || args.configPath;
    } else if (token.startsWith('--config=')) {
      args.configPath = token.split('=')[1] || args.configPath;
    } else if (token === '--concurrency') {
      args.concurrency = Number(argv[++i]) || args.concurrency;
    } else if (token.startsWith('--concurrency=')) {
      args.concurrency = Number(token.split('=')[1]) || args.concurrency;
    } else if (token === '--retries') {
      const val = Number(argv[++i]);
      if (!Number.isNaN(val)) args.retries = val;
    } else if (!token.startsWith('-')) {
      positionals.push(token);
    }
  }

  // Handle npm run test:website -- website1 [formId] or positional overrides
  if (!args.url && positionals[0] && /^https?:\/\//i.test(positionals[0])) {
    args.url = positionals[0];
  } else if (!args.websiteId && positionals[0]) {
    args.websiteId = positionals[0];
  } else if (args.websiteId && !args.formId && positionals[0]) {
    args.formId = positionals[0];
  }
  if (!args.formId && positionals[1]) {
    args.formId = positionals[1];
  }

  return args;
}

/**
 * Crawl homepage + form-related navigation links to automatically discover forms on a website.
 */
async function discoverFormsForWebsite(website, { headless, pageTimeoutMs }) {
  const browser = await launchBrowser({ headless });
  const discoveredForms = [];
  const seenPaths = new Set();

  try {
    const base = new URL(website.baseUrl);
    const baseOrigin = base.origin;
    const startPath = base.pathname && base.pathname !== '/' ? base.pathname : '/';

    const scanPage = async (targetPath) => {
      if (seenPaths.has(targetPath)) return [];
      seenPaths.add(targetPath);

      const { context, page } = await createIsolatedPage(browser, { pageTimeoutMs, actionTimeoutMs: 8000 });
      try {
        const fullUrl = new URL(targetPath, baseOrigin).toString();
        const resp = await page.goto(fullUrl, { waitUntil: 'domcontentloaded', timeout: pageTimeoutMs });
        if (!resp || resp.status() >= 400) return [];
        await page.waitForLoadState('networkidle', { timeout: 6000 }).catch(() => {});

        const pageData = await page.evaluate((origin) => {
          const isVisible = (el) => {
            const style = window.getComputedStyle(el);
            if (style.display === 'none' || style.visibility === 'hidden') return false;
            const rect = el.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0;
          };

          const forms = Array.from(document.querySelectorAll('form')).map((form, idx) => {
            const controls = Array.from(
              form.querySelectorAll(
                'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]), textarea, select'
              )
            ).filter(isVisible);
            const headingEl =
              form.closest('section, div')?.querySelector('h1, h2, h3') || document.querySelector('h1');
            const heading = headingEl ? headingEl.innerText.trim().slice(0, 60) : '';
            return {
              formIndex: idx,
              visible: isVisible(form),
              controlCount: controls.length,
              heading,
            };
          });

          const candidateLinks = Array.from(document.querySelectorAll('a[href]'))
            .map((a) => ({
              href: a.getAttribute('href') || '',
              text: (a.innerText || '').trim(),
            }))
            .filter((item) => {
              if (!item.href || item.href.startsWith('#') || /^(mailto:|tel:|javascript:)/i.test(item.href)) {
                return false;
              }
              return /contact|enquir|inquir|visit|call|book|touch|lead|schedule|demo|quote|support/i.test(
                `${item.text} ${item.href}`
              );
            })
            .map((item) => {
              try {
                const u = new URL(item.href, origin);
                if (u.origin !== origin) return null;
                return u.pathname;
              } catch {
                return null;
              }
            })
            .filter(Boolean);

          return {
            title: document.title,
            forms,
            candidateLinks: Array.from(new Set(candidateLinks)),
          };
        }, baseOrigin);

        const usableForms = pageData.forms.filter((f) => f.visible && f.controlCount >= 2);
        usableForms.forEach((f, idx) => {
          const slug = targetPath === '/' ? 'home' : targetPath.replace(/^\/+|\/+$/g, '').replace(/[^a-zA-Z0-9]+/g, '-');
          const id = usableForms.length > 1 ? `${slug}-${idx + 1}` : slug;
          const label = f.heading || (targetPath === '/' ? 'Homepage Form' : targetPath);
          discoveredForms.push({
            id,
            name: `${label} (${targetPath})`,
            path: targetPath,
            formIndex: f.formIndex,
            autoDetect: true,
          });
        });

        return pageData.candidateLinks;
      } catch {
        return [];
      } finally {
        await context.close().catch(() => {});
      }
    };

    const linksFromHome = await scanPage(startPath);
    const maxExtraPages = 7;
    for (const candidatePath of linksFromHome.slice(0, maxExtraPages)) {
      await scanPage(candidatePath);
    }

    if (discoveredForms.length === 0) {
      discoveredForms.push({
        id: 'home',
        name: 'Primary Form',
        path: startPath,
        autoDetect: true,
      });
    }
  } finally {
    await browser.close().catch(() => {});
  }

  return discoveredForms;
}

function slugify(value) {
  return String(value || 'item')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'item';
}

/**
 * Load and filter website + form test tasks from JSON configuration.
 */
function loadTestTasks(configPath, websiteId, formId) {
  const resolvedPath = path.isAbsolute(configPath) ? configPath : path.join(PROJECT_ROOT, configPath);
  if (!fs.existsSync(resolvedPath)) {
    throw new Error(`Configuration file not found: ${resolvedPath}`);
  }

  const raw = fs.readFileSync(resolvedPath, 'utf8');
  const parsed = JSON.parse(raw);
  const rawWebsites = Array.isArray(parsed.websites) ? parsed.websites : [];
  const websites = rawWebsites.map((site) => ({
    ...site,
    id: site.id || slugify(site.name),
    baseUrl: site.baseUrl || site.website || '',
  }));

  const filteredWebsites = websites.filter((site) => {
    if (websiteId) {
      return site.id === websiteId || site.name === websiteId;
    }
    return site.enabled !== false;
  });

  if (websiteId && filteredWebsites.length === 0) {
    const available = websites.map((w) => w.id).join(', ');
    throw new Error(`Website "${websiteId}" not found in config. Available IDs: ${available || 'none'}`);
  }

  const tasks = [];
  for (const website of filteredWebsites) {
    const forms = (Array.isArray(website.forms) ? website.forms : []).map((form) => ({
      ...form,
      id: form.id || slugify(form.name),
    }));
    const selectedForms = forms.filter((form) => {
      if (formId) {
        return form.id === formId || form.name === formId;
      }
      return form.enabled !== false;
    });

    if (formId && websiteId && selectedForms.length === 0) {
      const availableForms = forms.map((f) => f.id).join(', ');
      throw new Error(
        `Form "${formId}" not found under website "${website.id}". Available forms: ${availableForms || 'none'}`
      );
    }

    for (const form of selectedForms) {
      tasks.push({ website, form });
    }
  }

  return { tasks, resolvedConfigPath: resolvedPath };
}

/**
 * Build full URL for a form from website.baseUrl and form.path (or form.url).
 */
function buildTargetUrl(website, form) {
  if (form.url) return form.url;
  const base = String(website.baseUrl || '').replace(/\/+$/, '');
  const subPath = String(form.path || '/');
  if (/^https?:\/\//i.test(subPath)) return subPath;
  return `${base}${subPath.startsWith('/') ? '' : '/'}${subPath}`;
}

/**
 * Save a screenshot to screenshots/ when a test fails (or is blocked / configured).
 */
async function captureScreenshot(page, website, form, status, screenshotsDir) {
  const shouldCapture =
    (status === STATUS.FAIL && process.env.SCREENSHOT_ON_FAIL !== 'false') ||
    (status === STATUS.BLOCKED && process.env.SCREENSHOT_ON_BLOCKED !== 'false') ||
    (status === STATUS.WARNING && process.env.SCREENSHOT_ON_WARNING === 'true');

  if (!shouldCapture || !page) return null;

  try {
    fs.mkdirSync(screenshotsDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const safeSite = String(website.id || 'site').replace(/[^a-zA-Z0-9_-]+/g, '_');
    const safeForm = String(form.id || 'form').replace(/[^a-zA-Z0-9_-]+/g, '_');
    const filename = `${safeSite}_${safeForm}_${status.toLowerCase()}_${stamp}.png`;
    const filePath = path.join(screenshotsDir, filename);

    await page.screenshot({
      path: filePath,
      fullPage: process.env.FULL_PAGE_SCREENSHOT !== 'false',
    });
    return filePath;
  } catch {
    return null;
  }
}

/**
 * Execute a single attempt of testing one website form inside an isolated BrowserContext.
 */
async function runSingleAttempt(task, browser, config) {
  const { website, form } = task;
  const targetUrl = buildTargetUrl(website, form);
  const startMs = Date.now();
  const executionDate = new Date().toISOString();

  const pageTimeoutMs = form.pageTimeoutMs || website.pageTimeoutMs || config.pageTimeoutMs;
  const actionTimeoutMs = form.actionTimeoutMs || website.actionTimeoutMs || config.actionTimeoutMs;
  const submissionTimeoutMs = form.submissionTimeoutMs || website.submissionTimeoutMs || config.submissionTimeoutMs;

  let baseOrigin = '';
  try {
    baseOrigin = new URL(targetUrl).origin;
  } catch {
    baseOrigin = '';
  }

  let context;
  let page;
  let monitors;
  let pageLoadingTimeMs = null;

  try {
    const isolated = await createIsolatedPage(browser, { pageTimeoutMs, actionTimeoutMs });
    context = isolated.context;
    page = isolated.page;

    const ignoredPatterns = [
      ...config.ignoredNetworkPatterns,
      ...(website.ignoredNetworkPatterns || []),
      ...(form.ignoredNetworkPatterns || []),
    ];

    monitors = attachPageMonitors(page, {
      ignoredNetworkPatterns: ignoredPatterns,
      baseOrigin,
    });

    // 1. Open website and navigate to form page
    const navStart = Date.now();
    let response;
    try {
      response = await page.goto(targetUrl, {
        waitUntil: form.waitUntil || 'domcontentloaded',
        timeout: pageTimeoutMs,
      });
      await page.waitForLoadState('load', { timeout: Math.min(pageTimeoutMs, 10000) }).catch(() => {});
      pageLoadingTimeMs = Date.now() - navStart;
    } catch (navErr) {
      pageLoadingTimeMs = Date.now() - navStart;
      const snap = monitors.getSnapshot();
      const { consoleErrors, networkErrors } = summarizeMonitorErrors(snap);
      const screenshotPath = await captureScreenshot(page, website, form, STATUS.FAIL, config.screenshotsDir);

      return {
        websiteId: website.id,
        websiteName: website.name,
        formId: form.id,
        formName: form.name,
        url: targetUrl,
        testExecutionDate: executionDate,
        submissionStatus: SUBMISSION_STATUS.NOT_SUBMITTED,
        validationStatus: STATUS.FAIL,
        pageLoadingTimeMs,
        executionDurationMs: Date.now() - startMs,
        consoleErrors,
        networkErrors,
        screenshotPath,
        failureReason: `Navigation failed: ${navErr.message}`,
        warnings: [],
        transient: isTransientFailure(navErr),
      };
    }

    const httpStatus = response ? response.status() : null;

    // 2. Check website accessibility / HTTP blockers / CAPTCHA before touching form
    const preBlocker = await detectBlockers(page, { httpStatus, formConfig: form });
    if (preBlocker.blocked) {
      const snap = monitors.getSnapshot();
      const { consoleErrors, networkErrors } = summarizeMonitorErrors(snap);
      const screenshotPath = await captureScreenshot(page, website, form, STATUS.BLOCKED, config.screenshotsDir);

      return {
        websiteId: website.id,
        websiteName: website.name,
        formId: form.id,
        formName: form.name,
        url: targetUrl,
        testExecutionDate: executionDate,
        submissionStatus: SUBMISSION_STATUS.BLOCKED,
        validationStatus: STATUS.BLOCKED,
        pageLoadingTimeMs,
        executionDurationMs: Date.now() - startMs,
        consoleErrors,
        networkErrors,
        screenshotPath,
        failureReason: preBlocker.reason,
        warnings: [],
        transient: false,
      };
    }

    if (!response || httpStatus >= 400) {
      const snap = monitors.getSnapshot();
      const { consoleErrors, networkErrors } = summarizeMonitorErrors(snap);
      const screenshotPath = await captureScreenshot(page, website, form, STATUS.FAIL, config.screenshotsDir);

      return {
        websiteId: website.id,
        websiteName: website.name,
        formId: form.id,
        formName: form.name,
        url: targetUrl,
        testExecutionDate: executionDate,
        submissionStatus: SUBMISSION_STATUS.NOT_SUBMITTED,
        validationStatus: STATUS.FAIL,
        pageLoadingTimeMs,
        executionDurationMs: Date.now() - startMs,
        consoleErrors,
        networkErrors,
        screenshotPath,
        failureReason: response
          ? `Page returned HTTP ${httpStatus} ${response.statusText()}`.trim()
          : 'No HTTP response received from target URL.',
        warnings: [],
        transient: isTransientFailure(null, httpStatus),
      };
    }

    // 3. Open modal/drawer trigger if configured, then check form visibility
    try {
      await openFormTrigger(page, form, actionTimeoutMs);
    } catch (triggerErr) {
      const snap = monitors.getSnapshot();
      const { consoleErrors, networkErrors } = summarizeMonitorErrors(snap);
      const screenshotPath = await captureScreenshot(page, website, form, STATUS.FAIL, config.screenshotsDir);

      return {
        websiteId: website.id,
        websiteName: website.name,
        formId: form.id,
        formName: form.name,
        url: targetUrl,
        testExecutionDate: executionDate,
        submissionStatus: SUBMISSION_STATUS.NOT_SUBMITTED,
        validationStatus: STATUS.FAIL,
        pageLoadingTimeMs,
        executionDurationMs: Date.now() - startMs,
        consoleErrors,
        networkErrors,
        screenshotPath,
        failureReason: `Form trigger control failed: ${triggerErr.message}`,
        warnings: [],
        transient: false,
      };
    }

    const visibility = await checkFormVisibility(page, form, actionTimeoutMs);
    if (!visibility.visible) {
      const snap = monitors.getSnapshot();
      const { consoleErrors, networkErrors } = summarizeMonitorErrors(snap);
      const screenshotPath = await captureScreenshot(page, website, form, STATUS.FAIL, config.screenshotsDir);

      return {
        websiteId: website.id,
        websiteName: website.name,
        formId: form.id,
        formName: form.name,
        url: targetUrl,
        testExecutionDate: executionDate,
        submissionStatus: SUBMISSION_STATUS.NOT_SUBMITTED,
        validationStatus: STATUS.FAIL,
        pageLoadingTimeMs,
        executionDurationMs: Date.now() - startMs,
        consoleErrors,
        networkErrors,
        screenshotPath,
        failureReason: visibility.reason,
        warnings: [],
        transient: false,
      };
    }

    // 4. Generate unique synthetic test data & fill form (explicit selectors or auto-detect)
    const testData = generateTestData(website, form);
    const useAutoDetect = Boolean(form.autoDetect) || !form.fields || Object.keys(form.fields).length === 0;
    const fillResult = useAutoDetect
      ? await autoFillForm(page, form, testData, { actionTimeoutMs })
      : await fillForm(page, form, testData, { actionTimeoutMs, skipTrigger: true });

    if (fillResult.missingFields.length > 0 && fillResult.filledFields.length === 0) {
      const snap = monitors.getSnapshot();
      const { consoleErrors, networkErrors } = summarizeMonitorErrors(snap);
      const screenshotPath = await captureScreenshot(page, website, form, STATUS.FAIL, config.screenshotsDir);

      return {
        websiteId: website.id,
        websiteName: website.name,
        formId: form.id,
        formName: form.name,
        url: targetUrl,
        testExecutionDate: executionDate,
        submissionStatus: SUBMISSION_STATUS.NOT_SUBMITTED,
        validationStatus: STATUS.FAIL,
        pageLoadingTimeMs,
        executionDurationMs: Date.now() - startMs,
        consoleErrors,
        networkErrors,
        screenshotPath,
        failureReason: `Required/configured form fields not found: ${fillResult.missingFields.join(', ')}`,
        warnings: [],
        transient: false,
      };
    }

    if (fillResult.validationIssues.length > 0) {
      const details = fillResult.validationIssues.map((i) => `${i.key}: ${i.message}`).join('; ');
      const snap = monitors.getSnapshot();
      const { consoleErrors, networkErrors } = summarizeMonitorErrors(snap);
      const screenshotPath = await captureScreenshot(page, website, form, STATUS.FAIL, config.screenshotsDir);

      return {
        websiteId: website.id,
        websiteName: website.name,
        formId: form.id,
        formName: form.name,
        url: targetUrl,
        testExecutionDate: executionDate,
        submissionStatus: SUBMISSION_STATUS.NOT_SUBMITTED,
        validationStatus: STATUS.FAIL,
        pageLoadingTimeMs,
        executionDurationMs: Date.now() - startMs,
        consoleErrors,
        networkErrors,
        screenshotPath,
        failureReason: `Input validation error before submit: ${details}`,
        warnings: [],
        transient: false,
      };
    }

    // If any non-optional field is missing, fail cleanly before submitting incomplete data
    if (fillResult.missingFields.length > 0) {
      const snap = monitors.getSnapshot();
      const { consoleErrors, networkErrors } = summarizeMonitorErrors(snap);
      const screenshotPath = await captureScreenshot(page, website, form, STATUS.FAIL, config.screenshotsDir);

      return {
        websiteId: website.id,
        websiteName: website.name,
        formId: form.id,
        formName: form.name,
        url: targetUrl,
        testExecutionDate: executionDate,
        submissionStatus: SUBMISSION_STATUS.NOT_SUBMITTED,
        validationStatus: STATUS.FAIL,
        pageLoadingTimeMs,
        executionDurationMs: Date.now() - startMs,
        consoleErrors,
        networkErrors,
        screenshotPath,
        failureReason: `Configured field(s) missing on page: ${fillResult.missingFields.join(', ')}`,
        warnings: [],
        transient: false,
      };
    }

    // 5. Submit form & validate response
    const preSubmitUrl = page.url();
    const preSubmitBodyText = await page.evaluate(() => document.body?.innerText || '').catch(() => '');
    const preSubmitPostCount = (monitors.getSnapshot().apiPostSuccesses || []).length;
    const submitResult = await submitForm(page, form, { actionTimeoutMs });

    const validation = await validateSubmission(page, form, {
      preSubmitUrl,
      preSubmitBodyText,
      preSubmitPostCount,
      monitors,
      fillResult,
      submitResult,
      pageLoadTimeMs: pageLoadingTimeMs,
      submissionTimeoutMs,
      slowLoadWarningMs: config.slowLoadWarningMs,
      baseOrigin,
    });

    const snap = monitors.getSnapshot();
    const { consoleErrors, networkErrors } = summarizeMonitorErrors(snap);
    const screenshotPath = await captureScreenshot(
      page,
      website,
      form,
      validation.validationStatus,
      config.screenshotsDir
    );

    if (config.watchPauseMs > 0) {
      await page.waitForTimeout(config.watchPauseMs).catch(() => {});
    }

    return {
      websiteId: website.id,
      websiteName: website.name,
      formId: form.id,
      formName: form.name,
      url: targetUrl,
      testExecutionDate: executionDate,
      submissionStatus: validation.submissionStatus,
      validationStatus: validation.validationStatus,
      pageLoadingTimeMs,
      executionDurationMs: Date.now() - startMs,
      consoleErrors,
      networkErrors,
      screenshotPath,
      failureReason: validation.failureReason,
      warnings: validation.warnings,
      transient: validation.transient,
    };
  } catch (err) {
    const snap = monitors ? monitors.getSnapshot() : { consoleErrors: [], pageErrors: [], failedRequests: [], httpErrors: [] };
    const { consoleErrors, networkErrors } = summarizeMonitorErrors(snap);
    const screenshotPath = await captureScreenshot(page, website, form, STATUS.FAIL, config.screenshotsDir);

    return {
      websiteId: website.id,
      websiteName: website.name,
      formId: form.id,
      formName: form.name,
      url: targetUrl,
      testExecutionDate: executionDate,
      submissionStatus: SUBMISSION_STATUS.FAILED,
      validationStatus: STATUS.FAIL,
      pageLoadingTimeMs,
      executionDurationMs: Date.now() - startMs,
      consoleErrors,
      networkErrors,
      screenshotPath,
      failureReason: err.message || String(err),
      warnings: [],
      transient: isTransientFailure(err),
    };
  } finally {
    if (monitors) monitors.detach();
    if (context) await context.close().catch(() => {});
  }
}

/**
 * Execute a form test with 1 retry (configurable) for transient failures.
 */
async function executeWithRetry(task, browser, config, logFn) {
  const maxAttempts = 1 + Math.max(0, config.retries);
  let lastResult;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (attempt > 1) {
      logFn(`[RETRY] ${task.website.name} -> ${task.form.name} (attempt ${attempt}/${maxAttempts})`);
    }
    lastResult = await runSingleAttempt(task, browser, config);
    lastResult.attempts = attempt;

    if (lastResult.validationStatus !== STATUS.FAIL || !lastResult.transient) {
      break;
    }
  }

  delete lastResult.transient;
  return lastResult;
}

async function main() {
  const suiteStartMs = Date.now();
  const args = parseCliArgs(process.argv.slice(2));
  const logLines = [];
  const log = (msg) => {
    const line = `[${new Date().toISOString()}] ${msg}`;
    logLines.push(line);
    console.log(line);
  };

  const pageTimeoutMs = Number(process.env.PAGE_TIMEOUT_MS) || 30000;
  let tasks = [];
  let sourceLabel = '';

  if (args.url) {
    const parsedUrl = new URL(args.url);
    const adHocWebsite = {
      id: parsedUrl.hostname.replace(/^www\./, ''),
      name: parsedUrl.hostname.replace(/^www\./, ''),
      baseUrl: args.url,
      enabled: true,
      autoDiscover: true,
    };
    log(`Auto-discovering forms on ${args.url}...`);
    const discoveredForms = await discoverFormsForWebsite(adHocWebsite, {
      headless: args.headless,
      pageTimeoutMs,
    });
    tasks = discoveredForms.map((form) => ({ website: adHocWebsite, form }));
    sourceLabel = `Ad-hoc URL: ${args.url}`;
  } else {
    const loaded = loadTestTasks(args.configPath, args.websiteId, args.formId);
    sourceLabel = `Config: ${loaded.resolvedConfigPath}`;

    // Also run auto-discovery for any website configured with autoDiscover: true and no explicit forms
    const resolvedPath = loaded.resolvedConfigPath;
    const parsed = JSON.parse(fs.readFileSync(resolvedPath, 'utf8'));
    const autoSites = (parsed.websites || []).filter(
      (site) =>
        (args.websiteId ? site.id === args.websiteId || site.name === args.websiteId : site.enabled !== false) &&
        site.autoDiscover === true &&
        (!Array.isArray(site.forms) || site.forms.length === 0)
    );

    tasks = loaded.tasks;
    for (const site of autoSites) {
      log(`Auto-discovering forms on ${site.name} (${site.baseUrl})...`);
      const discoveredForms = await discoverFormsForWebsite(site, {
        headless: args.headless,
        pageTimeoutMs,
      });
      for (const form of discoveredForms) {
        tasks.push({ website: site, form });
      }
    }
  }

  if (tasks.length === 0) {
    log(`No enabled websites/forms matched (${sourceLabel}).`);
    process.exit(0);
  }

  const runtimeConfig = {
    pageTimeoutMs,
    actionTimeoutMs: Number(process.env.ACTION_TIMEOUT_MS) || 10000,
    submissionTimeoutMs: Number(process.env.SUBMISSION_TIMEOUT_MS) || 15000,
    slowLoadWarningMs: Number(process.env.SLOW_LOAD_WARNING_MS) || 8000,
    watchPauseMs: args.watchPauseMs,
    retries: args.retries,
    screenshotsDir: path.join(PROJECT_ROOT, 'screenshots'),
    ignoredNetworkPatterns: (process.env.IGNORED_NETWORK_PATTERNS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  };

  log(
    `Starting form tests: ${tasks.length} form(s), headless=${args.headless}, concurrency=${args.concurrency}, slowMo=${args.slowMo}ms, retries=${args.retries}`
  );
  log(sourceLabel);

  const results = await runWithBrowserPool(
    tasks,
    { maxConcurrency: args.concurrency, headless: args.headless, slowMo: args.slowMo },
    async (task, browser, workerId) => {
      log(`[Worker ${workerId}] Testing ${task.website.name} -> ${task.form.name}`);
      const res = await executeWithRetry(task, browser, runtimeConfig, log);
      let detailSuffix = '';
      if (res.failureReason) {
        detailSuffix = ` | Reason: ${res.failureReason}`;
      } else if (res.warnings && res.warnings.length > 0) {
        const netDetails = (res.networkErrors || [])
          .slice(0, 3)
          .map((n) => `${n.method || ''} ${n.url} (${n.error})`.trim());
        const consoleDetails = (res.consoleErrors || []).slice(0, 2);
        const parts = [...res.warnings, ...netDetails, ...consoleDetails];
        detailSuffix = ` | Warnings: ${parts.join(' ; ')}`;
      }
      log(
        `[Worker ${workerId}] [${res.validationStatus}] ${res.websiteName} -> ${res.formName} (${res.executionDurationMs}ms)${detailSuffix}`
      );
      return res;
    }
  );

  const totalDurationMs = Date.now() - suiteStartMs;
  const reportInfo = generateReports({
    results,
    totalDurationMs,
    reportsDir: path.join(PROJECT_ROOT, 'reports'),
    screenshotsDir: runtimeConfig.screenshotsDir,
    logsDir: path.join(PROJECT_ROOT, 'logs'),
    logLines,
  });

  printSummary(reportInfo.summary, reportInfo, results);

  if (reportInfo.summary.failed > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(`Fatal execution error: ${err.stack || err.message}`);
  process.exit(1);
});
