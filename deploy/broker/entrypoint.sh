#!/bin/sh
# 通信量対策: NetBird の P2P 接続を試さず、中継だけにする
export NB_FORCE_RELAY=true

# Discord ブローカーの起動。rclone の openbao/entrypoint.sh を土台にしている。違いは次の3点:
#   ・常駐の Agent を使わない。Discord トークンは、起動時に OpenBao から1回だけ取って、ファイルに置く。
#     （ローテーションは再デプロイで反映する。常駐 Agent に伴う「Agent の死活」「周期トークンの更新」への依存を持たない）
#   ・最後は、Agent ではなくブローカー本体（node /app/main.mjs serve）に exec する。
#   ・公開側（/healthz, /cert-info）は、ブローカーとは別プロセス（node /app/main.mjs health）。
set -e
umask 077

if [ -z "${OPENBAO_WRAPPED_TOKEN:-}" ]; then
  echo "OPENBAO_WRAPPED_TOKEN is not set" >&2
  exit 1
fi

# 公開側（Render の入口）。置くのは /healthz と /cert-info だけ。ブローカー本体は 127.0.0.1 のみで待ち受ける。
#   /healthz: ブローカーが動いていて、NetBird に固定のピアで出ているときだけ、マーカーを置く。
#   watchdog はこれだけを見る（200 なら健全、404 なら中が壊れている、つながらない、5xx なら、コンテナが落ちている）。
broker_alive() {
  for f in /proc/[0-9]*/cmdline; do
    tr '\0' ' ' < "$f" 2>/dev/null | grep -q '^node /app/main.mjs serve' && return 0
  done
  return 1
}
mkdir -p /tmp/health /tmp/secrets
HEALTH_OK_FILE=/tmp/health/ok CERT_INFO_FILE=/tmp/health/cert-info PUBLIC_HEALTH_PORT="${PORT:-10000}" \
  node /app/main.mjs health >/dev/null 2>&1 &
(
  while :; do
    if [ -e /tmp/nb/stable ] && broker_alive \
       && NB_DAEMON_ADDR=unix:///tmp/nb/netbird.sock netbird status 2>/dev/null | grep -qi "Management: Connected"; then
      : > /tmp/health/ok
    else
      rm -f /tmp/health/ok
    fi
    sleep 10
  done
) &

# 接続先:
#   OPENBAO_NB_ADDR  OpenBao の NetBird 側の宛先。例 https://100.74.x.y:8210（IP 指定。名前は引けない）
#   NB_SETUP_KEY     NetBird の使い捨てキー（Actions がデプロイのたびに作って、Render に渡す）。
#                    仮のピアとして参加して OpenBao に出る。固定のピア（Bot が nbtcp でつなぐ先）の設定は、
#                    OpenBao の netbird_config_b64 から受け取って切り替える。
NB_ADDR="${OPENBAO_NB_ADDR:-}"
NB_SNI="${OPENBAO_NB_SERVER_NAME:-openbao.netbird.cloud}"
KV_PATH="${BROKER_KV_PATH:-secrets/discord-broker/config}"

export BAO_CLIENT_TIMEOUT=30s
VIA=""

use_netbird() {
  export HTTPS_PROXY=socks5://127.0.0.1:1080 https_proxy=socks5://127.0.0.1:1080
  export NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost
  export BAO_CACERT=/etc/openbao/ca.crt
  export BAO_TLS_SERVER_NAME="$NB_SNI"
  export BAO_ADDR="$NB_ADDR"
  VIA=netbird
}

if [ -z "$NB_ADDR" ] || [ -z "${NB_SETUP_KEY:-}" ]; then
  echo "NB: OPENBAO_NB_ADDR か NB_SETUP_KEY がありません（デプロイのワークフローが、キーを作れたかを確認）" >&2
  exit 1
fi
if ! NB_HOSTNAME="${NB_HOSTNAME:-discord-broker}" /netbird-up.sh; then
  echo "NB: NetBird に接続できませんでした（NetBird のポリシー、OpenBao の起動、setup key を確認）" >&2
  exit 1
fi
NB_OK=1
use_netbird
unset NB_SETUP_KEY

unwrap() {
  bao unwrap -field=token "$OPENBAO_WRAPPED_TOKEN" 2>/tmp/unwrap.err
}
REAL_TOKEN=$(unwrap) || REAL_TOKEN=""
if [ -z "$REAL_TOKEN" ]; then
  echo "NB: NetBird 経由の unwrap に失敗しました" >&2
  echo "unwrap failed: $(tail -n 3 /tmp/unwrap.err | tr '\n' ' ')" >&2
  exit 1
fi
printf '%s' "$REAL_TOKEN" > /tmp/vault-token

{
  echo 'vault {'
  echo "  address = \"$BAO_ADDR\""
  echo '  ca_cert         = "/etc/openbao/ca.crt"'
  echo "  tls_server_name = \"$NB_SNI\""
  echo '}'
  echo
} > /tmp/vault.hcl

