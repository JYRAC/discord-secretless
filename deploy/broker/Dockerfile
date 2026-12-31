# Discord ブローカー（REST プロキシ + Gateway ブローカー）。rclone の Dockerfile を土台にしている。
# ビルドのコンテキストは、このリポジトリのルート（render.yaml の dockerContext: .）。

# --- ブローカーを、実行時に node_modules が要らない 1 ファイルにまとめる
FROM node:22-alpine AS build
WORKDIR /src
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --ignore-scripts
COPY src ./src
RUN npm run build

# --- NetBird クライアントを取得
FROM alpine:3.24 AS netbird-download
ARG NETBIRD_VERSION=0.81.5
RUN apk add --no-cache curl && \
    curl -fsSL -o /tmp/netbird.tar.gz \
      "https://github.com/netbirdio/netbird/releases/download/v${NETBIRD_VERSION}/netbird_${NETBIRD_VERSION}_linux_amd64.tar.gz" && \
    mkdir -p /tmp/netbird-bin && \
    tar -xzf /tmp/netbird.tar.gz -C /tmp/netbird-bin netbird

# --- 実行用
FROM node:22-alpine

ARG BAO_VERSION=2.7.2
# openssl は、証明書の期限を、公開側の /cert-info に出すために使う（無くても動く）
RUN apk add --no-cache curl openssl iproute2-ss && \
    curl -fsSL -o /tmp/bao.tar.gz \
      "https://github.com/openbao/openbao/releases/download/v${BAO_VERSION}/openbao_${BAO_VERSION}_linux_amd64.tar.gz" && \
    mkdir -p /tmp/bao-extract && \
    tar -xzf /tmp/bao.tar.gz -C /tmp/bao-extract && \
    mv /tmp/bao-extract/bao /usr/local/bin/bao && \
    chmod +x /usr/local/bin/bao && \
    rm -rf /tmp/bao.tar.gz /tmp/bao-extract

COPY --from=netbird-download /tmp/netbird-bin/netbird /usr/local/bin/netbird
# NetBird の実行確認（ビルド時）
RUN chmod +x /usr/local/bin/netbird && /usr/local/bin/netbird version

COPY --from=build /src/dist/main.mjs /app/main.mjs
COPY denylist.default.json /app/denylist.default.json
COPY allowlist.example.json /app/allowlist.example.json
# 複数 Bot のときの、Bot ごとの設定と資格情報の検証鍵（公開鍵のみ。秘密は含まない）
COPY deploy/broker/bots.json /app/bots.json

# OpenBao の NetBird 向け証明書（ルート CA。名前制約つき）
COPY deploy/common/ca.crt /etc/openbao/ca.crt
COPY deploy/broker/cert-once.hcl /etc/openbao/cert-once.hcl
COPY deploy/broker/entrypoint.sh /entrypoint.sh
COPY deploy/common/netbird-up.sh /netbird-up.sh
COPY deploy/common/netbird-swap.sh /netbird-swap.sh
RUN sed -i 's/\r$//' /entrypoint.sh /netbird-up.sh /netbird-swap.sh && chmod +x /entrypoint.sh /netbird-up.sh /netbird-swap.sh

EXPOSE 10000
ENTRYPOINT ["/entrypoint.sh"]