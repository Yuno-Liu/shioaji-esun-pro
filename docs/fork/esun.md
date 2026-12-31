# 玉山整合與 Docker 部署（fork 專屬）

本文件是 fork（Shioaji Esun Pro）的玉山證券整合與 Docker 網頁版部署說明。上游 README 保持原樣，
fork 專屬內容都放在 `docs/fork/`。詞彙定義見 [context-esun.md](context-esun.md)，同步上游的流程見
[upstream-sync.md](upstream-sync.md)。

## 架構

預設採「永豐取行情 ＋ 玉山負責股票下單與帳務」雙券商並行，也可以在頂欄切換玉山或永豐帳號下單。

```mermaid
flowchart TD
    Client["瀏覽器<br/>http://127.0.0.1:8080"]
    subgraph Docker["Docker Compose"]
        Nginx["shioaji-pro-web（nginx 1.30）<br/>127.0.0.1:8080 → 容器 :8080<br/>SPA ＋ 零緩衝 SSE 反向代理"]
        Sinopac["shioaji-pro-sinopac（shioaji-cli，版本＝SHIOAJI_VERSION）<br/>共用 web 網路命名空間 127.0.0.1:21322"]
        CondEngine["shioaji-pro-cond-engine（Node 22，uid 10002）<br/>共用 web 網路命名空間 127.0.0.1:8091"]
        EsunBridge["shioaji-pro-esun-bridge（Python 3.11，uid 10001）<br/>compose 內網 :8090，不發佈到主機"]
    end
    Client -->|"/、/api/*、/esun/*、/cond/*"| Nginx
    Nginx -->|"/api/*"| Sinopac
    Nginx -->|"/esun/*（注入 X-Esun-Bridge-Token）"| EsunBridge
    Nginx -->|"/cond/*、退訂（注入 X-Cond-Engine-Token）"| CondEngine
    CondEngine -->|"行情、下單"| Sinopac
    Sinopac --> SinopacCloud["永豐金證券"]
    EsunBridge -->|"REST ＋ WebSocket"| EsunCloud["玉山證券"]
```

| 服務（容器名稱） | 映像 target | 說明 |
| --- | --- | --- |
| `shioaji-pro-web`（`shioaji-pro-web`） | `runner` | nginx 代管建置後的 SPA（`index.html`、`approval.html`），反向代理 `/api/` 與 `/esun/`。只接受允許的 Host，拒絕跨來源請求，加上防點擊劫持等安全標頭。 |
| `shioaji-server`（`shioaji-pro-sinopac`） | `shioaji` | 永豐 Shioaji API server。版本取自 repo 根目錄 `SHIOAJI_VERSION`（與上游 CI 同一來源）；讀取 `.env` 的 `SJ_API_KEY`／`SJ_SEC_KEY`，未設定時只待命並回報 unhealthy。 |
| `cond-engine`（`shioaji-pro-cond-engine`） | `cond-engine` | 伺服器端條件單引擎（[conditional-orders.md](conditional-orders.md)）。預設 `COND_ENGINE_SEND=off` 只記錄、不送單。以非 root（uid 10002）、唯讀檔案系統執行，狀態存於具名 volume `cond-state`（`/app/state`），記憶體上限 256 MB。沒有它時其他功能照常。 |
| `esun-bridge`（`shioaji-pro-esun-bridge`） | `esun-bridge` | 玉山證券橋接（`server/`）：委託、改價、減量、刪單、庫存、餘額、交割款、損益，以及 WebSocket 轉 `/esun/stream/orders` SSE。以非 root（uid 10001）執行，設定檔目錄唯讀掛載，登入熔斷狀態存於具名 volume `esun-state`（`/app/state`）。 |

## 前置準備

### 1. 憑證（`./certs/`）

```text
./certs/esun_cert.p12      # 玉山憑證
./certs/Sinopac.pfx        # （選填）永豐憑證，永豐下單才需要
```

設定檔的 `[Cert] Path = certs/esun_cert.p12` 以「設定檔所在目錄」為基準解析，所以既有的「設定檔在專案根目錄、
憑證在 `certs/`」佈局不需要搬檔。

### 2. 玉山設定檔

雙環境（推薦）：在專案根目錄放測試與正式兩個設定檔，頂欄可以切換；只提供其中一個時，另一個環境會顯示為不可選。

```powershell
# Windows PowerShell
Copy-Item esun-config.simulation.ini.example esun-config.simulation.ini   # 別名：esun-config.sim.ini、esun-config.test.ini
Copy-Item esun-config.production.ini.example esun-config.production.ini   # 別名：esun-config.prod.ini
```

```bash
# Linux / macOS / Git Bash
cp esun-config.simulation.ini.example esun-config.simulation.ini
cp esun-config.production.ini.example esun-config.production.ini
```

單一設定檔（向下相容）：複製 `esun-config.ini.example` 為 `esun-config.ini`，以 `[Core]` 判定環境：

```ini
[Core]
# 正式：Entry = https://esuntradingapi.esunsec.com.tw/api/v1（不可有 Environment 欄位）
# 測試：Entry = https://esuntradingapi-simulation.esunsec.com.tw/api/v1 且 Environment = SIMULATION
Entry = https://esuntradingapi.esunsec.com.tw/api/v1

[Cert]
Path = certs/esun_cert.p12

[Api]
Key = 您的玉山_API_KEY
Secret = 您的玉山_API_SECRET

[User]
# 11 碼（前 4 碼分公司代碼 + 7 碼帳號）或 7 碼帳號
Account = 8840xxxxxxx
```

