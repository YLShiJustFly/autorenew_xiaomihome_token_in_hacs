# autorenew_xiaomihome_token_in_hacs

[中文](README.md)

Automatically renew the OAuth token used by the official Xiaomi Home integration (`ha_xiaomi_home`) in Home Assistant, avoiding manual re-login roughly every 3 months. Turnkey setup: `docker compose up -d --build` builds the auto-login service and starts a SyncClipboard Server alongside it.

## Features

- **Turnkey**: one `docker compose up -d --build` starts both the auto-login service and SyncClipboard Server
- **Auto-detects HA config**: reads `uid` / `uuid` / `virtual_did` / `cloud_server` from the `xiaomi_home` entry in HA's `.storage/core.config_entries`
- **Reuses browser login**: a persistent Playwright Chromium profile; while the session is valid it only clicks “确认授权” and needs no SMS code
- **Handles SMS verification**: when the browser session expires it fills account/password and, if SMS verification is requested, reads the latest code from SyncClipboard
- **Updates and restarts HA**: after getting new tokens it backs up and updates xiaomi_home auth storage, restarts the HA container, and verifies the log is clean
- **Credentials isolated**: Xiaomi and SyncClipboard credentials live only in `.env`, never in git

## Requirements

- Docker & Docker Compose (Compose v2)
- A running Home Assistant (container name defaults to `homeassistant`) with the official Xiaomi Home integration (`XiaoMi/ha_xiaomi_home`) installed and configured
- Read/write access to the HA config directory and `/var/run/docker.sock` on the host
- SyncClipboard installed on your phone with SMS verification-code sync configured (see below)
- Tested with Xiaomi Home `v0.5.0`, HA `2025.12.3`, and mainland China (`cloud_server: cn`)

## Quick Start

```bash
git clone https://github.com/YLShiJustFly/autorenew_xiaomihome_token_in_hacs.git
cd autorenew_xiaomihome_token_in_hacs
cp .env.example .env
```

Edit `.env` with at least:

```dotenv
XIAOMI_ACCOUNT=your_xiaomi_account
XIAOMI_PASSWORD=your_xiaomi_password
HA_CONFIG_DIR=/path/to/homeassistant/config
HA_URL=http://192.168.1.100:8123
CALLBACK_HOST=192.168.1.100
HA_CONTAINER=homeassistant
SYNCCLIPBOARD_USERNAME=your_syncclipboard_username
SYNCCLIPBOARD_PASSWORD=your_syncclipboard_password
```

Start the stack:

```bash
docker compose up -d --build
```

On first start it will:

- Build the `xiaomi-auto-login` image (Node, Chromium and `playwright-core` installed from China mirrors by default)
- Start the `syncclipboard` server on `${SYNCCLIPBOARD_PORT:-5033}` with data in `./syncclipboard-data`
- Generate `./data/config.json` from `.env` plus the mounted HA config, then start watching the HA log

Check status and logs:

```bash
docker compose ps
docker compose logs -f xiaomi-auto-login
```

### Useful commands

```bash
# Login and exchange tokens once; do not modify or restart HA
docker compose run --rm xiaomi-auto-login --dry-run --verbose

# Force a full re-login: update HA storage and restart HA
docker compose run --rm xiaomi-auto-login --force-login --verbose

# Check the HA log once
docker compose run --rm xiaomi-auto-login --once --verbose
```

## Configuration

`docker-compose.yml` reads `.env`; `prepare_config.cjs` generates `/app/data/config.json` (mode 600) on every start.

