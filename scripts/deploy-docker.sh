#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# Shioaji Pro Web — Docker 一鍵部署管理腳本 (Linux / macOS / Git Bash)
# 首次執行會自動在 .env 產生 ESUN_BRIDGE_TOKEN 與 COND_ENGINE_TOKEN（不會顯示於畫面，之後不更換）。
# up 只重建 web、永豐 sidecar 與條件單引擎；已存在的 esun-bridge 容器一律不動。
# up --pull：建置前先向 Docker Hub 取得基礎映像的最新版本（安全更新），預設不取得。
# ─────────────────────────────────────────────────────────────────────────────

set -eu

# 切換至專案根目錄（測試時可用 DEPLOY_PROJECT_ROOT 指定）
PROJECT_ROOT="${DEPLOY_PROJECT_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
cd "$PROJECT_ROOT"

# 顏色設定
CYAN='\033[0;36m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
NC='\033[0m' # No Color

info() { echo -e "${CYAN}[INFO]${NC} $1"; }
success() { echo -e "${GREEN}[SUCCESS]${NC} $1"; }
warn() { echo -e "${YELLOW}[WARN]${NC} $1"; }
error() { echo -e "${RED}[ERROR]${NC} $1" >&2; }

# 讀取 .env 中的值（去掉前後空白與引號）；不存在時輸出空字串
dotenv_value() {
    [ -f .env ] || return 0
    sed -n -E "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*(.*)$/\1/p" .env \
        | tail -n 1 | tr -d '\r' | sed -E "s/^[\"']//; s/[\"'][[:space:]]*$//; s/[[:space:]]+$//"
}

# compose 的變數優先序：shell 環境變數 > .env > 預設值
effective_setting() {
    local name="$1" default="$2" value
    value="$(printenv "$name" 2>/dev/null || true)"
    [ -n "$value" ] || value="$(dotenv_value "$name")"
    [ -n "$value" ] || value="$default"
    printf '%s' "$value"
}

generate_token() {
    if command -v openssl > /dev/null 2>&1; then
        openssl rand -hex 32
    else
        od -An -N32 -tx1 /dev/urandom | tr -d ' \n'
    fi
}

# 若 .env 沒有（或為空的）指定的 token，產生 32 bytes 隨機值寫入；不輸出 token 內容
# 參數：變數名稱、新增該行時寫在上一行的說明
ensure_env_token() {
    local name="$1" comment="$2"
    if [ ! -f .env ]; then
        warn "找不到 .env，略過 ${name} 產生"
        return 0
    fi
    # 與 docker compose 相同：同名鍵重複時最後一行生效（dotenv_value 讀最後一行，這裡也改寫最後一行）
    local token_re="^[[:space:]]*${name}[[:space:]]*=" count last
    count="$(grep -Ec "$token_re" .env || true)"
    if [ "$count" -gt 1 ]; then
        warn "偵測到 .env 有重複的 ${name}（${count} 行），以最後一行為準（與 docker compose 相同），請刪除多餘的行"
    fi
    if [ -n "$(dotenv_value "$name")" ]; then
        return 0
    fi

    local token tmp
    token="$(generate_token)"
    if [ "${#token}" -ne 64 ]; then
        error "無法產生 ${name}"
        return 1
    fi
    tmp="$(mktemp "${TMPDIR:-/tmp}/shioaji-env.XXXXXX")"
    if [ "$count" -gt 0 ]; then
        last="$(grep -En "$token_re" .env | tail -n 1 | cut -d: -f1)"
        TOKEN="$token" awk -v BINMODE=3 -v last="$last" -v name="$name" '
            FNR == last {
                cr = ($0 ~ /\r$/) ? "\r" : ""
                print name "=" ENVIRON["TOKEN"] cr
                next
            }
            { print }
        ' .env > "$tmp"
    else
        cat .env > "$tmp"
        if [ -s "$tmp" ] && [ "$(tail -c 1 "$tmp" | od -An -c | tr -d ' ')" != '\n' ]; then
            printf '\n' >> "$tmp"
        fi
        printf '# %s\n%s=%s\n' "$comment" "$name" "$token" >> "$tmp"
    fi
    # 以 cat 覆寫，保留 .env 原本的權限與擁有者
    cat "$tmp" > .env
    rm -f "$tmp"
    token=""
    success "已在 .env 產生 ${name}（內容不顯示）"
}

