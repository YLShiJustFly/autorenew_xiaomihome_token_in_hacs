# autorenew_xiaomihome_token_in_hacs

自动续期 Home Assistant 小米官方集成（Xiaomi Home / `ha_xiaomi_home`）的 OAuth token，避免大约每 3 个月手动重新登录一次。

中文为主文档，English version below.

---

## 中文

### 为什么需要这个项目

Home Assistant 的 Xiaomi Home 集成通过小米账号 OAuth 接入。小米的 `refresh_token` 有效期约 **3 个月**，并且每次刷新会轮换。过期后 HA 日志会出现类似：

```text
refresh oauth info error (...), invalid http response, {"code":-6,"message":"{\"error\":96009,\"error_description\":\"invalid refresh token\" ...}"}
```

此时云端设备（如红外子设备、音箱云功能等）会失效，需要重新授权。手动流程是：

> HA → 设置 → 设备与服务 → Xiaomi Home → 配置 → 点击授权链接 → 登录小米账号 → 授权回调

这个项目通过 Playwright 自动走完重新授权流程，并把新 token 写回 HA 集成存储，然后重启 HA 生效。

### 工作流程

1. 每 60 秒读取当前 `home-assistant.log` 末尾（最多 256KB），检测是否出现 `refresh oauth info error`、`invalid refresh token` 或 `96009`
2. 检测到失效后启动 Playwright Chromium（持久化 `browser_profile`）打开小米 OAuth 授权页：
   - 浏览器登录态仍然有效：直接点击“确认授权”
   - 登录态失效：自动填写小米账号密码；如果需要短信验证，点击“获取验证码”，然后轮询 SyncClipboard，最长等待 100 秒读取新到的 6 位验证码并填入
3. 从回调 URL 中取出 `code` / `state`，调用小米 token 接口换取新的 `access_token` / `refresh_token`
4. 通过 Docker socket 停止 HA 容器 → 备份原认证存储 → 写入新 token（保持原文件格式：JSON + 32 字节 SHA-256）→ 启动 HA 容器 → 验证 HA 启动后日志不再有 OAuth 错误
5. 登录失败会保存调试截图，并每 5 分钟重试

### 依赖

