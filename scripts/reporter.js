const fs = require('fs');
const path = require('path');

/**
 * Escape HTML special characters to prevent XSS or broken markup in HTML reports.
 * @param {any} value
 * @returns {string}
 */
function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Format duration in milliseconds to a clean human-readable string.
 * @param {number} ms
 * @returns {string}
 */
function formatDuration(ms) {
  if (ms === null || ms === undefined || Number.isNaN(ms)) return 'N/A';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

/**
 * Compute aggregate summary counters from individual form test results.
 * @param {Array<object>} results
 * @param {number} totalDurationMs
 */
function buildSummary(results, totalDurationMs) {
  const uniqueWebsites = new Set(results.map((r) => r.websiteId || r.websiteName));
  const counts = {
    totalWebsites: uniqueWebsites.size,
    totalForms: results.length,
    passed: 0,
    failed: 0,
    warnings: 0,
    blocked: 0,
    executionDurationMs: totalDurationMs,
    executionDurationFormatted: formatDuration(totalDurationMs),
  };

  for (const item of results) {
    switch (item.validationStatus) {
      case 'PASS':
        counts.passed += 1;
        break;
      case 'FAIL':
        counts.failed += 1;
        break;
      case 'WARNING':
        counts.warnings += 1;
        break;
      case 'BLOCKED':
        counts.blocked += 1;
        break;
      default:
        break;
    }
  }

  return counts;
}

/**
 * Build a self-contained HTML report string.
 * @param {object} reportData
 * @param {string} reportsDir
 * @returns {string}
 */
function renderHtmlReport(reportData, reportsDir) {
  const { generatedAt, summary, results } = reportData;

  const rowsHtml = results
    .map((r) => {
      const statusClass = (r.validationStatus || 'FAIL').toLowerCase();
      const consoleHtml =
        r.consoleErrors && r.consoleErrors.length
          ? `<ul>${r.consoleErrors.map((e) => `<li><code>${escapeHtml(e)}</code></li>`).join('')}</ul>`
          : '<span class="muted">None</span>';

      const networkHtml =
        r.networkErrors && r.networkErrors.length
          ? `<ul>${r.networkErrors
              .map(
                (n) =>
                  `<li><code>${escapeHtml(n.method || '')} ${escapeHtml(n.status || n.type || '')}</code> ${escapeHtml(
                    n.url
                  )} — ${escapeHtml(n.error)}</li>`
              )
              .join('')}</ul>`
          : '<span class="muted">None</span>';

      const warningsHtml =
        r.warnings && r.warnings.length
          ? `<ul>${r.warnings.map((w) => `<li>${escapeHtml(w)}</li>`).join('')}</ul>`
          : '';

      const screenshotRel = r.screenshotPath
        ? path.relative(reportsDir, r.screenshotPath).replace(/\\/g, '/')
        : null;

      const screenshotCell = screenshotRel
        ? `<a href="${escapeHtml(screenshotRel)}" target="_blank">View Screenshot</a>`
        : '<span class="muted">—</span>';

      const detailsParts = [];
      if (r.failureReason) {
        detailsParts.push(`<div class="failure-reason"><strong>Reason:</strong> ${escapeHtml(r.failureReason)}</div>`);
      }
      if (warningsHtml) {
        detailsParts.push(`<div class="warning-notes"><strong>Warnings:</strong>${warningsHtml}</div>`);
      }

      return `
        <tr>
          <td>
            <strong>${escapeHtml(r.websiteName)}</strong>
            <div class="sub">${escapeHtml(r.url)}</div>
          </td>
          <td>
            <strong>${escapeHtml(r.formName)}</strong>
            <div class="sub">Attempts: ${escapeHtml(r.attempts || 1)}</div>
          </td>
          <td>${escapeHtml(r.testExecutionDate)}</td>
          <td><span class="badge badge-sub">${escapeHtml(r.submissionStatus)}</span></td>
          <td><span class="badge badge-${escapeHtml(statusClass)}">${escapeHtml(r.validationStatus)}</span></td>
          <td>${escapeHtml(formatDuration(r.pageLoadingTimeMs))}</td>
          <td>${escapeHtml(formatDuration(r.executionDurationMs))}</td>
          <td>${consoleHtml}</td>
          <td>${networkHtml}</td>
          <td>${screenshotCell}</td>
          <td>${detailsParts.join('') || '<span class="muted">—</span>'}</td>
        </tr>`;
    })
    .join('\n');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Website Form Testing Report</title>
  <style>
    :root {
      --bg: #f8fafc;
      --card: #ffffff;
      --border: #e2e8f0;
      --text: #0f172a;
      --muted: #64748b;
      --pass-bg: #dcfce7;
      --pass-fg: #166534;
      --fail-bg: #fee2e2;
      --fail-fg: #991b1b;
      --warn-bg: #fef3c7;
      --warn-fg: #92400e;
      --blk-bg: #e0e7ff;
      --blk-fg: #3730a3;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 24px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      font-size: 14px;
      line-height: 1.45;
    }
    h1 { margin: 0 0 6px; font-size: 22px; }
    .meta { color: var(--muted); margin-bottom: 20px; }
    .summary-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
      gap: 12px;
      margin-bottom: 24px;
    }
    .card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 14px 16px;
    }
    .card-label { font-size: 12px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
    .card-value { font-size: 24px; font-weight: 700; margin-top: 4px; }
    .val-pass { color: var(--pass-fg); }
    .val-fail { color: var(--fail-fg); }
    .val-warning { color: var(--warn-fg); }
    .val-blocked { color: var(--blk-fg); }
    .table-wrap {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 8px;
      overflow-x: auto;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      min-width: 1100px;
    }
    th, td {
      padding: 10px 12px;
      border-bottom: 1px solid var(--border);
      text-align: left;
      vertical-align: top;
    }
    th {
      background: #f1f5f9;
      font-size: 12px;
      text-transform: uppercase;
      letter-spacing: 0.03em;
      color: #334155;
      white-space: nowrap;
    }
    .sub { font-size: 12px; color: var(--muted); word-break: break-all; margin-top: 2px; }
    .muted { color: var(--muted); }
    .badge {
      display: inline-block;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 600;
      white-space: nowrap;
    }
    .badge-pass { background: var(--pass-bg); color: var(--pass-fg); }
    .badge-fail { background: var(--fail-bg); color: var(--fail-fg); }
    .badge-warning { background: var(--warn-bg); color: var(--warn-fg); }
    .badge-blocked { background: var(--blk-bg); color: var(--blk-fg); }
    .badge-sub { background: #f1f5f9; color: #334155; }
    ul { margin: 0; padding-left: 16px; max-width: 280px; }
    li { margin-bottom: 4px; word-break: break-word; font-size: 12px; }
    code { background: #f1f5f9; padding: 1px 4px; border-radius: 4px; font-size: 11px; }
    .failure-reason { color: var(--fail-fg); margin-bottom: 4px; }
    .warning-notes { color: var(--warn-fg); }
    a { color: #2563eb; text-decoration: none; font-weight: 500; }
    a:hover { text-decoration: underline; }
  </style>
</head>
<body>
  <h1>Website Form Testing Automation Report</h1>
  <div class="meta">Generated at: ${escapeHtml(generatedAt)}</div>

  <div class="summary-grid">
    <div class="card"><div class="card-label">Total Websites</div><div class="card-value">${summary.totalWebsites}</div></div>
    <div class="card"><div class="card-label">Total Forms</div><div class="card-value">${summary.totalForms}</div></div>
    <div class="card"><div class="card-label">Passed</div><div class="card-value val-pass">${summary.passed}</div></div>
    <div class="card"><div class="card-label">Failed</div><div class="card-value val-fail">${summary.failed}</div></div>
    <div class="card"><div class="card-label">Warnings</div><div class="card-value val-warning">${summary.warnings}</div></div>
    <div class="card"><div class="card-label">Blocked</div><div class="card-value val-blocked">${summary.blocked}</div></div>
    <div class="card"><div class="card-label">Execution Duration</div><div class="card-value">${escapeHtml(summary.executionDurationFormatted)}</div></div>
  </div>

  <div class="table-wrap">
    <table>
      <thead>
        <tr>
          <th>Website</th>
          <th>Form</th>
          <th>Execution Date</th>
          <th>Submission Status</th>
          <th>Validation Status</th>
          <th>Page Load</th>
          <th>Duration</th>
          <th>Console Errors</th>
          <th>Network Errors</th>
          <th>Screenshot</th>
          <th>Failure Reason / Notes</th>
        </tr>
      </thead>
      <tbody>
        ${rowsHtml}
      </tbody>
    </table>
  </div>
</body>
</html>`;
}

/**
 * Build detailed multi-line diagnostic lines for every non-PASS result (FAIL, WARNING, BLOCKED).
 * @param {Array<object>} results
 * @returns {string[]}
 */
function buildIssueBreakdownLines(results = []) {
  const issues = results.filter((r) => r.validationStatus !== 'PASS');
  if (issues.length === 0) return [];

  const lines = ['', '================ DETAILED ISSUES BREAKDOWN ================'];
  for (const r of issues) {
    lines.push(`[${r.validationStatus}] ${r.websiteName} -> ${r.formName}`);
    lines.push(`  URL:               ${r.url}`);
    lines.push(`  Tested At:         ${r.testExecutionDate}`);
    lines.push(`  Submission Status: ${r.submissionStatus}`);
    lines.push(`  Page Load / Total: ${formatDuration(r.pageLoadingTimeMs)} / ${formatDuration(r.executionDurationMs)}`);
    if (r.failureReason) {
      lines.push(`  Failure Reason:    ${r.failureReason}`);
    }
    if (r.warnings && r.warnings.length > 0) {
      lines.push(`  Warnings:          ${r.warnings.join(' | ')}`);
    }
    if (r.consoleErrors && r.consoleErrors.length > 0) {
      lines.push(`  Console Errors:    ${r.consoleErrors.join(' | ')}`);
    }
    if (r.networkErrors && r.networkErrors.length > 0) {
      const netText = r.networkErrors
        .map((n) => `${n.method || ''} ${n.url} -> ${n.error}`.trim())
        .join(' ; ');
      lines.push(`  Network Errors:    ${netText}`);
    }
    if (r.screenshotPath) {
      lines.push(`  Screenshot:        ${r.screenshotPath}`);
    }
    lines.push('');
  }
  lines.push('===========================================================');
  return lines;
}

/**
 * Delete timestamped report, screenshot, and log files older than `maxAgeHours` (default 24h),
 * while keeping `latest-report.json` and `latest-report.html`.
 */
function cleanupOldArtifacts({ reportsDir, screenshotsDir, logsDir, maxAgeHours = 24 }) {
  const maxAgeMs = Math.max(1, maxAgeHours) * 60 * 60 * 1000;
  const cutoff = Date.now() - maxAgeMs;
  let removed = 0;

  const targets = [
    { dir: reportsDir, skip: new Set(['latest-report.json', 'latest-report.html']), pattern: /^report-.*\.(json|html)$/i },
    { dir: screenshotsDir, skip: new Set(), pattern: /\.png$/i },
    { dir: logsDir, skip: new Set(), pattern: /\.log$/i },
  ];

  for (const { dir, skip, pattern } of targets) {
    if (!dir || !fs.existsSync(dir)) continue;
    for (const file of fs.readdirSync(dir)) {
      if (skip.has(file) || !pattern.test(file)) continue;
      const fullPath = path.join(dir, file);
      try {
        const stat = fs.statSync(fullPath);
        if (stat.isFile() && stat.mtimeMs < cutoff) {
          fs.unlinkSync(fullPath);
          removed += 1;
        }
      } catch {
        // Ignore individual file errors
      }
    }
  }

  return removed;
}

/**
 * Write JSON and HTML reports (both timestamped and latest-report.*) plus an execution log.
 * @param {object} options
 * @param {Array<object>} options.results
 * @param {number} options.totalDurationMs
 * @param {string} options.reportsDir
 * @param {string} [options.screenshotsDir]
 * @param {string} options.logsDir
 * @param {string[]} options.logLines
 * @returns {{ jsonPath: string, htmlPath: string, latestJsonPath: string, latestHtmlPath: string, logPath: string, summary: object }}
 */
function generateReports({ results, totalDurationMs, reportsDir, screenshotsDir, logsDir, logLines = [] }) {
  fs.mkdirSync(reportsDir, { recursive: true });
  fs.mkdirSync(logsDir, { recursive: true });

  const retentionHours = Number(process.env.ARTIFACT_RETENTION_HOURS) || 24;
  cleanupOldArtifacts({ reportsDir, screenshotsDir, logsDir, maxAgeHours: retentionHours });

  const now = new Date();
  const fileStamp = now.toISOString().replace(/[:.]/g, '-');
  const summary = buildSummary(results, totalDurationMs);

  const reportData = {
    generatedAt: now.toISOString(),
    summary,
    results,
  };

  const jsonPath = path.join(reportsDir, `report-${fileStamp}.json`);
  const latestJsonPath = path.join(reportsDir, 'latest-report.json');
  const htmlPath = path.join(reportsDir, `report-${fileStamp}.html`);
  const latestHtmlPath = path.join(reportsDir, 'latest-report.html');
  const logPath = path.join(logsDir, `run-${fileStamp}.log`);

  const jsonContent = JSON.stringify(reportData, null, 2);
  fs.writeFileSync(jsonPath, jsonContent, 'utf8');
  fs.writeFileSync(latestJsonPath, jsonContent, 'utf8');

  const htmlContent = renderHtmlReport(reportData, reportsDir);
  fs.writeFileSync(htmlPath, htmlContent, 'utf8');
  fs.writeFileSync(latestHtmlPath, htmlContent, 'utf8');

  const issueLines = buildIssueBreakdownLines(results);

  const summaryLines = [
    '================ TEST EXECUTION SUMMARY ================',
    `Total Websites: ${summary.totalWebsites}`,
    `Total Forms: ${summary.totalForms}`,
    `Passed: ${summary.passed}`,
    `Failed: ${summary.failed}`,
    `Warnings: ${summary.warnings}`,
    `Blocked: ${summary.blocked}`,
    `Execution Duration: ${summary.executionDurationFormatted}`,
    '======================================================',
  ];

  fs.writeFileSync(logPath, [...logLines, ...issueLines, '', ...summaryLines].join('\n') + '\n', 'utf8');

  return {
    jsonPath,
    htmlPath,
    latestJsonPath,
    latestHtmlPath,
    logPath,
    summary,
  };
}

/**
 * Print the final test execution summary (plus full issue breakdown) to stdout.
 * @param {object} summary
 * @param {object} paths
 * @param {Array<object>} [results=[]]
 */
function printSummary(summary, paths, results = []) {
  const issueLines = buildIssueBreakdownLines(results);
  if (issueLines.length > 0) {
    console.log(issueLines.join('\n'));
  }

  console.log('\n================ TEST EXECUTION SUMMARY ================');
  console.log(`Total Websites: ${summary.totalWebsites}`);
  console.log(`Total Forms: ${summary.totalForms}`);
  console.log(`Passed: ${summary.passed}`);
  console.log(`Failed: ${summary.failed}`);
  console.log(`Warnings: ${summary.warnings}`);
  console.log(`Blocked: ${summary.blocked}`);
  console.log(`Execution Duration: ${summary.executionDurationFormatted}`);
  console.log('========================================================');
  if (paths) {
    console.log(`JSON Report: ${paths.jsonPath}`);
    console.log(`HTML Report: ${paths.htmlPath}`);
    console.log(`Latest HTML: ${paths.latestHtmlPath}`);
    console.log(`Run Log:     ${paths.logPath}`);
  }
}

module.exports = {
  buildSummary,
  cleanupOldArtifacts,
  generateReports,
  printSummary,
  formatDuration,
};
