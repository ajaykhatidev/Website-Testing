const crypto = require('crypto');
const { resolveLocator } = require('./browser');

/**
 * Build a short unique token per test execution so submissions are identifiable
 * and never collide or use real customer information.
 * @returns {{ token: string, timestamp: string, digits: string }}
 */
function createUniqueToken() {
  const now = new Date();
  const pad = (n, len = 2) => String(n).padStart(len, '0');
  const timestamp = [
    now.getUTCFullYear(),
    pad(now.getUTCMonth() + 1),
    pad(now.getUTCDate()),
    pad(now.getUTCHours()),
    pad(now.getUTCMinutes()),
    pad(now.getUTCSeconds()),
  ].join('');
  const randHex = crypto.randomBytes(2).toString('hex');
  const digits = String(Math.floor(1000 + Math.random() * 9000));
  const alphabet = 'abcdefghijklmnopqrstuvwxyz';
  const letters = Array.from({ length: 4 }, () => alphabet[crypto.randomInt(0, alphabet.length)]).join('');
  return {
    token: `${timestamp}-${randHex}`,
    timestamp,
    digits,
    letters,
  };
}

/**
 * Sanitize identifier fragments for use inside email local parts.
 * @param {string} value
 * @returns {string}
 */
function sanitizeSlug(value) {
  return String(value || 'test')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24) || 'test';
}

/**
 * Interpolate template placeholders like {{uniqueId}}, {{email}}, {{phone}}, {{name}}.
 * @param {string} template
 * @param {Record<string, string>} vars
 * @returns {string}
 */
function interpolateTemplate(template, vars) {
  if (typeof template !== 'string') return template;
  return template.replace(/\{\{(\w+)\}\}/g, (_, key) =>
    Object.prototype.hasOwnProperty.call(vars, key) ? vars[key] : ''
  );
}

/**
 * Generate unique synthetic test data for a single website + form execution.
 * Combines .env defaults, website-level overrides, and form-level overrides.
 * @param {object} website
 * @param {object} form
 * @param {object} [envDefaults]
 * @returns {Record<string, any>}
 */
function generateTestData(website, form, envDefaults = {}) {
  const { token, timestamp, digits, letters } = createUniqueToken();

  const namePrefix = envDefaults.namePrefix || process.env.TEST_NAME_PREFIX || 'QA Automated Test';
  const emailPrefix = sanitizeSlug(envDefaults.emailPrefix || process.env.TEST_EMAIL_PREFIX || 'qatest');
  const emailDomain = envDefaults.emailDomain || process.env.TEST_EMAIL_DOMAIN || 'example.com';
  const phonePrefix = envDefaults.phonePrefix || process.env.TEST_PHONE_PREFIX || '987650';
  const companyDefault = envDefaults.company || process.env.TEST_COMPANY || 'QA Verification Corp';
  const messagePrefix =
    envDefaults.messagePrefix ||
    process.env.TEST_MESSAGE_PREFIX ||
    'Automated form verification submission. Please ignore.';

  const siteSlug = sanitizeSlug(website.id || website.name);
  const formSlug = sanitizeSlug(form.id || form.name);

  const overrides = {
    ...(website.testData || {}),
    ...(form.testData || {}),
  };

  const uniqueEmail = overrides.email
    ? interpolateTemplate(overrides.email, { uniqueId: token, timestamp, digits, letters })
    : `${emailPrefix}.${siteSlug}.${letters}${digits}@${emailDomain}`.replace(/\.+/g, '.');

  const uniquePhone = overrides.phone
    ? interpolateTemplate(overrides.phone, { uniqueId: token, timestamp, digits, letters })
    : `${phonePrefix}${digits}`;
  const phone10 = overrides.phone10 || `987650${digits}`;

  const fullName = overrides.name
    ? interpolateTemplate(overrides.name, { uniqueId: token, timestamp, digits, letters })
    : `${namePrefix} ${letters}`;

  const nameParts = fullName.split(/\s+/);
  const firstName = overrides.firstName || nameParts[0] || 'QA';
  const lastName = overrides.lastName || nameParts.slice(1).join(' ') || `Test${letters}`;

  const baseVars = {
    uniqueId: token,
    timestamp,
    digits,
    letters,
    name: fullName,
    firstName,
    lastName,
    email: uniqueEmail,
    phone: uniquePhone,
    company: overrides.company || companyDefault,
    subject: overrides.subject || `QA Check [${siteSlug}/${formSlug}] ${token}`,
    message: overrides.message
      ? interpolateTemplate(overrides.message, { uniqueId: token, timestamp, digits, letters, email: uniqueEmail })
      : `${messagePrefix} [Run: ${token}] [Site: ${website.name}] [Form: ${form.name}]`,
  };

  const result = {
    ...baseVars,
    phone10,
    fullName,
    telephone: uniquePhone,
    mobile: uniquePhone,
    comments: baseVars.message,
    enquiry: baseVars.message,
    notes: baseVars.message,
    city: overrides.city || 'Austin',
    country: overrides.country || 'United States',
    website: overrides.website || 'https://example.test',
    date: overrides.date || new Date(Date.now() + 86400000 * 3).toISOString().slice(0, 10),
    time: overrides.time || '10:00',
  };

  for (const [key, val] of Object.entries(overrides)) {
    if (typeof val === 'string') {
      result[key] = interpolateTemplate(val, { ...result, ...baseVars });
    } else {
      result[key] = val;
    }
  }

  return result;
}

