# autorenew_xiaomihome_token_in_hacs

[中文](README.md)

Automatically renew the OAuth token used by the official Xiaomi Home integration (`ha_xiaomi_home`) in Home Assistant, avoiding manual re-login roughly every 3 months.

## Why this project exists

The official Home Assistant **Xiaomi Home** integration authenticates with a Xiaomi account via OAuth. Xiaomi's `refresh_token` is valid for roughly **3 months** and is rotated on each refresh. When it expires, Home Assistant logs an error such as:

```text
refresh oauth info error (...), invalid http response, {"code":-6,"message":"{\"error\":96009,\"error_description\":\"invalid refresh token\" ...}"}
```

Cloud-dependent Xiaomi devices stop working and the integration must be re-authorized manually via:

> HA → Settings → Devices & Services → Xiaomi Home → Configure → authorize link → Xiaomi login → callback

This project automates that re-authorization flow with Playwright, writes the fresh tokens back into the integration storage, and restarts Home Assistant.

## How it works

1. Every 60 seconds, read the tail of `home-assistant.log` (up to 256 KB) and look for `refresh oauth info error`, `invalid refresh token`, or `96009`.
2. On failure, launch a persistent Playwright Chromium profile on the Xiaomi OAuth page:
   - If the browser session is still valid, click **确认授权** (authorize).
   - Otherwise fill in the Xiaomi account/password; if SMS verification is required, click **获取验证码** and poll SyncClipboard for up to 100 seconds for the new 6-digit code, then submit it.
3. Extract `code`/`state` from the OAuth callback URL and exchange them for new `access_token`/`refresh_token`.
4. Stop the HA container via the Docker socket, back up the auth storage, write the new tokens (keeping the exact JSON + 32-byte SHA-256 format), start HA, and verify that no OAuth error appears in the new log.
5. On failure, save debug screenshots and retry every 5 minutes.

## Dependencies

- Home Assistant with the official Xiaomi Home custom integration (`XiaoMi/ha_xiaomi_home`)
- Node.js >= 20, `playwright-core` 1.58.0, and Chromium
- **SyncClipboard** ([https://github.com/Jeric-X/SyncClipboard](https://github.com/Jeric-X/SyncClipboard)):
  - On iPhone, use the iOS Shortcut provided by the SyncClipboard project to sync Xiaomi SMS verification codes to the SyncClipboard server.
  - This tool reads the latest code via `POST /api/history/query` with HTTP Basic Auth.
- Access to `/var/run/docker.sock` to stop/start the HA container
- Read/write access to the HA config directory (`.storage/xiaomi_home/miot_config/<uid>_<cloud_server>.dict`)
- Use the Xiaomi account with only one HA instance to avoid competing refresh tokens

## OAuth callback note

Xiaomi's OAuth client only accepts `homeassistant.local` as the `redirect_uri` host; using a LAN IP directly fails with `invalid redirect uri`. Therefore:

- `redirect_url`: `http://homeassistant.local:8123/api/webhook/<virtual_did>`
- `callback_host`: the actual LAN IP of the HA host

Chromium is launched with:

```text
--host-resolver-rules=MAP homeassistant.local <callback_host>
```

so the callback request is actually sent to `<callback_host>:8123`. The script extracts the code/state from the browser request URL and exchanges them directly, so it does not depend on an active HA config flow (HA returning an empty 200 for an unknown webhook is fine).

## Configuration

Copy `config.example.json` to `config.json`, set permissions to `600`, and fill in the fields described in the Chinese table above:

- `account`, `password`: Xiaomi account credentials
- `uuid`, `virtual_did`, `uid`, `cloud_server`: from the `xiaomi_home` entry `data` in HA's `.storage/core.config_entries`
- `redirect_url`, `callback_host`: OAuth callback URL and actual LAN IP
- `syncclipboard_url`, `syncclipboard_username`, `syncclipboard_password`: SyncClipboard server and Basic Auth credentials
- `ha_config_dir`, `ha_container`, `ha_url`, `docker_socket`: Home Assistant / Docker connection details
- `state_dir`, `profile_dir`, `check_interval_sec`, `sms_timeout_sec`, `retry_backoff_sec`, `ha_manifest_version`: behavior tuning

## Running

With Node.js:

```bash
cp config.example.json config.json
chmod 600 config.json
npm install
npx playwright install chromium
npm run dry-run   # test login and token exchange without modifying HA
npm start         # run the log watcher
```

With Docker, mount the script/config directory as `/app/data`, the HA config as `/config`, and `/var/run/docker.sock`; see the Chinese Docker example command above. If `playwright-core` is not in the default Node resolution path, set `PLAYWRIGHT_CORE_PATH`.

## Useful commands

```bash
node xiaomi_auto_login.cjs --config ./config.json --once
node xiaomi_auto_login.cjs --config ./config.json --force-login --verbose
node xiaomi_auto_login.cjs --config ./config.json --force-login --headful --verbose
```

## Security

- `config.json` stores plaintext credentials; keep it `chmod 600` and never commit it.
- `browser_profile/` contains login cookies; `auth_backups/` contains tokens.
- Mounting the Docker socket grants root-equivalent host access; run only on a trusted host.
- Update `config.json` if you change the Xiaomi or SyncClipboard password.

## Limitations

- Interactive captcha/slider risk-control challenges cannot be solved automatically; the script saves a screenshot and retries every 5 minutes.
- If no new verification code appears in SyncClipboard within `sms_timeout_sec`, the attempt fails and retries later.
- Re-authorization briefly stops and starts the HA container (about one minute).
- Tested with Xiaomi Home `v0.5.0`, HA `2025.12.3`, and mainland China (`cloud_server: cn`); other regions may need a different token API host.
- SMS verification is only needed after the browser login session expires; otherwise the script reuses the stored session and just clicks authorize.
