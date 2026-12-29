'use strict';

/**
 * Auto re-authenticate the Home Assistant Xiaomi Home integration.
 *
 * Watches the HA log for Xiaomi OAuth refresh failures, signs in to Xiaomi in
 * a persistent Playwright Chromium profile, reads the SMS code from
 * SyncClipboard when needed, exchanges the OAuth code for fresh tokens, writes
 * them into the xiaomi_home storage and restarts the HA container.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const net = require('net');
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const { URL, URLSearchParams } = require('url');

let playwrightCore;
try {
  playwrightCore = require('playwright-core');
} catch (_) {
  playwrightCore = require(process.env.PLAYWRIGHT_CORE_PATH || '/app/node_modules/playwright-core');
}
const { chromium } = playwrightCore;

const OAUTH_TOKEN_RATIO = 0.7;

let logFilePath = null;
let verbose = false;

function timestamp() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function rotateLogIfNeeded() {
  if (!logFilePath) return;
  try {
    const st = fs.statSync(logFilePath);
    if (st.size > 1024 * 1024) {
      for (let i = 3; i >= 1; i--) {
        const src = i === 1 ? logFilePath : `${logFilePath}.${i - 1}`;
        const dst = `${logFilePath}.${i}`;
        if (fs.existsSync(src)) {
          try { fs.renameSync(src, dst); } catch (_) {}
        }
      }
    }
  } catch (_) {}
}

function log(level, ...args) {
  if (level === 'DEBUG' && !verbose) return;
  const line = `${timestamp()} ${level} ${args.join(' ')}`;
  console.log(line);
  if (logFilePath) {
    try {
      rotateLogIfNeeded();
      fs.appendFileSync(logFilePath, line + '\n');
    } catch (_) {}
  }
}
const LOG = {
  debug: (...a) => log('DEBUG', ...a),
  info: (...a) => log('INFO', ...a),
  warn: (...a) => log('WARN', ...a),
  error: (...a) => log('ERROR', ...a),
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function setupLogging(stateDir) {
  if (!stateDir) return;
  fs.mkdirSync(stateDir, { recursive: true });
  logFilePath = path.join(stateDir, 'auto_login.log');
}

function loadConfig(configPath) {
  const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const required = [
    'account', 'password', 'uuid', 'virtual_did', 'uid', 'cloud_server',
    'client_id', 'redirect_url', 'callback_host', 'syncclipboard_url',
    'syncclipboard_username', 'syncclipboard_password', 'ha_config_dir',
    'ha_container', 'ha_url', 'docker_socket',
  ];
  const missing = required.filter((k) => !cfg[k]);
  if (missing.length) throw new Error(`config missing keys: ${missing.join(', ')}`);
  cfg.state_dir = cfg.state_dir || '/app/data';
  cfg.profile_dir = cfg.profile_dir || path.join(cfg.state_dir, 'browser_profile');
  cfg.check_interval_sec = cfg.check_interval_sec || 60;
  cfg.sms_timeout_sec = cfg.sms_timeout_sec || 100;
  cfg.retry_backoff_sec = cfg.retry_backoff_sec || 300;
  cfg.ha_log_path = cfg.ha_log_path || path.join(cfg.ha_config_dir, 'home-assistant.log');
  cfg.ha_manifest_version = cfg.ha_manifest_version || 'v0.5.0';
  return cfg;
}

function loadState(cfg) {
  try {
    return JSON.parse(fs.readFileSync(path.join(cfg.state_dir, 'state.json'), 'utf8'));
  } catch (_) {
    return {};
  }
}

function saveState(cfg, state) {
  fs.mkdirSync(cfg.state_dir, { recursive: true });
  const p = path.join(cfg.state_dir, 'state.json');
  const tmp = p + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, p);
}

// ---------------------------------------------------------------------------
// Trigger detection
// ---------------------------------------------------------------------------

function logHasOAuthError(logPath) {
  try {
    const st = fs.statSync(logPath);
    const fd = fs.openSync(logPath, 'r');
    try {
      const len = Math.min(st.size, 256 * 1024);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, st.size - len);
      const tail = buf.toString('utf8');
      return /refresh oauth info error|invalid refresh token|"error"\s*:\s*96009/i.test(tail);
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    if (err.code !== 'ENOENT') LOG.warn(`cannot read HA log ${logPath}: ${err.message}`);
    return false;
  }
}

// ---------------------------------------------------------------------------
// SyncClipboard
// ---------------------------------------------------------------------------

function basicAuth(user, pass) {
  return 'Basic ' + Buffer.from(`${user}:${pass}`, 'utf8').toString('base64');
}

async function fetchText(url, opts = {}, timeoutMs = 15000) {
  const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url.slice(0, 80)}: ${text.slice(0, 120)}`);
  return text;
}

async function syncclipboardHistory(cfg) {
  const base = cfg.syncclipboard_url.replace(/\/+$/, '');
  const headers = {
    Authorization: basicAuth(cfg.syncclipboard_username, cfg.syncclipboard_password),
    'Content-Type': 'application/json',
  };
  try {
    const text = await fetchText(`${base}/api/history/query`, {
      method: 'POST', headers, body: '{}',
    });
    const arr = JSON.parse(text);
    if (Array.isArray(arr)) return arr;
  } catch (err) {
    LOG.warn(`SyncClipboard history query failed: ${err.message}`);
  }
  try {
    const text = await fetchText(`${base}/SyncClipboard.json`, { headers });
    const obj = JSON.parse(text);
    return obj && typeof obj === 'object' ? [obj] : [];
  } catch (err) {
    LOG.warn(`SyncClipboard current clipboard query failed: ${err.message}`);
    return [];
  }
}

function parseRecordTime(value) {
  if (typeof value !== 'string') return null;
  const m = value.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/);
  if (!m) return null;
  const frac = ((m[7] || '0') + '000000').slice(0, 3);
  let iso = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}.${frac}`;
  iso += m[8] === 'Z' ? 'Z' : m[8];
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t / 1000;
}

function extractSmsCode(text) {
  if (typeof text !== 'string') return null;
  const t = text.trim();
  if (/^\d{4,8}$/.test(t)) return t;
  if ((t.includes('小米') || t.includes('验证码')) && t.length <= 300) {
    let m = t.match(/(?:验证码|安全代码)[^0-9]{0,12}(\d{4,8})/);
    if (m) return m[1];
    m = t.match(/\b(\d{6})\b/);
    if (m) return m[1];
  }
  return null;
}

async function waitForSms(cfg, seenHashes, startedAt) {
  const timeout = Number(cfg.sms_timeout_sec || 100);
  const deadline = Date.now() + timeout * 1000;
  let lastWarn = 0;
  while (Date.now() < deadline) {
    const records = await syncclipboardHistory(cfg);
    for (const item of records) {
      if (item.type !== 'Text') continue;
      const code = extractSmsCode(item.text);
      if (!code) continue;
      const ts = parseRecordTime(item.createTime || '');
      let isNew = !seenHashes.has(item.hash);
      if (!isNew && ts !== null && ts >= startedAt - 5) isNew = true;
      if (isNew && (ts === null || ts >= startedAt - 10)) {
        LOG.info('SMS verification code received from SyncClipboard');
        return code;
      }
    }
    if (Date.now() - lastWarn > 20000) {
      LOG.info(`waiting for SMS code in SyncClipboard (${Math.max(0, Math.round((deadline - Date.now()) / 1000))}s left)...`);
      lastWarn = Date.now();
    }
    await sleep(2000);
  }
  return null;
}

// ---------------------------------------------------------------------------
// Playwright login
// ---------------------------------------------------------------------------

function buildAuthUrl(cfg) {
  const did = `ha.${cfg.uuid}`;
  const state = crypto.createHash('sha1').update(`d=${did}`, 'utf8').digest('hex');
  const params = new URLSearchParams({
    redirect_uri: cfg.redirect_url,
    client_id: String(cfg.client_id),
    response_type: 'code',
    device_id: did,
    state,
    skip_confirm: 'false',
  });
  return {
    authUrl: 'https://account.xiaomi.com/oauth2/authorize?' + params.toString(),
    state,
  };
}

async function launchBrowser(cfg, headless = true) {
  fs.mkdirSync(cfg.profile_dir, { recursive: true });
  for (const name of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
    const p = path.join(cfg.profile_dir, name);
    try { fs.unlinkSync(p); } catch (_) {}
  }
  const hostMap = `MAP homeassistant.local ${cfg.callback_host}`;
  const args = [
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--disable-blink-features=AutomationControlled',
    `--host-resolver-rules=${hostMap}`,
  ];
  const launchOptions = {
    headless,
    locale: 'zh-CN',
    viewport: { width: 1280, height: 900 },
    userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36',
    args,
  };
  const executablePath = (process.env.CHROMIUM_EXECUTABLE || '').trim();
  if (executablePath) launchOptions.executablePath = executablePath;
  return chromium.launchPersistentContext(cfg.profile_dir, launchOptions);
}

async function visibleCount(locator) {
  try {
    const n = await locator.count();
    let out = 0;
    for (let i = 0; i < n; i++) {
      if (await locator.nth(i).isVisible().catch(() => false)) out++;
    }
    return out;
  } catch (_) {
    return 0;
  }
}

async function clickVisible(locator) {
  try {
    const n = await locator.count();
    for (let i = 0; i < n; i++) {
      const el = locator.nth(i);
      if (await el.isVisible().catch(() => false)) {
        await el.click();
        return true;
      }
    }
  } catch (_) {}
  return false;
}

async function fillFirstVisible(page, selector, value) {
  try {
    const loc = page.locator(selector);
    const n = await loc.count();
    for (let i = 0; i < n; i++) {
      const el = loc.nth(i);
      if (await el.isVisible().catch(() => false)) {
        await el.fill(value);
        return true;
      }
    }
  } catch (_) {}
  return false;
}

async function saveDebugScreenshot(page, cfg, name) {
  try {
    const p = path.join(cfg.state_dir, name);
    await page.screenshot({ path: p, fullPage: true });
    LOG.info(`debug screenshot saved: ${p}`);
  } catch (err) {
    LOG.debug(`screenshot failed: ${err.message}`);
  }
}

async function clickSendCodeButton(page) {
  const deadline = Date.now() + 75000;
  while (Date.now() < deadline) {
    const candidates = [
      page.locator('button._-src-components-TicketField-sendButton'),
      page.getByRole('button', { name: /获取验证码|重新发送|发送验证码/ }),
    ];
    for (const cand of candidates) {
      try {
        const n = await cand.count();
        let cooling = false;
        for (let i = 0; i < n; i++) {
          const el = cand.nth(i);
          if (!(await el.isVisible().catch(() => false))) continue;
          const txt = (await el.innerText().catch(() => '')).trim();
          const disabled = (await el.getAttribute('disabled')) !== null;
          const cls = (await el.getAttribute('class')) || '';
          const classDisabled = cls.includes('disabled');
          const m = txt.match(/(\d+)\s*s/);
          if (disabled || classDisabled || (m && Number(m[1]) > 0)) {
            cooling = true;
            break;
          }
          LOG.info('clicking Xiaomi send-code button');
          await el.click();
          return true;
        }
        if (cooling) {
          await sleep(2000);
          break;
        }
      } catch (_) {}
    }
    await sleep(1000);
  }
  return false;
}

async function playwrightLogin(cfg, authUrl, expectedState, headless = true) {
  let callbackUrl = null;
  const callbackPath = new URL(cfg.redirect_url).pathname;

  const onRequest = (req) => {
    try {
      const u = req.url();
      if (callbackPath && u.includes(callbackPath) && u.includes('code=')) {
        callbackUrl = u;
      }
    } catch (_) {}
  };

  const currentCallback = (page) => {
    if (callbackUrl) return callbackUrl;
    try {
      const u = page.url();
      if (callbackPath && u.includes(callbackPath) && u.includes('code=')) return u;
    } catch (_) {}
    return null;
  };

  const ctx = await launchBrowser(cfg, headless);
  try {
    const pages = ctx.pages();
    const page = pages.length ? pages[0] : await ctx.newPage();
    page.on('request', onRequest);
    LOG.info('opening Xiaomi OAuth page');
    try {
      await page.goto(authUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
    } catch (err) {
      LOG.warn(`goto auth page warning: ${err.message}`);
    }
    await page.waitForTimeout(3000);

    let handledLogin = false;
    let handledTicket = false;
    let handledConsent = false;
    let lastText = '';
    const deadline = Date.now() + 240000;

    while (Date.now() < deadline) {
      const cb = currentCallback(page);
      if (cb) {
        LOG.info('OAuth callback received');
        const qs = new URL(cb).searchParams;
        const code = qs.get('code');
        const state = qs.get('state');
        if (!code) throw new Error(`callback has no code: ${cb.slice(0, 120)}`);
        if (state !== expectedState) throw new Error('OAuth state mismatch');
        return code;
      }

      // Login form
      if (!handledLogin && (await visibleCount(page.locator("input[name='account']"))) > 0) {
        handledLogin = true;
        LOG.info('filling Xiaomi account/password');
        await fillFirstVisible(page, "input[name='account']", cfg.account);
        await fillFirstVisible(page, "input[name='password']", cfg.password);
        try {
          const boxes = page.locator("input[type='checkbox']");
          const n = await boxes.count();
          for (let i = 0; i < n; i++) {
            const el = boxes.nth(i);
            if (!(await el.isChecked().catch(() => true))) {
              await el.check({ force: true }).catch(() => {});
            }
          }
        } catch (_) {}
        await sleep(300);
        if (!(await clickVisible(page.locator("button[type='submit']")))) {
          await clickVisible(page.getByRole('button', { name: '登录' }));
        }
        await page.waitForTimeout(4000);
        continue;
      }

      // SMS verification form
      if ((await visibleCount(page.locator("input[name='ticket']"))) > 0) {
        if (!handledTicket) {
          handledTicket = true;
          const records = await syncclipboardHistory(cfg);
          const seenHashes = new Set(records.map((r) => r && r.hash).filter(Boolean));
          LOG.info('Xiaomi requires SMS verification; requesting code');
          const requestedAt = Date.now() / 1000;
          if (!(await clickSendCodeButton(page))) {
            throw new Error('could not click send-code button');
          }
          const code = await waitForSms(cfg, seenHashes, requestedAt);
          if (!code) {
            await saveDebugScreenshot(page, cfg, 'last_sms_timeout.png');
            throw new Error('SMS code not found in SyncClipboard');
          }
          LOG.info('filling SMS code');
          await fillFirstVisible(page, "input[name='ticket']", code);
          if (!(await clickVisible(page.locator("button[type='submit']")))) {
            await clickVisible(page.getByRole('button', { name: '确定' }));
          }
          await page.waitForTimeout(4000);
          continue;
        }
        let text = '';
        try { text = (await page.locator('body').innerText()).slice(0, 600); } catch (_) {}
        if (text !== lastText) {
          lastText = text;
          LOG.warn(`still on verification page: ${text.replace(/\n/g, ' | ').slice(0, 300)}`);
        }
        await saveDebugScreenshot(page, cfg, 'last_sms_failed.png');
        throw new Error('SMS verification did not complete');
      }

      // Authorization consent page
      if (!handledConsent) {
        const consent = page.getByRole('button', { name: /确认授权|同意授权|授权/ });
        if ((await visibleCount(consent)) > 0) {
          handledConsent = true;
          LOG.info('clicking Xiaomi authorization consent');
          await clickVisible(consent);
          await page.waitForTimeout(3000);
          continue;
        }
      }

      let bodyText = '';
      try {
        bodyText = (await page.locator('body').innerText({ timeout: 1000 })).slice(0, 300);
      } catch (_) {}
      if (bodyText && bodyText !== lastText) {
        lastText = bodyText;
        LOG.debug(`page state: ${bodyText.replace(/\n/g, ' | ').slice(0, 220)}`);
      }
      if (['验证失败', '账号或密码', '请输入正确', '操作频繁', '滑块', '安全验证'].some((k) => bodyText.includes(k))) {
        await saveDebugScreenshot(page, cfg, 'last_error_page.png');
        throw new Error(`login page error: ${bodyText.replace(/\n/g, ' | ').slice(0, 200)}`);
      }
      await page.waitForTimeout(1500);
    }

    await saveDebugScreenshot(page, cfg, 'last_flow_timeout.png');
    throw new Error('timed out waiting for OAuth callback');
  } finally {
    try { await ctx.close(); } catch (_) {}
  }
}

// ---------------------------------------------------------------------------
// Token exchange and HA storage update
// ---------------------------------------------------------------------------

async function exchangeCode(cfg, code) {
  const data = {
    client_id: String(cfg.client_id),
    redirect_uri: cfg.redirect_url,
    code,
    device_id: `ha.${cfg.uuid}`,
  };
  const url = 'https://ha.api.io.mi.com/app/v2/ha/oauth/get_token?data=' +
    encodeURIComponent(JSON.stringify(data));
  let haVer = '2025.12.3';
  try {
    haVer = fs.readFileSync(path.join(cfg.ha_config_dir, '.HA_VERSION'), 'utf8').trim();
  } catch (_) {}
  const ua = `ha_xiaomi_home/${cfg.ha_manifest_version} hass/${haVer} (Linux/${os.release()}; ${os.arch()}; Container) client/ha.${cfg.uuid}`;
  const text = await fetchText(url, {
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': ua,
    },
  }, 30000);
  let obj;
  try { obj = JSON.parse(text); } catch (_) { throw new Error(`token response not JSON: ${text.slice(0, 200)}`); }
  if (obj.code !== 0 || !obj.result || typeof obj.result !== 'object') {
    throw new Error(`token exchange failed: ${text.slice(0, 300)}`);
  }
  const result = obj.result;
  for (const k of ['access_token', 'refresh_token', 'expires_in']) {
    if (!(k in result)) throw new Error(`token result missing ${k}`);
  }
  return result;
}

function authStoragePath(cfg) {
  return path.join(
    cfg.ha_config_dir, '.storage', 'xiaomi_home', 'miot_config',
    `${cfg.uid}_${cfg.cloud_server}.dict`,
  );
}

function readAuthStorage(cfg) {
  const p = authStoragePath(cfg);
  const raw = fs.readFileSync(p);
  if (raw.length <= 32) throw new Error('auth storage is empty');
  const body = raw.subarray(0, raw.length - 32);
  const digest = raw.subarray(raw.length - 32);
  const actual = crypto.createHash('sha256').update(body).digest();
  if (!actual.equals(digest)) throw new Error('auth storage sha256 mismatch');
  const data = JSON.parse(body.toString('utf8'));
  const st = fs.statSync(p);
  return { data, raw, mode: st.mode & 0o777, uid: st.uid, gid: st.gid, path: p };
}

function writeAuthStorage(cfg, info, data) {
  const body = Buffer.from(JSON.stringify(data), 'utf8');
  const digest = crypto.createHash('sha256').update(body).digest();
  const raw = Buffer.concat([body, digest]);
  const tmp = info.path + '.auto_login_tmp';
  const fd = fs.openSync(tmp, 'w', info.mode || 0o644);
  try {
    fs.writeSync(fd, raw);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try { fs.chownSync(tmp, info.uid, info.gid); } catch (err) { LOG.debug(`chown failed: ${err.message}`); }
  try { fs.chmodSync(tmp, info.mode || 0o644); } catch (_) {}
  fs.renameSync(tmp, info.path);
}

function backupAuthStorage(cfg, raw) {
  try {
    const bdir = path.join(cfg.state_dir, 'auth_backups');
    fs.mkdirSync(bdir, { recursive: true });
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    const name = `auth_${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.dict`;
    const pth = path.join(bdir, name);
    fs.writeFileSync(pth, raw, { mode: 0o600 });
    const files = fs.readdirSync(bdir)
      .filter((x) => x.startsWith('auth_'))
      .map((x) => path.join(bdir, x))
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    for (const old of files.slice(3)) {
      try { fs.unlinkSync(old); } catch (_) {}
    }
  } catch (err) {
    LOG.warn(`backup auth storage failed: ${err.message}`);
  }
}

// ---------------------------------------------------------------------------
// Docker / HA restart
// ---------------------------------------------------------------------------

function dockerApiRequest(cfg, method, apiPath, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(cfg.docker_socket);
    let data = Buffer.alloc(0);
    let settled = false;
    const finish = (err, result) => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch (_) {}
      err ? reject(err) : resolve(result);
    };
    socket.setTimeout(timeoutMs, () => finish(new Error('docker API timeout')));
    socket.on('error', (err) => finish(new Error(`docker socket error: ${err.message}`)));
    socket.on('connect', () => {
      const req = `${method} ${apiPath} HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`;
      socket.write(req);
    });
    socket.on('data', (chunk) => { data = Buffer.concat([data, chunk]); });
    socket.on('end', () => {
      const sep = data.indexOf('\r\n\r\n');
      if (sep < 0) return finish(new Error(`docker API invalid response: ${data.slice(0, 120).toString()}`));
      const head = data.subarray(0, sep).toString('utf8');
      const lines = head.split('\r\n');
      const status = parseInt(lines[0].split(' ')[1], 10);
      let body = data.subarray(sep + 4);
      if (head.toLowerCase().includes('transfer-encoding: chunked')) {
        const out = [];
        let raw = body;
        while (true) {
          const idx = raw.indexOf('\r\n');
          if (idx < 0) break;
          const size = parseInt(raw.subarray(0, idx).toString(), 16);
          if (!size || Number.isNaN(size)) break;
          raw = raw.subarray(idx + 2);
          out.push(raw.subarray(0, size));
          raw = raw.subarray(size + 2);
        }
        body = Buffer.concat(out);
      }
      finish(null, { status, body });
    });
  });
}

async function stopHa(cfg) {
  LOG.info(`stopping HA container ${cfg.ha_container}`);
  const res = await dockerApiRequest(cfg, 'POST', `/containers/${cfg.ha_container}/stop?t=30`, 120000);
  if (![204, 304].includes(res.status)) {
    LOG.warn(`stop container status ${res.status}: ${res.body.toString().slice(0, 200)}`);
  }
}

async function startHa(cfg) {
  LOG.info(`starting HA container ${cfg.ha_container}`);
  const res = await dockerApiRequest(cfg, 'POST', `/containers/${cfg.ha_container}/start`, 60000);
  if (![204, 304].includes(res.status)) {
    LOG.warn(`start container status ${res.status}: ${res.body.toString().slice(0, 200)}`);
  }
}

async function waitHaHttp(cfg, timeoutSec = 180) {
  const url = cfg.ha_url.replace(/\/+$/, '') + '/manifest.json';
  const deadline = Date.now() + timeoutSec * 1000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
      if (res.status === 200) return true;
    } catch (_) {}
    await sleep(3000);
  }
  return false;
}

async function verifyHaAfterStart(cfg) {
  if (!(await waitHaHttp(cfg, 180))) {
    LOG.error('HA HTTP did not come back in time');
    return false;
  }
  LOG.info('HA HTTP is back; waiting for integrations to initialise');
  for (let i = 0; i < 8; i++) {
    await sleep(10000);
    if (logHasOAuthError(cfg.ha_log_path)) {
      LOG.error('Xiaomi OAuth error still present in HA log after re-login');
      return false;
    }
  }
  return !logHasOAuthError(cfg.ha_log_path);
}

// ---------------------------------------------------------------------------
// Main flow
// ---------------------------------------------------------------------------

async function doRelogin(cfg, { dryRun = false, headless = true } = {}) {
  const { authUrl, state } = buildAuthUrl(cfg);
  const code = await playwrightLogin(cfg, authUrl, state, headless);
  LOG.info('OAuth code obtained; exchanging for tokens');
  const result = await exchangeCode(cfg, code);

  const info = readAuthStorage(cfg);
  const oldAuth = (info.data && info.data.auth_info) || {};
  if (oldAuth.openId && result.openId && oldAuth.openId !== result.openId) {
    throw new Error('authenticated Xiaomi account openId differs from configured account');
  }
  const expiresIn = Number(result.expires_in || 0);
  const newAuth = { ...result, expires_ts: Math.floor(Date.now() / 1000 + expiresIn * OAUTH_TOKEN_RATIO) };
  LOG.info(`new token received (expires_in=${expiresIn}s, refresh_token len=${(newAuth.refresh_token || '').length})`);

  if (dryRun) {
    LOG.info('dry-run: not writing storage and not restarting HA');
    return true;
  }

  const newData = { ...info.data, auth_info: newAuth };
  await stopHa(cfg);
  try {
    backupAuthStorage(cfg, info.raw);
    writeAuthStorage(cfg, info, newData);
    LOG.info('updated xiaomi_home auth storage');
  } catch (err) {
    await startHa(cfg);
    throw err;
  }
  await startHa(cfg);
  const ok = await verifyHaAfterStart(cfg);
  if (ok) LOG.info('Xiaomi Home auto re-login completed successfully');
  else LOG.error('Xiaomi Home auto re-login finished, but HA verification failed');
  return ok;
}

function parseArgs(argv) {
  const args = { config: '/app/data/config.json' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--config') args.config = argv[++i];
    else if (a === '--once') args.once = true;
    else if (a === '--force-login') args.forceLogin = true;
    else if (a === '--dry-run') args.dryRun = true;
    else if (a === '--verbose') args.verbose = true;
    else if (a === '--headful') args.headful = true;
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  verbose = !!args.verbose;
  const cfg = loadConfig(args.config);
  setupLogging(cfg.state_dir);
  const state = loadState(cfg);

  if (args.forceLogin || args.dryRun) {
    LOG.info(`manual login request (dry_run=${!!args.dryRun})`);
    try {
      const ok = await doRelogin(cfg, { dryRun: !!args.dryRun, headless: !args.headful });
      process.exit(ok ? 0 : 1);
    } catch (err) {
      LOG.error(`login failed: ${err.message}`);
      if (verbose && err.stack) console.error(err.stack);
      process.exit(1);
    }
  }

  LOG.info(`watching ${cfg.ha_log_path} for Xiaomi OAuth failures`);
  let lastAttempt = 0;
  while (true) {
    try {
      if (logHasOAuthError(cfg.ha_log_path)) {
        const now = Date.now() / 1000;
        const cooldown = Number(cfg.retry_backoff_sec || 300);
        if (now - lastAttempt >= cooldown) {
          lastAttempt = now;
          LOG.warn('detected Xiaomi OAuth failure; starting auto re-login');
          try {
            const ok = await doRelogin(cfg, { headless: !args.headful });
            if (ok) {
              state.last_success_ts = Math.floor(Date.now() / 1000);
              state.last_error = null;
              saveState(cfg, state);
            } else {
              state.last_error = 'verification failed';
              saveState(cfg, state);
            }
          } catch (err) {
            LOG.error(`auto re-login failed: ${err.message}`);
            state.last_error = err.message.slice(0, 300);
            saveState(cfg, state);
          }
        } else {
          LOG.info(`OAuth error present; next retry in ${Math.round(cooldown - (now - lastAttempt))}s`);
        }
      }
    } catch (err) {
      LOG.error(`watcher loop error: ${err.message}`);
    }
    if (args.once) return;
    await sleep(Number(cfg.check_interval_sec || 60) * 1000);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