/**
 * Normalize a field config entry into a uniform descriptor.
 * Supports simple string selectors ("input[name='email']") or detailed objects.
 * @param {string} fieldKey
 * @param {string|object} fieldConfig
 * @returns {object}
 */
function normalizeFieldConfig(fieldKey, fieldConfig) {
  if (typeof fieldConfig === 'string') {
    return {
      key: fieldKey,
      target: fieldConfig,
      type: 'auto',
      value: undefined,
      required: undefined,
      optional: false,
    };
  }

  if (fieldConfig && typeof fieldConfig === 'object') {
    return {
      key: fieldKey,
      target: fieldConfig.locator || fieldConfig.selector || fieldConfig,
      type: fieldConfig.type || 'auto',
      value: fieldConfig.value,
      selectBy: fieldConfig.selectBy || 'auto',
      optionSelector: fieldConfig.optionSelector,
      checked: fieldConfig.checked,
      required: fieldConfig.required,
      optional: Boolean(fieldConfig.optional),
    };
  }

  throw new Error(`Invalid field configuration for "${fieldKey}".`);
}

/**
 * Infer a synthetic value for a field when no explicit value is configured.
 * @param {string} fieldKey
 * @param {string} detectedType
 * @param {Record<string, any>} testData
 * @returns {any}
 */
function resolveFieldValue(fieldKey, detectedType, testData) {
  if (Object.prototype.hasOwnProperty.call(testData, fieldKey) && testData[fieldKey] !== undefined) {
    return testData[fieldKey];
  }

  const lower = fieldKey.toLowerCase();
  if (detectedType === 'email' || lower.includes('email')) return testData.email;
  if (detectedType === 'tel' || lower.includes('phone') || lower.includes('mobile') || lower.includes('tel')) {
    return testData.phone;
  }
  if (lower.includes('first')) return testData.firstName;
  if (lower.includes('last')) return testData.lastName;
  if (lower.includes('company') || lower.includes('org')) return testData.company;
  if (lower.includes('subject') || lower.includes('title')) return testData.subject;
  if (lower.includes('city')) return testData.city;
  if (lower.includes('country')) return testData.country;
  if (detectedType === 'date' || lower.includes('date')) return testData.date;
  if (detectedType === 'time' || lower.includes('time')) return testData.time;
  if (detectedType === 'url' || lower.includes('url') || lower.includes('site')) return testData.website;
  if (detectedType === 'number' || lower.includes('qty') || lower.includes('count') || lower.includes('guests')) {
    return '2';
  }
  if (detectedType === 'textarea' || lower.includes('message') || lower.includes('comment') || lower.includes('note') || lower.includes('enquir')) {
    return testData.message;
  }
  if (lower.includes('name')) return testData.name;

  return `${testData.name}`;
}

