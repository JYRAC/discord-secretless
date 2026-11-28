# discord-secretless

Discord Bot のトークンを、Bot プロセスから完全に追い出すためのプロキシ／ブローカー。
トークンを持つのはこのプロセスだけで、Bot（discord.js 等）はダミートークンで動く。

*A proxy/broker that keeps a Discord bot token out of the bot process. The bot (discord.js etc.) runs with a dummy token; only this process holds the real one.*

> **⚠ 先に読んでください**
> - **内部向けに作ったものです（v0.x）。** `deploy/` と `.github/workflows/` に出てくるホスト名、リポジトリ名、IP アドレス、OpenBao のパスなどは、作者の環境の値です。使う場合は、自分の環境の値に置き換えてください。
> - **保証もサポートもありません。** 実際の Discord での検証は限定的です（「既知の制限」を参照）。
> - **非 loopback で listen するときは、到達制御（NetBird の ACL など）を必ず設定してください。**
>   - 単一 Bot モード（`DISCORD_TOKEN_FILE`）は**無認証**です。到達できる人は誰でも、Bot のトークンつきで Discord を操作できます。
>   - 複数 Bot モード（`BOTS_FILE`）は、署名つき資格情報で Bot を識別します。ただし資格情報は、盗まれると期限内は使えるので、到達制御は引き続き必要です。

```
Bot (ダミートークン) ──ws/http──▶ [このプロセス: トークン保持] ──wss/https──▶ Discord
                                    REST プロキシ + Gateway ブローカー（同じポート）
```

## Bot 側で変えること（これだけ）
1. 接続先: `new Client({ rest: { api: 'http://127.0.0.1:PORT/api' }, ... })`
   - 別に `new REST()` を作っている箇所があれば、そこにも同じ `api` を指定する。
2. `DISCORD_TOKEN` をダミー値にする。

Gateway の URL は `/gateway/bot` の応答（ブローカー自身）で決まるので、Gateway 側の設定は不要。
実物の discord.js 14.26.3 で `test/e2e/discordjs.test.ts` が検証している。

## 起動
サブコマンドは 2 つ: `serve`（ブローカー本体）と `health`（公開側の入口。`HEALTH_OK_FILE`（必須）の有無で `/healthz` を 200/404 にし、`CERT_INFO_FILE` を `/cert-info` で返す。待ち受けポートは `PUBLIC_HEALTH_PORT`（なければ `PORT`、既定 10000）。`0.0.0.0` で待ち受ける唯一のプロセスで、静的な応答しかしない）。
Render / NetBird / OpenBao 上へのデプロイは `deploy/README.md`（**未検証**）。
```
npm ci --ignore-scripts
npm run build                       # dist/main.mjs（単一ファイル。実行時に node_modules 不要）
DISCORD_TOKEN_FILE=/dev/shm/token ALLOWED_INTENTS=Guilds,GuildMessages node dist/main.mjs serve
# 開発時: npm start
```
`POLICY_FILE` の既定値は相対パスなので、リポジトリのルートで実行するか、`POLICY_FILE` を絶対パスで指定する。