ensure_bridge_token() {
    ensure_env_token ESUN_BRIDGE_TOKEN "由 deploy-docker 自動產生：nginx 以此 token 存取玉山橋接（瀏覽器不持有）"
}

ensure_cond_token() {
    ensure_env_token COND_ENGINE_TOKEN "由 deploy-docker 自動產生：nginx 以此 token 存取條件單引擎（瀏覽器不持有）"
}

check_docker() {
    info "檢查 Docker 環境..."
    if ! command -v docker &> /dev/null; then
        error "未檢測到 docker 指令。請先安裝 Docker (https://docs.docker.com/get-docker/)。"
        exit 1
    fi
    if ! docker compose version &> /dev/null; then
        error "未檢測到 docker compose 插件。請升級 Docker 或安裝 Docker Compose。"
        exit 1
    fi
}

init_files() {
    info "檢查設定檔與憑證目錄..."
    # 永豐固定掛載 ./certs；玉山預設也用它
    if [ ! -d "certs" ]; then
        mkdir -p certs
        success "已建立憑證放置目錄: ./certs/ (請將玉山憑證 .p12 放入此目錄)"
    fi

    # 玉山設定檔與憑證可以放在獨立目錄（docs/fork/esun.md）。docker 會把不存在的來源建成空目錄，所以打錯時要先擋下
    local cfg_dir certs_dir dir
    cfg_dir="$(effective_setting ESUN_CONFIG_HOST_DIR .)"
    certs_dir="$(effective_setting ESUN_CERTS_HOST_DIR ./certs)"
    for dir in "$cfg_dir" "$certs_dir"; do
        if [ ! -d "$dir" ]; then
            error "找不到目錄 ${dir}，請檢查 .env 的 ESUN_CONFIG_HOST_DIR 與 ESUN_CERTS_HOST_DIR"
            exit 1
        fi
    done

    # Check for dedicated config files
    has_dedicated=0
    for cand in esun-config.simulation.ini esun-config.sim.ini esun-config.test.ini esun-config.production.ini esun-config.prod.ini; do
        if [ -f "$cfg_dir/$cand" ]; then
            has_dedicated=1
            break
        fi
    done

    # If dedicated config exists and esun-config.ini is identical to esun-config.ini.example, remove placeholder
    if [ "$has_dedicated" -eq 1 ] && [ -f "$cfg_dir/esun-config.ini" ] && [ -f "esun-config.ini.example" ]; then
        if cmp -s "$cfg_dir/esun-config.ini" esun-config.ini.example; then
            rm -f "$cfg_dir/esun-config.ini"
            info "已偵測到專用環境設定檔，自動移除未編輯的預設範本 esun-config.ini"
        fi
    fi

    has_any=0
    for cand in esun-config.simulation.ini esun-config.sim.ini esun-config.test.ini esun-config.production.ini esun-config.prod.ini esun-config.ini; do
        if [ -f "$cfg_dir/$cand" ]; then
            has_any=1
            break
        fi
    done

    if [ "$has_any" -eq 0 ]; then
        if [ -f "esun-config.ini.example" ]; then
            cp esun-config.ini.example "$cfg_dir/esun-config.ini"
            success "已從 esun-config.ini.example 自動初始化 esun-config.ini (請編輯填寫您的帳號與 API 金鑰)"
        fi
    fi

    if [ ! -f ".env" ]; then
        if [ -f ".env.docker.example" ]; then
            cp .env.docker.example .env
            success "已從 .env.docker.example 自動初始化 .env (請編輯填寫您的玉山登入密碼與憑證密碼)"
        fi
    fi

    ensure_bridge_token
    ensure_cond_token
}