# --- Discord トークン: 1回だけ取って、ファイルに置く（このファイルは node が読む。SIGHUP での再読込にも対応している）
#   BROKER_BOTS（空白区切りの Bot 名）があれば複数 Bot: kv の discord_token_<Bot名> を、/tmp/secrets/<Bot名>-token に置く。
#   無ければ従来どおり単一 Bot: kv の discord_token を /tmp/secrets/discord-token に置く。
fetch_token() { # $1=kv のフィールド名 $2=出力ファイル
  if ! BAO_TOKEN="$REAL_TOKEN" bao kv get -mount=kv -field="$1" "$KV_PATH" > "$2" 2>/tmp/discord-token.err; then
    echo "TOKEN: $1 を受け取れません（kv/$KV_PATH、JWT ロールのポリシーを確認）: $(tail -n 2 /tmp/discord-token.err | tr '\n' ' ')" >&2
    exit 1
  fi
  if [ ! -s "$2" ]; then
    echo "TOKEN: $1 が空です（kv/$KV_PATH）" >&2
    exit 1
  fi
  chmod 600 "$2"
}
BOTS_LIST="${BROKER_BOTS:-}"
if [ -n "$BOTS_LIST" ]; then
  for bot in $BOTS_LIST; do
    case "$bot" in ''|*[!a-z0-9_-]*) echo "BROKER_BOTS に不正な Bot 名があります（英小文字・数字・_ - のみ）: $bot" >&2; exit 1;; esac
    fetch_token "discord_token_$bot" "/tmp/secrets/$bot-token"
  done
else
  fetch_token discord_token /tmp/secrets/discord-token
fi
rm -f /tmp/discord-token.err

# --- TLS 証明書（rclone と同じ: PKI から1回発行。だめなら kv の自己署名へ）
mkdir -p /tmp/tls/pki
rm -f /tmp/tls/pki/bundle.pem /tmp/tls/pki/key.pem /tmp/tls/cert.pem /tmp/tls/key.pem
BAO_TOKEN="$REAL_TOKEN" bao kv get -mount=kv -field=tls_cert_pem "$KV_PATH" > /tmp/tls/cert.pem 2>/tmp/tls.err || true
BAO_TOKEN="$REAL_TOKEN" bao kv get -mount=kv -field=tls_key_pem "$KV_PATH" > /tmp/tls/key.pem 2>>/tmp/tls.err || true

cert_once_why() {
  { grep -i -E 'error|denied|permission|refused|no such host|timeout' /tmp/cert-once.log || tail -n 3 /tmp/cert-once.log; } 2>/dev/null | tail -n 2 | tr '\n' ' '
}
if command -v timeout >/dev/null 2>&1; then
  cat /tmp/vault.hcl /etc/openbao/cert-once.hcl > /tmp/cert-once.hcl
  timeout 60 bao agent -config=/tmp/cert-once.hcl -exit-after-auth >/tmp/cert-once.log 2>&1 || true
else
  echo "TLS: timeout コマンドがありません。PKI からは発行せず、kv の自己署名を使います" >/tmp/cert-once.log
fi
if [ -s /tmp/tls/pki/bundle.pem ] && [ -s /tmp/tls/pki/key.pem ]; then
  cp /tmp/tls/pki/bundle.pem /tmp/tls/cert.pem
  cp /tmp/tls/pki/key.pem /tmp/tls/key.pem
  TLS_SRC=pki
elif [ -s /tmp/tls/cert.pem ] && [ -s /tmp/tls/key.pem ]; then
  TLS_SRC=kv-fallback
  echo "TLS: PKI から発行できませんでした。kv の自己署名を使います: $(cert_once_why)" >&2
else
  echo "TLS: PKI からも kv からも、証明書を受け取れません: $(cert_once_why) / $(tail -n 2 /tmp/tls.err | tr '\n' ' ')" >&2
  exit 1
fi
chmod 600 /tmp/tls/key.pem
rm -f /tmp/tls/pki/bundle.pem /tmp/tls/pki/key.pem /tmp/cert-once.hcl /tmp/cert-once.log /tmp/tls.err
echo "TLS_CERT_SOURCE=$TLS_SRC"

if command -v openssl >/dev/null 2>&1; then
  NOT_AFTER=$(openssl x509 -in /tmp/tls/cert.pem -noout -enddate 2>/dev/null | sed 's/^notAfter=//') || NOT_AFTER=""
  if [ -n "$NOT_AFTER" ]; then
    printf 'source=%s\nnot_after=%s\n' "$TLS_SRC" "$NOT_AFTER" > /tmp/health/cert-info
    echo "TLS_CERT_INFO source=$TLS_SRC not_after=$NOT_AFTER"
  fi
fi