/**
 * Inspect a DOM element to determine its tag name, input type, and HTML5 validation attributes.
 * @param {import('playwright').Locator} locator
 * @returns {Promise<{ tagName: string, inputType: string, required: boolean, disabled: boolean }>}
 */
async function inspectElement(locator) {
  return locator.evaluate((el) => {
    const tagName = (el.tagName || '').toLowerCase();
    const inputType = tagName === 'input' ? (el.getAttribute('type') || 'text').toLowerCase() : tagName;
    const required = el.hasAttribute('required') || el.getAttribute('aria-required') === 'true';
    const disabled = Boolean(el.disabled) || el.getAttribute('aria-disabled') === 'true';
    return { tagName, inputType, required, disabled };
  });
}

/**
 * Select an option in a native <select> element by explicit value/label/index,
 * or automatically select the first non-placeholder option.
 * @param {import('playwright').Locator} locator
 * @param {object} descriptor
 */
async function fillNativeSelect(locator, descriptor) {
  const { value, selectBy } = descriptor;

  if (value !== undefined && value !== null && value !== '') {
    if (selectBy === 'value') {
      await locator.selectOption({ value: String(value) });
      return String(value);
    }
    if (selectBy === 'label') {
      await locator.selectOption({ label: String(value) });
      return String(value);
    }
    if (selectBy === 'index') {
      await locator.selectOption({ index: Number(value) });
      return String(value);
    }
    // Auto mode: try value first, fallback to label
    try {
      await locator.selectOption({ value: String(value) });
      return String(value);
    } catch {
      await locator.selectOption({ label: String(value) });
      return String(value);
    }
  }

  // Pick first meaningful option (skip disabled or empty placeholder option)
  const options = await locator.evaluate((selectEl) => {
    return Array.from(selectEl.options).map((opt, index) => ({
      index,
      value: opt.value,
      text: (opt.textContent || '').trim(),
      disabled: opt.disabled,
    }));
  });

  const candidate =
    options.find((opt) => !opt.disabled && opt.value !== '' && !/^(select|choose|--)/i.test(opt.text)) ||
    options.find((opt) => !opt.disabled && opt.value !== '') ||
    options.find((opt) => !opt.disabled && opt.index > 0) ||
    options[0];

  if (!candidate) {
    throw new Error('Dropdown has no selectable options.');
  }

  await locator.selectOption({ index: candidate.index });
  return candidate.value || candidate.text;
}

/**
 * Click the form's trigger button/link if the form lives inside a modal, tab, or drawer,
 * or wait for a timed popup form to appear when formConfig.type === 'popup'.
 * @param {import('playwright').Page} page
 * @param {object} formConfig
 * @param {number} [actionTimeoutMs=10000]
 */
async function openFormTrigger(page, formConfig, actionTimeoutMs = 10000) {
  if (formConfig.triggerSelector || formConfig.triggerLocator) {
    const triggerTarget = formConfig.triggerLocator || formConfig.triggerSelector;
    const trigger = resolveLocator(page, triggerTarget).first();
    await trigger.waitFor({ state: 'visible', timeout: actionTimeoutMs });
    await trigger.scrollIntoViewIfNeeded().catch(() => {});
    await trigger.click();
    return;
  }

  if (formConfig.type === 'popup') {
    const waitMs = formConfig.popupWaitMs || Math.max(actionTimeoutMs, 10000);
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      const found = await resolveTargetFormLocator(page, formConfig);
      if (found) return;
      await page.waitForTimeout(250).catch(() => {});
    }
    throw new Error(`Timed popup form did not appear within ${waitMs}ms.`);
  }
}

