const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const dotenv = require('dotenv');

const PROJECT_ROOT = path.resolve(__dirname, '..');
dotenv.config({ path: path.join(PROJECT_ROOT, '.env') });

const PORT = Number(process.env.PORT) || 3000;
const RUN_TOKEN = process.env.RUN_TOKEN || '';
const DAILY_RUN_IST = process.env.DAILY_RUN_IST || '';
const SELF_PING_URL = (process.env.SELF_PING_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/+$/, '');
const SELF_PING_INTERVAL_MS = Number(process.env.SELF_PING_INTERVAL_MS) || 10 * 60 * 1000;
const GITHUB_TOKEN = process.env.GITHUB_TOKEN || '';
const GITHUB_REPO = process.env.GITHUB_REPO || 'ajaykhatidev/Website-Testing';
const GITHUB_WORKFLOW = process.env.GITHUB_WORKFLOW || 'form-tests.yml';
const GITHUB_REF = process.env.GITHUB_REF || 'main';

let lastScheduledDateIst = null;

function getIstDateAndTime() {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const parts = Object.fromEntries(formatter.formatToParts(new Date()).map((p) => [p.type, p.value]));
  return {
    dateStr: `${parts.year}-${parts.month}-${parts.day}`,
    timeStr: `${parts.hour}:${parts.minute}`,
  };
}

let state = {
  isRunning: false,
  triggerMode: GITHUB_TOKEN ? 'github_actions' : 'local_playwright',
  dailyScheduleIst: DAILY_RUN_IST || 'Paused',
  lastStartedAt: null,
  lastFinishedAt: null,
  lastExitCode: null,
  lastError: null,
};

function isAuthorized(req, urlObj) {
  if (!RUN_TOKEN) return true;
  const queryToken = urlObj.searchParams.get('token') || '';
  const authHeader = req.headers.authorization || '';
  const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  return queryToken === RUN_TOKEN || bearerToken === RUN_TOKEN;
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload, null, 2));
}

async function triggerGitHubWorkflow(websiteId) {
  const endpoint = `https://api.github.com/repos/${GITHUB_REPO}/actions/workflows/${GITHUB_WORKFLOW}/dispatches`;
  state.isRunning = true;
  state.lastStartedAt = new Date().toISOString();
  state.lastError = null;

  try {
    const body = { ref: GITHUB_REF };
    if (websiteId) {
      body.inputs = { website: websiteId };
    }

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${GITHUB_TOKEN}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'website-testing-runner',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });

    state.isRunning = false;
    state.lastFinishedAt = new Date().toISOString();

    if (res.status === 204 || res.ok) {
      state.lastExitCode = 0;
      console.log(`[Trigger] Dispatched GitHub Actions workflow ${GITHUB_REPO}/${GITHUB_WORKFLOW} (${GITHUB_REF})`);
    } else {
      const errText = await res.text().catch(() => '');
      state.lastExitCode = 1;
      state.lastError = `GitHub API HTTP ${res.status}: ${errText.slice(0, 200)}`;
      console.error(`[Trigger] ${state.lastError}`);
    }
  } catch (err) {
    state.isRunning = false;
    state.lastFinishedAt = new Date().toISOString();
    state.lastExitCode = 1;
    state.lastError = err.message;
    console.error(`[Trigger] GitHub dispatch failed: ${err.message}`);
  }
}

