ARG BASE_IMAGE=docker.m.daocloud.io/library/node:22-bookworm-slim
FROM ${BASE_IMAGE}

ARG NPM_REGISTRY=https://registry.npmmirror.com

ENV DEBIAN_FRONTEND=noninteractive

# 国内默认走清华 Debian 源；可用 --build-arg 覆盖 BASE_IMAGE / NPM_REGISTRY
RUN sed -i 's|http://deb.debian.org|http://mirrors.tuna.tsinghua.edu.cn|g; s|http://security.debian.org|http://mirrors.tuna.tsinghua.edu.cn|g' \
        /etc/apt/sources.list.d/debian.sources 2>/dev/null || true

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates \
        chromium \
        fonts-liberation \
        tzdata \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json ./
RUN npm config set registry "${NPM_REGISTRY}" \
    && npm install --omit=dev \
    && npm cache clean --force

COPY xiaomi_auto_login.cjs prepare_config.cjs entrypoint.sh ./
RUN chmod +x /app/entrypoint.sh

ENV CHROMIUM_EXECUTABLE=/usr/bin/chromium \
    PLAYWRIGHT_CORE_PATH=/app/node_modules/playwright-core \
    TZ=Asia/Shanghai

ENTRYPOINT ["/app/entrypoint.sh"]
