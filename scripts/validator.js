const { resolveLocator, resolveFirstMatchingLocator } = require('./browser');
const { resolveTargetFormLocator } = require('./form-filler');

const STATUS = {
  PASS: 'PASS',
  FAIL: 'FAIL',
  WARNING: 'WARNING',
  BLOCKED: 'BLOCKED',
};

const SUBMISSION_STATUS = {
  SUBMITTED: 'SUBMITTED',
  NOT_SUBMITTED: 'NOT_SUBMITTED',
  FAILED: 'FAILED',
  BLOCKED: 'BLOCKED',
};

const TRANSIENT_ERROR_PATTERNS = [
  /timeout/i,
  /timed out/i,
  /ERR_CONNECTION_RESET/i,
  /ERR_CONNECTION_ABORTED/i,
  /ERR_NETWORK_CHANGED/i,
  /ERR_TIMED_OUT/i,
  /ERR_SOCKET_NOT_CONNECTED/i,
  /Target page, context or browser has been closed/i,
  /Execution context was destroyed/i,
];

/**
 * Determine if an error message or HTTP status indicates a transient failure eligible for 1 retry.
 * @param {string|Error|null} err
 * @param {number|null} [httpStatus]
 * @returns {boolean}
 */
function isTransientFailure(err, httpStatus = null) {
  if (httpStatus && [502, 503, 504].includes(httpStatus)) {
    return true;
  }
  const msg = err ? (err.message || String(err)) : '';
  return TRANSIENT_ERROR_PATTERNS.some((pattern) => pattern.test(msg));
}

/**
 * Detect CAPTCHA, OTP, authentication walls, or rate-limit / WAF blocks without bypassing them.
 * @param {import('playwright').Page} page
 * @param {object} [options]
 * @param {number|null} [options.httpStatus=null]
 * @param {object} [options.formConfig={}]
 * @returns {Promise<{ blocked: boolean, type?: string, reason?: string }>}
 */
async function detectBlockers(page, { httpStatus = null, formConfig = {} } = {}) {
  if (httpStatus === 401) {
    return { blocked: true, type: 'AUTH', reason: 'HTTP 401 Unauthorized — authentication required.' };
  }
  if (httpStatus === 403) {
    return { blocked: true, type: 'WAF_OR_AUTH', reason: 'HTTP 403 Forbidden — access blocked or authentication required.' };
  }
  if (httpStatus === 429) {
    return { blocked: true, type: 'RATE_LIMIT', reason: 'HTTP 429 Too Many Requests — rate limit reached.' };
  }

  const configuredKeys = Object.keys(formConfig.fields || {}).map((k) => k.toLowerCase());
  const expectsPassword = configuredKeys.some((k) => k.includes('password'));
  const expectsOtp = configuredKeys.some((k) => k.includes('otp'));

  const domSignal = await page
    .evaluate(({ expectsPassword: allowPwd, expectsOtp: allowOtp }) => {
      const isVisible = (el) => {
        if (!el) return false;
        const style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
          return false;
        }
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };

      // 1. CAPTCHA widgets / iframes
      const captchaChecks = [
        { selector: 'iframe[src*="recaptcha"], .g-recaptcha', label: 'Google reCAPTCHA' },
        { selector: 'iframe[src*="hcaptcha"], .h-captcha', label: 'hCaptcha' },
        { selector: 'iframe[src*="challenges.cloudflare.com"], .cf-turnstile', label: 'Cloudflare Turnstile' },
        { selector: '[data-captcha], .captcha-container, #captcha, input[name*="captcha" i]', label: 'CAPTCHA challenge' },
      ];

      for (const check of captchaChecks) {
        const els = document.querySelectorAll(check.selector);
        for (const el of els) {
          if (isVisible(el)) {
            return { blocked: true, type: 'CAPTCHA', reason: `${check.label} detected on page.` };
          }
        }
      }

      // 2. OTP / 2FA input
      if (!allowOtp) {
        const otpInputs = document.querySelectorAll(
          'input[autocomplete="one-time-code"], input[name*="otp" i], input[id*="otp" i]'
        );
        for (const el of otpInputs) {
          if (isVisible(el)) {
            return { blocked: true, type: 'OTP', reason: 'OTP / verification code input detected.' };
          }
        }
      }

      // 3. Unexpected login gate
      if (!allowPwd) {
        const pwdInputs = document.querySelectorAll('input[type="password"]');
        for (const el of pwdInputs) {
          if (isVisible(el)) {
            return { blocked: true, type: 'AUTH', reason: 'Authentication / password input detected.' };
          }
        }
      }

      // 4. Explicit challenge / rate-limit banners in main body text
      const bodyText = (document.body?.innerText || '').slice(0, 6000);
      const challengePatterns = [
        { regex: /\b(verify you are human|complete the captcha|human verification|security check)\b/i, type: 'CAPTCHA', reason: 'Human verification / CAPTCHA challenge text detected.' },
        { regex: /\b(enter (?:the )?otp|one-time password|two-factor authentication|2fa code)\b/i, type: 'OTP', reason: 'OTP / two-factor verification prompt detected.' },
        { regex: /\b(access denied|attention required.*cloudflare|too many requests|rate limit exceeded)\b/i, type: 'RATE_LIMIT', reason: 'WAF / rate limit block message detected.' },
      ];

      for (const item of challengePatterns) {
        if (item.regex.test(bodyText)) {
          return { blocked: true, type: item.type, reason: item.reason };
        }
      }

      return { blocked: false };
    }, { expectsPassword, expectsOtp })
    .catch(() => ({ blocked: false }));

  return domSignal;
}

