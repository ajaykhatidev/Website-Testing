# Website Form Testing Automation

Lightweight, configuration-driven form testing automation built with **Node.js**, **Playwright**, **JavaScript**, **JSON**, and **dotenv**. Designed to test multiple websites (10+) and multiple forms per website without maintaining per-site test scripts.

---

## Project Structure

```text
website-testing-automation/
├── config/
│   └── websites.json        # Websites, forms, selectors, and test data overrides
├── scripts/
│   ├── test.js              # CLI entrypoint, worker orchestration, retry handling
│   ├── browser.js           # Reusable Chromium browser pool, isolated contexts, monitors
│   ├── form-filler.js       # Unique test data generator and smart form filler
│   ├── validator.js         # Accessibility, visibility, CAPTCHA/blocker & submission checks
│   └── reporter.js          # JSON/HTML report generator, run logs, console summary
├── reports/                 # Generated JSON and HTML reports
├── screenshots/             # Failure / blocked screenshots
├── logs/                    # Execution logs per run
├── .env.example             # Environment configuration template
├── .gitignore
└── package.json
```

---

## Setup

1. **Install dependencies:**
   ```bash
   cd website-testing-automation
   npm install
   npx playwright install chromium
   ```

2. **Create `.env` from `.env.example`:**
   ```bash
   cp .env.example .env
   ```
   Review `.env` and adjust concurrency (`MAX_CONCURRENCY=2`), timeouts, or synthetic test data prefixes (`TEST_EMAIL_DOMAIN`, `TEST_PHONE_PREFIX`, etc.).

---

## Execution Commands

Test any website URL directly without writing selectors first (auto-discovers forms across the homepage and contact/enquiry/visit pages):
```bash
npm run test:url -- https://www.anugrahhomes.com/
```

Run all enabled websites and forms (headless by default):
```bash
npm run test:all
```

Run a single website by its `id` (or `name`):
```bash
npm run test:website -- website1
```

Run a single form on a specific website:
```bash
npm run test:website -- website1 contact
```

Run with visible browser window, one form at a time in slow motion so you can watch every step live:
```bash
npm run test:watch
```

Run with visible browser window (headed mode):
```bash
npm run test:headed
```

Run explicitly in headless mode:
```bash
npm run test:headless
```

Additional CLI flags:
```bash
node scripts/test.js --website website1 --form contact --headed --concurrency 2 --retries 1 --config config/websites.json
```

---

## Adding Your 10 Websites (`config/websites.json`)

Each entry under `websites` represents one website, and each website can contain any number of forms (`Contact Us`, `Enquiry`, `Request Callback`, `Schedule a Visit`, `Get in Touch`, Lead Generation, etc.).

### Option A: Zero-Selector Auto-Discovery (Fastest for 10+ websites)

If you don't want to inspect CSS selectors for every site, add `"autoDiscover": true` and leave `"forms"` out:

```json
{
  "id": "anugrahhomes",
  "name": "Anugrah Homes",
  "baseUrl": "https://www.anugrahhomes.com",
  "enabled": true,
  "autoDiscover": true
}
```

Or specify page paths without `"fields"` (the tool auto-detects every visible input, dropdown, radio, checkbox, and submit button on those pages):

```json
{
  "id": "anugrahhomes",
  "name": "Anugrah Homes",
  "baseUrl": "https://www.anugrahhomes.com",
  "enabled": true,
  "forms": [
    { "id": "home", "name": "Homepage Form", "path": "/" },
    { "id": "contact", "name": "Contact Us", "path": "/contact-us" },
    { "id": "visit", "name": "Schedule Site Visit", "path": "/site-visit" }
  ]
}
```

### Option B: Explicit Selectors (Step-by-step for custom/complex forms)

1. **Open the target form page in your browser** (Chrome/Edge DevTools) and inspect the form elements (`name`, `id`, `class`, `label`, or `data-testid`) so you use real selectors from your site.
2. **Add a website object** inside `"websites"` in `config/websites.json`:

