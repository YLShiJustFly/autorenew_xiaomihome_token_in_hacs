#!/usr/bin/env node
'use strict';

/**
 * Build /app/data/config.json from container environment variables.
 *
 * HA-specific values (uid, uuid, virtual_did, cloud_server) are auto-detected
 * from the mounted Home Assistant config directory so the compose setup only
 * needs a small .env file.
 */

const fs = require('fs');
const path = require('path');

const CONFIG_DIR = process.env.HA_CONFIG_DIR_IN_CONTAINER || '/config';
const DATA_DIR = process.env.STATE_DIR || '/app/data';
const OUT_PATH = path.join(DATA_DIR, 'config.json');

function fail(msg) {
  console.error(`[prepare_config] ERROR: ${msg}`);
  process.exit(1);
}

function requireEnv(name) {
  const v = (process.env[name] || '').trim();
  if (!v) fail(`missing required environment variable ${name} (see .env.example)`);
  return v;
}

function optionalEnv(name, fallback = '') {
  const v = process.env[name];
  return (v === undefined || v === null ? fallback : String(v)).trim();
}

function intEnv(name, fallback) {
  const v = optionalEnv(name, '');
  if (!v) return fallback;
  const n = parseInt(v, 10);
  if (!Number.isFinite(n) || n <= 0) fail(`${name} must be a positive integer, got "${v}"`);
  return n;
}

function readJson(file, label) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    fail(`cannot read ${label} at ${file}: ${err.message}`);
  }
}

function findXiaomiEntry() {
  const entriesPath = path.join(CONFIG_DIR, '.storage', 'core.config_entries');
  if (!fs.existsSync(entriesPath)) {
    fail(
      `cannot find Home Assistant config entries at ${entriesPath}. ` +
      'Check HA_CONFIG_DIR / the /config volume mount.'
    );
  }
  const store = readJson(entriesPath, 'HA core.config_entries');
  let entries = (((store || {}).data || {}).entries || []).filter(
    (e) => e.domain === 'xiaomi_home'
  );
  if (!entries.length) {
    fail(
      'no xiaomi_home integration entry found in HA core.config_entries. ' +
      'Add the Xiaomi Home integration in Home Assistant first.'
    );
  }
  const wantedUid = optionalEnv('XIAOMI_UID', '');
  if (wantedUid) {
    entries = entries.filter((e) => String(((e.data || {}).uid) || '') === wantedUid);
    if (!entries.length) fail(`no xiaomi_home entry with uid ${wantedUid}`);
  }
  if (entries.length > 1) {
    const uids = entries.map((e) => String(((e.data || {}).uid) || '?')).join(', ');
    fail(
      `found multiple xiaomi_home entries (uids: ${uids}); set XIAOMI_UID in .env to choose one`
    );
  }
  return entries[0].data || {};
}

function main() {
  const account = requireEnv('XIAOMI_ACCOUNT');
  const password = requireEnv('XIAOMI_PASSWORD');
  const haUrlRaw = requireEnv('HA_URL').replace(/\/+$/, '');
  let haUrl;
  try {
    haUrl = new URL(haUrlRaw);
  } catch (err) {
    fail(`HA_URL is not a valid URL: ${haUrlRaw}`);
  }
  if (!['http:', 'https:'].includes(haUrl.protocol)) {
    fail(`HA_URL must start with http:// or https://: ${haUrlRaw}`);
  }

  const syncUrl = optionalEnv('SYNCCLIPBOARD_URL', 'http://syncclipboard:5033').replace(/\/+$/, '');
  const syncUser = requireEnv('SYNCCLIPBOARD_USERNAME');
  const syncPass = requireEnv('SYNCCLIPBOARD_PASSWORD');

  const entry = findXiaomiEntry();
  const uid = optionalEnv('XIAOMI_UID', String(entry.uid || ''));
  const uuid = optionalEnv('XIAOMI_UUID', String(entry.uuid || ''));
  const virtualDid = optionalEnv('XIAOMI_VIRTUAL_DID', String(entry.virtual_did || ''));
  const cloudServer = optionalEnv('CLOUD_SERVER', String(entry.cloud_server || 'cn'));

  for (const [k, v] of Object.entries({ uid, uuid, virtual_did: virtualDid })) {
    if (!v) fail(`could not determine ${k} from HA config or .env; set it explicitly`);
  }

  let callbackHost = optionalEnv('CALLBACK_HOST', '');
  if (!callbackHost) callbackHost = haUrl.hostname;
  if (['localhost', '127.0.0.1', '::1'].includes(callbackHost)) {
    console.warn(
      '[prepare_config] WARNING: callback host is localhost/127.0.0.1; ' +
      'inside the container this will not reach Home Assistant. Set CALLBACK_HOST to the LAN IP.'
    );
  }

  // Xiaomi only accepts homeassistant.local as the redirect host, so keep the
  // canonical URL in redirect_url and let Chromium map it to callbackHost.
  const redirectUrl = optionalEnv(
    'OAUTH_REDIRECT_URL',
    `http://homeassistant.local:8123/api/webhook/${virtualDid}`
  );

  let manifestVersion = optionalEnv('HA_MANIFEST_VERSION', '');
  if (!manifestVersion) {
    try {
      const manifest = JSON.parse(
        fs.readFileSync(
          path.join(CONFIG_DIR, 'custom_components', 'xiaomi_home', 'manifest.json'),
          'utf8'
        )
      );
      manifestVersion = String(manifest.version || '');
    } catch (_) {}
  }
  if (!manifestVersion) manifestVersion = 'v0.5.0';

  const cfg = {
    account,
    password,
    uuid,
    virtual_did: virtualDid,
    uid,
    cloud_server: cloudServer,
    client_id: '2882303761520251711',
    redirect_url: redirectUrl,
    callback_host: callbackHost,
    syncclipboard_url: syncUrl,
    syncclipboard_username: syncUser,
    syncclipboard_password: syncPass,
    ha_config_dir: CONFIG_DIR,
    ha_container: optionalEnv('HA_CONTAINER', 'homeassistant'),
    ha_url: haUrlRaw,
    docker_socket: optionalEnv('DOCKER_SOCKET', '/var/run/docker.sock'),
    state_dir: DATA_DIR,
    profile_dir: path.join(DATA_DIR, 'browser_profile'),
    check_interval_sec: intEnv('CHECK_INTERVAL_SEC', 60),
    sms_timeout_sec: intEnv('SMS_TIMEOUT_SEC', 100),
    retry_backoff_sec: intEnv('RETRY_BACKOFF_SEC', 300),
    ha_manifest_version: manifestVersion,
  };

  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = OUT_PATH + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, OUT_PATH);

  console.log(
    '[prepare_config] wrote config.json: ' +
    `uid=${uid}, cloud_server=${cloudServer}, ` +
    `callback_host=${callbackHost}, syncclipboard=${syncUrl}`
  );
}

main();