/**
 * Check whether the target form or its key elements are visible on the page.
 * @param {import('playwright').Page} page
 * @param {object} formConfig
 * @param {number} actionTimeoutMs
 * @returns {Promise<{ visible: boolean, reason?: string }>}
 */
async function checkFormVisibility(page, formConfig, actionTimeoutMs) {
  if (formConfig.formSelector || formConfig.formLocator) {
    const formTarget = formConfig.formLocator || formConfig.formSelector;
    const formLoc = resolveLocator(page, formTarget).first();
    try {
      await formLoc.waitFor({ state: 'visible', timeout: actionTimeoutMs });
      return { visible: true };
    } catch {
      return { visible: false, reason: `Form container not visible (${JSON.stringify(formTarget)}).` };
    }
  }

  if (formConfig.type === 'popup') {
    const popupLoc = await resolveTargetFormLocator(page, formConfig);
    if (popupLoc) {
      return { visible: true };
    }
    return { visible: false, reason: 'Popup form modal did not become visible.' };
  }

  // If no explicit formSelector/fields, wait for either a <form> or a div-based multi-field form container
  const firstField = Object.values(formConfig.fields || {})[0];
  const candidates = [
    firstField ? (firstField.locator || firstField.selector || firstField) : null,
    formConfig.submitLocator || formConfig.submitSelector,
  ].filter(Boolean);

  for (const candidate of candidates) {
    try {
      const loc = resolveLocator(page, candidate).first();
      await loc.waitFor({ state: 'visible', timeout: Math.min(actionTimeoutMs, 5000) });
      return { visible: true };
    } catch {
      // Check next candidate
    }
  }

  const deadline = Date.now() + Math.min(actionTimeoutMs, 6000);
  while (Date.now() < deadline) {
    const resolvedForm = await resolveTargetFormLocator(page, formConfig);
    if (resolvedForm && (await resolvedForm.isVisible().catch(() => false))) {
      return { visible: true };
    }
    await page.waitForTimeout(250).catch(() => {});
  }

  return { visible: false, reason: 'Target form and its configured fields are not visible on page.' };
}

/**
 * Format monitor snapshots into structured consoleErrors & networkErrors arrays for reports.
 * @param {object} snapshot
 */
function summarizeMonitorErrors(snapshot) {
  const consoleErrors = [
    ...snapshot.consoleErrors.map((e) => e.text),
    ...snapshot.pageErrors.map((e) => `Uncaught PageError: ${e.message}`),
  ];

  const networkErrors = [
    ...snapshot.failedRequests.map((r) => ({
      type: 'REQUEST_FAILED',
      method: r.method,
      url: r.url,
      resourceType: r.resourceType,
      sameOrigin: r.sameOrigin,
      error: r.errorText,
    })),
    ...snapshot.httpErrors.map((r) => ({
      type: 'HTTP_ERROR',
      status: r.status,
      method: r.method,
      url: r.url,
      resourceType: r.resourceType,
      sameOrigin: r.sameOrigin,
      isNavigation: r.isNavigation,
      error: `HTTP ${r.status} ${r.statusText}`.trim(),
    })),
  ];

  return { consoleErrors, networkErrors };
}

