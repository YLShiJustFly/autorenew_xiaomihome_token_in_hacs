# autorenew_xiaomihome_token_in_hacs

[English](README_EN.md)

自动续期 Home Assistant 小米官方集成（Xiaomi Home / `ha_xiaomi_home`）的 OAuth token，避免大约每 3 个月手动重新登录一次。开箱即用：进入项目目录执行 `docker compose up -d --build`，会同时编译自动续期服务并拉起 SyncClipboard Server。

## 特性

- **开箱即用**：一条 `docker compose up -d --build` 同时启动自动续期服务和 SyncClipboard Server
- **自动读取 HA 配置**：从 HA `.storage/core.config_entries` 自动识别 `xiaomi_home` 条目的 `uid` / `uuid` / `virtual_did` / `cloud_server`，不用手动抄
- **复用浏览器登录态**：Playwright 持久化 Chromium profile，登录态还在时只点“确认授权”，不需要短信验证码
- **自动处理短信验证码**：登录态失效时自动填账号密码；需要短信验证时从 SyncClipboard 读取最新验证码
- **自动更新并重启 HA**：检测到 HA 日志出现 OAuth 失效后，自动换新 token、备份并写入 xiaomi_home 存储、重启 HA 容器并验证
- **凭证隔离**：小米账号、SyncClipboard 账号密码只放 `.env`，不入库

## 环境要求

- Docker & Docker Compose（Compose v2）
- 运行中的 Home Assistant（容器名默认 `homeassistant`），且已安装并配置官方 Xiaomi Home 集成（`XiaoMi/ha_xiaomi_home`）
- 宿主机可读写 HA 配置目录，并挂载 `/var/run/docker.sock` 供脚本重启 HA
- 手机端安装 SyncClipboard 并配置短信验证码同步（见下文）
- 目前仅在 Xiaomi Home `v0.5.0`、HA `2025.12.3`、中国大陆区 `cloud_server: cn` 下验证

## 快速开始

```bash
git clone https://github.com/YLShiJustFly/autorenew_xiaomihome_token_in_hacs.git
cd autorenew_xiaomihome_token_in_hacs
cp .env.example .env
```

编辑 `.env`，至少填写：

```dotenv
XIAOMI_ACCOUNT=你的小米账号
XIAOMI_PASSWORD=你的小米密码
HA_CONFIG_DIR=/你的/HomeAssistant/配置目录
HA_URL=http://192.168.1.100:8123
CALLBACK_HOST=192.168.1.100
HA_CONTAINER=homeassistant
SYNCCLIPBOARD_USERNAME=你的SyncClipboard用户名
SYNCCLIPBOARD_PASSWORD=你的SyncClipboard密码
```

然后启动：

```bash
docker compose up -d --build
```

首次启动会自动：

- 编译 `xiaomi-auto-login` 镜像（基于国内镜像源安装 Node、Chromium、playwright-core）
- 启动 `syncclipboard` 服务端，监听 `${SYNCCLIPBOARD_PORT:-5033}`，数据保存在 `./syncclipboard-data`
- 根据 `.env` + HA 配置自动生成 `./data/config.json`，并开始监听 HA 日志

查看运行状态：

```bash
docker compose ps
docker compose logs -f xiaomi-auto-login
```

### 常用命令

```bash
# 只走一次登录 + 换 token，不修改 HA、不重启 HA
docker compose run --rm xiaomi-auto-login --dry-run --verbose

# 强制完整走一次：登录/读验证码 → 更新 HA 存储 → 重启 HA
docker compose run --rm xiaomi-auto-login --force-login --verbose

# 只检查一次 HA 日志
docker compose run --rm xiaomi-auto-login --once --verbose
```

## 配置说明