橋接的監聽位址與埠號**不從設定檔讀取**，請用環境變數 `ESUN_SERVER_HOST`（預設 `127.0.0.1`）與 `ESUN_SERVER_PORT`（預設 `8090`）。

### 3. `.env`

複製 `.env.docker.example` 為 `.env`（一鍵部署腳本會自動複製），填入：

```dotenv
ESUN_ACCOUNT_PASSWORD=您的玉山證券登入密碼   # 輸錯 3 次會被玉山鎖帳（AGA0000）
ESUN_CERT_PASSWORD=您的玉山憑證密碼
SJ_API_KEY=您的永豐_API_KEY
SJ_SEC_KEY=您的永豐_SECRET_KEY
SJ_PRODUCTION=false                       # 永豐模擬模式即可取得完整即時行情
```

其他常用變數：

| 變數 | 預設 | 用途 |
| --- | --- | --- |
| `WEB_BIND` | `127.0.0.1` | web 在主機上綁定的位址。 |
| `WEB_PORT` | `8080` | web 在主機上的埠號。 |
| `WEB_SERVER_NAMES` | 空 | 額外允許的 Host（空白分隔），同時是 nginx `server_name` 與橋接 `ESUN_ALLOWED_HOSTS`。 |
| `WEB_BASIC_AUTH` | `off` | nginx Basic Auth 的 realm；`off` 表示停用。 |
| `WEB_ALLOWED_TAILSCALE_LOGIN` | 空 | 選用：只允許這個 Tailscale 帳號，其他人回 403。空白表示不檢查；用法、測試與限制見 [mobile.md](mobile.md#選用只允許一個-tailscale-帳號)。 |
| `ESUN_BRIDGE_TOKEN` | 空 | nginx 存取橋接的共享 token；部署腳本會自動產生（不顯示）。瀏覽器不持有 token。 |
| `COND_ENGINE_SEND` | `off` | 條件單引擎的送單模式：`off` 只記錄；`simulation` 在永豐模擬環境送單。其他值引擎拒絕啟動，沒有正式環境的選項。 |
| `COND_ENGINE_TOKEN` | 空 | nginx 存取條件單引擎的共享 token；部署腳本會自動產生（不顯示），重複執行不更換。空值時引擎拒絕所有條件單操作，退訂直接走 sidecar，其他功能不受影響。 |
| `ESUN_CONFIG_HOST_DIR` | `.` | 玉山設定檔所在的主機目錄，唯讀掛載到橋接的 `/app/host-config`。預設會讓橋接也讀得到 `.env`，建議[搬到獨立目錄](#玉山設定檔放在獨立目錄)。 |
| `ESUN_CERTS_HOST_DIR` | `./certs` | 玉山憑證所在的主機目錄，唯讀掛載到橋接的 `/app/certs`。永豐固定使用 `./certs`。 |
| `ESUN_BRIDGE_UPSTREAM` | `http://esun-bridge:8090` | nginx 的橋接上游（結尾不要加 `/`）。 |
| `SHIOAJI_API_UPSTREAM` | `http://127.0.0.1:21322` | nginx 的永豐上游。 |

> `.env`、設定檔、`certs/`、`*.p12`、`*.pfx` 都列在 `.gitignore` 與 `.dockerignore`，不會被提交或進入建置 context。
> 密碼目前仍以環境變數傳入容器：具有 Docker 權限的本機使用者可以用 `docker inspect` 看到，請只在自己的電腦上執行。

## 啟動

一鍵部署腳本會檢查 Docker、初始化缺少的 `.env`／設定檔／`certs/`、產生 `ESUN_BRIDGE_TOKEN` 與
`COND_ENGINE_TOKEN`，再建置並更新 web、永豐 sidecar 與條件單引擎（指定服務並加 `--no-deps`）；
任何 docker 指令失敗都會中止並回報，不會把舊容器的狀態誤報成新版已部署。

`up` 不動已存在的 `esun-bridge` 容器（不論執行中或停止），只印出目前狀態；容器不存在時（首次安裝、`down` 之後）才建立。
`restart` 等於 `down` 再 `up`，會連 bridge 一起停掉並重新登入玉山。要更新 bridge 請在收盤後明確執行：

```bash
docker compose up -d --build --no-deps esun-bridge
```

最後的檢查發現條件單引擎在[安全模式](conditional-orders.md#84-持久化與單一實例)時，腳本會以失敗結束並顯示原因；容器仍在執行，其他功能可以使用。
這項檢查在容器內讀取引擎狀態，開了 `WEB_BASIC_AUTH` 也有效。

基礎映像（nginx、Node、Python）有安全更新時，加上 `--pull`（PowerShell 是 `-Pull`）先取得最新版本再建置，並直接啟動剛建好的映像；下載或建置失敗時，執行中的容器完全不動。
預設不取得，因為需要連到 Docker Hub，也可能帶進還沒測過的小版本。執行前先替目前的映像加上[回滾](#回滾)用的 tag。bridge 不在範圍內。

```bash
./scripts/deploy-docker.sh up --pull
```

相依套件的已知漏洞由 GitHub Actions 的 `dependency-audit` 每週檢查一次，也可以手動執行。它不在 pull request 執行，不會擋住合併；
npm 套件有高風險以上、或橋接的 Python 套件有任何已知漏洞時，那次執行顯示失敗。第一次要到 Actions 頁啟用它。

**web 一律盤外部署**：web 重建時，共用它網路命名空間的 sidecar 與條件單引擎都會跟著重建，期間行情中斷、條件不會判斷。

```powershell
pnpm run docker:deploy                 # 需要 PowerShell 7（pwsh）
.\scripts\deploy-docker.ps1 -Action up # Windows PowerShell 5.1 也可直接執行
```

```bash
./scripts/deploy-docker.sh up          # Linux / macOS / Git Bash
```

或直接使用 compose（不會自動產生 token；沒有 token 時橋接只在 compose 內網可達，條件單引擎拒絕所有操作）。
不指定服務時會包含 `esun-bridge`，映像或設定有變就會重建它：

```bash
docker compose up -d --build
```

開啟 <http://127.0.0.1:8080>。web 預設只綁 IPv4 的 127.0.0.1；Windows 會先以 IPv6（::1）解析 `localhost`，用 `localhost` 開啟時每條新連線都要等退回 IPv4 才成功（瀏覽器約 0.2–0.3 秒，部分程式約 2 秒），建議改用 127.0.0.1。

`package.json` 的 `docker:deploy`／`docker:down`／`docker:status` 呼叫 `pwsh`；Linux／macOS 請安裝 PowerShell 7，或改用
`./scripts/deploy-docker.sh`。

### Windows 宿主機橋接（`-HostBridge`，進階）

```powershell
.\scripts\deploy-docker.ps1 -Action up -HostBridge
```

腳本會以 `deploy/install_sdk.py` 安裝並驗證 Windows wheel，在宿主機背景啟動 `server/esun_trade_server.py`
（預設只綁 `127.0.0.1:8090`，日誌在 `esun-bridge.log`／`esun-bridge.err.log`），再以 `--no-deps` 啟動 web、永豐與條件單引擎容器，
nginx 透過 `host.docker.internal` 代理到宿主機。若容器連不到宿主機的 127.0.0.1，可設定 `ESUN_HOST_BRIDGE_BIND=0.0.0.0`
（橋接仍要求 `ESUN_BRIDGE_TOKEN`）。

- 宿主機橋接的 `ESUN_BRIDGE_TOKEN`、密碼與 `ESUN_ALLOWED_HOSTS` 每次都從 `.env` 重新讀取（同名鍵重複時與 compose 相同，
  以最後一行為準），只在啟動子程序的當下帶入；腳本結束時會把它改動過的 PowerShell 環境變數還原，同一個視窗重跑或改用
  全容器模式不會沿用殘留值。執行腳本前自行在 shell 設定的變數優先且會保留。
- `ESUN_ALLOWED_HOSTS` 未設定時，以 `WEB_SERVER_NAMES`（shell > `.env` > 空）帶入，與容器模式的 compose 對應一致；
  依[區網存取](#區網存取)設定 `WEB_SERVER_NAMES` 後，宿主機橋接也會接受這些 Host（否則 `/esun/` 會回 421）。
- **Linux Docker Engine**（非 Docker Desktop）自行在宿主機執行橋接時（模式 B；`-HostBridge` 只支援 Windows）：nginx 以 resolver 在執行期解析
  `ESUN_BRIDGE_UPSTREAM`，不讀 `/etc/hosts`，compose `extra_hosts` 寫入的 `host.docker.internal` 會解析失敗（`/esun/` 回 502）。
  請把 `.env` 的 `ESUN_BRIDGE_UPSTREAM` 設為 gateway IP，例如 `http://172.17.0.1:8090`。Docker Desktop（Windows／macOS）不受影響。

## 安全模型

- **只綁本機**：web 預設發佈到 `127.0.0.1`；`esun-bridge` 只 `expose` 在 compose 內網，不發佈到主機。
- **Host 允許清單**：nginx 只服務 `localhost`、`127.0.0.1` 與 `WEB_SERVER_NAMES`，其他 Host（例如 DNS rebinding、以區網 IP 直連）
  由預設 server 直接斷線（444）。橋接另有自己的 Host 白名單（`ESUN_ALLOWED_HOSTS`）。
- **跨來源防護**：`/api/` 與 `/esun/` 拒絕 Origin 與 Host 不符、`Origin: null`、`Sec-Fetch-Site: cross-site/same-site` 的請求（403）。
- **橋接 token**：nginx 在 `/esun/` 注入 `X-Esun-Bridge-Token` 並覆寫客戶端自帶的同名標頭；橋接以常數時間比對。
  也就是說，nginx 本身就是信任邊界——能連到 nginx 的人就能操作交易端點。
- **條件單引擎**：`/cond/` 套用與 `/api/` 相同的來源與 JSON 檢查，只允許 GET／POST，本文上限 64 KiB。`X-Cond-Engine-Token` 只注入
  `/cond/` 與 `POST /api/v1/stream/unsubscribe`，不會送到 sidecar 或 bridge。引擎不持有任何券商金鑰，只聽容器內的 127.0.0.1。
- **安全標頭**：`X-Frame-Options: DENY`、`Content-Security-Policy: frame-ancestors 'none'`、`X-Content-Type-Options: nosniff`、
  `Referrer-Policy: same-origin`；`index.html`／`approval.html` 不快取，只有帶雜湊的資產長期快取。
- **最小權限**：橋接以 uid 10001 執行、`cap_drop: ALL`、`no-new-privileges`，設定檔目錄唯讀掛載。web 與永豐 sidecar 也有
  `no-new-privileges` 與行程數上限（512），但仍以映像預設的使用者執行。
- **SDK 完整性**：`deploy/install_sdk.py` 以 `deploy/esun_trade.sha256` 驗證 wheel，雜湊不符或沒有相容平台的 wheel 時建置失敗。
  repo 只附 Linux x86_64 與 Windows x64 wheel；ARM 主機（例如 Apple Silicon）需要另外取得對應 wheel。

## 區網存取

**不要把 8080／8090 直接暴露到區網。** 真的需要讓其他裝置連線時：

1. 產生 htpasswd（任一方式）：
   ```bash
   docker run --rm httpd:2.4-alpine htpasswd -nbB trader '強密碼' > ./secrets/htpasswd
   ```
2. 在 `.env` 設定：
   ```dotenv
   WEB_BIND=0.0.0.0              # 或指定網卡 IP
   WEB_SERVER_NAMES=192.168.1.20 trade.lan
   WEB_BASIC_AUTH=ShioajiPro
   ```
3. 以 `docker-compose.override.yml` 唯讀掛載 htpasswd：
   ```yaml
   services:
     shioaji-pro-web:
       volumes:
         - ./secrets/htpasswd:/etc/nginx/auth/htpasswd:ro
   ```
4. `docker compose up -d`。Basic Auth 走明文 HTTP，跨出可信任網段時請在前面加 TLS 反向代理。

> **手機下單必須經 HTTPS（secure context）。** 區網 HTTP 只能開啟頁面、**無法下單**：非 secure context 沒有 Web Locks，
> 行情與回報串流不會連線，下單閘門會一直擋單。手機請依 [mobile.md](mobile.md) 在 nginx 前面加 TLS 前端
> （Tailscale 或 Caddy），原因與實測見 [手機版規格 §3](mobile-trading-spec.md#3--phase-0https-存取層硬性前置)。

容器 healthcheck 使用免驗證的 `/healthz`，啟用 Basic Auth 不影響健康狀態。

## 非 root 與檔案權限

橋接以 uid 10001 執行。Docker Desktop（Windows／macOS）的綁定掛載對容器內所有使用者可讀，不需調整；
Linux 主機請確認設定檔與 `certs/esun_cert.p12` 對其他使用者可讀（例如 `chmod o+r`），或在 override 檔中以 `user:` 指定
與檔案擁有者相同的 uid（此時 `esun-state` volume 的擁有者也要一致）。永豐 sidecar（上游 CLI）目前仍以 root 執行。

## 玉山設定檔放在獨立目錄

預設時橋接掛載整個專案目錄與 `./certs`，所以讀得到 `.env`（內含永豐金鑰與憑證密碼）和永豐憑證；永豐 sidecar 也讀得到玉山憑證。
把玉山的檔案搬到專案以外的目錄後，兩邊就互相看不到。不搬也照常運作，橋接不會因此重建。

搬移會重建橋接並重新登入玉山，**請在收盤後進行**：

1. 建立獨立目錄，把玉山的檔案**複製**過去（先不要刪原檔）。設定檔的 `[Cert] Path = certs/esun_cert.p12` 以設定檔所在目錄為基準，
   維持相同的相對位置就不必改：

   ```text
   C:/Users/<你>/shioaji-private/esun/esun-config.production.ini     # 有測試環境時連 esun-config.simulation.ini 一起
   C:/Users/<你>/shioaji-private/esun/certs/esun_cert.p12
   ```

2. `.env` 加上兩行，請用完整路徑、正斜線，後面不要接註解：

   ```dotenv
   ESUN_CONFIG_HOST_DIR=C:/Users/<你>/shioaji-private/esun
   ESUN_CERTS_HOST_DIR=C:/Users/<你>/shioaji-private/esun/certs
   ```

3. 只重建橋接，不動 web 與永豐：

   ```bash
   docker compose up -d --no-build --no-deps esun-bridge
   ```

4. 確認登入正常，而且看不到永豐的檔案：

   ```bash
   curl http://127.0.0.1:8080/esun/health                                  # loggedIn 要是 true，環境要正確
   docker compose exec esun-bridge ls -A /app/host-config /app/certs       # 只能有玉山的檔案，不能有 .env 或 Sinopac.pfx
   ```

5. 正常使用一個交易日後，再刪除專案目錄裡玉山的 `esun-config*.ini`（保留 `.example`）與 `certs/esun_cert.p12`。永豐憑證留在 `./certs`，`SJ_CA_PATH` 不用改。

**還原**：把 `.env` 的這兩行刪掉（原檔已刪除時先複製回專案目錄與 `certs/`），再執行步驟 3 的指令，並確認 `/esun/health`。

部署腳本依這兩個設定找檔案；目錄不存在時會停止並提示，不會讓 Docker 建出空目錄。
`-HostBridge` 只用設定檔目錄底下的 `certs`（如上面的範例）；`ESUN_CERTS_HOST_DIR` 指到其他位置時會停止並提示，不會默默用到專案 `certs/` 裡的舊憑證。

## 玉山 API 官方限制與橋接防護

| 項目／代碼 | 官方限制 | 橋接防護 |
| --- | --- | --- |
| 登入鎖帳（`AGA0000`） | 連續密碼錯誤 3 次鎖帳 | 單次熔斷：登入失敗後鎖定（`loginLocked`），不自動重試；熔斷狀態寫入 `ESUN_STATE_DIR`（Docker 為具名 volume），容器重啟後不會再自動登入，須修正後手動重連 |
| 登入頻率（`AGR0000`） | 每分鐘 10 次 | 滑動視窗限流；觸發後冷卻 60 秒 |
| 每日登入（`AGR0004`） | 每日 300 次 | 每日累計計數 |
| 登入 token 換日失效 | 台北換日後舊登入失效（WebSocket 1011 `Token Validation Error`、SDK `A0000x: response parse Error`） | 判定依「登入開始時間」（`client.login()` 前記錄）：早於「今日 00:00 ＋ `ESUN_AUTO_RELOGIN_NOT_BEFORE`（預設 00:05）」的 session 視為換日前 session（含 23:59:59 開始、午夜後才完成，以及 00:00–00:05 間完成的登入）。換日前 session 收到 WebSocket token 錯誤或 SDK 回應解析失敗時判定失效；之後才登入的 session 收到 token 錯誤屬「日間失效」（可能在其他地方重新登入），**不自動重新登入**，health 要求手動重連，以免踢掉其他工具的登入。失效後 health 改回 `loggedIn: false`、`sessionExpired: true`；委託在呼叫 SDK 前即以 503 `ESUN_SESSION_EXPIRED`（`not_sent`）拒絕，查詢回 503；舊 WebSocket 停止重連；已在 SDK 呼叫中的委託維持 `accepted`／`unknown`。換日型失效自動重新登入（`ESUN_AUTO_RELOGIN=0` 可停用）：第一次在 max(偵測＋2 秒, 今日 00:05) ＋ 0–60 秒隨機延遲（`ESUN_AUTO_RELOGIN_JITTER_SECONDS`）；只有明確未送出的網路失敗（DNS、connection refused、unreachable）與 AGR0000（至少等完冷卻）依 2／5／10 分鐘重試（`ESUN_AUTO_RELOGIN_RETRY_MINUTES`）；可能已送達伺服器的失敗（timeout、EOF、502／503／504）同一次失效最多 2 次嘗試。只有明確的憑證錯誤（AGA0000、密碼、憑證）才啟動持久熔斷；無法辨識的回應（含 `A0000x: response parse Error`、SDK 核心 panic）改為 `autoRelogin.state: paused`，不寫熔斷與指紋，按「重新連線」即可手動登入。手動登入路徑的分類維持 fail-safe（無法辨識一律視為憑證錯誤）。每次嘗試記錄時間與結果 |
| WebSocket 保活與重連 | SDK 原生不送 ping。實測玉山會回應 ping，另外每條連線約每 120 秒多送一個 pong | 每 30 秒送一次 ping，但不使用 websocket-client 的 `ping_timeout`：它把「距上次 ping 超過逾時才到的 pong」當成逾時，玉山多送的那個 pong 會讓健康的連線被切斷（2026-11-13 正式環境 55 分鐘誤斷 21 次，全部落在連線後 120 秒的整數倍）。半開連線改由靜默看門狗偵測：90 秒沒有任何訊息、ping 或 pong 就關線重連（`WS_SILENCE_SECONDS`，依賴玉山回應每 30 秒的 ping，不可拿掉或拉長 ping 間隔）。握手（TCP＋TLS＋HTTP upgrade）逾時 20 秒；連線建立後的讀取逾時 75 秒，只限制「讀到一半就停住」的 frame，安靜的連線不受影響。重新連上後查一次委託並發 `resync`（`ws_reconnected`），發布前把庫存快取標成需重讀；連不上的嘗試每 60 秒最多補查一次（斷線後第一次失敗立即補查），發的是同一個事件。兩者以 `wsOpen` 區分：發布當下與券商的 WebSocket 開著才是 `true`（重新連上後在查詢期間又斷線也算 `false`）。`false` 表示回報還收不到，前端只在 `true` 時自動重讀持倉並解除待對帳。這次登入後還沒觀察到任何一次連線開啟時不帶 `wsOpen`（分不出「沒開」與「偵測不到」，例如 SDK 改版讓 patch 失效），前端視同舊版 bridge，不自動重讀。 |
| 委託頻率（`AGR0002`） | 每秒 20 筆 | 限制 18 筆／秒 |
| 每日委託（`AGR0001`） | 每日 2,000 筆 | 新單、改價、改量、刪單合計計數 |
| 委託數量 | 整股 499 張／零股 999 股 | 前端與橋接都先檢查 |
| 預約單（`AG0006`） | 預約單不可改價改量 | 直接拒絕，只允許刪單後重下 |
| 改價條件 | 僅限價 ROD 可改價 | 市價、IOC、FOK 禁止改價 |
| 銀行餘額 | 避免高頻查詢 | 180 秒快取 |
| 交割款（`AGR0006`） | 每分鐘 3 次 | 25 秒快取 ＋ 3 次／分限流 |
| 庫存（`AGR0003`） | 每分鐘 10 次 | 6 秒快取，收到成交（MAT）即失效 |
| 已實現損益（`AW00002`／`AW00003`） | 區間不超過 180 天 | 自動鉗位在 180 天內 |

改量的語意固定為「**減少量**」（與上游 `updateOrderQty` 及 SDK `cancel_order(cel_qty=…)` 一致），委託 mutation 的請求／回應
信封與結果未知的處理方式見 [context-esun.md](context-esun.md)。

SDK 例外一律視為結果未知，只有「整段訊息為 `代碼: 內容`、內容不含逾時／連線／重試等字、且代碼在該操作的允許清單內」才回
422 `rejected`（`code` 為子碼）：下單只認 `000013` 且「後台錯誤」後接 `ODR0239`（警示股預收），之後一定在背景跑一次
權威委託查詢（與失敗 ACK 共用排程；即使本行程還沒收過失敗 ACK，或已有查詢在途，也會再跑一次在拒絕之後才開始的查詢），
完成後發 `resync`（`failed_ack_refreshed`、`cacheRefreshed: true`）；刪單、改價、改量只認 `AG00005`、`AG00004`。清單外的代碼
維持 502／504 `unknown` 並記 log。

成交回報（SSE `deal`）另帶 `esun_covered_by_snapshot`（這筆成交已含在列上的快照成交量內）與 `esun_order_mat_qty_share`
（套用後的委託累計成交股數，不超過委託量）；列上 `esun_fills` 的同一筆也帶 `esun_covered_by_snapshot: true`。
`esun_fills` 另帶 `mat_ts`（該筆成交自己的時間，ISO 8601、+08:00；回報沒有 `mat_time` 時不帶，前端視為成交時間未知，不以委託時間代替）。橋接列的成交、
取消量為 max(快照／ACK, 回報累計)，快照較小時不會往下修（玉山 REST 可能落後 WebSocket）；回報累計超過委託量時以委託量為上限，
並在列上加 `esun_quantity_conflict`（`reason: exceeds_order`、`report_shares`、`org_shares`、`raw_shares` 為列本身的快照／ACK
股數）並記 warning，直到列本身的數量達到委託量才清除。成功的 ACK 不會讓 `org_qty`
變小（減量以 `cel_qty` 表示，差異記 warning）。每筆 ACK、MAT 以 INFO 記錄去識別化的原始欄位（委託書號只留末 2 碼，不記帳號、
身分證），用來確認 `mat_qty` 是單筆或累計，以及 ACK `org_qty` 的語意。

## 常用管理與排錯指令

```bash
pnpm run docker:status                    # 或 docker compose ps
curl http://127.0.0.1:8080/esun/health    # 玉山登入狀態、環境、待配置項目
curl http://127.0.0.1:8080/api/v1/info    # 永豐 sidecar 狀態
docker compose exec esun-bridge curl -s localhost:8090/esun/livez   # 直接檢查橋接存活（不經 nginx）
./scripts/deploy-docker.sh up             # 修改 .env 後重新載入 web、sidecar、條件單引擎（盤外；bridge 另外處理）
docker compose logs -f esun-bridge        # 或 shioaji-server、shioaji-pro-web、cond-engine
pnpm run docker:down                      # 或 docker compose down
```

### 玉山 WebSocket 斷線排查

`docker compose logs esun-bridge` 裡與回報連線有關的訊息：

- `ping/pong timed out`：2026-11-13 之後不應再出現（原因見上表「WebSocket 保活與重連」）。
- `已 N 秒無任何訊息，視為斷線並重連`：靜默看門狗判定半開連線。偶爾出現是正常的網路中斷；
  如果在安靜但正常的連線上大約每 90 秒出現一次，代表玉山不再回應 ping，要把 `WS_SILENCE_SECONDS` 提高到涵蓋它自己的
  120 秒 pong（例如 150）。
- `已重新連上，查詢補齊委託`：每次重新連上各一次。`尚未重新連上，改以查詢補齊委託`：連不上期間每分鐘最多一次。
- `Connection timed out`：握手 20 秒內沒完成，或連線建立後某個 frame 讀到一半停了 75 秒；之後會依退避重連。
- `用戶端已中斷連線，回應未送達`：瀏覽器在收到回應前就關閉連線（逾時、切到別的 App、關頁面），不是 bridge 的錯誤。
- `/esun/livez` 成功的存取記錄不再寫入日誌（容器健康檢查每 15 秒一次）；失敗仍會記錄。

### bridge 或回報連線不穩時，前端怎麼處理

| 狀況 | 前端行為 |
| --- | --- |
| 開啟 App 時 bridge 不通（部署、重啟中） | 背景重新探測：10、20、40 秒，之後每 60 秒。只在頁面可見時探測，每段可見期間最多 8 次；回到前景或網路恢復時重新計數並立刻探測。bridge 可達後玉山帳戶自動出現，不必重新整理 |
| 選定玉山帳戶，但玉山不通（或帳戶不在清單） | 不改用其他帳戶：該市場停用下單，提示一次「原本使用的帳戶目前無法使用，請重新選擇」。同一個玉山帳戶回來就恢復；也可以自己改選別的帳戶 |
| 玉山環境改變（別的裝置或視窗切換，或回來時環境已不同） | 不自動跟著換：停用下單，要重新選擇。只有**在這個視窗**切換環境時，選取才對應到新環境的同一帳號（或唯一的同類帳戶） |
| 沒有選過帳戶 | 預設只取永豐的第一個可交易帳戶；玉山不當成預設，選一次之後會記住 |
| 頁面從背景回到前景 | 瀏覽器到 bridge 的回報串流超過 30 秒沒有任何活動，就直接重連，不等看門狗 |
| bridge 重新連上券商（`resync` 的 `wsOpen: true`，且委託已重讀） | 委託以 bridge 快取重建；持倉在 7 秒後自動重讀一次並解除待對帳（頁面在背景時，等回到前景再計時）。這次讀取如果被別的讀取或 1.5 秒冷卻吸收、待對帳還在，1.6 秒後補讀，連第一次最多 3 次 |
| bridge 還連不上券商（`wsOpen: false`） | 顯示「回報連線中斷」，已排定的自動重讀取消。這個提示不是常駐的：按「更新」或 App 回到前景的自動讀取會解除當下的提示，bridge 下一次補查（約 1 分鐘內）再提出；重新連上後才不再出現 |
| `resync` 沒帶 `wsOpen`（較舊的 bridge，或 bridge 這次登入後還沒觀察到連線開啟） | 分不出上面兩種，維持手動：持倉待對帳保留到按「更新」 |

### 條件單引擎上線與確認

盤外進行（web 重建會中斷行情）。以下指令只顯示有沒有設定，不會印出 token：

1. 確認 `.env` 已有 `COND_ENGINE_TOKEN`。部署腳本會自動產生；直接用 compose 時不會：

   ```bash
   grep -q '^COND_ENGINE_TOKEN=.' .env && echo "token 已設定" || echo "沒有 token：請先執行 ./scripts/deploy-docker.sh up"
   ```

2. 用部署腳本更新，再確認 web 與引擎的容器都拿到 token：

   ```bash
   ./scripts/deploy-docker.sh up
   for c in shioaji-pro-web cond-engine; do
     docker compose exec -T "$c" sh -c '[ -n "$COND_ENGINE_TOKEN" ] && echo "token 已設定" || echo "沒有 token"'
   done
   ```

   任何一邊沒有 token，或 web 是在設定 token 之前建立的，引擎會拒絕所有條件單操作：手機不會出現入口（曾經連上過的瀏覽器會顯示沒有權限），鎖單也無法暫停引擎。

3. 確認引擎健康，並讀得到狀態：

   ```bash
   docker inspect -f '{{.State.Health.Status}}' shioaji-pro-cond-engine   # 要是 healthy；安全模式也是 healthy，所以還要看下一行
   curl -s http://127.0.0.1:8080/cond/healthz                                     # 要是 "ready":true、"safeMode":false
   curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8080/cond/v1/status  # 要是 200；403 是 token 不對，502 是引擎不在同一個網路命名空間
   ```

   開啟 Basic Auth 時，`curl` 要加上 `-u <帳號>`。
4. 手機「委託」的「條件單」標題不是「尚未就緒，沒有在監看」，才算完成。

### 永豐 sidecar 與條件單引擎卡在舊的網路命名空間

`shioaji-server` 與 `cond-engine` 以 `network_mode: service:shioaji-pro-web` 共用 web 的網路命名空間。web 單獨重啟（`docker restart`、
當掉後依 restart 政策自動重啟）或單獨重建時，兩者仍留在舊的命名空間，nginx 連不到它們，`/api/` 與 `/cond/` 回 502。
sidecar 的 healthcheck 同時檢查自己的 `/api/v1/info` 與 web 的 `/healthz`（免 Basic Auth），這時會顯示 unhealthy；
條件單引擎的 healthcheck 也一樣，而且連不到 web 時會自己停止送單。

**約 2 分鐘後會自動恢復**：兩個容器各自結束，由 `restart: always` 重新啟動並加入 web 目前的命名空間。

- sidecar 由 healthcheck 判斷：自己的 `/api/v1/info` 正常，而 web 的 `/healthz` 連續 8 次（每 15 秒一次）失敗。
- 引擎由程式自己判斷（連續 2 分鐘），而且確定沒有委託在等回應才結束。
- 兩者都要先成功連上過 web 一次才會計算，所以啟動中、或 web 自己一直壞掉時，最多重啟一次，不會一直重複。
- 紀錄看得到原因：sidecar 是「連不到網頁服務約 2 分鐘」，引擎是 `webLost`。
- web 停止超過 2 分鐘時（例如 `docker compose stop shioaji-pro-web`），兩者結束後無法啟動，會停在 Exited：把 web 啟動後執行
  `docker compose up -d --no-build --no-deps shioaji-pro-web shioaji-server cond-engine`。
- web 是單獨「重建」（容器 ID 改變）時，兩者也會停在 Exited，用下面的指令恢復。

等不及，或 3 分鐘後仍沒有恢復時，兩個一起重建：

```bash
docker compose up -d --no-deps --force-recreate shioaji-server cond-engine
```

只重建這兩個，不碰 web 與玉山 bridge（沒有部署條件單引擎時去掉 `cond-engine`）。`--force-recreate` 不可省：web 是「重啟」（容器 ID 不變）時，compose 認為 sidecar
設定沒變、狀態為 Running，不加這個參數會什麼都不做（2026-11-13 以一次性 compose 專案實測；web 是「重建」時，不加也會重建）。

### 回滾

**先停條件單引擎**，再回滾 web 或 sidecar，避免引擎在新舊版本混用時判斷或送單：

```bash
docker compose stop cond-engine
docker tag shioaji-pro-app-shioaji-pro-web:<回滾 tag> shioaji-pro-app-shioaji-pro-web:latest
docker compose up -d --no-build --no-deps shioaji-pro-web shioaji-server
# 確認行情與畫面正常後，才啟動引擎
docker compose up -d --no-build --no-deps cond-engine
# 啟動約 30 秒後確認引擎在新的網路命名空間：要是 healthy
docker inspect -f '{{.State.Health.Status}}' shioaji-pro-cond-engine
```

不是 `healthy`（或 `/cond/` 回 502）時，引擎可能還留在舊的網路命名空間，強制重建它：

```bash
docker compose up -d --no-build --no-deps --force-recreate cond-engine
```

- 引擎停止期間條件不會判斷，已在券商的委託不受影響；退訂會自動改走 sidecar。瀏覽器的停損停利照常可以新增、恢復與送出。
- 回滾到沒有 `/cond/` 的 web 映像時，不要啟動引擎：手機打不開畫面、無法暫停。
- `docker compose stop` 停掉的引擎在 Docker 重啟後會再啟動（`restart: always`）。要長時間停用，另外把 `.env` 的 `COND_ENGINE_SEND`
  設為 `off`；要完全移除容器用 `docker compose rm -sf cond-engine`（狀態留在 `cond-state` volume）。
- 狀態檔版本比程式新時，引擎進入安全模式（只能查看），不會嘗試轉換。不要刪除 `cond-state`：裡面有條件、委託紀錄與暫停狀態。

### 日誌輪替

所有服務都使用 json-file 日誌輪替（每檔 10 MB、保留 3 檔，`docker-compose.yml` 的 `x-logging`），重建容器後生效。
`esun-bridge` 的輪替在 2026-11-13 加入設定。注意：修改 `esun-bridge` 的 compose 設定會讓下一次 `docker compose up`
重建連著玉山正式環境的 bridge，所以它的設定只在收盤後、準備重建 bridge 時調整。

### web 不依賴 esun-bridge

`shioaji-pro-web` 沒有 `depends_on: esun-bridge`：nginx 以 resolver 在執行期解析 bridge，bridge 停止時 web 照常運作，
`/esun/` 回 502。因此 `docker compose up -d shioaji-pro-web shioaji-server cond-engine` 不會把刻意停掉的 bridge 啟動起來；
要啟動 bridge 時請明確寫出 `esun-bridge`，或不指定服務。

### 重啟策略

| 服務 | `restart` | 原因 |
| --- | --- | --- |
| `shioaji-pro-web`、`shioaji-server`、`cond-engine` | `always` | Docker Desktop 或主機重啟後自動啟動。三者共用網路命名空間，必須用同一個策略 |
| `esun-bridge` | `unless-stopped` | 一啟動就登入玉山，重啟後要不要啟動由使用者決定 |

原本三個都是 `unless-stopped`。Docker Desktop 正常關閉時會先停掉容器，`unless-stopped` 之後就不再啟動：2026-11-13 主機重開機與
Docker Desktop 重啟各一次，整組服務都停著直到手動啟動。以同版本引擎（29.9.3）的巢狀 daemon 實測，`always` 在 8 次 daemon
重啟後 web 與共用網路的 sidecar 都自動回復，`unless-stopped` 每次都停著。

- Docker 重啟後 bridge 不會自己起來，需要時執行 `docker compose up -d esun-bridge`。前端會在背景重新探測（見上方
  「bridge 或回報連線不穩時，前端怎麼處理」），bridge 起來後玉山帳戶自動出現。
- `always` 的容器即使用 `docker compose stop` 停掉，下次 Docker 重啟也會再啟動；要讓它們保持停止請用 `docker compose down`。

### 建置版本

`scripts/deploy-docker.*` 在建置前設定 `GIT_REVISION`（`git rev-parse --short HEAD`），web 映像據此顯示
「dev · <commit>」（手機「帳戶 › 診斷」、未加密連線說明頁與桌面伺服器面板的建置版本），並寫入映像標籤 `org.opencontainers.image.revision`。
直接用 compose 建置時請自行帶入，否則顯示 `dev · unknown`：

```bash
GIT_REVISION=$(git rev-parse --short HEAD) docker compose build shioaji-pro-web
docker inspect -f '{{ index .Config.Labels "org.opencontainers.image.revision" }}' shioaji-pro-web
```

修正玉山密碼或設定檔後，手動解除熔斷並重新登入：

```bash
curl -X POST -H 'Content-Type: application/json' -d '{}' http://127.0.0.1:8080/esun/auth/reconnect
```

```powershell
Invoke-RestMethod -Method Post -ContentType 'application/json' -Body '{}' http://127.0.0.1:8080/esun/auth/reconnect
```

## 開發模式（Vite）

`pnpm dev` 會把 `/esun` 代理到 `VITE_ESUN_BRIDGE_TARGET`（預設 `http://127.0.0.1:8090`）；`.env` 或環境變數有
`ESUN_BRIDGE_TOKEN` 時由 dev proxy 注入標頭。橋接需另外以 `pnpm run esun-bridge`（或 `python server/esun_trade_server.py`）啟動；
橋接離線時 `/esun` 請求會直接失敗，由前端顯示離線狀態。

條件單的 `/cond/` 代理只在 fork 的設定裡：`pnpm exec vite --config vite.fork.config.ts`。預設連 `http://127.0.0.1:8091`，可用
`VITE_COND_ENGINE_TARGET` 改；`COND_ENGINE_TOKEN` 同樣由代理注入。退訂攔截只在 nginx 做，開發伺服器的退訂直接到 sidecar。