```json
{
  "id": "client-site-01",
  "name": "Acme Clinic",
  "baseUrl": "https://staging.acmeclinic.test",
  "enabled": true,
  "testData": {
    "email": "qa-acme+{{uniqueId}}@example.test",
    "phone": "+15550112{{digits}}"
  },
  "forms": [
    {
      "id": "contact-us",
      "name": "Contact Us",
      "path": "/contact",
      "formSelector": "form#contact-form",
      "fields": {
        "name": "input[name='full_name']",
        "email": "input[name='email']",
        "phone": "input[name='phone']",
        "department": {
          "selector": "select[name='department']",
          "type": "select",
          "value": "General Enquiry",
          "selectBy": "label"
        },
        "preferredTime": {
          "selector": "input[name='slot'][value='morning']",
          "type": "radio"
        },
        "consent": {
          "selector": "input[name='privacy_policy']",
          "type": "checkbox",
          "checked": true
        },
        "message": "textarea[name='message']"
      },
      "submitSelector": "form#contact-form button[type='submit']",
      "successSelector": ".wpcf7-mail-sent-ok",
      "errorSelector": ".wpcf7-validation-errors"
    },
    {
      "id": "schedule-visit",
      "name": "Schedule a Visit",
      "path": "/book-visit",
      "triggerSelector": "button.open-visit-modal",
      "fields": {
        "name": { "locator": { "by": "label", "value": "Patient Name" } },
        "email": { "locator": { "by": "placeholder", "value": "you@example.com" } },
        "phone": "input[type='tel']",
        "visitDate": "input[type='date']"
      },
      "submitLocator": { "by": "role", "role": "button", "name": "Confirm Visit" },
      "expectedUrlPattern": "/visit-confirmed"
    }
  ]
}
```

3. **Repeat for all 10+ websites** (or set `"enabled": false` to temporarily skip a site).
4. **Verify one website at a time** in headed mode before running the full suite:
   ```bash
   npm run test:website -- client-site-01 --headed
   ```

---

## Supported Selectors & Playwright Locators

Any field, `formSelector`, `triggerSelector`, `submitSelector`, `successSelector`, or `errorSelector` supports:

- **CSS / Playwright selector string**: `"input[name='email']"`, `"#submit-btn"`, `"text=Thank you"`, `"xpath=//form[@id='lead']"`
- **Array of fallback selectors** (for `successSelector` / `errorSelector`): `[".thank-you", "#form-success"]`
- **Structured Playwright locator object** (`locator`, `formLocator`, `submitLocator`, `successLocator`, `errorLocator`):
  - `{ "by": "label", "value": "Email Address" }`
  - `{ "by": "placeholder", "value": "Enter your phone" }`
  - `{ "by": "role", "role": "button", "name": "Send Message" }`
  - `{ "by": "text", "value": "Thank you for contacting us" }`
  - `{ "by": "testId", "value": "contact-submit" }`
  - `{ "by": "css", "value": "form.lead-form input[name='name']" }`

### Supported Field Types

- **Auto-detected from DOM** (when using a plain string selector): text, email, tel, number, url, date, time, textarea, select, radio, checkbox.
- **Explicit object options**:
  - `type`: `"text"`, `"email"`, `"tel"`, `"textarea"`, `"select"`, `"custom-select"`, `"radio"`, `"checkbox"`
  - `value`: explicit string/value (supports `{{uniqueId}}`, `{{timestamp}}`, `{{digits}}`, `{{email}}`, `{{phone}}`, `{{name}}` placeholders)
  - `selectBy`: `"auto"` (default), `"value"`, `"label"`, or `"index"`
  - `optionSelector`: selector for an option item inside a non-native `custom-select` dropdown
  - `checked`: `true` / `false` for checkboxes
  - `optional`: `true` to skip without failing if the field is conditionally absent

---

## Validation Statuses

| Status | Meaning |
| --- | --- |
| **PASS** | Page loaded cleanly, form was visible, fields filled & validated, submission succeeded with confirmation, and no console/network/server errors occurred. |
| **FAIL** | Website unreachable or HTTP 4xx/5xx error, form/required fields missing, input validation failed, submit broken, error banner displayed, server 5xx on submit, or confirmation missing. |
| **WARNING** | Form submitted successfully, but non-fatal issues occurred (browser console errors, third-party failed network requests, slow page load above `SLOW_LOAD_WARNING_MS`, or no explicit confirmation selector configured). |
| **BLOCKED** | Security or access control encountered (reCAPTCHA, hCaptcha, Cloudflare Turnstile, OTP/2FA, login wall, or HTTP 401/403/429). The tool stops gracefully and **never** attempts to bypass security gates. |

---

## Reports & Screenshots

After every run:
- **JSON reports:** `reports/report-<timestamp>.json` and `reports/latest-report.json`
- **HTML reports:** `reports/report-<timestamp>.html` and `reports/latest-report.html`
- **Screenshots:** automatically saved to `screenshots/` on `FAIL` (and `BLOCKED` when `SCREENSHOT_ON_BLOCKED=true`)
- **Logs:** saved to `logs/run-<timestamp>.log`

---

## Safety & Operational Guidelines

- Only test websites you **own** or have **explicit written authorization** to test.
- Point tests at **staging/test environments** or use clearly labeled synthetic test data (`QA Automated Test ...`, `@example.test`, `+155501...`) so automated submissions are easily filtered from real leads.
- **Never** use real customer PII in `websites.json` or `.env`.
- Keep `MAX_CONCURRENCY` conservative (default `2`) to avoid overloading small business or shared hosting servers.
- Do not bypass CAPTCHA, OTP, authentication, or rate limits.
