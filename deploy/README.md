# デプロイ一式（Render + NetBird + OpenBao）

複数の Bot を 1 つのブローカー（= Discord から見える IP が 1 つ）で扱える。Bot の識別は「OpenBao の transit で署名した資格情報」で行う（下の「複数 Bot」）。

**未検証**（作者の環境の値が入っています。使うときは自分の環境に置き換えてください）: この一式は、実績のある rclone / OpenBao の設計（`openbao`・`rclone` リポジトリ）を土台に作った。
Docker・Go・実際の Render / NetBird / OpenBao が無い環境で書いたため、ここで確認できたのは
シェルの構文（`sh -n`）、YAML の構文、Node 側の挙動（TLS 1.3・固定CA・実物の discord.js）だけ。**ビルドと起動は、初回に必ず手元で確認すること。**

```
Bot（JyracBOT, Docker）                              ブローカー（discord-secretless, Docker）
  discord.js ──https/wss──▶ 127.0.0.1:443            公開側: node main.mjs health（/healthz と /cert-info だけ）
   (ダミートークン)           nbtcp（SOCKS5 CONNECT）      本体 : node main.mjs serve（127.0.0.1:8210, TLS 1.3, トークン保持）
                              │ NetBird（WireGuard）           ▲ NetBird のローカル転送（NB_ENABLE_NETSTACK_LOCAL_FORWARDING）
                              └────────────────▶ 100.x.y.z:8210 ┘ ──https/wss──▶ Discord
```

## ファイル
| パス | 内容 |
|---|---|
| `common/` | ルート CA（名前制約つき）、`netbird-up.sh`、`netbird-swap.sh`（rclone のものをそのまま。既定のホスト名だけ変更） |
| `broker/` | `Dockerfile`、`entrypoint.sh`、`cert-once.hcl`、`bots.json`、`render.yaml`（デプロイと watchdog のワークフローは `.github/workflows/`） |

## 方針（既存の設計との違い）
- **ブローカーは、常駐の Agent を使わない。** Discord トークンは、起動時に1回だけ OpenBao から取ってファイルに置く
  （再デプロイが約7分で済むので、ローテーションは再デプロイで反映する）。常駐 Agent に伴う「Agent の死活」「周期トークンの更新」への依存を持たない。
- **公開側は別プロセス。** Render が要求する `0.0.0.0:$PORT` は、`/healthz` と `/cert-info` だけを返す `main.mjs health` が受ける。
  ブローカー本体は `127.0.0.1:8210` のみ。ブローカーが落ちたことは、起動スクリプトが置くマーカーの有無で `/healthz` が 404 になって伝わる。
- **wrap トークンの TTL は 600s**（rclone は 60s）。ブローカーのビルドは npm と esbuild を含み長いため。
- **ブローカーが再起動すると Discord のセッションが失われる**（IDENTIFY を 1 回消費。Bot は数分オフライン）。再デプロイ・証明書更新（残り30日）・障害復旧のすべてが該当する。

## 複数 Bot（署名つき資格情報）
Bot は、`DISCORD_TOKEN`（ダミーを入れていた欄）に、**OpenBao が署名した資格情報**（`sdc1.…`、約 150 文字）を入れる。discord.js はこの欄の文字列を、
REST の `Authorization: Bot <値>` と Gateway の IDENTIFY にそのまま載せるので、Bot のコードは変わらない。ブローカーは公開鍵で検証して Bot を特定し、
その Bot 自身の Discord トークンで上流へ出る。

- **鍵は Bot ごと。** transit の鍵 `discord-broker-cred-<Bot名>`（ed25519）を Bot ごとに作る。ある Bot の鍵では、別の Bot の資格情報は作れない
  （ブローカーが、`bots.json` の `kid` と Bot 名の対応を検証する）。ある Bot のワークフローが侵害されても、他の Bot には届かない。
- **署名専用のロールを分ける。** 実行時にシークレットを読むロール（`<Bot名>`）とは別に、署名だけができるロール `<Bot名>-cred` を作る
  （Bot 側リポジトリのデプロイワークフローの「資格情報の発行」ブロックは、このロールでログインする）。
- **Bot ごとに独立**: Discord トークン、上流セッション、再送バッファ、IDENTIFY 予算、レートリミッタ、ポリシー、intents の上限。
  **共有**: 無効リクエスト予算（Cloudflare の BAN は IP 単位）、ポート、TLS 証明書。