| Variable | Required | Description |
| --- | --- | --- |
| `XIAOMI_ACCOUNT` / `XIAOMI_PASSWORD` | yes | Xiaomi account credentials |
| `HA_CONFIG_DIR` | yes | Host path to HA config directory containing `.storage/core.config_entries` |
| `HA_URL` | yes | HA LAN URL, e.g. `http://192.168.1.100:8123` |
| `CALLBACK_HOST` | no | HA host LAN IP; defaults to the hostname of `HA_URL` |
| `HA_CONTAINER` | no | HA container name, default `homeassistant` |
| `SYNCCLIPBOARD_USERNAME` / `SYNCCLIPBOARD_PASSWORD` | yes | SyncClipboard server credentials; use the same on the phone |
| `SYNCCLIPBOARD_PORT` | no | Host port for SyncClipboard, default `5033` |
| `SYNCCLIPBOARD_IMAGE` | no | SyncClipboard image, default `jericx/syncclipboard-server:latest` |
| `SYNCCLIPBOARD_URL` | no | URL used by the script to read codes; default `http://syncclipboard:5033` inside compose |
| `XIAOMI_UID` | no | Select an account if multiple Xiaomi Home entries exist |
| `XIAOMI_UUID` / `XIAOMI_VIRTUAL_DID` / `CLOUD_SERVER` | no | Normally auto-detected; override only for troubleshooting |
| `OAUTH_REDIRECT_URL` | no | Defaults to `http://homeassistant.local:8123/api/webhook/<virtual_did>` |
| `CHECK_INTERVAL_SEC` | no | Log polling interval, default 60 seconds |
| `SMS_TIMEOUT_SEC` | no | SMS code timeout, default 100 seconds |
| `RETRY_BACKOFF_SEC` | no | Retry delay after failure, default 300 seconds |
| `BASE_IMAGE` / `NPM_REGISTRY` | no | Build base image / npm registry, defaults use China mirrors |

If multiple Xiaomi Home config entries exist, startup logs list their uids; put the desired `XIAOMI_UID` in `.env`.

## Phone setup (SyncClipboard)

The auto-login service depends on **SyncClipboard** to sync the Xiaomi SMS verification code. This project bundles SyncClipboard Server in compose, so no separate server deployment is required.