# 建置版本標籤：docker-compose.yml 以 GIT_REVISION 傳給 web 映像（畫面顯示「dev · <commit>」）。
# 不是 git 工作目錄或沒有 git 時不設定，compose 以預設 unknown 建置。
export_git_revision() {
    local rev
    if rev="$(git -C "$PROJECT_ROOT" rev-parse --short HEAD 2>/dev/null)" && [ -n "$rev" ]; then
        export GIT_REVISION="$rev"
        info "建置版本：$GIT_REVISION"
    fi
}

# bridge 一啟動就登入玉山、可能連著正式環境：容器已存在（不論是否執行中）就完全不動，只有不存在時才建立。
# 查不到狀態時當作已存在，不冒險重建；--no-recreate 是第二道保護
ensure_bridge_container() {
    local state
    if ! state="$(docker ps -a --filter 'name=^shioaji-pro-esun-bridge$' --format '{{.Status}}')"; then
        warn "無法查詢 esun-bridge 容器狀態，這次不處理 bridge"
        return 0
    fi
    if [ -n "$state" ]; then
        info "esun-bridge 容器已存在，不重建也不啟動（目前狀態：${state}）"
        return 0
    fi
    info "找不到 esun-bridge 容器，建立並啟動..."
    if ! docker compose up -d --build --no-deps --no-recreate esun-bridge; then
        error "docker compose up esun-bridge 失敗，請檢查上方訊息（web、sidecar 與條件單引擎已更新）。"
        exit 1
    fi
}

# 讓使用者知道條件單引擎會不會送單；token 只說有沒有，不顯示內容
report_cond_settings() {
    info "條件單引擎 COND_ENGINE_SEND=$(effective_setting COND_ENGINE_SEND off)（off＝只記錄，不送單）"
    if [ -z "$(effective_setting COND_ENGINE_TOKEN "")" ]; then
        warn "沒有 COND_ENGINE_TOKEN：條件單引擎會拒絕所有操作，其他功能不受影響"
    fi
}

# 在容器內讀條件單引擎的狀態，不經過 nginx：開了 WEB_BASIC_AUTH 時從外面讀會是 401，看不到安全模式。
# 讀得到就印出內容；引擎或同一個網路裡的 web 沒有回應時回報失敗
cond_health() {
    docker compose exec -T cond-engine node -e "(async()=>{const get=async u=>{const r=await fetch(u,{signal:AbortSignal.timeout(4000)});if(!r.ok)throw r.status;return r.text()};console.log(await get('http://127.0.0.1:8091/cond/healthz'));await get('http://127.0.0.1:'+process.env.PORT+'/healthz')})().catch(()=>{process.exitCode=1})" < /dev/null 2> /dev/null
}

# 條件單引擎剛啟動時還沒開始聽；等到有回應，最後的檢查才看得到安全模式
wait_cond_engine() {
    local tries
    for tries in $(seq 1 20); do
        if cond_health > /dev/null; then return 0; fi
        sleep 1
    done
}

# 參數：--pull 時先取得最新的基礎映像
action_up() {
    check_docker
    init_files

    export_git_revision

    report_cond_settings

    local build="--build"
    if [ "${1:-}" = "--pull" ]; then
        info "取得最新的基礎映像並建置..."
        # 先單獨建置：下載或建置失敗時，執行中的容器完全不動
        if ! docker compose build --pull shioaji-pro-web shioaji-server cond-engine; then
            error "取得基礎映像或建置失敗，執行中的容器沒有變動。"
            exit 1
        fi
        # 直接啟動剛建好的映像：再建置一次時沒有 --pull，可能用回本機的舊基礎映像
        build="--no-build"
    fi

    info "以全容器化模式更新 web、永豐 sidecar 與條件單引擎..."
    # 指定服務並加 --no-deps：不連帶重建 esun-bridge
    if ! docker compose up -d "$build" --no-deps shioaji-pro-web shioaji-server cond-engine; then
        error "docker compose up 失敗，請檢查上方建置訊息（舊容器狀態不代表新版已部署）。"
        exit 1
    fi
    ensure_bridge_container

    info "等待服務就緒..."
    sleep 3
    wait_cond_engine

    action_status
}

action_down() {
    info "正在停止 Docker 容器..."
    docker compose down
    success "所有容器已停止。"
}