| 環境変数 | 既定 | 説明 |
|---|---|---|
| `BOTS_FILE` | なし | 複数 Bot の設定（JSON）。指定すると複数 Bot モード（`DISCORD_TOKEN_FILE` とは併用不可）。下の「複数 Bot」 |
| `DISCORD_TOKEN_FILE` | 単一 Bot のとき必須 | トークンのファイル（OpenBao Agent の template 出力を想定）。現れるまで待つ |
| `ALLOWED_INTENTS` | 単一 Bot のとき必須 | ワーカーに許す intents の上限（名前 or 数値のカンマ区切り） |
| `LISTEN_HOST` / `LISTEN_PORT` | `127.0.0.1` / `8787` | ワイルドカードは常に拒否。loopback 以外は `ALLOW_NON_LOOPBACK=1` が必要 |
| `PUBLIC_GATEWAY_URL` | 自動 | ワーカーから見た Gateway の URL。loopback 以外で listen するとき、TLS のときは必須（TLS のときは `wss://` で、証明書の名前と一致させる） |
| `TLS_CERT_FILE` / `TLS_KEY_FILE` | なし | 両方指定すると https/wss（TLS 1.3 のみ）で待ち受ける |
| `POLICY_MODE` / `POLICY_FILE` | `denylist` / `denylist.default.json` | `allowlist` なら `allowlist.example.json` を元にしたファイルを指定 |
| `DISCORD_API_BASE` | `https://discord.com` | 上流 |
| `GRACE_SECONDS` | `90` | ワーカーが切れても上流セッションを保持する時間 |
| `MAX_BUFFER_MB` | `16` | 再送バッファの上限 |
| `GLOBAL_RATE_PER_SECOND` | `45` | グローバルレート制限（Discord は 50） |
| `IDENTIFY_DAILY_LIMIT` | `900` | IDENTIFY の日次上限（Discord は 1000） |

シグナル: `SIGHUP` = トークン再読込（変わっていれば上流セッションを捨て、ワーカーに再 IDENTIFY を促す）、`SIGTERM`/`SIGINT` = 停止。
`GET /healthz` は状態のみ（シークレット・session_id は含まない）。

## 複数 Bot（1 プロセス・1 ポート）
`BOTS_FILE`（`deploy/broker/bots.json` が雛形）に Bot ごとの設定と、資格情報の検証用の公開鍵を書く。
- **識別**: Bot は `DISCORD_TOKEN`（ダミーの欄）に、OpenBao（transit）が署名した資格情報 `sdc1.<payload>.<署名>` を入れる。REST の `Authorization` と Gateway の IDENTIFY の `d.token` の両方で検証し、Bot を特定する。Bot のコードは変わらない。
- **鍵は Bot に紐づく**: kid ごとに「どの Bot の資格情報を作れるか」が決まっている。Bot A の鍵では、Bot B の資格情報は作れない。
- **Bot ごとに独立**: トークン、上流セッション、再送バッファ、IDENTIFY 予算、レートリミッタ、ポリシー、intents の上限。
- **共有**: 無効リクエスト予算（Cloudflare の BAN は IP 単位のため、同じ IP の全 Bot で 1 つ）。
- 資格情報なしで通すのは、パスにトークンが入る経路（`/interactions/…`、`/webhooks/:id/:token…`）だけ。`/gateway/bot` を含め、それ以外は 401。
- `node tools/credential.ts gen-key|issue|verify` は、開発・検証用（本番の署名は OpenBao の transit）。

## 構成
- `src/auth/credential.ts` 署名つき資格情報（Ed25519。鍵は Bot に紐づく）
- `src/app-multi.ts`, `src/tenant.ts`, `src/gateway/router.ts` 複数 Bot（Bot の特定、Bot ごとの部品、Gateway の振り分け）
- `src/rest/` パス検証（`target.ts`）、許可/拒否リスト（`allowlist.ts`, `decide.ts`）、ヘッダ処理（`headers.ts`）、レート制限（`ratelimit.ts`）、転送（`forward.ts`）
- `src/gateway/` 上流セッション（`upstream.ts`）、偽 Gateway（`broker.ts`）、検証（`validate.ts`）、再送バッファ、IDENTIFY 予算、`/gateway/bot` 取得
- `src/token/file.ts`, `src/bind.ts`, `src/config.ts`, `src/app.ts`, `src/health.ts`, `src/main.ts`
- `deploy/` Render + NetBird + OpenBao へのデプロイ一式（ブローカー用）。未検証
- `tools/inventory.ts` Bot のソースから REST ルート候補を棚卸し（`node tools/inventory.ts <botSrc> --allow ... --deny ...`）