`docker-compose.yml` 通过 `.env` 读取配置；`prepare_config.cjs` 会在每次启动时生成 `/app/data/config.json`（权限 600）。常用字段：

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `XIAOMI_ACCOUNT` / `XIAOMI_PASSWORD` | 是 | 小米账号密码 |
| `HA_CONFIG_DIR` | 是 | 宿主机 HA 配置目录绝对路径，需包含 `.storage/core.config_entries` |
| `HA_URL` | 是 | HA 局域网地址，例如 `http://192.168.1.100:8123` |
| `CALLBACK_HOST` | 否 | HA 所在机器局域网 IP；留空自动取 `HA_URL` 的 hostname |
| `HA_CONTAINER` | 否 | HA 容器名，默认 `homeassistant` |
| `SYNCCLIPBOARD_USERNAME` / `SYNCCLIPBOARD_PASSWORD` | 是 | SyncClipboard 服务端账号密码，手机端也填这一组 |
| `SYNCCLIPBOARD_PORT` | 否 | SyncClipboard 映射到宿主机的端口，默认 `5033` |
| `SYNCCLIPBOARD_IMAGE` | 否 | SyncClipboard 镜像，默认 `jericx/syncclipboard-server:latest` |
| `SYNCCLIPBOARD_URL` | 否 | 脚本读取验证码的地址，默认 compose 内部 `http://syncclipboard:5033` |
| `XIAOMI_UID` | 否 | 有多个 Xiaomi Home 账号条目时用来指定 |
| `XIAOMI_UUID` / `XIAOMI_VIRTUAL_DID` / `CLOUD_SERVER` | 否 | 一般自动识别，仅排查问题时可手动覆盖 |
| `OAUTH_REDIRECT_URL` | 否 | 默认 `http://homeassistant.local:8123/api/webhook/<virtual_did>` |
| `CHECK_INTERVAL_SEC` | 否 | 日志轮询间隔，默认 60 秒 |
| `SMS_TIMEOUT_SEC` | 否 | 等待验证码超时，默认 100 秒 |
| `RETRY_BACKOFF_SEC` | 否 | 失败重试间隔，默认 300 秒 |
| `BASE_IMAGE` / `NPM_REGISTRY` | 否 | 构建镜像使用的基础镜像和 npm 源，默认已指向国内镜像 |

如果有多个 Xiaomi Home 配置条目，启动时会在日志里列出 uid，把需要的 `XIAOMI_UID` 填进 `.env` 即可。

## 手机端 SyncClipboard 配置

自动续期服务依赖 **SyncClipboard** 同步小米短信验证码。本项目的 compose 已经内置 SyncClipboard Server，不需要单独部署。