- 資格情報は、検証に失敗すると 401（REST）／4004（Gateway。discord.js は致命エラーとして扱い、再接続しない）。discord.js からは `TokenInvalid` に見える。
  **JyracBOT の `loginWithRetry` は、TokenInvalid で「Botトークンが無効です」と出して終了する。**

### OpenBao 側（追加）
1. transit エンジンを有効化し、Bot ごとに鍵を作る: `bao write -f transit/keys/discord-broker-cred-<bot> type=ed25519`
2. 公開鍵を取り出して、`deploy/broker/bots.json` の `credential_keys` に書く（公開鍵なので、リポジトリに置いてよい）:
   `bao read -field=keys transit/keys/discord-broker-cred-<bot>` の `"1".public_key`（生の 32 バイトの base64。そのまま書ける）。
   `kid` は `<bot>-<バージョン>`（例 `jyracbot-1`）。
3. ポリシー `discord-cred-<bot>`: `path "transit/sign/discord-broker-cred-<bot>" { capabilities = ["update"] }`
4. JWT ロール `<bot>-cred`（ポリシーは上の 1 つだけ。`token_ttl=60s`、`token_num_uses=2` 程度。bound claims は Bot のリポジトリに合わせる）
5. KV `kv/secrets/discord-broker/config` に `discord_token_<bot>` を Bot ごとに追加

### Bot を 1 つ追加する手順
1. Developer Portal で Bot を作り、intents を設定する（特権 intents は Bot ごとに）
2. OpenBao: 上の 1〜5 を、新しい Bot で行う
3. `bots.json` に、新しい Bot の `bots.<name>` と `credential_keys` を追加し、`render.yaml` の `BROKER_BOTS` に名前を足す → **ブローカーを再デプロイ**
   （★ 再デプロイは、全 Bot の Gateway が切れ、IDENTIFY を Bot ごとに 1 回消費する）
4. Bot 側: Docker 化とブローカー向けの変更、`deploy-secrets.yml` の `CRED_BOT` / ロール名 / transit 鍵名 / `RENDER_*` を、新しい Bot の名前に置き換える
5. Bot をデプロイ → ブローカーのログに `{"event":"routed","bot":"<name>"}` と `identify-new` が出ることを確認

### 資格情報の期限と鍵のローテーション
- 既定の有効日数は 180 日（`cred_days`）。**期限が切れると、その Bot は起動できなくなる**（上記の TokenInvalid）。Bot の再デプロイは資格情報を作り直すので、
  期限の前に定期的に再デプロイする（例: 90 日ごと）か、`cred_days` を長くする。ブローカーの再デプロイは不要。
- 鍵のローテーション: transit 鍵を `rotate` し（バージョン 2）、公開鍵を `kid: <bot>-2` として `bots.json` に**追加**してブローカーを再デプロイ →
  Bot の `cred_key_version=2` でデプロイ → 旧 kid を `bots.json` から消してブローカーを再デプロイ（旧 kid の資格情報はすべて無効になる）。
- 漏えい時の失効: 該当する kid を `bots.json` から消して再デプロイする（その鍵の資格情報はすべて無効）。

## OpenBao / NetBird 側でやること（OpenBao を管理するセッション向け）
1. **KV** `kv/secrets/discord-broker/config` に、次のフィールド:
   - `discord_token`（Developer Portal の Bot トークン）
   - `netbird_config_b64`（ブローカー用の固定ピアの設定。他サービスと同じ手順で作る）
   - 任意: `tls_cert_pem` / `tls_key_pem`（PKI から発行できないときのフォールバック）
2. **KV** `kv/secrets/jyracbot/config` に、Bot のシークレット:
   `firebase_service_account`, `google_oauth_client_id`, `google_oauth_client_secret`, `google_oauth_refresh_token`, `gemini_api_key`, `broadcast_password`
   （Bot 側リポジトリの `agent.hcl` と対応。Bot の実際の環境変数名との対応は、移行時に確認すること）
3. **ポリシーと JWT ロール**（`token_period=3600`、他と同じ形）:
   - `discord-broker`: `kv/data/secrets/discord-broker/*` の read ＋ `pki-issue-discord-broker`（`pki_int/issue/discord-broker`）
   - `jyracbot`: `kv/data/secrets/jyracbot/*` の read
   - bound claims は、新しいリポジトリ（`JYRAC/discord-secretless`, `JYRAC/JyracBOT`）に合わせる