/**
 * Wait for and evaluate post-submission response: success message, redirect, error banner,
 * server errors, blockers, and console/network health.
 * @param {import('playwright').Page} page
 * @param {object} formConfig
 * @param {object} ctx
 * @returns {Promise<{
 *   validationStatus: 'PASS'|'FAIL'|'WARNING'|'BLOCKED',
 *   submissionStatus: 'SUBMITTED'|'NOT_SUBMITTED'|'FAILED'|'BLOCKED',
 *   failureReason: string|null,
 *   warnings: string[],
 *   transient: boolean
 * }>}
 */
async function validateSubmission(page, formConfig, ctx) {
  const {
    preSubmitUrl,
    preSubmitBodyText = '',
    preSubmitPostCount = 0,
    monitors,
    fillResult,
    submitResult,
    pageLoadTimeMs,
    submissionTimeoutMs = 15000,
    slowLoadWarningMs = 8000,
    baseOrigin = '',
  } = ctx;

  const warnings = [];
  if (pageLoadTimeMs > slowLoadWarningMs) {
    warnings.push(`Slow page load (${pageLoadTimeMs}ms > ${slowLoadWarningMs}ms threshold).`);
  }

  // If submit button failed before clicking
  if (!submitResult.submitted) {
    return {
      validationStatus: STATUS.FAIL,
      submissionStatus: SUBMISSION_STATUS.NOT_SUBMITTED,
      failureReason: submitResult.reason || 'Submit button could not be triggered.',
      warnings,
      transient: false,
    };
  }

  const deadline = Date.now() + submissionTimeoutMs;
  const successTargets = formConfig.successLocator
    ? [formConfig.successLocator]
    : formConfig.successSelector
    ? Array.isArray(formConfig.successSelector)
      ? formConfig.successSelector
      : [formConfig.successSelector]
    : [];

  const errorTargets = formConfig.errorLocator
    ? [formConfig.errorLocator]
    : formConfig.errorSelector
    ? Array.isArray(formConfig.errorSelector)
      ? formConfig.errorSelector
      : [formConfig.errorSelector]
    : [];

  const successTexts = Array.isArray(formConfig.successTexts)
    ? formConfig.successTexts
    : formConfig.successText
    ? [formConfig.successText]
    : [];

  const expectedRedirect = formConfig.expectedUrlPattern || formConfig.expectedRedirect || null;
  const expectAnyRedirect = Boolean(formConfig.expectRedirect);
  const isAutoDetect = Boolean(formConfig.autoDetect) || (
    successTargets.length === 0 &&
    successTexts.length === 0 &&
    !expectedRedirect &&
    !expectAnyRedirect
  );

  let outcome = null;

  // Give network/DOM a brief initial tick for synchronous or fast AJAX handlers
  await page.waitForTimeout(300).catch(() => {});

  while (Date.now() < deadline) {
    // 1. Check post-submit HTTP 401/403/429 or server 5xx from monitors
    const snap = monitors.getSnapshot();
    const postSubmitHttpErrors = snap.httpErrors;
    const blockingHttp = postSubmitHttpErrors.find((e) => [401, 403, 429].includes(e.status) && (e.sameOrigin || e.isNavigation));
    if (blockingHttp) {
      outcome = {
        validationStatus: STATUS.BLOCKED,
        submissionStatus: SUBMISSION_STATUS.BLOCKED,
        failureReason: `Submission blocked by HTTP ${blockingHttp.status} (${blockingHttp.url}).`,
        transient: false,
      };
      break;
    }

    // 2. Check DOM blockers (CAPTCHA / OTP triggered on submit)
    const blocker = await detectBlockers(page, { formConfig });
    if (blocker.blocked) {
      outcome = {
        validationStatus: STATUS.BLOCKED,
        submissionStatus: SUBMISSION_STATUS.BLOCKED,
        failureReason: blocker.reason,
        transient: false,
      };
      break;
    }

    // 3. Check explicit error selector
    if (errorTargets.length > 0) {
      const { locator: errLoc } = await resolveFirstMatchingLocator(page, errorTargets, { visibleOnly: true });
      if (errLoc) {
        const errText = (await errLoc.innerText().catch(() => '')).trim();
        outcome = {
          validationStatus: STATUS.FAIL,
          submissionStatus: SUBMISSION_STATUS.FAILED,
          failureReason: `Form error message displayed: "${errText || 'Error element visible'}"`,
          transient: false,
        };
        break;
      }
    }

    // 4. Check explicit success selector
    if (successTargets.length > 0) {
      const { locator: okLoc } = await resolveFirstMatchingLocator(page, successTargets, { visibleOnly: true });
      if (okLoc) {
        outcome = {
          validationStatus: STATUS.PASS,
          submissionStatus: SUBMISSION_STATUS.SUBMITTED,
          failureReason: null,
          transient: false,
        };
        break;
      }
    }

    // 5. Check success text
    if (successTexts.length > 0) {
      const bodyText = await page.evaluate(() => document.body?.innerText || '').catch(() => '');
      const matchedText = successTexts.find((txt) => bodyText.toLowerCase().includes(String(txt).toLowerCase()));
      if (matchedText) {
        outcome = {
          validationStatus: STATUS.PASS,
          submissionStatus: SUBMISSION_STATUS.SUBMITTED,
          failureReason: null,
          transient: false,
        };
        break;
      }
    }

    // 6. Check redirect / URL change
    const currentUrl = page.url();
    if (expectedRedirect) {
      const regex = new RegExp(expectedRedirect, 'i');
      if (regex.test(currentUrl)) {
        outcome = {
          validationStatus: STATUS.PASS,
          submissionStatus: SUBMISSION_STATUS.SUBMITTED,
          failureReason: null,
          transient: false,
        };
        break;
      }
    } else if (expectAnyRedirect && currentUrl !== preSubmitUrl) {
      outcome = {
        validationStatus: STATUS.PASS,
        submissionStatus: SUBMISSION_STATUS.SUBMITTED,
        failureReason: null,
        transient: false,
      };
      break;
    }

    // 7. Check for same-origin 5xx server error during submission
    const serverError = postSubmitHttpErrors.find(
      (e) => e.status >= 500 && (e.sameOrigin || e.isNavigation || e.resourceType === 'xhr' || e.resourceType === 'fetch')
    );
    if (serverError) {
      outcome = {
        validationStatus: STATUS.FAIL,
        submissionStatus: SUBMISSION_STATUS.FAILED,
        failureReason: `Server error HTTP ${serverError.status} on ${serverError.url}`,
        transient: isTransientFailure(null, serverError.status),
      };
      break;
    }

    // 8. In auto-detect mode, check common confirmation toasts, new thank-you text, or 2xx POST API responses
    const autoPostCount = (snap.apiPostSuccesses || []).length;
    if (isAutoDetect) {
      const commonSuccessSelectors = [
        '.Toastify__toast--success',
        '.swal2-success',
        '.alert-success',
        '.success-message',
        '.wpcf7-mail-sent-ok',
        '[role="status"]',
      ];
      const { locator: autoOkLoc } = await resolveFirstMatchingLocator(page, commonSuccessSelectors, { visibleOnly: true });
      if (autoOkLoc) {
        const okText = (await autoOkLoc.innerText().catch(() => '')).trim();
        if (okText && !/error|failed|invalid|required/i.test(okText)) {
          outcome = {
            validationStatus: STATUS.PASS,
            submissionStatus: SUBMISSION_STATUS.SUBMITTED,
            failureReason: null,
            transient: false,
          };
          break;
        }
      }

      if (currentUrl !== preSubmitUrl && /thank|success|confirm/i.test(currentUrl)) {
        outcome = {
          validationStatus: STATUS.PASS,
          submissionStatus: SUBMISSION_STATUS.SUBMITTED,
          failureReason: null,
          transient: false,
        };
        break;
      }

      const currentBody = await page.evaluate(() => document.body?.innerText || '').catch(() => '');
      const hasNewSuccessText =
        currentBody !== preSubmitBodyText &&
        /\b(thank you|thanks for|successfully|submitted|we will contact|we'll contact|get back to you|visit.*scheduled|booking confirmed|message.*sent)\b/i.test(
          currentBody
        ) &&
        (!preSubmitBodyText ||
          !/\b(thank you|successfully|submitted|visit.*scheduled|booking confirmed|message.*sent)\b/i.test(
            preSubmitBodyText
          ));

      if (hasNewSuccessText || autoPostCount > preSubmitPostCount) {
        outcome = {
          validationStatus: STATUS.PASS,
          submissionStatus: SUBMISSION_STATUS.SUBMITTED,
          failureReason: null,
          transient: false,
        };
        break;
      }

      // Also catch visible client-side error messages appearing after submit
      const newErrorText = await page
        .evaluate((prevText) => {
          const errEls = Array.from(
            document.querySelectorAll('.text-red-500, .text-red-600, .text-danger, .error, .error-message, [role="alert"]')
          );
          for (const el of errEls) {
            const style = window.getComputedStyle(el);
            const rect = el.getBoundingClientRect();
            if (style.display === 'none' || style.visibility === 'hidden' || rect.width === 0 || rect.height === 0) {
              continue;
            }
            const txt = (el.innerText || '').trim();
            if (txt && !prevText.includes(txt) && /required|invalid|only letters|failed|error|valid/i.test(txt)) {
              return txt;
            }
          }
          return '';
        }, preSubmitBodyText)
        .catch(() => '');

      if (newErrorText) {
        outcome = {
          validationStatus: STATUS.FAIL,
          submissionStatus: SUBMISSION_STATUS.FAILED,
          failureReason: `Validation/submission error displayed: "${newErrorText}"`,
          transient: false,
        };
        break;
      }
    }

    // 9. Check HTML5 invalid fields inside target form ONLY when submission did NOT trigger a 2xx POST
    if (autoPostCount <= preSubmitPostCount) {
      const invalidPostSubmit = await page
        .evaluate(({ formSelector, formIndex, isPopup }) => {
          let scope = document;
          if (formSelector) {
            scope = document.querySelector(formSelector) || document;
          } else if (typeof formIndex === 'number') {
            scope = document.querySelectorAll('form')[formIndex] || document;
          } else if (isPopup) {
            scope = document.querySelector('div.fixed.inset-0, [role="dialog"], [class*="modal"]') || document;
          } else {
            const forms = Array.from(document.querySelectorAll('form'));
            const visibleForm = forms.find((f) => {
              if (f.closest('footer, div.fixed.inset-0, [role="dialog"]')) return false;
              const rect = f.getBoundingClientRect();
              return rect.width > 0 && rect.height > 0;
            });
            scope = visibleForm || document;
          }
          const invalids = Array.from(scope.querySelectorAll('input:invalid, textarea:invalid, select:invalid'));
          return invalids
            .filter((el) => {
              if (el.closest('footer')) return false;
              if (!isPopup && el.closest('div.fixed.inset-0, [role="dialog"]')) return false;
              const rect = el.getBoundingClientRect();
              return rect.width > 0 && rect.height > 0;
            })
            .map((el) => ({
              name: el.getAttribute('name') || el.getAttribute('id') || el.tagName.toLowerCase(),
              message: el.validationMessage || 'Invalid value',
            }));
        }, {
          formSelector: formConfig.formSelector || null,
          formIndex: typeof formConfig.formIndex === 'number' ? formConfig.formIndex : null,
          isPopup: formConfig.type === 'popup',
        })
        .catch(() => []);

      if (invalidPostSubmit.length > 0) {
        const details = invalidPostSubmit.map((f) => `${f.name}: ${f.message}`).join('; ');
        outcome = {
          validationStatus: STATUS.FAIL,
          submissionStatus: SUBMISSION_STATUS.NOT_SUBMITTED,
          failureReason: `Input validation failed after submit: ${details}`,
          transient: false,
        };
        break;
      }
    }

    // Wait briefly before next poll
    await page.waitForTimeout(250).catch(() => {});
  }

  // Allow any chained post-submit API calls (e.g., CRM webhook after EmailJS) to settle before closing the tab
  if (outcome && outcome.validationStatus !== STATUS.BLOCKED) {
    await page.waitForLoadState('networkidle', { timeout: 2500 }).catch(() => {});
    await page.waitForTimeout(400).catch(() => {});
  }

  // Evaluate timeout / fallback when no explicit success condition resolved inside loop
  const finalSnap = monitors.getSnapshot();
  const { consoleErrors, networkErrors } = summarizeMonitorErrors(finalSnap);

  if (!outcome) {
    // Check if an explicit success criterion was configured and missed
    if (successTargets.length > 0 || successTexts.length > 0 || expectedRedirect || expectAnyRedirect) {
      const criticalApiErr = finalSnap.httpErrors.find(
        (e) => e.status >= 400 && (e.sameOrigin || ['xhr', 'fetch', 'document'].includes(e.resourceType))
      );
      const reqFail = finalSnap.failedRequests.find(
        (r) => r.sameOrigin || ['xhr', 'fetch', 'document'].includes(r.resourceType)
      );

      let reason = `Expected submission confirmation not detected within ${submissionTimeoutMs}ms.`;
      if (criticalApiErr) {
        reason += ` Network returned HTTP ${criticalApiErr.status} (${criticalApiErr.url}).`;
      } else if (reqFail) {
        reason += ` Request failed: ${reqFail.errorText} (${reqFail.url}).`;
      }

      return {
        validationStatus: STATUS.FAIL,
        submissionStatus: SUBMISSION_STATUS.FAILED,
        failureReason: reason,
        warnings,
        transient: Boolean(criticalApiErr && isTransientFailure(null, criticalApiErr.status)) || Boolean(reqFail),
      };
    }

    // No explicit success condition configured: inspect server/network state
    const criticalError = finalSnap.httpErrors.find(
      (e) => e.status >= 400 && (e.sameOrigin || ['xhr', 'fetch', 'document'].includes(e.resourceType))
    );
    if (criticalError) {
      return {
        validationStatus: STATUS.FAIL,
        submissionStatus: SUBMISSION_STATUS.FAILED,
        failureReason: `Submission triggered HTTP ${criticalError.status} on ${criticalError.url}`,
        warnings,
        transient: isTransientFailure(null, criticalError.status),
      };
    }

    warnings.push('No successSelector, successText, or expectedRedirect configured; submission assumed based on absence of errors.');
    return {
      validationStatus: STATUS.WARNING,
      submissionStatus: SUBMISSION_STATUS.SUBMITTED,
      failureReason: null,
      warnings,
      transient: false,
    };
  }

  // If blocked or already failed, return directly
  if (outcome.validationStatus === STATUS.BLOCKED || outcome.validationStatus === STATUS.FAIL) {
    return {
      ...outcome,
      warnings,
    };
  }

  // Submission succeeded! Now check for non-fatal console/network warnings or critical post-submit failures.
  const criticalServerFailure = finalSnap.httpErrors.find(
    (e) => e.status >= 500 && (e.sameOrigin || ['xhr', 'fetch', 'document'].includes(e.resourceType))
  );
  if (criticalServerFailure) {
    return {
      validationStatus: STATUS.FAIL,
      submissionStatus: SUBMISSION_STATUS.FAILED,
      failureReason: `Unexpected server error HTTP ${criticalServerFailure.status} (${criticalServerFailure.url}).`,
      warnings,
      transient: isTransientFailure(null, criticalServerFailure.status),
    };
  }

  if (fillResult.missingFields.length > 0) {
    warnings.push(`Optional/unmatched fields skipped: ${fillResult.missingFields.join(', ')}`);
  }

  if (consoleErrors.length > 0) {
    warnings.push(`${consoleErrors.length} browser console/page error(s) detected.`);
  }

  const nonIgnoredNetErrors = networkErrors.filter((e) => {
    if (!baseOrigin) return true;
    return true;
  });
  if (nonIgnoredNetErrors.length > 0) {
    warnings.push(`${nonIgnoredNetErrors.length} failed network request(s) detected.`);
  }

  if (warnings.length > 0) {
    return {
      validationStatus: STATUS.WARNING,
      submissionStatus: outcome.submissionStatus,
      failureReason: null,
      warnings,
      transient: false,
    };
  }

  return {
    validationStatus: STATUS.PASS,
    submissionStatus: outcome.submissionStatus,
    failureReason: null,
    warnings: [],
    transient: false,
  };
}

module.exports = {
  STATUS,
  SUBMISSION_STATUS,
  isTransientFailure,
  detectBlockers,
  checkFormVisibility,
  summarizeMonitorErrors,
  validateSubmission,
};