1. **手机安装 SyncClipboard**：安装与使用文档见 [https://syncclipboard.top/mobile/](https://syncclipboard.top/mobile/)
2. **配置服务器地址**：
   - 同一个局域网：`http://<NAS/IP>:5033`
   - 外网：把 Cloudflare Tunnel / 反向代理指向 `http://localhost:5033`（本仓库不包含 cloudflared）
   - 用户名密码：填写 `.env` 中的 `SYNCCLIPBOARD_USERNAME` / `SYNCCLIPBOARD_PASSWORD`
3. **配置短信验证码自动同步**：见 [https://syncclipboard.top/mobile/sms.html](https://syncclipboard.top/mobile/sms.html)
   - **Android**：开启「设置 → 同步和历史记录 → 自动上传短信验证码」，并允许 SyncClipboard 接收短信；收到验证码后会自动提取并上传到服务器
   - **iPhone**：通过 iOS 快捷指令 + 自动化实现，详细步骤与使用体验见 [https://github.com/Jeric-X/SyncClipboard/discussions/60](https://github.com/Jeric-X/SyncClipboard/discussions/60)
     - 导入 SyncClipboard 文档中的 iOS 快捷指令（如 “Clipboard EX”），在「自动化 → 收到信息时」运行快捷指令
     - 可使用讨论中的正则版本提取验证码；注意原快捷指令正则前多余空格可能漏掉 4 位验证码
     - 若 iOS 新版本自动同步不稳定，可尝试关闭「筛选未知发件人」或重新创建自动化
4. 收到短信后，确认 SyncClipboard 能把验证码作为文本同步到服务器；脚本会轮询 `POST /api/history/query`（HTTP Basic Auth）读取最新 6 位验证码，不会把验证码写进日志。

## 工作流程

1. `xiaomi-auto-login` 每 60 秒读取 `/config/home-assistant.log` 末尾（最多 256 KB），检测 `refresh oauth info error` / `invalid refresh token` / `96009`
2. 检测到失效后启动 Playwright Chromium（持久化 `./data/browser_profile`）打开小米 OAuth 授权页：
   - 浏览器登录态仍在：直接点击「确认授权」
   - 登录态失效：自动填写账号密码；如出现短信验证页，点击「获取验证码」，轮询 SyncClipboard 最长 100 秒读取新验证码并提交
3. 从回调 URL 取出 `code` / `state`，调用小米 token 接口换取新的 `access_token` / `refresh_token`
4. 通过 Docker socket 停止 HA 容器 → 备份旧存储 → 写入新 token（保持 JSON + 32 字节 SHA-256 格式）→ 启动 HA 容器 → 确认启动后日志不再出现 OAuth 错误
5. 失败时保存调试截图到 `./data/last_*.png`，每 5 分钟重试

## OAuth 回调地址说明

小米 OAuth 客户端只接受 `homeassistant.local` 作为 `redirect_uri` 主机名；直接写局域网 IP 会被拒绝并返回 `invalid redirect uri`。因此：

- `redirect_url` 固定为 `http://homeassistant.local:8123/api/webhook/<virtual_did>`
- `CALLBACK_HOST` 填 HA 实际局域网 IP
- Chromium 启动参数包含 `--host-resolver-rules=MAP homeassistant.local <CALLBACK_HOST>`，实际回调请求发往 `<CALLBACK_HOST>:8123`
- 脚本从浏览器请求 URL 提取 `code` / `state` 并自行换取 token，不依赖 HA 当时存在活跃 config flow

## 目录结构

```text
autorenew_xiaomihome_token_in_hacs/
├── Dockerfile               # 构建 xiaomi-auto-login 镜像
├── docker-compose.yml       # xiaomi-auto-login + syncclipboard 服务端
├── entrypoint.sh            # 生成配置并启动脚本
├── prepare_config.cjs       # 从 .env + HA 配置自动生成 config.json
├── xiaomi_auto_login.cjs    # 主脚本（Playwright 登录 + 换 token + 重启 HA）
├── package.json
├── config.example.json      # 单独 Node 运行时的配置示例（可选）
├── .env.example
├── .dockerignore
├── .gitignore
├── LICENSE
├── README.md                # 中文说明
└── README_EN.md             # English
```

运行时目录（已加入 `.gitignore`）：

- `./data/`：生成的 `config.json`、`auto_login.log`、`browser_profile/`、`auth_backups/`、`state.json`、失败截图
- `./syncclipboard-data/`：SyncClipboard Server 数据（history.db 等）

## 单独使用 Node.js（可选）

如果不使用 Docker，也可以直接运行：

```bash
cp config.example.json config.json
chmod 600 config.json
npm install
# 如使用系统 Chromium：CHROMIUM_EXECUTABLE=/usr/bin/chromium
# 如使用 Playwright 自带 Chromium：npx playwright install chromium 并取消 CHROMIUM_EXECUTABLE
node xiaomi_auto_login.cjs --config ./config.json --dry-run --verbose
node xiaomi_auto_login.cjs --config ./config.json
```

## 安全注意事项

- `.env` 与自动生成的 `data/config.json` 包含明文小米账号密码和 SyncClipboard 密码，已加入 `.gitignore`，请保持权限 600，不要提交或分享
- `data/browser_profile/` 包含登录 Cookie，`data/auth_backups/` 包含 HA token，请注意保护
- 挂载 Docker socket 等同于宿主机 root 权限，请只在可信主机使用
- 修改小米或 SyncClipboard 密码后，更新 `.env` 并 `docker compose up -d` 重建配置即可
- 校验日志不会输出密码和验证码

## 已知限制

- 如果小米登录页出现滑块/图形验证码风控，脚本无法自动通过，会保存截图并每 5 分钟重试，需要人工介入
- `SMS_TIMEOUT_SEC` 内 SyncClipboard 没收到新验证码则本次失败并重试
- 重新授权时会短暂停止并启动 HA 容器（约 1 分钟）
- 同一个小米账号建议只在一个 HA 实例中使用，避免多实例争抢 refresh token
- 仅验证大陆区 `cloud_server: cn`；其他区域可能需要调整 token API host

## 致谢

- 特别感谢 **[SyncClipboard](https://github.com/Jeric-X/SyncClipboard)**（作者 [Jeric-X](https://github.com/Jeric-X)）：本项目直接使用 SyncClipboard Server 同步小米短信验证码，并采用其移动端 / iOS 快捷指令方案完成自动登录
- [SyncClipboard 手机端文档](https://syncclipboard.top/mobile/)
- [SyncClipboard 短信验证码同步说明](https://syncclipboard.top/mobile/sms.html)
- [SyncClipboard iOS 快捷指令讨论 #60](https://github.com/Jeric-X/SyncClipboard/discussions/60)