4. **PKI ロール** `discord-broker`: `discord-broker.netbird.cloud` だけを発行（名前制約の範囲内）。最長 2160h。
5. **NetBird**:
   - グループ `discord-broker`（固定ピア）、`app-jyracbot`（一時ピア）
   - ポリシー（片方向・TCP・ポート固定）: `app-jyracbot → discord-broker : 8210`、`discord-broker → openbao : 8210`（既存ポリシーの Source に追加）
   - setup key は、デプロイのワークフローが毎回作る（one-off, ephemeral, 24h, `auto_groups=[グループ]`）
6. **GitHub シークレット**: 各リポジトリに、`NETBIRD_SETUP_KEY_ACTIONS`、`RENDER_API_KEY`、`RENDER_DISCORD_BROKER_SERVICE_ID`（Bot 側は `RENDER_JYRACBOT_SERVICE_ID`）、
   `NB_GROUP_ID_DISCORD_BROKER`（Bot 側は `NB_GROUP_ID_JYRACBOT`）、`NETBIRD_API_TOKEN`（既存のワークフローが読む名前に合わせる）
7. **watchdog**: Cloudflare Worker に、新しい 2 つのリポジトリの `watchdog.yml` を毎分呼ばせる。公開側の URL（`https://discord-broker.jyrac.stki.org/healthz` など）は、
   ワークフロー内の値を実際のホスト名に合わせる。**公開側へ毎分触れることが、Render Free のスリープ回避にもなる。**

## 初回の手順
1. ブローカーのリポジトリ（このプロジェクト）を GitHub に置き、Render に `broker/render.yaml` でサービスを作る（`dockerContext: .`）。
2. `Deploy discord-broker secrets` ワークフローを実行 → ビルドと起動 → ログで次を確認:
   `TLS_CERT_SOURCE=pki`、`BROKER listen=127.0.0.1:8210 ...`、`{"event":"listening",...,"tls":true}`、`/healthz` が 200。
3. NetBird の管理画面で、ブローカーの固定ピアの IPv4 を確認し、Bot 側の `render.yaml` の `BROKER_NB_ADDR`（`IPv4:8210`）に設定。
4. Bot: JyracBOT のリポジトリ側で Docker 化とブローカー向けの設定を行う（このリポジトリには含めない）。
5. Render の Bot の環境変数から、**`DISCORD_TOKEN` と Agent で受け取るシークレットを削除**（`entrypoint.sh` は、ダミーでない `DISCORD_TOKEN` が残っていると警告し、ダミーで上書きする）。
6. Bot のデプロイ → ログで確認: `NB: ブローカーへの到達 = ok`、ブローカー側のログに `identify-new`、Bot が ready。
7. **まずは denylist のまま運用**し、ブローカーのログの `"unlisted":true` と `forward-blocked` を見て、1〜2週間後に allowlist へ移行する。

## ロールバック
- 古い（ネイティブ Node の）Bot サービスは、すぐには削除せず**停止して残す**（本物のトークンを環境変数に持ったままなので、移行が安定したら削除する）。
- 戻すときは、ブローカーのサービスを止めてから旧サービスを再開する（同じトークンの Gateway 接続が 2 つ並ぶと、片方が切られる）。

## 既知の制約・未確認
- **ブローカーを再デプロイすると、Render の出口 IP が変わるかもしれない**（未確認）。Discord に対して「生きている IP」を引き当てている場合、再デプロイ（障害時の watchdog、証明書更新、Bot の追加）のたびに失うおそれがある。
  確認が取れるまでは、不要な再デプロイを避ける（Bot の追加は、まとめて行う）。再デプロイなしで Bot を追加できるよう、`bots.json` の再読込（SIGHUP）に対応する余地がある（未実装）。
- ブローカーの再デプロイ中、Bot の Gateway は切れ、REST は失敗する。discord.js は再接続するが、復旧後の最初の接続は新しいセッションの IDENTIFY になる。
- **OpenBao が封印されている間に、ブローカーが再起動すると、起動できない**（unseal は手動）。OpenBao の再デプロイと、ブローカーの再起動が重なると、Bot が止まる。
- `/etc/hosts` へ書けること、`NODE_EXTRA_CA_CERTS` が `ws` にも効くこと（テストでは確認済み）、`netbird` が Alpine で動くこと（rclone の実績あり）は、実環境で確認する。
- Bot の他のシークレットの環境変数名と、`agent.hcl` の `env_template` の対応は、Bot の実際の使い方に合わせて確認する。