- Home Assistant 及官方 Xiaomi Home 自定义集成（`XiaoMi/ha_xiaomi_home`）
- Node.js >= 20、`playwright-core` 1.58.0 及 Chromium 浏览器
- **SyncClipboard**（[https://github.com/Jeric-X/SyncClipboard](https://github.com/Jeric-X/SyncClipboard)）：
  - 手机侧使用 SyncClipboard 项目提供的 iOS 快捷指令，把小米验证码短信同步到 SyncClipboard 服务端
  - 本项目通过 SyncClipboard HTTP API（`POST /api/history/query`，HTTP Basic Auth）读取最新验证码
- 能访问 `/var/run/docker.sock`（用于停止/启动 HA 容器）
- 对 HA 配置目录有读写权限（更新 `.storage/xiaomi_home/miot_config/<uid>_<cloud_server>.dict`）
- 同一个小米账号只在一个 HA 实例中使用，避免多实例争抢 refresh token

### OAuth 回调地址说明

小米 OAuth 客户端只接受 `homeassistant.local` 作为 `redirect_uri` 主机名；如果直接写成局域网 IP，会被小米拒绝并返回 `invalid redirect uri`。

因此配置中：

- `redirect_url`：`http://homeassistant.local:8123/api/webhook/<virtual_did>`
- `callback_host`：HA 实际所在的局域网 IP

脚本启动 Chromium 时添加：

```text
--host-resolver-rules=MAP homeassistant.local <callback_host>
```

这样授权完成后的回调请求实际会发往 `<callback_host>:8123`。脚本从浏览器请求 URL 中提取 `code` 和 `state`，自行调用 token 接口，不依赖 HA 当时存在活跃的 config flow（HA 对未知 webhook 返回 200 空响应即可）。

### 配置

复制 `config.example.json` 为 `config.json`，设置权限 `600`，然后填写：

| 字段 | 说明 |
| --- | --- |
| `account` / `password` | 小米账号和密码 |
| `uuid` / `virtual_did` / `uid` / `cloud_server` | 来自 HA `.storage/core.config_entries` 中 `xiaomi_home` 条目 |
| `redirect_url` | 小米 OAuth 回调 webhook URL，保持 `homeassistant.local` 主机名 |
| `callback_host` | HA 所在机的局域网 IP |
| `syncclipboard_url` / `syncclipboard_username` / `syncclipboard_password` | SyncClipboard 服务地址和 Basic Auth 凭据 |
| `ha_config_dir` | 容器内 HA 配置目录，例如 `/config` |
| `ha_container` | HA 容器名，例如 `homeassistant` |
| `ha_url` | HA 访问地址，例如 `http://192.168.1.100:8123` |
| `docker_socket` | Docker socket 挂载路径，例如 `/var/run/docker.sock` |
| `state_dir` / `profile_dir` | 运行状态和持久浏览器 profile 目录 |
| `check_interval_sec` | 日志轮询间隔，默认 60 秒 |
| `sms_timeout_sec` | 等待短信验证码超时，默认 100 秒 |
| `retry_backoff_sec` | 失败后重试间隔，默认 300 秒 |
| `ha_manifest_version` | 仅用于构造小米接口 User-Agent，默认 `v0.5.0` |

获取 `uuid`、`virtual_did`、`uid`、`cloud_server`：在 HA 配置目录的 `.storage/core.config_entries` 中查找 `"domain":"xiaomi_home"` 的条目，读取其 `data` 字段；`redirect_url` 一般就是该条目的 `oauth_redirect_url`。

### 运行

#### 方式一：Node.js 直接运行

```bash
cp config.example.json config.json
chmod 600 config.json
npm install
npx playwright install chromium
npm run dry-run   # 只测试登录和换 token，不修改 HA
npm start         # 常驻监听 HA 日志
```

#### 方式二：Docker（示例）

```bash
docker run -d --name xiaomi-auto-login \
  --restart unless-stopped \
  --user 0:0 \
  --no-healthcheck \
  -e PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
  -e TZ=Asia/Shanghai \
  -v /path/to/xiaomi_auto_login:/app/data \
  -v /path/to/homeassistant/config:/config \
  -v /var/run/docker.sock:/var/run/docker.sock \
  --entrypoint node \
  <node-image-with-playwright-core-and-chromium> \
  /app/data/xiaomi_auto_login.cjs --config /app/data/config.json
```

说明：

- 宿主机目录 `/path/to/xiaomi_auto_login` 中需要放 `xiaomi_auto_login.cjs`、`config.json`，并作为 `/app/data` 挂载
- 如果镜像中 `playwright-core` 不在 Node 默认解析路径，可加 `-e PLAYWRIGHT_CORE_PATH=/path/to/node_modules/playwright-core`
- 容器以 root 运行以便访问 Docker socket 和 HA 配置目录；请只在可信主机上使用

### 常用命令

```bash
# 只检查一次日志
node xiaomi_auto_login.cjs --config ./config.json --once

# 强制走一次完整登录：会发送短信验证码（如果需要）、更新 HA 存储并重启 HA
node xiaomi_auto_login.cjs --config ./config.json --force-login --verbose

# 调试：显示浏览器窗口（需要图形环境）
node xiaomi_auto_login.cjs --config ./config.json --force-login --headful --verbose
```

### 日志与状态文件

`state_dir` 中会生成：

- `auto_login.log`：运行日志（自动轮转）
- `state.json`：最近成功/失败状态
- `auth_backups/`：每次覆盖前的 HA 认证存储备份（包含 token，注意保密）
- `browser_profile/`：Playwright 持久化浏览器登录态（包含 Cookie，注意保密）
- `last_*.png`：失败时的调试截图

### 安全注意事项

- `config.json` 包含明文小米账号密码和 SyncClipboard 密码，务必 `chmod 600`，不要提交到 Git
- `browser_profile/` 和 `auth_backups/` 包含登录 Cookie 或 token，同样不要泄露
- 挂载 Docker socket 等同于宿主机 root 权限，请只在可信环境使用
- 如果修改了小米或 SyncClipboard 密码，需要同步修改 `config.json`
- 验证码从 SyncClipboard 读取，不会写入日志

### 已知限制

- 如果小米登录页触发图形验证码/滑块风控，脚本无法自动通过，会保存截图并每 5 分钟重试，需要人工介入一次
- `sms_timeout_sec` 内 SyncClipboard 没收到新验证码则本次失败并重试
- 脚本会在重新授权时短暂停止并启动 HA 容器（约 1 分钟）
- 目前仅在 Xiaomi Home 集成 `v0.5.0`、HA `2025.12.3`、中国大陆区（`cloud_server: cn`）下验证；其他区域可能需要相应调整 token API host
- 浏览器登录态未过期时不需要短信验证码；过期后会自动回退到账号密码 + SyncClipboard 验证码流程

---

## English

### Why this project exists

The official Home Assistant **Xiaomi Home** integration authenticates with a Xiaomi account via OAuth. Xiaomi's `refresh_token` is valid for roughly **3 months** and is rotated on each refresh. When it expires, Home Assistant logs an error such as:

```text
refresh oauth info error (...), invalid http response, {"code":-6,"message":"{\"error\":96009,\"error_description\":\"invalid refresh token\" ...}"}
```

Cloud-dependent Xiaomi devices stop working and the integration must be re-authorized manually via:

> HA → Settings → Devices & Services → Xiaomi Home → Configure → authorize link → Xiaomi login → callback

This project automates that re-authorization flow with Playwright, writes the fresh tokens back into the integration storage, and restarts Home Assistant.

### How it works

1. Every 60 seconds, read the tail of `home-assistant.log` (up to 256 KB) and look for `refresh oauth info error`, `invalid refresh token`, or `96009`.
2. On failure, launch a persistent Playwright Chromium profile on the Xiaomi OAuth page:
   - If the browser session is still valid, click **确认授权** (authorize).
   - Otherwise fill in the Xiaomi account/password; if SMS verification is required, click **获取验证码** and poll SyncClipboard for up to 100 seconds for the new 6-digit code, then submit it.
3. Extract `code`/`state` from the OAuth callback URL and exchange them for new `access_token`/`refresh_token`.
4. Stop the HA container via the Docker socket, back up the auth storage, write the new tokens (keeping the exact JSON + 32-byte SHA-256 format), start HA, and verify that no OAuth error appears in the new log.
5. On failure, save debug screenshots and retry every 5 minutes.

### Dependencies

- Home Assistant with the official Xiaomi Home custom integration (`XiaoMi/ha_xiaomi_home`)
- Node.js >= 20, `playwright-core` 1.58.0, and Chromium
- **SyncClipboard** ([https://github.com/Jeric-X/SyncClipboard](https://github.com/Jeric-X/SyncClipboard)):
  - On iPhone, use the iOS Shortcut provided by the SyncClipboard project to sync Xiaomi SMS verification codes to the SyncClipboard server.
  - This tool reads the latest code via `POST /api/history/query` with HTTP Basic Auth.
- Access to `/var/run/docker.sock` to stop/start the HA container
- Read/write access to the HA config directory (`.storage/xiaomi_home/miot_config/<uid>_<cloud_server>.dict`)
- Use the Xiaomi account with only one HA instance to avoid competing refresh tokens

### OAuth callback note

Xiaomi's OAuth client only accepts `homeassistant.local` as the `redirect_uri` host; using a LAN IP directly fails with `invalid redirect uri`. Therefore:

- `redirect_url`: `http://homeassistant.local:8123/api/webhook/<virtual_did>`
- `callback_host`: the actual LAN IP of the HA host

Chromium is launched with:

```text
--host-resolver-rules=MAP homeassistant.local <callback_host>
```

so the callback request is actually sent to `<callback_host>:8123`. The script extracts the code/state from the browser request URL and exchanges them directly, so it does not depend on an active HA config flow (HA returning an empty 200 for an unknown webhook is fine).

### Configuration

Copy `config.example.json` to `config.json`, set permissions to `600`, and fill in the fields described in the Chinese table above:

- `account`, `password`: Xiaomi account credentials
- `uuid`, `virtual_did`, `uid`, `cloud_server`: from the `xiaomi_home` entry `data` in HA's `.storage/core.config_entries`
- `redirect_url`, `callback_host`: OAuth callback URL and actual LAN IP
- `syncclipboard_url`, `syncclipboard_username`, `syncclipboard_password`: SyncClipboard server and Basic Auth credentials
- `ha_config_dir`, `ha_container`, `ha_url`, `docker_socket`: Home Assistant / Docker connection details
- `state_dir`, `profile_dir`, `check_interval_sec`, `sms_timeout_sec`, `retry_backoff_sec`, `ha_manifest_version`: behavior tuning

### Running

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

### Useful commands

```bash
node xiaomi_auto_login.cjs --config ./config.json --once
node xiaomi_auto_login.cjs --config ./config.json --force-login --verbose
node xiaomi_auto_login.cjs --config ./config.json --force-login --headful --verbose
```

### Security

- `config.json` stores plaintext credentials; keep it `chmod 600` and never commit it.
- `browser_profile/` contains login cookies; `auth_backups/` contains tokens.
- Mounting the Docker socket grants root-equivalent host access; run only on a trusted host.
- Update `config.json` if you change the Xiaomi or SyncClipboard password.

### Limitations

- Interactive captcha/slider risk-control challenges cannot be solved automatically; the script saves a screenshot and retries every 5 minutes.
- If no new verification code appears in SyncClipboard within `sms_timeout_sec`, the attempt fails and retries later.
- Re-authorization briefly stops and starts the HA container (about one minute).
- Tested with Xiaomi Home `v0.5.0`, HA `2025.12.3`, and mainland China (`cloud_server: cn`); other regions may need a different token API host.
- SMS verification is only needed after the browser login session expires; otherwise the script reuses the stored session and just clicks authorize.