/**
 * Fill all configured fields of a form, tracking filled values, missing fields, and HTML5 validation issues.
 * @param {import('playwright').Page} page
 * @param {object} formConfig
 * @param {Record<string, any>} testData
 * @param {object} [options]
 * @param {number} [options.actionTimeoutMs=10000]
 * @param {boolean} [options.skipTrigger=false]
 * @returns {Promise<{
 *   filledFields: Array<{ key: string, type: string, value: any }>,
 *   missingFields: string[],
 *   requiredFields: string[],
 *   validationIssues: Array<{ key: string, message: string }>
 * }>}
 */
async function fillForm(page, formConfig, testData, { actionTimeoutMs = 10000, skipTrigger = false } = {}) {
  const filledFields = [];
  const missingFields = [];
  const requiredFields = [];
  const validationIssues = [];

  if (!skipTrigger) {
    await openFormTrigger(page, formConfig, actionTimeoutMs);
  }

  const fields = formConfig.fields || {};
  for (const [fieldKey, rawConfig] of Object.entries(fields)) {
    const descriptor = normalizeFieldConfig(fieldKey, rawConfig);
    const locator = resolveLocator(page, descriptor.target).first();

    let count = 0;
    try {
      count = await locator.count();
      if (count > 0) {
        await locator.waitFor({ state: 'visible', timeout: actionTimeoutMs });
      }
    } catch {
      count = 0;
    }

    if (count === 0) {
      if (!descriptor.optional) {
        missingFields.push(fieldKey);
      }
      continue;
    }

    const meta = await inspectElement(locator);
    const effectiveType = descriptor.type === 'auto' ? meta.inputType : descriptor.type;
    const isRequired = descriptor.required !== undefined ? Boolean(descriptor.required) : meta.required;
    if (isRequired) {
      requiredFields.push(fieldKey);
    }

    if (meta.disabled) {
      validationIssues.push({ key: fieldKey, message: 'Field is disabled.' });
      continue;
    }

    await locator.scrollIntoViewIfNeeded().catch(() => {});

    let appliedValue;
    if (effectiveType === 'custom-select') {
      await locator.click();
      if (descriptor.optionSelector) {
        const optionLoc = resolveLocator(page, descriptor.optionSelector).first();
        await optionLoc.waitFor({ state: 'visible', timeout: actionTimeoutMs });
        await optionLoc.click();
        appliedValue = descriptor.value || descriptor.optionSelector;
      } else if (descriptor.value) {
        const optionByText = page.getByText(String(descriptor.value), { exact: false }).first();
        await optionByText.waitFor({ state: 'visible', timeout: actionTimeoutMs });
        await optionByText.click();
        appliedValue = String(descriptor.value);
      } else {
        throw new Error(`Custom dropdown "${fieldKey}" requires optionSelector or value.`);
      }
    } else if (effectiveType === 'select') {
      appliedValue = await fillNativeSelect(locator, descriptor);
    } else if (effectiveType === 'radio') {
      if (descriptor.value !== undefined) {
        const allMatches = resolveLocator(page, descriptor.target);
        const byValue = allMatches.filter({ has: page.locator(`[value="${String(descriptor.value)}"]`) });
        if ((await byValue.count()) > 0) {
          await byValue.first().check();
        } else {
          await locator.check();
        }
        appliedValue = descriptor.value;
      } else {
        await locator.check();
        appliedValue = await locator.inputValue().catch(() => 'checked');
      }
    } else if (effectiveType === 'checkbox') {
      const shouldCheck = descriptor.checked !== undefined ? Boolean(descriptor.checked) : true;
      if (shouldCheck) {
        await locator.check();
      } else {
        await locator.uncheck();
      }
      appliedValue = shouldCheck;
    } else {
      const rawValue =
        descriptor.value !== undefined
          ? interpolateTemplate(String(descriptor.value), testData)
          : String(resolveFieldValue(fieldKey, effectiveType, testData));
      await locator.fill(rawValue);
      appliedValue = rawValue;
    }

    // Check native HTML5 constraint validation after filling
    const validity = await locator.evaluate((el) => {
      if (typeof el.checkValidity !== 'function') return { valid: true, message: '' };
      return { valid: el.checkValidity(), message: el.validationMessage || '' };
    });

    if (!validity.valid) {
      validationIssues.push({
        key: fieldKey,
        message: validity.message || 'HTML5 constraint validation failed.',
      });
    }

    filledFields.push({ key: fieldKey, type: effectiveType, value: appliedValue });
  }

  return {
    filledFields,
    missingFields,
    requiredFields,
    validationIssues,
  };
}