## 方針
**REST**
- 構文検証はどのモードでも必須。曖昧なもの（`..`、`//`、`%2F`、不要なエンコード等）は直さず 400。検査した生のパスをそのまま転送する。
- `%40` は `@` と等価として**照合**する（discord.js は `/users/%40me` を送る。denylist の迂回防止にも必要）。
- denylist: 載っているものだけ拒否（大文字小文字は無視して照合）。allowlist: 載っているものだけ通す（完全一致）。
- パスにトークンを含む経路（`/interactions/…`, `/webhooks/:id/:token…`）には Authorization を付けない。
- レート制限は事前に待たせる（バケット + グローバル）。待ちが長いときはプロキシが Discord 互換の 429 を返す。上流の 429 は状態に反映して素通し。
- 上流が返した 401/403/429（`shared` スコープの 429 を除く）を「無効リクエスト」として 10 分窓で数え、5000 で警告、9000 で新規を 503 で遮断する。

**Gateway（v0.1 は単一シャード）**
- ワーカーの IDENTIFY は検証して消費するだけ。上流の IDENTIFY はトークンを注入して組み立てる（トークンを扱うのは `upstream.ts` の 1 か所）。
- **新しい IDENTIFY には必ず新しい上流セッションで応える。** 既存セッションの過去イベントを再送すると、再起動した Bot が処理済みのイベントを二重処理する。
- RESUME は、切断中のイベントを欠落・重複なく再送する。上流が切れたときは、ブローカーが RESUME で復帰し、下流は切れない。
- 転送するのは op:3（presence）と op:8（guild members）のみ。内容は検証して組み直す。
- セッション喪失時は下流を 4007 で閉じる（discord.js は 4009 だと RESUME を試みる）。上流の致命エラー（4004, 4010〜4014）は同じコードを下流へ伝える。

## 脅威モデル（守る範囲 / 守らない範囲）
守る: Bot プロセスからの**トークンの持ち出しと永続化**。許可範囲を超える REST 操作（denylist/allowlist）。IDENTIFY・レート制限の暴走。
守らない: 侵害されたワーカーが、**許可された範囲で Bot の権限を行使すること**（上限は Bot に付与した Discord 権限）。このプロセス自体の侵害。
Bot に残る他のシークレット（Firebase、Google、Gemini 等）。ボイス（UDP）接続（現状の Bot は未使用）。
到達制御（NetBird ACL）は利用者の責任。単一 Bot モードで非 loopback に listen する場合、このプロセスは**無認証**でトークン注入付きの転送を行う。複数 Bot モードでは署名つき資格情報が必要だが、盗まれた資格情報は期限内は使える。

## 既知の制限
- 実際の Discord では未検証（close code の出方、`RESUMED` の `s`、READY 前切断など。テストは模擬相手）。
- chunked 送信（content-length なし）の本文を Discord が受け付けるかは未確認（@discordjs/rest は通常 content-length を付ける）。
- 状態（レート制限・IDENTIFY 予算・セッション）はプロセス内のみ。単一インスタンス前提（Render のデプロイ中に 2 インスタンスが並走するとグローバル制限が実質 2 倍）。
- 無効リクエストの閾値は IP 単位。共有 IP 上では他者の分が見えない。
- `uncaughtException` ハンドラは未テスト。
- ブローカーが再起動すると Discord のセッションが失われ、IDENTIFY を 1 回消費する（再デプロイ・証明書更新・障害復旧）。

## テスト
`npm run typecheck && npm test`（Node >= 22.18。E2E は discord.js の IDENTIFY スロットル待ちで 数十秒かかる）

## 開発について
このプロジェクトは、Claude（Anthropic）と対話しながら設計・実装・テストを行いました。
コードとドキュメントは、作者がひととおり目を通しています。
ただし、実際の Discord での動作は限定的にしか検証していません（「既知の制限」を参照）。

本ソフトウェアは現状のまま（AS IS）で提供され、動作や安全性についていかなる保証もしません。
利用によって生じた損害について、作者は責任を負いません。
特にトークンを扱うソフトウェアなので、本番で使う前に、自分でコードを読み、テストしてください。

## ライセンス
[MIT License](LICENSE)。配布物（`dist/main.mjs`、Docker イメージ）には、依存ライブラリ `ws`（MIT）がバンドルされます。