# --- 固定のピアへ切り替える（Bot が NetBird 経由でつなぐ先。127.0.0.1:8210 への転送が有効になる）
if [ "$NB_OK" = 1 ]; then
  NB_CFG=$(BAO_TOKEN="$REAL_TOKEN" bao kv get -mount=kv -field=netbird_config_b64 "$KV_PATH" 2>/tmp/nbcfg.err) || NB_CFG=""
  if [ -n "$NB_CFG" ]; then
    NB_CONFIG_B64="$NB_CFG" NB_HOSTNAME="${NB_HOSTNAME:-discord-broker}" /netbird-swap.sh \
      || echo "NB: 固定のピアに切り替えられませんでした。Bot からはつながりません" >&2
  else
    echo "NB: OpenBao から netbird_config_b64 を受け取れませんでした。Bot からはつながりません: $(tail -n 2 /tmp/nbcfg.err | tr '\n' ' ')" >&2
  fi
  unset NB_CFG
fi

# OpenBao のトークンは、もう要らない。ブローカーの環境にもファイルにも残さない。
unset REAL_TOKEN OPENBAO_WRAPPED_TOKEN BAO_TOKEN BAO_ADDR BAO_CACERT BAO_TLS_SERVER_NAME BAO_CLIENT_TIMEOUT
rm -f /tmp/vault-token /tmp/vault.hcl /tmp/unwrap.err /tmp/nbcfg.err

# --- ブローカー本体。127.0.0.1:8210 の TLS 1.3 だけで待ち受ける（NetBird のローカル転送が、ここへ届ける）。
# Discord へは直接つなぐので、SOCKS5 の環境変数は渡さない。
: "${PUBLIC_GATEWAY_URL:?PUBLIC_GATEWAY_URL がありません（例 wss://discord-broker.netbird.cloud）}"
export LISTEN_HOST=127.0.0.1 LISTEN_PORT="${BROKER_PORT:-8210}"
export TLS_CERT_FILE=/tmp/tls/cert.pem TLS_KEY_FILE=/tmp/tls/key.pem
if [ -n "$BOTS_LIST" ]; then
  # 複数 Bot: Bot ごとの設定と、資格情報の検証鍵（公開鍵）は、/app/bots.json（リポジトリの deploy/broker/bots.json）
  export BOTS_FILE="${BOTS_FILE:-/app/bots.json}"
else
  export DISCORD_TOKEN_FILE=/tmp/secrets/discord-token
fi
export POLICY_MODE="${POLICY_MODE:-denylist}" POLICY_FILE="${POLICY_FILE:-/app/denylist.default.json}"

# 通信量の内訳を調べるための一時的な記録(調査が終わったら消す)。10 分ごとに、ログに出すだけ。
#   NET total : コンテナから外に送ったバイト数(全部の合計)
#   NET peer  : NetBird の相手ごとの、受信/送信の累計
(
  set +e
  export NB_DAEMON_ADDR=unix:///tmp/nb/netbird.sock
  tx() { awk 'NR>2 { sub(/:/, " "); if ($1 != "lo") t += $10 } END { printf "%.0f", t }' /proc/net/dev; }
  udp() { awk '$1 == "Udp:" && $2 ~ /^[0-9]/ { print $5 }' /proc/net/snmp; }
  prev=$(tx)
  prev_udp=$(udp)
  while :; do
    sleep "${NET_REPORT_SEC:-600}"
    now=$(tx)
    echo "NET total tx_bytes=$((now - prev))"
    prev=$now
    now=$(udp)
    echo "NET udp out_datagrams=$((now - prev_udp))"
    prev_udp=$now
    netbird status -d 2>/dev/null | awk '
      /^ [^ ]+:$/        { name = $1; type = "" }
      /Connection type:/ { type = $3 }
      /Transfer status/  { sub(/.*\(received\/sent\):? */, ""); if ($0 != "0 B/0 B") print "NET peer " name " " type " " $0 }'
  done
) &

# 送信先ごとの内訳(調査が終わったら消す)。10 秒ごとに TCP の接続を見て、10 分ごとに
# 「プロセス 相手:ポート バイト数」を出す。UDP と、10 秒未満で閉じる接続の多くは数えられない。
(
  set +e
  n=0
  while :; do
    ss -tinpHO | awk '{
      proc = "?"; b = 0
      if (match($0, /users:\(\("[^"]+/)) proc = substr($0, RSTART + 9, RLENGTH - 9)
      if (match($0, /bytes_sent:[0-9]+/)) b = substr($0, RSTART + 11, RLENGTH - 11)
      if ($5 !~ /^(127\.|\[::1\]|\[::ffff:127\.)/) print "S", $4, $5, proc, b
    }'
    n=$((n + 1))
    [ $((n % 60)) -eq 0 ] && echo REPORT
    sleep 10
  done | awk '
    $1 == "S" {
      k = $2 " " $3; d = $5 - last[k]; if (d < 0) d = $5
      last[k] = $5; sum[$4 " " $3] += d
    }
    $1 == "REPORT" {
      for (x in sum) if (sum[x] > 1000) printf "NET dest %s %.0f\n", x, sum[x]
      split("", sum); fflush()
    }'
) &

echo "BROKER listen=$LISTEN_HOST:$LISTEN_PORT policy=$POLICY_MODE public=$PUBLIC_GATEWAY_URL bots=${BOTS_LIST:-single}"
exec env -u HTTPS_PROXY -u https_proxy -u NO_PROXY -u no_proxy node /app/main.mjs serve