/**
 * Locate the target <form> element on the page for auto-detection.
 * @param {import('playwright').Page} page
 * @param {object} formConfig
 * @returns {Promise<import('playwright').Locator | null>}
 */
async function resolveTargetFormLocator(page, formConfig) {
  if (formConfig.formSelector || formConfig.formLocator) {
    return resolveLocator(page, formConfig.formLocator || formConfig.formSelector).first();
  }

  if (formConfig.type === 'popup') {
    const modalSelectors = ['div.fixed.inset-0', '[role="dialog"]', '[class*="modal"]'];
    for (const sel of modalSelectors) {
      const loc = page.locator(sel);
      const count = await loc.count();
      for (let i = 0; i < count; i += 1) {
        const candidate = loc.nth(i);
        if (!(await candidate.isVisible().catch(() => false))) continue;
        const fieldCount = await candidate
          .locator('input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]), textarea, select')
          .count();
        if (fieldCount >= 2) {
          return candidate;
        }
      }
    }
    return null;
  }

  const formCount = await page.locator('form').count();
  if (formCount > 0) {
    if (typeof formConfig.formIndex === 'number') {
      return page.locator('form').nth(formConfig.formIndex);
    }

    // Pick first visible <form> with >= 2 fillable controls; fallback to first visible <form>
    let firstVisibleIdx = -1;
    for (let i = 0; i < formCount; i += 1) {
      const f = page.locator('form').nth(i);
      if (!(await f.isVisible().catch(() => false))) continue;
      if (firstVisibleIdx === -1) firstVisibleIdx = i;

      const fieldCount = await f
        .locator('input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]), textarea, select')
        .count();
      if (fieldCount >= 2) {
        return f;
      }
    }

    if (firstVisibleIdx !== -1) {
      return page.locator('form').nth(firstVisibleIdx);
    }
  }

  // Fallback for React/SPA websites that render forms inside <div> containers without <form> tags
  const tagged = await page
    .evaluate(() => {
      document.querySelectorAll('[data-qa-target-form]').forEach((el) => el.removeAttribute('data-qa-target-form'));

      const isVisible = (el) => {
        if (!el) return false;
        const style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden') return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };

      const fieldSelector =
        'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]):not([type="search"]), textarea, select';

      const buttons = Array.from(document.querySelectorAll('button, input[type="submit"], input[type="button"]')).filter(
        (b) => {
          if (!isVisible(b)) return false;
          if (b.closest('div.fixed.inset-0, [role="dialog"], footer')) return false;
          const txt = (b.innerText || b.value || '').trim();
          return /submit|send|book|schedule|request|enquir|get in touch|apply|confirm/i.test(txt);
        }
      );

      for (const btn of buttons) {
        let cur = btn.parentElement;
        while (cur && cur !== document.body && cur !== document.documentElement) {
          if (!cur.closest('footer')) {
            const visibleFields = Array.from(cur.querySelectorAll(fieldSelector)).filter(
              (el) => isVisible(el) && !el.closest('footer, div.fixed.inset-0, [role="dialog"]')
            );
            if (visibleFields.length >= 2) {
              cur.setAttribute('data-qa-target-form', 'true');
              return true;
            }
          }
          cur = cur.parentElement;
        }
      }

      // Secondary fallback: smallest container holding >= 2 visible non-footer inputs
      const inputs = Array.from(document.querySelectorAll(fieldSelector)).filter(
        (el) => isVisible(el) && !el.closest('footer, header, nav, div.fixed.inset-0, [role="dialog"]')
      );
      if (inputs.length >= 2) {
        let cur = inputs[0].parentElement;
        while (cur && cur !== document.body && cur !== document.documentElement) {
          const count = Array.from(cur.querySelectorAll(fieldSelector)).filter(
            (el) => isVisible(el) && !el.closest('footer, header, nav, div.fixed.inset-0, [role="dialog"]')
          ).length;
          if (count >= 2) {
            cur.setAttribute('data-qa-target-form', 'true');
            return true;
          }
          cur = cur.parentElement;
        }
      }

      return false;
    })
    .catch(() => false);

  return tagged ? page.locator('[data-qa-target-form="true"]').first() : null;
}

/**
 * Automatically discover and fill visible inputs, textareas, dropdowns, radios, and checkboxes
 * inside a form without requiring pre-configured CSS selectors.
 * @param {import('playwright').Page} page
 * @param {object} formConfig
 * @param {Record<string, any>} testData
 * @param {object} [options]
 */
async function autoFillForm(page, formConfig, testData, { actionTimeoutMs = 10000 } = {}) {
  const filledFields = [];
  const missingFields = [];
  const requiredFields = [];
  const validationIssues = [];

  const formLoc = await resolveTargetFormLocator(page, formConfig);
  if (!formLoc) {
    return {
      filledFields,
      missingFields: ['form'],
      requiredFields,
      validationIssues,
    };
  }

  await formLoc.waitFor({ state: 'visible', timeout: actionTimeoutMs });
  const controls = formLoc.locator(
    'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]), textarea, select'
  );

  const metaList = await controls.evaluateAll((els) => {
    const isVisible = (el) => {
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    const formEl = els[0] ? els[0].closest('form') : null;
    const hasCountryPicker = Boolean(
      formEl && /\+\d{1,3}/.test((formEl.innerText || '').slice(0, 500))
    );

    return els.map((el, index) => {
      const tag = el.tagName.toLowerCase();
      const type = tag === 'input' ? (el.getAttribute('type') || 'text').toLowerCase() : tag;
      const id = el.getAttribute('id') || '';
      const name = el.getAttribute('name') || '';
      const placeholder = el.getAttribute('placeholder') || '';
      const ariaLabel = el.getAttribute('aria-label') || '';
      const autocomplete = el.getAttribute('autocomplete') || '';
      let labelText = '';
      if (id) {
        const lbl = document.querySelector(`label[for="${CSS.escape(id)}"]`);
        if (lbl) labelText = lbl.innerText || '';
      }
      if (!labelText) {
        const parentLbl = el.closest('label');
        if (parentLbl) labelText = parentLbl.innerText || '';
      }
      return {
        index,
        tag,
        type,
        name,
        id,
        placeholder,
        ariaLabel,
        autocomplete,
        labelText: labelText.trim(),
        maxLength: el.maxLength > 0 ? el.maxLength : null,
        required: el.hasAttribute('required') || el.getAttribute('aria-required') === 'true',
        disabled: Boolean(el.disabled) || el.getAttribute('aria-disabled') === 'true',
        visible: isVisible(el),
        hasCountryPicker,
      };
    });
  });

  const handledRadioGroups = new Set();

  for (const item of metaList) {
    if (!item.visible || item.disabled) continue;

    const hint = `${item.name} ${item.id} ${item.placeholder} ${item.ariaLabel} ${item.labelText} ${item.autocomplete}`.toLowerCase();
    if (item.type === 'search' || /\bsearch\b/.test(hint)) continue;

    const fieldKey = item.name || item.id || item.placeholder || `${item.type}_${item.index}`;
    if (item.required) requiredFields.push(fieldKey);

    const loc = controls.nth(item.index);
    await loc.scrollIntoViewIfNeeded().catch(() => {});

    let appliedValue;
    if (item.type === 'select') {
      appliedValue = await fillNativeSelect(loc, { selectBy: 'auto' });
    } else if (item.type === 'checkbox') {
      await loc.check();
      appliedValue = true;
    } else if (item.type === 'radio') {
      const groupKey = item.name || `radio_${item.index}`;
      if (handledRadioGroups.has(groupKey)) continue;
      handledRadioGroups.add(groupKey);
      await loc.check();
      appliedValue = await loc.inputValue().catch(() => 'checked');
    } else if (item.type === 'date') {
      await loc.fill(testData.date);
      appliedValue = testData.date;
    } else if (item.type === 'time') {
      await loc.fill(testData.time);
      appliedValue = testData.time;
    } else if (item.type === 'email' || /\b(e-?mail)\b/.test(hint)) {
      await loc.fill(testData.email);
      appliedValue = testData.email;
    } else if (item.type === 'tel' || (/\b(phone|mobile|tel|whatsapp|contact\s*no)\b/.test(hint) && !/visitor|guest|people/.test(hint))) {
      const use10Digit =
        item.hasCountryPicker ||
        item.maxLength === 10 ||
        /^\d{10}$/.test(item.placeholder.trim()) ||
        /enter phone/i.test(item.placeholder);
      const phoneVal = use10Digit ? testData.phone10 : testData.phone;
      await loc.fill(phoneVal);
      appliedValue = phoneVal;
    } else if (item.type === 'textarea' || /\b(message|comment|requirement|enquir|inquir|query|detail|note)\b/.test(hint)) {
      await loc.fill(testData.message);
      appliedValue = testData.message;
    } else if (item.type === 'number' || /\b(visitor|guest|people|qty|count)\b/.test(hint)) {
      await loc.fill('2');
      appliedValue = '2';
    } else if (/\bfirst\s*name\b/.test(hint)) {
      await loc.fill(testData.firstName);
      appliedValue = testData.firstName;
    } else if (/\blast\s*name\b/.test(hint)) {
      await loc.fill(testData.lastName);
      appliedValue = testData.lastName;
    } else if (/\b(company|organization|organisation|business)\b/.test(hint)) {
      await loc.fill(testData.company);
      appliedValue = testData.company;
    } else if (/\b(city|location)\b/.test(hint)) {
      await loc.fill(testData.city);
      appliedValue = testData.city;
    } else if (/\b(subject|topic)\b/.test(hint)) {
      await loc.fill(testData.subject);
      appliedValue = testData.subject;
    } else {
      await loc.fill(testData.name);
      appliedValue = testData.name;
    }

    const validity = await loc.evaluate((el) => {
      if (typeof el.checkValidity !== 'function') return { valid: true, message: '' };
      return { valid: el.checkValidity(), message: el.validationMessage || '' };
    });

    if (!validity.valid) {
      validationIssues.push({
        key: fieldKey,
        message: validity.message || 'HTML5 constraint validation failed.',
      });
    }

    filledFields.push({ key: fieldKey, type: item.type, value: appliedValue });
  }

  return {
    filledFields,
    missingFields,
    requiredFields,
    validationIssues,
  };
}

/**
 * Dismiss unexpected promotional/timed popup overlays that block interaction with the page form.
 * Never touches modals intentionally opened via formConfig.triggerSelector.
 * @param {import('playwright').Page} page
 * @param {object} formConfig
 */
async function dismissBlockingPopup(page, formConfig = {}) {
  if (formConfig.type === 'popup' || formConfig.triggerSelector || formConfig.triggerLocator) return false;

  const dismissed = await page
    .evaluate(() => {
      const vw = window.innerWidth || 1000;
      const vh = window.innerHeight || 700;
      const overlays = Array.from(document.querySelectorAll('div.fixed, [role="dialog"], [class*="modal"]')).filter((el) => {
        const style = window.getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        const z = Number(style.zIndex) || 0;
        return (
          style.display !== 'none' &&
          style.visibility !== 'hidden' &&
          rect.width >= vw * 0.6 &&
          rect.height >= vh * 0.6 &&
          (z >= 40 || el.getAttribute('role') === 'dialog' || el.className.includes('inset-0'))
        );
      });

      for (const overlay of overlays) {
        const candidates = Array.from(overlay.querySelectorAll('button, a, [role="button"], span, p, div'));
        const closeEl = candidates.find((el) => {
          const txt = (el.innerText || '').trim();
          const aria = el.getAttribute('aria-label') || '';
          const rect = el.getBoundingClientRect();
          if (rect.width === 0 || rect.height === 0) return false;
          if (/^(maybe later|no thanks|skip|dismiss|close|×|✕)$/i.test(txt)) return true;
          if (/close|dismiss/i.test(aria)) return true;
          if (el.tagName.toLowerCase() === 'button' && txt === '' && rect.width <= 48 && rect.height <= 48) {
            return true;
          }
          return false;
        });
        if (closeEl) {
          closeEl.click();
          return true;
        }
      }
      return false;
    })
    .catch(() => false);

  if (!dismissed) {
    await page.keyboard.press('Escape').catch(() => {});
  }
  if (dismissed) {
    await page.waitForTimeout(300).catch(() => {});
  }
  return dismissed;
}

/**
 * Verify and click the form submit control (explicit selector/locator or auto-detected).
 * @param {import('playwright').Page} page
 * @param {object} formConfig
 * @param {object} [options]
 * @param {number} [options.actionTimeoutMs=10000]
 * @returns {Promise<{ submitted: boolean, reason?: string }>}
 */
async function submitForm(page, formConfig, { actionTimeoutMs = 10000 } = {}) {
  let submitLoc = null;

  if (formConfig.submitLocator || formConfig.submitSelector) {
    const submitTarget = formConfig.submitLocator || formConfig.submitSelector;
    submitLoc = resolveLocator(page, submitTarget).first();
    if ((await submitLoc.count()) === 0) {
      return { submitted: false, reason: `Submit button not found (${JSON.stringify(submitTarget)}).` };
    }
  } else {
    const scope = (await resolveTargetFormLocator(page, formConfig)) || page;
    const candidates = [
      scope.locator("button[type='submit'], input[type='submit']").first(),
      scope
        .locator('button, input[type="button"]')
        .filter({ hasText: /submit|send|book|schedule|request|enquir|get in touch|apply|confirm|save/i })
        .first(),
    ];

    for (const candidate of candidates) {
      if ((await candidate.count()) > 0 && (await candidate.isVisible().catch(() => false))) {
        submitLoc = candidate;
        break;
      }
    }

    if (!submitLoc) {
      return { submitted: false, reason: 'Submit button not found in target form.' };
    }
  }

  try {
    await submitLoc.waitFor({ state: 'visible', timeout: actionTimeoutMs });
  } catch {
    return { submitted: false, reason: 'Submit button exists in DOM but is not visible.' };
  }

  const enabled = await submitLoc.isEnabled();
  if (!enabled) {
    return { submitted: false, reason: 'Submit button is disabled.' };
  }

  await dismissBlockingPopup(page, formConfig);
  await submitLoc.scrollIntoViewIfNeeded().catch(() => {});

  try {
    await submitLoc.click({ timeout: Math.min(actionTimeoutMs, 8000) });
  } catch (clickErr) {
    if (/intercepts pointer events/i.test(clickErr.message || '')) {
      await dismissBlockingPopup(page, formConfig);
      await submitLoc.click({ timeout: Math.min(actionTimeoutMs, 8000) });
    } else {
      throw clickErr;
    }
  }

  return { submitted: true };
}

module.exports = {
  createUniqueToken,
  generateTestData,
  openFormTrigger,
  resolveTargetFormLocator,
  fillForm,
  autoFillForm,
  submitForm,
};