1. **Install SyncClipboard on your phone**: see [https://syncclipboard.top/mobile/](https://syncclipboard.top/mobile/)
2. **Configure the server**:
   - Same LAN: `http://<NAS/LAN IP>:5033`
   - External access: point Cloudflare Tunnel / reverse proxy to `http://localhost:5033` (cloudflared is not included in this repo)
   - Username/password: use `SYNCCLIPBOARD_USERNAME` / `SYNCCLIPBOARD_PASSWORD` from `.env`
3. **Enable SMS verification-code sync**: see [https://syncclipboard.top/mobile/sms.html](https://syncclipboard.top/mobile/sms.html)
   - **Android**: enable “Settings → Sync and History → Auto upload SMS verification codes” and allow SyncClipboard to receive SMS
   - **iPhone**: use an iOS Shortcut + Automation; detailed steps and caveats are in [https://github.com/Jeric-X/SyncClipboard/discussions/60](https://github.com/Jeric-X/SyncClipboard/discussions/60)
     - Import the SyncClipboard iOS shortcut (e.g. “Clipboard EX”) and run it from Automation → “When a message arrives”
     - The regex version in the discussion can extract the code; note a stray space in the original regex can miss 4-digit codes
     - If auto-upload is flaky on newer iOS, try disabling unknown-sender filtering or recreating the automation
4. After an SMS arrives, confirm SyncClipboard uploads the code as text to the server. The script polls `POST /api/history/query` (HTTP Basic Auth) for the newest 6-digit code and never logs the code.

## How it works

1. `xiaomi-auto-login` reads the tail of `/config/home-assistant.log` (up to 256 KB) every 60 seconds and looks for `refresh oauth info error`, `invalid refresh token`, or `96009`
2. On failure it launches Playwright Chromium with the persistent profile in `./data/browser_profile`:
   - Valid browser session: clicks “确认授权” directly
   - Expired session: fills account/password; if SMS verification appears, clicks “获取验证码”, polls SyncClipboard for up to 100 seconds, and submits the new code
3. Extracts `code` / `state` from the callback URL and exchanges them for new `access_token` / `refresh_token`
4. Stops the HA container via the Docker socket, backs up the old storage, writes the new tokens (keeping the JSON + 32-byte SHA-256 format), starts HA, and verifies that the new log has no OAuth error
5. On failure it saves a debug screenshot to `./data/last_*.png` and retries every 5 minutes

## OAuth callback note

Xiaomi's OAuth client only accepts `homeassistant.local` as the `redirect_uri` host; a LAN IP is rejected with `invalid redirect uri`. Therefore:

- `redirect_url` is `http://homeassistant.local:8123/api/webhook/<virtual_did>`
- `CALLBACK_HOST` is the actual HA LAN IP
- Chromium is launched with `--host-resolver-rules=MAP homeassistant.local <CALLBACK_HOST>`, so the callback request is sent to `<CALLBACK_HOST>:8123`
- The script extracts `code` / `state` from the browser request URL and exchanges them directly, independent of any active HA config flow

## Files

```text
autorenew_xiaomihome_token_in_hacs/
├── Dockerfile               # Builds xiaomi-auto-login image
├── docker-compose.yml       # xiaomi-auto-login + syncclipboard server
├── entrypoint.sh            # Generates config and starts the script
├── prepare_config.cjs       # Generates config.json from .env + HA config
├── xiaomi_auto_login.cjs    # Main script (Playwright login + token exchange + HA restart)
├── package.json
├── config.example.json      # Optional config example for standalone Node usage
├── .env.example
├── .dockerignore
├── .gitignore
├── LICENSE
├── README.md                # Chinese
└── README_EN.md             # English
```

Runtime directories (gitignored):

- `./data/`: generated `config.json`, `auto_login.log`, `browser_profile/`, `auth_backups/`, `state.json`, failure screenshots
- `./syncclipboard-data/`: SyncClipboard Server data (`history.db`, etc.)

## Standalone Node.js (optional)

Without Docker:

```bash
cp config.example.json config.json
chmod 600 config.json
npm install
# With system Chromium: CHROMIUM_EXECUTABLE=/usr/bin/chromium
# Or use Playwright Chromium: npx playwright install chromium (do not set CHROMIUM_EXECUTABLE)
node xiaomi_auto_login.cjs --config ./config.json --dry-run --verbose
node xiaomi_auto_login.cjs --config ./config.json
```

## Security

- `.env` and generated `data/config.json` contain plaintext Xiaomi/SyncClipboard passwords. They are gitignored; keep permissions 600 and never commit or share them.
- `data/browser_profile/` contains login cookies; `data/auth_backups/` contains HA tokens. Protect them.
- Mounting the Docker socket grants root-equivalent host access; run only on a trusted host.
- If you change a Xiaomi or SyncClipboard password, update `.env` and run `docker compose up -d` to regenerate config.
- Passwords and verification codes are never written to logs.

## Limitations

- Interactive captcha/slider risk-control challenges cannot be solved automatically; the script saves a screenshot and retries every 5 minutes.
- If no new verification code appears in SyncClipboard within `SMS_TIMEOUT_SEC`, the attempt fails and retries later.
- Re-authorization briefly stops and starts the HA container (about one minute).
- Use the Xiaomi account with only one HA instance to avoid competing refresh tokens.
- Only mainland China (`cloud_server: cn`) is tested; other regions may need a different token API host.

## Acknowledgements

- Special thanks to **[SyncClipboard](https://github.com/Jeric-X/SyncClipboard)** by [Jeric-X](https://github.com/Jeric-X): this project relies on SyncClipboard Server to sync Xiaomi SMS verification codes and uses its mobile / iOS Shortcuts approach for automated login.
- [SyncClipboard mobile docs](https://syncclipboard.top/mobile/)
- [SyncClipboard SMS verification-code sync docs](https://syncclipboard.top/mobile/sms.html)
- [SyncClipboard iOS Shortcuts discussion #60](https://github.com/Jeric-X/SyncClipboard/discussions/60)