action_status() {
    echo ""
    echo -e "${CYAN}─────────────────────────── [容器運行狀態] ───────────────────────────${NC}"
    docker compose ps

    echo ""
    echo -e "${CYAN}─────────────────────────── [服務連線檢測] ───────────────────────────${NC}"
    WEB_PORT_EFFECTIVE="$(effective_setting WEB_PORT 8080)"
    # web 預設只綁 IPv4 的 127.0.0.1；以 localhost 連線時可能先嘗試 IPv6 ::1 而多等一段時間
    WEB_URL="http://127.0.0.1:${WEB_PORT_EFFECTIVE}"
    HEALTH_URL="http://127.0.0.1:${WEB_PORT_EFFECTIVE}/esun/health"

    if curl -s -f -m 5 "${WEB_URL}" > /dev/null 2>&1; then
        success "Web 終端 (Nginx): 連線正常 [HTTP 200] -> ${WEB_URL}"
    else
        warn "Web 終端 (Nginx): 無法連線至 ${WEB_URL} 或尚未就緒"
    fi

    # 只顯示登入狀態與環境，不輸出帳號或憑證資訊
    if HEALTH_RES="$(curl -s -f -m 5 "${HEALTH_URL}" 2>/dev/null)"; then
        LOGGED_IN="$(printf '%s' "$HEALTH_RES" | sed -n -E 's/.*"loggedIn"[[:space:]]*:[[:space:]]*(true|false).*/\1/p')"
        ENVIRONMENT="$(printf '%s' "$HEALTH_RES" | sed -n -E 's/.*"environment"[[:space:]]*:[[:space:]]*"([A-Z_]*)".*/\1/p')"
        success "玉山 Sidecar (/esun/health): 連線正常"
        echo "  - 登入狀態: ${LOGGED_IN:-未知}"
        echo "  - 運行環境: ${ENVIRONMENT:-未知}"
    else
        warn "玉山 Sidecar (/esun/health): 無法連線或尚未就緒 -> ${HEALTH_URL}"
    fi

    local cond_res cond_ok=1 safe_mode=""
    cond_res="$(cond_health)" || cond_ok=""
    if printf '%s' "$cond_res" | grep -Eq '"safeMode"[[:space:]]*:[[:space:]]*true'; then
        safe_mode=1
    elif [ -n "$cond_ok" ]; then
        success "條件單引擎 (/cond/healthz): 連線正常"
    else
        warn "條件單引擎 (/cond/healthz): 無法連線或尚未就緒，條件單可能沒有在監看 -> docker compose logs --tail 200 cond-engine"
    fi

    echo -e "${CYAN}────────────────────────────────────────────────────────────────────────${NC}"
    echo -e "💡 提示："
    echo -e "   - 瀏覽器開啟交易終端: ${GREEN}${WEB_URL}${NC}"
    echo -e "   - 檢視即時容器日誌:   ${CYAN}docker compose logs -f${NC}"
    echo -e "   - 停止所有服務:       ${CYAN}./scripts/deploy-docker.sh down${NC}\n"

    # 放在最後並回報失敗，才不會被其他訊息蓋過
    if [ -n "$safe_mode" ]; then
        error "條件單引擎在安全模式：已停止監看與送單，條件單目前沒有保護作用。恢復方法見 docs/fork/conditional-orders.md 的「安全模式怎麼恢復」"
        return 1
    fi
}

action_logs() {
    docker compose logs -f
}

main() {
    local action="${1:-up}" option="${2:-}"
    if [ -n "$option" ] && [ "$action $option" != "up --pull" ]; then
        action=""
    fi
    case "$action" in
        up)
            action_up "$option"
            ;;
        down)
            action_down
            ;;
        restart)
            action_down
            action_up
            ;;
        status)
            action_status
            ;;
        logs)
            action_logs
            ;;
        *)
            echo "使用方式: $0 {up [--pull]|down|restart|status|logs}"
            exit 1
            ;;
    esac
}

# 被 source（例如測試）時不執行動作
if [ "${BASH_SOURCE[0]}" = "$0" ]; then
    main "$@"
fi