function startTestRun(websiteId) {
  if (state.isRunning) {
    return { started: false, message: 'A test run is already in progress.' };
  }

  if (GITHUB_TOKEN) {
    triggerGitHubWorkflow(websiteId);
    return {
      started: true,
      mode: 'github_actions',
      startedAt: state.lastStartedAt,
      actionsUrl: `https://github.com/${GITHUB_REPO}/actions/workflows/${GITHUB_WORKFLOW}`,
    };
  }

  const args = [path.join(__dirname, 'test.js')];
  if (websiteId) {
    args.push('--website', websiteId);
  }

  state.isRunning = true;
  state.lastStartedAt = new Date().toISOString();
  state.lastError = null;

  const child = spawn(process.execPath, args, {
    cwd: PROJECT_ROOT,
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  child.stdout.on('data', (chunk) => process.stdout.write(chunk));
  child.stderr.on('data', (chunk) => process.stderr.write(chunk));

  child.on('error', (err) => {
    state.isRunning = false;
    state.lastFinishedAt = new Date().toISOString();
    state.lastExitCode = 1;
    state.lastError = err.message;
  });

  child.on('close', (code) => {
    state.isRunning = false;
    state.lastFinishedAt = new Date().toISOString();
    state.lastExitCode = code;
  });

  return { started: true, mode: 'local_playwright', startedAt: state.lastStartedAt };
}

const server = http.createServer((req, res) => {
  const urlObj = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const pathname = urlObj.pathname;

  if (pathname === '/health') {
    return sendJson(res, 200, { ok: true, ...state });
  }

  if (pathname === '/') {
    const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><title>Website Form Testing Runner</title></head>
<body style="font-family:sans-serif;max-width:700px;margin:40px auto;padding:0 16px;line-height:1.6;">
  <h2>Website Form Testing Automation</h2>
  <p>Trigger Mode: <strong>${state.triggerMode}</strong> | Daily IST Schedule: <strong>${DAILY_RUN_IST || 'Paused'}</strong></p>
  <p>Status: <strong>${state.isRunning ? 'Running...' : 'Idle'}</strong></p>
  <p>Last Started: ${state.lastStartedAt || 'Never'}</p>
  <p>Last Finished: ${state.lastFinishedAt || 'Never'}</p>
  <p>Last Exit Code: ${state.lastExitCode ?? 'N/A'}</p>
  <ul>
    <li><a href="/report">View Latest HTML Report</a></li>
    <li><a href="/report.json">View Latest JSON Report</a></li>
    <li><a href="/health">Health / Status JSON</a></li>
  </ul>
  <p>Trigger endpoint: <code>/run${RUN_TOKEN ? '?token=YOUR_RUN_TOKEN' : ''}</code></p>
</body>
</html>`;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(html);
  }

  if (pathname === '/run') {
    if (!isAuthorized(req, urlObj)) {
      return sendJson(res, 401, { error: 'Unauthorized: invalid or missing RUN_TOKEN.' });
    }
    const websiteId = urlObj.searchParams.get('website') || null;
    const result = startTestRun(websiteId);
    return sendJson(res, result.started ? 202 : 409, result);
  }

  if (pathname === '/report') {
    const htmlPath = path.join(PROJECT_ROOT, 'reports', 'latest-report.html');
    if (!fs.existsSync(htmlPath)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('No report generated yet. Trigger /run first.');
    }
    let html = fs.readFileSync(htmlPath, 'utf8');
    // Rewrite relative ../screenshots/ links for browser viewing via /screenshots/
    html = html.replace(/\.\.\/screenshots\//g, '/screenshots/');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(html);
  }

  if (pathname === '/report.json') {
    const jsonPath = path.join(PROJECT_ROOT, 'reports', 'latest-report.json');
    if (!fs.existsSync(jsonPath)) {
      return sendJson(res, 404, { error: 'No JSON report generated yet. Trigger /run first.' });
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(fs.readFileSync(jsonPath, 'utf8'));
  }

  if (pathname.startsWith('/screenshots/')) {
    const safeName = path.basename(pathname);
    const imgPath = path.join(PROJECT_ROOT, 'screenshots', safeName);
    if (!fs.existsSync(imgPath)) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('Screenshot not found');
    }
    res.writeHead(200, { 'Content-Type': 'image/png' });
    return res.end(fs.readFileSync(imgPath));
  }

  return sendJson(res, 404, { error: 'Not Found' });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Runner server listening on port ${PORT}`);
  if (DAILY_RUN_IST) {
    console.log(`Daily IST auto-scheduler active for ${DAILY_RUN_IST} (requires server awake or cron-job.org /run trigger)`);
  }
  if (SELF_PING_URL) {
    console.log(`Self-ping active every ${Math.round(SELF_PING_INTERVAL_MS / 60000)} min -> ${SELF_PING_URL}/health`);
  }
});

let scheduleTimer = null;
if (DAILY_RUN_IST && /^\d{2}:\d{2}$/.test(DAILY_RUN_IST)) {
  scheduleTimer = setInterval(() => {
    const { dateStr, timeStr } = getIstDateAndTime();
    if (timeStr === DAILY_RUN_IST && lastScheduledDateIst !== dateStr && !state.isRunning) {
      lastScheduledDateIst = dateStr;
      console.log(`[Scheduler] Triggering daily ${DAILY_RUN_IST} IST form test run (${dateStr})`);
      startTestRun(null);
    }
  }, 30000);
  scheduleTimer.unref();
}

let selfPingTimer = null;
if (SELF_PING_URL) {
  selfPingTimer = setInterval(async () => {
    try {
      const res = await fetch(`${SELF_PING_URL}/health`, {
        signal: AbortSignal.timeout(10000),
      });
      console.log(`[Self-Ping] ${SELF_PING_URL}/health -> HTTP ${res.status}`);
    } catch (err) {
      console.warn(`[Self-Ping] Failed: ${err.message}`);
    }
  }, SELF_PING_INTERVAL_MS);
  selfPingTimer.unref();
}

const shutdown = (signal) => {
  console.log(`Received ${signal}, shutting down runner server gracefully.`);
  if (scheduleTimer) clearInterval(scheduleTimer);
  if (selfPingTimer) clearInterval(selfPingTimer);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
};

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
