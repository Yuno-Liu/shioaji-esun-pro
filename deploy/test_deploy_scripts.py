"""部署腳本（scripts/deploy-docker.sh / .ps1）的回歸測試，不會呼叫 docker。

執行：python -m unittest discover -s deploy -p "test_*.py" -v
沒有 bash 或 pwsh 的環境會自動略過對應測試。
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile
import unittest

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SH_SCRIPT = os.path.join(REPO_ROOT, "scripts", "deploy-docker.sh")
PS_SCRIPT = os.path.join(REPO_ROOT, "scripts", "deploy-docker.ps1")

def _find_bash() -> str | None:
    if os.name != "nt":
        return shutil.which("bash")
    # Windows：用 Git Bash，避開 System32 的 WSL bash（不會繼承環境變數與 Windows 路徑）
    git_bash = os.path.join(os.environ.get("ProgramFiles", r"C:\Program Files"), "Git", "bin", "bash.exe")
    return git_bash if os.path.isfile(git_bash) else None


BASH = _find_bash()
PWSH = shutil.which("pwsh")

PS_HARNESS = r"""
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$errs = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($env:DEPLOY_PS_SCRIPT, [ref]$null, [ref]$errs)
if ($errs.Count -gt 0) { throw "parse errors: $($errs -join '; ')" }
$funcs = $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $true)
foreach ($f in $funcs) { . ([scriptblock]::Create($f.Extent.Text)) }
$EnvFile = $env:DEPLOY_ENV_FILE
& $env:DEPLOY_PS_FUNCTION
"""


def _read(path: str) -> str:
    with open(path, encoding="utf-8", newline="") as f:
        return f.read()


def _write(path: str, content: str) -> None:
    with open(path, "w", encoding="utf-8", newline="") as f:
        f.write(content)


GIT = shutil.which("git")


def _isolated_git_env(work_dir: str) -> dict[str, str]:
    """不讀使用者／系統 git 設定（簽章、hooks 等），也不往上找到外層 repo。"""
    config = os.path.join(work_dir, ".test-gitconfig")
    _write(config, "[user]\n\tname = deploy-test\n\temail = deploy-test@example.invalid\n")
    return {
        "GIT_CONFIG_GLOBAL": config, "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_CEILING_DIRECTORIES": os.path.dirname(os.path.abspath(work_dir)),
    }


def _init_git_repo(path: str, git_env: dict[str, str]) -> str:
    """在 path 建立只有一個空 commit 的 repo，回傳 git rev-parse --short HEAD。"""
    env = dict(os.environ, **git_env)
    for args in (["init", "-q"], ["commit", "-q", "--allow-empty", "-m", "test"]):
        subprocess.run([GIT, *args], cwd=path, env=env, check=True, capture_output=True)
    return subprocess.run(
        [GIT, "rev-parse", "--short", "HEAD"], cwd=path, env=env, check=True, capture_output=True, text=True,
    ).stdout.strip()


class _TokenCases:
    """bash 與 PowerShell、兩種 token 共用的產生案例。"""

    token_name = "ESUN_BRIDGE_TOKEN"
    bash_function = "ensure_bridge_token"
    ps_function = "Initialize-BridgeToken"

    def run_ensure(self, project_dir: str) -> str:  # pragma: no cover - 由子類別實作
        raise NotImplementedError

    def setUp(self) -> None:
        self.token_re = re.compile(rf"^{self.token_name}=([0-9a-f]{{64}})\r?$", re.M)
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = self._tmp.name
        self.env = os.path.join(self.dir, ".env")

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_fills_empty_token_without_printing_it(self) -> None:
        _write(self.env, f"WEB_PORT=8080\n{self.token_name}=\nSJ_API_KEY=abc\n")
        output = self.run_ensure(self.dir)
        content = _read(self.env)
        tokens = self.token_re.findall(content)
        self.assertEqual(len(tokens), 1, content)
        self.assertNotIn(tokens[0], output)
        self.assertIn("WEB_PORT=8080\n", content)
        self.assertIn("SJ_API_KEY=abc\n", content)
        self.assertEqual(content.count(f"{self.token_name}="), 1)

    def test_appends_token_when_missing_and_is_idempotent(self) -> None:
        _write(self.env, "WEB_PORT=8080")
        self.run_ensure(self.dir)
        first = _read(self.env)
        self.assertTrue(first.startswith("WEB_PORT=8080\n"), first)
        self.assertEqual(len(self.token_re.findall(first)), 1, first)
        self.run_ensure(self.dir)
        self.assertEqual(_read(self.env), first)

    def test_keeps_existing_token(self) -> None:
        _write(self.env, f"{self.token_name}=keep-me\n")
        self.run_ensure(self.dir)
        self.assertEqual(_read(self.env), f"{self.token_name}=keep-me\n")

    def test_preserves_crlf_line_endings(self) -> None:
        _write(self.env, f"WEB_PORT=8080\r\n{self.token_name}=\r\nPORT=8080\r\n")
        self.run_ensure(self.dir)
        content = _read(self.env)
        self.assertEqual(len(self.token_re.findall(content)), 1, content)
        self.assertNotIn("\n", content.replace("\r\n", ""))
        self.assertTrue(content.endswith("PORT=8080\r\n"))

    def test_duplicate_token_rewrites_last_line_like_compose(self) -> None:
        # compose 以最後一行為準：最後一行為空時改寫最後一行，不動使用者第一行的值
        _write(self.env, f"{self.token_name}=mytoken\nWEB_PORT=8080\n{self.token_name}=\n")
        output = self.run_ensure(self.dir)
        content = _read(self.env)
        lines = content.splitlines()
        self.assertEqual(lines[0], f"{self.token_name}=mytoken", content)
        self.assertEqual(lines[1], "WEB_PORT=8080", content)
        self.assertRegex(lines[2], self.token_re)
        self.assertEqual(len(lines), 3, content)
        self.assertIn(f"重複的 {self.token_name}", output)
        self.assertNotIn("mytoken", output)
        self.assertNotIn(lines[2].split("=", 1)[1], output)
        # 冪等：再次執行不再改寫
        self.run_ensure(self.dir)
        self.assertEqual(_read(self.env), content)

    def test_duplicate_token_with_value_on_last_line_is_kept(self) -> None:
        _write(self.env, f"{self.token_name}=\n{self.token_name}=mytoken\n")
        output = self.run_ensure(self.dir)
        self.assertEqual(_read(self.env), f"{self.token_name}=\n{self.token_name}=mytoken\n")
        self.assertIn(f"重複的 {self.token_name}", output)
        self.assertNotIn("mytoken", output)


@unittest.skipUnless(BASH, "需要 bash")
class BashDeployScriptTest(_TokenCases, unittest.TestCase):
    def run_ensure(self, project_dir: str) -> str:
        env = dict(os.environ, DEPLOY_PROJECT_ROOT=project_dir, DEPLOY_SH=SH_SCRIPT.replace("\\", "/"))
        res = subprocess.run(
            [BASH, "-c", f'source "$DEPLOY_SH" && {self.bash_function}'],
            env=env, capture_output=True, text=True, encoding="utf-8",
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        return res.stdout + res.stderr

    def test_syntax(self) -> None:
        res = subprocess.run([BASH, "-n", SH_SCRIPT.replace("\\", "/")], capture_output=True, text=True)
        self.assertEqual(res.returncode, 0, res.stderr)

    def test_dotenv_value_strips_quotes_and_cr(self) -> None:
        _write(self.env, "WEB_PORT = \"9000\"\r\n")
        env = dict(os.environ, DEPLOY_PROJECT_ROOT=self.dir, DEPLOY_SH=SH_SCRIPT.replace("\\", "/"))
        res = subprocess.run(
            [BASH, "-c", 'source "$DEPLOY_SH" && effective_setting WEB_PORT 8080'],
            env={k: v for k, v in env.items() if k != "WEB_PORT"}, capture_output=True, text=True,
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(res.stdout, "9000")

    def _git_revision_after_export(self, project_dir: str, git_env: dict[str, str]) -> str:
        env = {k: v for k, v in os.environ.items() if k != "GIT_REVISION"}
        env.update(git_env, DEPLOY_PROJECT_ROOT=project_dir, DEPLOY_SH=SH_SCRIPT.replace("\\", "/"))
        res = subprocess.run(
            [BASH, "-c", 'source "$DEPLOY_SH" && export_git_revision > /dev/null && printf %s "${GIT_REVISION:-}"'],
            env=env, capture_output=True, text=True,
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        return res.stdout

    @unittest.skipUnless(GIT, "需要 git")
    def test_export_git_revision(self) -> None:
        git_env = _isolated_git_env(self.dir)
        # 不是 git 工作目錄：不設定，compose 以預設 unknown 建置
        self.assertEqual(self._git_revision_after_export(self.dir, git_env), "")
        rev = _init_git_repo(self.dir, git_env)
        self.assertRegex(rev, r"^[0-9a-f]{7,}$")
        self.assertEqual(self._git_revision_after_export(self.dir, git_env), rev)


@unittest.skipUnless(PWSH, "需要 pwsh")
class PowerShellDeployScriptTest(_TokenCases, unittest.TestCase):
    def run_ensure(self, project_dir: str) -> str:
        env = dict(os.environ, DEPLOY_PS_SCRIPT=PS_SCRIPT, DEPLOY_ENV_FILE=os.path.join(project_dir, ".env"),
                   DEPLOY_PS_FUNCTION=self.ps_function)
        res = subprocess.run(
            [PWSH, "-NoProfile", "-NonInteractive", "-Command", PS_HARNESS],
            env=env, capture_output=True, text=True, encoding="utf-8",
        )
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        return res.stdout + res.stderr


class BashCondTokenTest(BashDeployScriptTest):
    token_name = "COND_ENGINE_TOKEN"
    bash_function = "ensure_cond_token"


class PowerShellCondTokenTest(PowerShellDeployScriptTest):
    token_name = "COND_ENGINE_TOKEN"
    ps_function = "Initialize-CondToken"


# up 只處理這三個服務；--no-deps 讓 compose 不會連帶重建 esun-bridge
SERVICES_UP = "--no-deps shioaji-pro-web shioaji-server cond-engine"
PULL_BUILD = "compose build --pull shioaji-pro-web shioaji-server cond-engine"
# 建好後直接啟動，不可再建置一次（第二次沒有 --pull，可能用回本機的舊基礎映像）
PULLED_UP = f"compose up -d --no-build {SERVICES_UP}"
BRIDGE_UP = "--no-deps --no-recreate esun-bridge"



COND_OK = '{"ok":true,"ready":true,"safeMode":false}'
COND_SAFE_MODE = '{"ok":true,"ready":false,"safeMode":true}'


class _ConfigDirCases:
    """玉山設定檔與憑證放在獨立目錄（ESUN_CONFIG_HOST_DIR、ESUN_CERTS_HOST_DIR）；bash 與 PowerShell 共用。"""

    dir: str

    def run_up(self, env_file: str, expect: int = 0) -> list[str]:  # pragma: no cover - 由子類別實作
        """執行 up，回傳 docker 參數。"""
        raise NotImplementedError

    def path(self, *parts: str) -> str:
        return os.path.join(self.dir, *parts)

    def test_default_directories_are_unchanged(self) -> None:
        _write(self.path("esun-config.ini.example"), "[Core]\n")
        self.run_up("WEB_PORT=8080\n")
        self.assertTrue(os.path.isdir(self.path("certs")))
        self.assertEqual(_read(self.path("esun-config.ini")), "[Core]\n")

    def test_dedicated_directory_is_used_and_project_root_stays_clean(self) -> None:
        os.makedirs(self.path("private", "esun", "certs"))
        _write(self.path("esun-config.ini.example"), "[Core]\n")
        env = "ESUN_CONFIG_HOST_DIR=./private/esun\nESUN_CERTS_HOST_DIR=./private/esun/certs\n"
        # 沒有任何設定檔：範本建立在指定的目錄
        self.run_up(env)
        self.assertTrue(os.path.isfile(self.path("private", "esun", "esun-config.ini")))
        # 已有專用設定檔：未編輯的範本移除，不再建立
        _write(self.path("private", "esun", "esun-config.simulation.ini"), "[Core]\nEntry = x\n")
        self.run_up(env)
        self.assertEqual(sorted(os.listdir(self.path("private", "esun"))), ["certs", "esun-config.simulation.ini"])
        self.assertFalse(os.path.exists(self.path("esun-config.ini")))

    def test_missing_directory_stops_before_docker_creates_it(self) -> None:
        for name in ("ESUN_CONFIG_HOST_DIR", "ESUN_CERTS_HOST_DIR"):
            calls = self.run_up(f"{name}=./typo\n", expect=1)
            self.assertFalse([c for c in calls if c.startswith("compose up")], calls)
            self.assertIn("找不到目錄 ./typo", self.output)
            self.assertFalse(os.path.exists(self.path("typo")))


# 以函式替身取代 docker、curl、sleep 後執行 deploy-docker.sh 的 main，只記錄 docker 參數
BASH_FLOW_HARNESS = r"""
source "$DEPLOY_SH"
docker() {
    printf '%s\n' "$*" >> "$MOCK_DOCKER_LOG"
    case "$*" in
        "ps -a --filter name=^shioaji-pro-esun-bridge$ --format {{.Status}}")
            [ -z "${MOCK_PS_FAILS:-}" ] || return 1
            printf '%s' "${MOCK_BRIDGE_STATUS:-}" ;;
        "compose up"*) [ -z "${MOCK_UP_FAILS:-}" ] || return 1 ;;
        "compose build"*) [ -z "${MOCK_BUILD_FAILS:-}" ] || return 1 ;;
        "compose exec -T cond-engine node -e "*)
            printf '%s' "${MOCK_COND_HEALTH:-}"
            [ -n "${MOCK_COND_HEALTH:-}" ] && [ -z "${MOCK_WEB_UNREACHABLE:-}" ] ;;
    esac
}
# 從主機連不到任何網址（等同 nginx 開了 Basic Auth，全部回 401）
curl() { return 22; }
sleep() { :; }
main $DEPLOY_ACTION
"""


@unittest.skipUnless(BASH, "需要 bash")
class BashDeployFlowTest(_ConfigDirCases, unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = self._tmp.name
        self.env_file = os.path.join(self.dir, ".env")
        self.log = os.path.join(self.dir, "docker.log")
        _write(self.env_file, "WEB_PORT=8080\n")

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def run_main(self, action: str = "up", expect: int = 0, **mock: str) -> list[str]:
        cleared = ("WEB_PORT", "GIT_REVISION", "COND_ENGINE_SEND", "COND_ENGINE_TOKEN", "ESUN_BRIDGE_TOKEN",
                   "ESUN_CONFIG_HOST_DIR", "ESUN_CERTS_HOST_DIR")
        env = {k: v for k, v in os.environ.items() if k not in cleared}
        env.update(DEPLOY_PROJECT_ROOT=self.dir, DEPLOY_SH=SH_SCRIPT.replace("\\", "/"), DEPLOY_ACTION=action,
                   MOCK_DOCKER_LOG=self.log.replace("\\", "/"), **mock)
        if os.path.exists(self.log):
            os.remove(self.log)
        res = subprocess.run([BASH, "-c", BASH_FLOW_HARNESS], env=env, capture_output=True, text=True, encoding="utf-8")
        self.output = res.stdout + res.stderr
        self.assertEqual(res.returncode, expect, self.output)
        return _read(self.log).splitlines() if os.path.exists(self.log) else []

    def run_up(self, env_file: str, expect: int = 0) -> list[str]:
        _write(self.env_file, env_file)
        return self.run_main(expect=expect)

    def test_up_names_services_and_leaves_existing_bridge_alone(self) -> None:
        for status in ("Up 34 hours (healthy)", "Exited (0) 2 days ago"):
            with self.subTest(status=status):
                calls = self.run_main(MOCK_BRIDGE_STATUS=status)
                self.assertEqual([c for c in calls if c.startswith("compose up")], [f"compose up -d --build {SERVICES_UP}"])
                self.assertFalse([c for c in calls if "esun-bridge" in c and not c.startswith("ps -a ")], calls)
                self.assertIn(status, self.output)

    def test_up_creates_missing_bridge_once_after_the_others(self) -> None:
        calls = self.run_main()
        self.assertEqual([c for c in calls if c.startswith("compose up")],
                         [f"compose up -d --build {SERVICES_UP}", f"compose up -d --build {BRIDGE_UP}"])

    def test_unknown_bridge_state_is_left_alone(self) -> None:
        calls = self.run_main(MOCK_PS_FAILS="1")
        self.assertFalse([c for c in calls if c.endswith("esun-bridge")], calls)
        self.assertIn("無法查詢 esun-bridge", self.output)

    def test_safe_mode_fails_the_final_check(self) -> None:
        for action in ("up", "status"):
            self.run_main(action, expect=1, MOCK_COND_HEALTH=COND_SAFE_MODE)
            self.assertIn("條件單引擎在安全模式", self.output)
            self.assertNotIn("條件單引擎 (/cond/healthz): 連線正常", self.output)
            self.run_main(action, MOCK_COND_HEALTH=COND_OK)
            self.assertIn("條件單引擎 (/cond/healthz): 連線正常", self.output)
            # 引擎留在 web 舊的網路時 nginx 連不到它：不可顯示正常；安全模式仍要報
            self.run_main(action, MOCK_COND_HEALTH=COND_OK, MOCK_WEB_UNREACHABLE="1")
            self.assertIn("條件單引擎 (/cond/healthz): 無法連線", self.output)
            self.run_main(action, expect=1, MOCK_COND_HEALTH=COND_SAFE_MODE, MOCK_WEB_UNREACHABLE="1")

    def test_pull_is_opt_in_and_builds_before_touching_containers(self) -> None:
        self.assertFalse([c for c in self.run_main() if "--pull" in c])
        calls = self.run_main("up --pull", MOCK_BRIDGE_STATUS="Up")
        self.assertEqual([c for c in calls if c.startswith(("compose up", "compose build"))], [PULL_BUILD, PULLED_UP])
        calls = self.run_main("up --pull", expect=1, MOCK_BUILD_FAILS="1")
        self.assertEqual(calls[-1], PULL_BUILD)

    def test_unknown_options_do_nothing(self) -> None:
        for action in ("restart --pull", "up --pul", "down --pull"):
            self.assertEqual(self.run_main(action, expect=1), [])
            self.assertIn("使用方式", self.output)

    def test_failed_up_stops_before_touching_the_bridge(self) -> None:
        calls = self.run_main(expect=1, MOCK_UP_FAILS="1")
        self.assertEqual(calls[-1], f"compose up -d --build {SERVICES_UP}")

    def test_both_tokens_generated_once_and_never_printed(self) -> None:
        self.run_main()
        content = _read(self.env_file)
        tokens = re.findall(r"^(?:ESUN_BRIDGE|COND_ENGINE)_TOKEN=([0-9a-f]{64})$", content, re.M)
        self.assertEqual(len(set(tokens)), 2, "兩個 token 必須不同")
        for token in tokens:
            self.assertNotIn(token, self.output)
        self.run_main()
        self.assertEqual(_read(self.env_file), content)

    def test_send_mode_defaults_to_off_and_is_reported(self) -> None:
        self.run_main()
        self.assertIn("COND_ENGINE_SEND=off", self.output)
        self.assertNotIn("沒有 COND_ENGINE_TOKEN", self.output)
        self.assertNotIn("COND_ENGINE_SEND", _read(self.env_file))

    def test_without_env_file_warns_that_engine_refuses_everything(self) -> None:
        os.remove(self.env_file)
        self.run_main()
        self.assertIn("沒有 COND_ENGINE_TOKEN", self.output)
        self.assertFalse(os.path.exists(self.env_file))


# 腳本會改動、且必須在結束時還原的行程環境變數
MANAGED_ENV = (
    "ESUN_BRIDGE_UPSTREAM", "WEB_PORT", "ESUN_SERVER_HOST", "ESUN_SERVER_PORT", "ESUN_BRIDGE_TOKEN",
    "ESUN_ACCOUNT_PASSWORD", "ESUN_PASSWORD", "ESUN_CERT_PASSWORD", "ESUN_ALLOWED_HOSTS", "ESUN_CONFIG_DIR", "GIT_REVISION",
)

# 在同一個 pwsh 行程（等同同一個 PowerShell 視窗）內依序執行整支 deploy-docker.ps1。
# docker、python、Start-Process 等外部動作都以 global 函式替身取代，只記錄當下的環境變數。
PS_FLOW_HARNESS = r"""
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$global:ManagedNames = ($env:DEPLOY_MANAGED_ENV -split ',')
function global:Get-MockEnv {
    $o = [ordered]@{}
    foreach ($n in $global:ManagedNames) { $o[$n] = [Environment]::GetEnvironmentVariable($n) }
    return $o
}
$global:Records = New-Object System.Collections.ArrayList
function global:Add-MockRecord([string]$kind, $argList) {
    [void]$global:Records.Add([ordered]@{ kind = $kind; args = (@($argList) -join ' '); env = (Get-MockEnv) })
}
function global:docker {
    Add-MockRecord 'docker' $args
    $global:LASTEXITCODE = 0
    if ($args[1] -eq 'build' -and $env:MOCK_BUILD_FAILS) { $global:LASTEXITCODE = 1; return }
    if ($args[0] -eq 'ps') {
        if ($env:MOCK_PS_FAILS) { $global:LASTEXITCODE = 1; return }
        if ($env:MOCK_BRIDGE_STATUS) { $env:MOCK_BRIDGE_STATUS }
    }
    if ((@($args) -join ' ') -like 'compose exec -T cond-engine node -e *') {
        if ($env:MOCK_COND_HEALTH) { $env:MOCK_COND_HEALTH }
        if (-not $env:MOCK_COND_HEALTH -or $env:MOCK_WEB_UNREACHABLE) { $global:LASTEXITCODE = 1 }
    }
}
function global:python {
    Add-MockRecord 'python' $args
    $joined = @($args) -join ' '
    if ($joined -eq '-c import esun_trade' -and $env:MOCK_ESUN_SDK_MISSING) {
        # 模擬 Windows PowerShell 5.1：原生指令被導向的 stderr 會變成 ErrorRecord
        Write-Error 'Traceback (most recent call last): ModuleNotFoundError: esun_trade'
        $global:LASTEXITCODE = 1
        return
    }
    if ($joined -eq '--version') { 'Python 3.11.9' }
    $global:LASTEXITCODE = 0
}
function global:Start-Process { Add-MockRecord 'start-process' $args; return [pscustomobject]@{ Id = 4242 } }
function global:Get-NetTCPConnection { return $null }
function global:Get-CimInstance { return $null }
function global:Start-Sleep { }
# 從主機連不到任何網址（等同 nginx 開了 Basic Auth，全部回 401）
function global:Invoke-WebRequest { throw 'mock offline' }
function global:Invoke-RestMethod { throw 'mock offline' }

$results = New-Object System.Collections.ArrayList
foreach ($step in (Get-Content -Raw -Encoding utf8 $env:DEPLOY_STEPS | ConvertFrom-Json)) {
    if ($null -ne $step.envFile) {
        [System.IO.File]::WriteAllText($env:DEPLOY_ENV_FILE, $step.envFile, (New-Object System.Text.UTF8Encoding($false)))
    }
    $params = @{}
    foreach ($p in $step.params.psobject.Properties) { $params[$p.Name] = $p.Value }
    $global:Records.Clear()
    $global:LASTEXITCODE = 0
    & $env:DEPLOY_PS_SCRIPT @params
    [void]$results.Add([ordered]@{ exit = $LASTEXITCODE; records = @($global:Records.ToArray()); envAfter = (Get-MockEnv) })
}
[System.IO.File]::WriteAllText($env:DEPLOY_RESULT, (ConvertTo-Json -InputObject @($results.ToArray()) -Depth 8))
"""


@unittest.skipUnless(PWSH, "需要 pwsh")
class PowerShellDeployFlowTest(_ConfigDirCases, unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = self._tmp.name
        self.env_file = os.path.join(self.dir, ".env")

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def run_steps(self, steps: list[dict], shell_env: dict[str, str] | None = None) -> list[dict]:
        steps_file = os.path.join(self.dir, "steps.json")
        result_file = os.path.join(self.dir, "result.json")
        with open(steps_file, "w", encoding="utf-8") as f:
            json.dump(steps, f, ensure_ascii=False)
        cleared = set(MANAGED_ENV) | {"WEB_SERVER_NAMES", "ESUN_HOST_BRIDGE_BIND", "MOCK_ESUN_SDK_MISSING",
                                      "COND_ENGINE_SEND", "COND_ENGINE_TOKEN", "ESUN_CONFIG_HOST_DIR", "ESUN_CERTS_HOST_DIR"}
        env = {k: v for k, v in os.environ.items() if k.upper() not in cleared}
        env.update(
            DEPLOY_PROJECT_ROOT=self.dir, DEPLOY_PS_SCRIPT=PS_SCRIPT, DEPLOY_ENV_FILE=self.env_file,
            DEPLOY_STEPS=steps_file, DEPLOY_RESULT=result_file, DEPLOY_MANAGED_ENV=",".join(MANAGED_ENV),
        )
        env.update(shell_env or {})
        res = subprocess.run(
            [PWSH, "-NoProfile", "-NonInteractive", "-Command", PS_FLOW_HARNESS],
            env=env, capture_output=True, text=True, encoding="utf-8", errors="replace",
        )
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        with open(result_file, encoding="utf-8-sig") as f:
            results = json.load(f)
        self.output = res.stdout + res.stderr
        return results

    @staticmethod
    def records(result: dict, kind: str) -> list[dict]:
        return [r for r in result["records"] if r["kind"] == kind]

    def compose_up(self, result: dict) -> dict:
        """web、sidecar、條件單引擎那一次 up（建立 bridge 的另一次見 bridge_ups）。"""
        ups = [r for r in self.records(result, "docker") if r["args"].endswith(SERVICES_UP)]
        assert len(ups) == 1, result
        return ups[0]

    def bridge_ups(self, result: dict) -> list[str]:
        return [r["args"] for r in self.records(result, "docker")
                if r["args"].startswith("compose up") and not r["args"].endswith(SERVICES_UP)]

    def start_process(self, result: dict) -> dict:
        starts = self.records(result, "start-process")
        assert len(starts) == 1, result
        return starts[0]

    def assert_env_restored(self, result: dict, expected: dict[str, str] | None = None) -> None:
        expected = expected or {}
        for name in MANAGED_ENV:
            self.assertEqual(result["envAfter"][name], expected.get(name), name)

    def run_up(self, env_file: str, expect: int = 0) -> list[str]:
        (result,) = self.run_steps([{"params": {"Action": "up"}, "envFile": env_file}])
        self.assertEqual(result["exit"], expect, self.output)
        return [r["args"] for r in self.records(result, "docker")]

    def test_safe_mode_fails_the_final_check(self) -> None:
        steps = [{"params": {"Action": action}, "envFile": "ESUN_BRIDGE_TOKEN=tok\n"} for action in ("up", "status")]
        self.assertEqual([r["exit"] for r in self.run_steps(steps, shell_env={"MOCK_COND_HEALTH": COND_SAFE_MODE})], [1, 1])
        self.assertIn("條件單引擎在安全模式", self.output)
        self.assertEqual([r["exit"] for r in self.run_steps(steps, shell_env={"MOCK_COND_HEALTH": COND_OK})], [0, 0])
        self.assertIn("條件單引擎 (/cond/healthz): 連線正常", self.output)
        # 引擎留在 web 舊的網路時 nginx 連不到它：不可顯示正常；安全模式仍要報
        lost = {"MOCK_WEB_UNREACHABLE": "1"}
        self.assertEqual([r["exit"] for r in self.run_steps(steps, shell_env={"MOCK_COND_HEALTH": COND_OK, **lost})], [0, 0])
        self.assertIn("條件單引擎 (/cond/healthz): 無法連線", self.output)
        self.assertNotIn("條件單引擎 (/cond/healthz): 連線正常", self.output)
        self.assertEqual([r["exit"] for r in self.run_steps(steps, shell_env={"MOCK_COND_HEALTH": COND_SAFE_MODE, **lost})], [1, 1])

    def test_pull_is_opt_in_and_builds_before_touching_containers(self) -> None:
        def docker(params: dict, expect: int = 0, **mock: str) -> list[str]:
            (result,) = self.run_steps([{"params": params, "envFile": "ESUN_BRIDGE_TOKEN=tok\n"}], shell_env={"MOCK_BRIDGE_STATUS": "Up", **mock})
            self.assertEqual(result["exit"], expect, self.output)
            return [r["args"] for r in self.records(result, "docker") if r["args"].startswith(("compose up", "compose build"))]

        self.assertEqual(docker({"Action": "up"}), [f"compose up -d --build {SERVICES_UP}"])
        self.assertEqual(docker({"Action": "up", "Pull": True}), [PULL_BUILD, PULLED_UP])
        self.assertEqual(docker({"Action": "up", "Pull": True}, expect=1, MOCK_BUILD_FAILS="1"), [PULL_BUILD])
        self.assertEqual(docker({"Action": "up", "Pull": True, "NoBuild": True}, expect=1), [])
        self.assertEqual(docker({"Action": "restart", "Pull": True}, expect=1), [])

    def test_host_bridge_reads_dedicated_config_directory(self) -> None:
        os.makedirs(self.path("private"))
        plain, dedicated = self.run_steps([
            {"params": {"Action": "up", "HostBridge": True}, "envFile": "ESUN_BRIDGE_TOKEN=tok\n"},
            {"params": {"Action": "up", "HostBridge": True}, "envFile": "ESUN_BRIDGE_TOKEN=tok\nESUN_CONFIG_HOST_DIR=./private\n"},
        ])
        self.assertIsNone(self.start_process(plain)["env"]["ESUN_CONFIG_DIR"])
        self.assertTrue(os.path.samefile(self.start_process(dedicated)["env"]["ESUN_CONFIG_DIR"], self.path("private")))
        self.assert_env_restored(dedicated)

    def test_host_bridge_refuses_certs_it_would_not_use(self) -> None:
        # 宿主機橋接只找設定檔目錄底下的 certs；設在別處時會默默用到專案 certs 裡的舊憑證
        for parts in (("certs",), ("private", "certs"), ("keys",)):
            os.makedirs(self.path(*parts))
        params = {"Action": "up", "HostBridge": True}
        same, default, elsewhere, project = self.run_steps([
            {"params": params, "envFile": "ESUN_CONFIG_HOST_DIR=./private\nESUN_CERTS_HOST_DIR=./private/certs/\n"},
            {"params": params, "envFile": "ESUN_CERTS_HOST_DIR=./certs\n"},
            {"params": params, "envFile": "ESUN_CONFIG_HOST_DIR=./private\nESUN_CERTS_HOST_DIR=./keys\n"},
            {"params": params, "envFile": "ESUN_CERTS_HOST_DIR=./keys\n"},
        ])
        for result in (same, default):
            self.assertEqual(result["exit"], 0, self.output)
            self.start_process(result)
        for result in (elsewhere, project):
            self.assertEqual(result["exit"], 1, self.output)
            self.assertEqual(self.records(result, "start-process"), [])
            self.assertFalse([r for r in self.records(result, "docker") if r["args"].startswith("compose up")])
        self.assertIn("ESUN_CERTS_HOST_DIR 是 ./keys", self.output)

    def test_full_container_up_leaves_existing_bridge_alone(self) -> None:
        for status in ("Up 34 hours (healthy)", "Exited (0) 2 days ago"):
            with self.subTest(status=status):
                (result,) = self.run_steps([{"params": {"Action": "up"}, "envFile": "ESUN_BRIDGE_TOKEN=tok\n"}],
                                           shell_env={"MOCK_BRIDGE_STATUS": status})
                self.assertEqual(result["exit"], 0, self.output)
                self.assertEqual(self.compose_up(result)["args"], f"compose up -d --build {SERVICES_UP}")
                self.assertEqual(self.bridge_ups(result), [])
                self.assertIn(status, self.output)

    def test_full_container_up_creates_missing_bridge(self) -> None:
        build, no_build = self.run_steps([
            {"params": {"Action": "up"}, "envFile": "ESUN_BRIDGE_TOKEN=tok\n"},
            {"params": {"Action": "up", "NoBuild": True}, "envFile": None},
        ])
        self.assertEqual(self.bridge_ups(build), [f"compose up -d --build {BRIDGE_UP}"])
        self.assertEqual(self.bridge_ups(no_build), [f"compose up -d {BRIDGE_UP}"])
        self.assertEqual(self.compose_up(no_build)["args"], f"compose up -d {SERVICES_UP}")

    def test_unknown_bridge_state_is_left_alone(self) -> None:
        (result,) = self.run_steps([{"params": {"Action": "up"}, "envFile": "ESUN_BRIDGE_TOKEN=tok\n"}],
                                   shell_env={"MOCK_PS_FAILS": "1"})
        self.assertEqual(result["exit"], 0, self.output)
        self.assertEqual(self.bridge_ups(result), [])
        self.assertIn("無法查詢 esun-bridge", self.output)

    def test_host_bridge_never_touches_bridge_container(self) -> None:
        (result,) = self.run_steps(
            [{"params": {"Action": "up", "HostBridge": True}, "envFile": "ESUN_BRIDGE_TOKEN=tok\n"}])
        self.assertEqual(self.compose_up(result)["args"], f"compose up -d --build {SERVICES_UP}")
        self.assertFalse([r["args"] for r in self.records(result, "docker") if "esun-bridge" in r["args"]])

    def test_both_paths_generate_cond_token_without_printing_it(self) -> None:
        for params in ({"Action": "up"}, {"Action": "up", "HostBridge": True}):
            with self.subTest(params=params):
                self.run_steps([{"params": params, "envFile": "ESUN_BRIDGE_TOKEN=tok\n"}])
                content = _read(self.env_file)
                (token,) = re.findall(r"^COND_ENGINE_TOKEN=([0-9a-f]{64})$", content, re.M)
                self.assertNotIn(token, self.output)
                self.assertIn("COND_ENGINE_SEND=off", self.output)
                self.run_steps([{"params": params, "envFile": None}])
                self.assertEqual(_read(self.env_file), content)

    def test_env_restored_and_reread_between_runs_in_same_session(self) -> None:
        base = (
            "WEB_PORT=8080\nESUN_BRIDGE_TOKEN=tok-a\nESUN_BRIDGE_UPSTREAM=http://esun-bridge:8090\n"
            "ESUN_CERT_PASSWORD=cert-pass\n"
        )
        first, second, third = self.run_steps([
            {"params": {"Action": "up", "HostBridge": True, "Port": 9000},
             "envFile": base + "ESUN_ACCOUNT_PASSWORD=old-pass\n"},
            # 同一個 session 修正 .env 的密碼後重跑：宿主機 bridge 必須拿到新密碼
            {"params": {"Action": "up", "HostBridge": True}, "envFile": base + "ESUN_ACCOUNT_PASSWORD=new-pass\n"},
            # 再改跑全容器模式：上游不得沿用 host.docker.internal，秘密也不留在 shell 環境
            {"params": {"Action": "up"}, "envFile": None},
        ])
        for result in (first, second, third):
            self.assertEqual(result["exit"], 0, self.output)
            self.assert_env_restored(result)

        bridge_env = self.start_process(first)["env"]
        self.assertEqual(bridge_env["ESUN_ACCOUNT_PASSWORD"], "old-pass")
        self.assertEqual(bridge_env["ESUN_CERT_PASSWORD"], "cert-pass")
        self.assertEqual(bridge_env["ESUN_BRIDGE_TOKEN"], "tok-a")
        self.assertEqual(bridge_env["ESUN_SERVER_HOST"], "127.0.0.1")
        self.assertEqual(bridge_env["ESUN_SERVER_PORT"], "8090")
        compose_env = self.compose_up(first)["env"]
        self.assertEqual(compose_env["ESUN_BRIDGE_UPSTREAM"], "http://host.docker.internal:8090")
        self.assertEqual(compose_env["WEB_PORT"], "9000")
        # 秘密只在 Start-Process 前後存在，compose 由 .env 自行讀取
        for name in ("ESUN_ACCOUNT_PASSWORD", "ESUN_CERT_PASSWORD", "ESUN_BRIDGE_TOKEN", "ESUN_SERVER_HOST"):
            self.assertIsNone(compose_env[name], name)

        self.assertEqual(self.start_process(second)["env"]["ESUN_ACCOUNT_PASSWORD"], "new-pass")
        self.assertIsNone(self.compose_up(second)["env"]["WEB_PORT"])

        self.assertEqual(self.records(third, "start-process"), [])
        compose_env = self.compose_up(third)["env"]
        self.assertEqual(compose_env["ESUN_BRIDGE_UPSTREAM"], "http://esun-bridge:8090")
        self.assertIsNone(compose_env["ESUN_ACCOUNT_PASSWORD"])

    def test_full_container_mode_uses_default_upstream_without_env_entry(self) -> None:
        first, second = self.run_steps([
            {"params": {"Action": "up", "HostBridge": True}, "envFile": "ESUN_BRIDGE_TOKEN=tok\n"},
            {"params": {"Action": "up"}, "envFile": None},
        ])
        self.assertEqual(self.compose_up(second)["env"]["ESUN_BRIDGE_UPSTREAM"], "http://esun-bridge:8090")
        self.assert_env_restored(first)
        self.assert_env_restored(second)

    def test_user_preset_env_is_kept_and_restored(self) -> None:
        shell = {"ESUN_ACCOUNT_PASSWORD": "shell-pass", "ESUN_BRIDGE_UPSTREAM": "http://custom:1", "WEB_PORT": "7000"}
        (result,) = self.run_steps(
            [{"params": {"Action": "up", "HostBridge": True, "Port": 9000},
              "envFile": "ESUN_BRIDGE_TOKEN=tok\nESUN_ACCOUNT_PASSWORD=file-pass\n"}],
            shell_env=shell,
        )
        self.assertEqual(result["exit"], 0, self.output)
        self.assertEqual(self.start_process(result)["env"]["ESUN_ACCOUNT_PASSWORD"], "shell-pass")
        self.assert_env_restored(result, shell)

    def test_host_bridge_allowed_hosts_defaults_to_web_server_names(self) -> None:
        env_file = "ESUN_BRIDGE_TOKEN=tok\nWEB_SERVER_NAMES=192.168.1.20 trade.lan\n"
        (from_file,) = self.run_steps([{"params": {"Action": "up", "HostBridge": True}, "envFile": env_file}])
        self.assertEqual(self.start_process(from_file)["env"]["ESUN_ALLOWED_HOSTS"], "192.168.1.20 trade.lan")
        self.assert_env_restored(from_file)
        # 與 compose 相同：shell 的 WEB_SERVER_NAMES 優先於 .env
        (from_shell,) = self.run_steps(
            [{"params": {"Action": "up", "HostBridge": True}, "envFile": env_file}],
            shell_env={"WEB_SERVER_NAMES": "shell.lan"},
        )
        self.assertEqual(self.start_process(from_shell)["env"]["ESUN_ALLOWED_HOSTS"], "shell.lan")

    def test_host_bridge_explicit_allowed_hosts_wins(self) -> None:
        env_file = "ESUN_BRIDGE_TOKEN=tok\nWEB_SERVER_NAMES=192.168.1.20\nESUN_ALLOWED_HOSTS=explicit.lan\n"
        (result,) = self.run_steps([{"params": {"Action": "up", "HostBridge": True}, "envFile": env_file}])
        self.assertEqual(self.start_process(result)["env"]["ESUN_ALLOWED_HOSTS"], "explicit.lan")

    def test_host_bridge_uses_last_duplicate_token_like_compose(self) -> None:
        env_file = "ESUN_BRIDGE_TOKEN=\nWEB_PORT=8080\nESUN_BRIDGE_TOKEN=mytoken\nCOND_ENGINE_TOKEN=cond\n"
        (result,) = self.run_steps([{"params": {"Action": "up", "HostBridge": True}, "envFile": env_file}])
        self.assertEqual(result["exit"], 0, self.output)
        # nginx 經 compose 取最後一行；宿主機 bridge 必須拿到同一個 token，.env 也不得被改寫
        self.assertEqual(self.start_process(result)["env"]["ESUN_BRIDGE_TOKEN"], "mytoken")
        self.assertEqual(_read(self.env_file), env_file)
        self.assertIn("重複的 ESUN_BRIDGE_TOKEN", self.output)
        self.assertNotIn("mytoken", self.output)

    def test_missing_sdk_check_does_not_abort_under_stop(self) -> None:
        (result,) = self.run_steps(
            [{"params": {"Action": "up", "HostBridge": True}, "envFile": "ESUN_BRIDGE_TOKEN=tok\n"}],
            shell_env={"MOCK_ESUN_SDK_MISSING": "1"},
        )
        self.assertEqual(result["exit"], 0, self.output)
        python_calls = [r["args"] for r in self.records(result, "python")]
        self.assertIn("-m pip install -r deploy/requirements-esun-bridge.txt", python_calls)
        self.assertIn("deploy/install_sdk.py", python_calls)
        self.start_process(result)

    @unittest.skipUnless(GIT, "需要 git")
    def test_build_sets_git_revision_for_compose_and_restores_it(self) -> None:
        git_env = _isolated_git_env(self.dir)
        # 不是 git 工作目錄：不設定 GIT_REVISION，部署照常進行
        (plain,) = self.run_steps([{"params": {"Action": "up"}, "envFile": "ESUN_BRIDGE_TOKEN=tok\n"}], shell_env=git_env)
        self.assertEqual(plain["exit"], 0, self.output)
        self.assertIsNone(self.compose_up(plain)["env"]["GIT_REVISION"])
        rev = _init_git_repo(self.dir, git_env)
        build, no_build = self.run_steps([
            {"params": {"Action": "up"}, "envFile": None},
            {"params": {"Action": "up", "NoBuild": True}, "envFile": None},
        ], shell_env=git_env)
        self.assertEqual(self.compose_up(build)["env"]["GIT_REVISION"], rev)
        self.assertIn("--build", self.compose_up(build)["args"])
        # -NoBuild 不建置映像，不需要版本標籤
        self.assertIsNone(self.compose_up(no_build)["env"]["GIT_REVISION"])
        for result in (plain, build, no_build):
            self.assert_env_restored(result)


class ComposeAndDocsTest(unittest.TestCase):
    @staticmethod
    def service_block(name: str) -> str:
        compose = _read(os.path.join(REPO_ROOT, "docker-compose.yml")).replace("\r\n", "\n")
        m = re.search(r"^  " + re.escape(name) + r":\n((?:(?:    .*)?\n)*)", compose, re.M)
        assert m, name
        return m.group(1)

    def test_esun_bridge_stop_grace_period_covers_mutation_drain(self) -> None:
        # bridge 收到 SIGTERM 後最多等 8 秒讓進行中的委託回應；Docker 預設 10 秒不夠關閉 WS/SSE
        m = re.search(r"^    stop_grace_period:\s*(\d+)s\s*$", self.service_block("esun-bridge"), re.M)
        self.assertIsNotNone(m)
        self.assertGreaterEqual(int(m.group(1)), 15)

    def test_web_does_not_depend_on_esun_bridge(self) -> None:
        # nginx 以 resolver 在執行期解析 bridge；相依會讓 up -d shioaji-pro-web shioaji-server 啟動被停掉的 bridge
        web = self.service_block("shioaji-pro-web")
        self.assertNotRegex(web, r"(?m)^    depends_on:")
        self.assertNotRegex(web, r"(?m)^\s+esun-bridge:")

    def test_esun_bridge_service_is_unchanged(self) -> None:
        # 改了這個區段（連註解），下一次未指定服務的 docker compose up 就可能重建連著玉山正式環境的 bridge。
        # 確定要改時：排在收盤後重建 bridge 的那次更新，並同時更新這個雜湊
        # ESUN_CERTS_HOST_DIR 沒有設定時展開後與原本相同，compose 不會重建；設定後才會（docs/fork/esun.md 的搬移步驟）
        block = self.service_block("esun-bridge").rstrip("\n")
        self.assertEqual(block.count("${ESUN_CERTS_HOST_DIR:-./certs}"), 1)
        block = block.replace("${ESUN_CERTS_HOST_DIR:-./certs}", "./certs")
        digest = hashlib.sha256(block.encode("utf-8")).hexdigest()
        self.assertEqual(digest, "c18931adbfb61272a47b95120b187801458d4c3693b0bd8d9938980f9611e62d")

    def test_web_and_sidecar_cannot_gain_privileges(self) -> None:
        for name in ("shioaji-pro-web", "shioaji-server"):
            block = self.service_block(name)
            self.assertIn("\n    security_opt:\n      - no-new-privileges:true\n", block, name)
            self.assertGreaterEqual(int(re.search(r"(?m)^    pids_limit: (\d+)$", block).group(1)), 256, name)

    def test_cond_engine_container(self) -> None:
        block = self.service_block("cond-engine")
        for line in (
            'network_mode: "service:shioaji-pro-web"', "restart: always", "init: true", "read_only: true",
            "tmpfs:\n      - /tmp", "cap_drop:\n      - ALL", "security_opt:\n      - no-new-privileges:true",
            "volumes:\n      - cond-state:/app/state", "logging: *default-logging", "mem_limit: 256m",
            "depends_on:\n      shioaji-pro-web:\n        condition: service_started\n        restart: true\n    environment:",
        ):
            self.assertIn(f"\n    {line}\n", block)
        self.assertIn("\n      target: cond-engine\n", block)
        # 只聽 loopback，也不拿任何券商憑證
        for forbidden in ("ports:", "expose:", "SJ_API_KEY", "SJ_SEC_KEY", "SJ_CA_", "ESUN_", "certs", "env_file"):
            self.assertNotIn(forbidden, block)
        compose = _read(os.path.join(REPO_ROOT, "docker-compose.yml")).replace("\r\n", "\n")
        self.assertRegex(compose, r"(?m)^volumes:\n(?:  \S+:\n)*  cond-state:$")

    def test_cond_engine_environment(self) -> None:
        def env(service: str) -> dict[str, str]:
            return dict(re.findall(r"(?m)^      - ([A-Z_]+)=(.*)$", self.service_block(service)))
        engine, web, sidecar = env("cond-engine"), env("shioaji-pro-web"), env("shioaji-server")
        self.assertEqual(engine["COND_ENGINE_SEND"], "${COND_ENGINE_SEND:-off}")
        # 引擎與 sidecar 對環境的認知必須來自同一個來源
        self.assertEqual(engine["SJ_PRODUCTION"], sidecar["SJ_PRODUCTION"])
        for name in ("COND_ENGINE_TOKEN", "WEB_BASIC_AUTH", "WEB_SERVER_NAMES", "PORT"):
            self.assertEqual(engine[name], web[name], name)
        self.assertIn(f'"{engine["WEB_BIND"]}:', self.service_block("shioaji-pro-web"))
        self.assertEqual(engine["COND_ENGINE_SIDECAR_URL"], "http://" + sidecar["SJ_HTTP_ADDR"])
        # token 只給 web（nginx）與引擎
        for service in ("shioaji-server", "esun-bridge"):
            self.assertNotIn("COND_ENGINE", self.service_block(service), service)

    def test_cond_engine_healthcheck_also_checks_web(self) -> None:
        block = self.service_block("cond-engine")
        self.assertIn("http://127.0.0.1:8091/cond/healthz", block)
        self.assertIn("'http://127.0.0.1:'+process.env.PORT+'/healthz'", block)

    def test_docs_cover_recovery_and_rollback(self) -> None:
        text = _read(os.path.join(REPO_ROOT, "docs", "fork", "esun.md"))
        self.assertIn("docker compose up -d --no-deps --force-recreate shioaji-server cond-engine", text)
        self.assertIn("docker compose stop cond-engine", text)

    def test_safe_mode_recovery_starts_with_orders_already_sent(self) -> None:
        # 沒寫完的紀錄可能是送單結果，委託已經在券商；說它沒有生效會讓使用者重複賣出
        text = _read(os.path.join(REPO_ROOT, "docs", "fork", "conditional-orders.md"))
        section = text.split("**安全模式怎麼恢復**", 1)[1].split("### ", 1)[0]
        self.assertNotIn("一定還沒有生效", section)
        self.assertRegex(section, r"\n1\. \*\*先到券商查今天的委託與成交\*\*")

    def test_optional_security_settings_are_listed(self) -> None:
        for parts in (("README.md",), ("docs", "fork", "esun.md")):
            text = _read(os.path.join(REPO_ROOT, *parts))
            for name in ("WEB_ALLOWED_TAILSCALE_LOGIN", "ESUN_CONFIG_HOST_DIR", "ESUN_CERTS_HOST_DIR"):
                self.assertIn(f"| `{name}` |", text, parts)

    @unittest.skipUnless(shutil.which("node"), "需要 node")
    def test_cond_health_probe_reports_engine_and_web(self) -> None:
        # 兩支腳本用同一段程式：印出引擎狀態；web 連不到時仍印出，但回報失敗
        found = [re.search(r'cond-engine node -e "([^"]+)"', _read(p)) for p in (SH_SCRIPT, PS_SCRIPT)]
        assert found[0] and found[1]
        probe = found[0].group(1)
        self.assertEqual(probe, found[1].group(1))
        stub = (
            "globalThis.fetch=async u=>{const s=JSON.parse(process.env.STUB)[u]??0;"
            "if(!s)throw Error('offline');return {ok:s===200,status:s,text:async()=>'BODY'}};"
        )
        engine, web = "http://127.0.0.1:8091/cond/healthz", "http://127.0.0.1:8080/healthz"
        for replies, code, out in (({engine: 200, web: 200}, 0, "BODY"), ({engine: 200}, 1, "BODY"),
                                   ({web: 200}, 1, ""), ({engine: 421, web: 200}, 1, "")):
            res = subprocess.run(["node", "-e", stub + probe], capture_output=True, text=True,
                                 env=dict(os.environ, PORT="8080", STUB=json.dumps(replies)))
            self.assertEqual((res.returncode, res.stdout.strip()), (code, out), replies)

    def test_sidecar_never_mounts_esun_directories(self) -> None:
        self.assertIn("\n      - ./certs:/app/certs:ro\n", self.service_block("shioaji-server"))
        self.assertNotIn("ESUN_", self.service_block("shioaji-server"))

    def test_restart_policies(self) -> None:
        # web 與 sidecar 共用網路命名空間，必須同為 always：Docker Desktop 正常關閉會先停容器，
        # unless-stopped 之後不會再啟動（2026-11-13 兩次重啟後整組停著）。只改一邊會留下半套服務
        for name in ("shioaji-pro-web", "shioaji-server", "cond-engine"):
            self.assertRegex(self.service_block(name), r"(?m)^    restart: always$", name)
        # bridge 一啟動就登入玉山：Docker 重啟後是否啟動由使用者決定
        self.assertRegex(self.service_block("esun-bridge"), r"(?m)^    restart: unless-stopped$")

    def test_log_rotation_on_all_services(self) -> None:
        compose = _read(os.path.join(REPO_ROOT, "docker-compose.yml")).replace("\r\n", "\n")
        self.assertRegex(compose, r'(?m)^x-logging: &default-logging\n  driver: json-file\n  options:\n'
                                  r'    max-size: "10m"\n    max-file: "3"$')
        # bridge 的輪替於 2026-11-13 隨 bridge 更新（收盤後重建）一起加上
        for name in ("shioaji-pro-web", "shioaji-server", "cond-engine", "esun-bridge"):
            self.assertRegex(self.service_block(name), r"(?m)^    logging: \*default-logging$", name)

    def test_sidecar_healthcheck_also_checks_web(self) -> None:
        block = self.service_block("shioaji-server")
        test = self.sidecar_healthcheck()
        self.assertIn("http://127.0.0.1:21322/api/v1/info", test)
        self.assertIn("http://127.0.0.1:${PORT:-8080}/healthz", test)
        # 啟動時清掉上一次的計數，重啟後不會馬上又結束
        self.assertIn("sh -c 'rm -f /tmp/web-failures;", block)
        self.assertIn("docker compose up -d --no-deps --force-recreate shioaji-server",
                      _read(os.path.join(REPO_ROOT, "docs", "fork", "esun.md")))

    def sidecar_healthcheck(self) -> str:
        m = re.search(r"^      test:\n        - CMD-SHELL\n        - \|\n((?:          .*\n)+)", self.service_block("shioaji-server"), re.M)
        self.assertIsNotNone(m)
        return re.sub(r"(?m)^ {10}", "", m.group(1))

    @unittest.skipUnless(BASH, "需要 bash")
    def test_sidecar_leaves_dead_network_namespace(self) -> None:
        """依序模擬健康檢查：每一步是（自己正常, web 正常）；run 回傳在第幾步結束 PID 1，以及每一步的結束碼。"""
        # kill 一律換成假的，測試不可真的送出訊號
        script = self.sidecar_healthcheck().replace("${PORT:-8080}", "8080").replace("$$", "$").replace("kill ", "mock_kill ")
        self.assertNotRegex(script, r"(?<!mock_)kill ")

        def run(steps: list[tuple[bool, bool]]) -> tuple[list[int], list[int]]:
            with tempfile.TemporaryDirectory() as tmp:
                state, killed = (os.path.join(tmp, n).replace("\\", "/") for n in ("count", "killed"))
                body = script.replace("/tmp/web-failures", state).replace("/proc/1/fd/1", "/dev/null")
                lines = [f"mock_kill() {{ echo \"$STEP $*\" >> '{killed}'; }}", "sleep() { :; }", f"check() (\n{body})"]
                for i, (own, web) in enumerate(steps, 1):
                    ok = "|".join(p for p, up in (("*21322*", own), ("*8080*", web)) if up) or "none"
                    lines.append(f"STEP={i}; curl() {{ case \"$*\" in {ok}) return 0;; esac; return 7; }}; check; echo $?; wait")
                script_file = os.path.join(tmp, "steps.sh")
                _write(script_file, "\n".join(lines) + "\n")
                res = subprocess.run([BASH, script_file.replace("\\", "/")], capture_output=True, text=True, encoding="utf-8")
                self.assertEqual(res.stderr, "")
                kills = _read(killed).splitlines() if os.path.exists(killed) else []
                self.assertTrue(all(k.split(" ", 1)[1] in ("-TERM 1", "-KILL -1") for k in kills), kills)
                return [int(k.split()[0]) for k in kills if k.endswith("-TERM 1")], [int(x) for x in res.stdout.split()]

        up, lost, own_down = (True, True), (True, False), (False, False)
        self.assertEqual(run([up] + [lost] * 8), ([9], [0] + [1] * 8))
        # 結束後要再連上一次才重新計算，不會一直重啟
        self.assertEqual(run([up] + [lost] * 30)[0], [9])
        # 中途恢復（部署、web 正常重啟）就重新計算
        self.assertEqual(run([up] + [lost] * 7 + [up] + [lost] * 7)[0], [])
        # 啟動後從沒連上過 web、或自己沒有回應（例如沒有設定金鑰）都不結束
        self.assertEqual(run([lost] * 30)[0], [])
        self.assertEqual(run([up] + [own_down] * 30)[0], [])

    def test_web_build_passes_git_revision(self) -> None:
        self.assertRegex(self.service_block("shioaji-pro-web"),
                         r"(?m)^      args:\n(?:        #.*\n)*        GIT_REVISION: \$\{GIT_REVISION:-unknown\}$")

    def test_dependency_audit_never_runs_on_pull_requests(self) -> None:
        text = _read(os.path.join(REPO_ROOT, ".github", "workflows", "dependency-audit.yml")).replace("\r\n", "\n")
        triggers = re.search(r"(?m)^on:\n((?:  .*\n)+)", text).group(1)
        self.assertEqual(re.findall(r"(?m)^  (\w+):", triggers), ["schedule", "workflow_dispatch"])
        self.assertIn("\npermissions:\n  contents: read\n\n", text)
        self.assertEqual(text.count("permissions:"), 1)

    def test_linux_host_bridge_gateway_ip_note(self) -> None:
        # nginx 的 resolver 不讀 /etc/hosts：Linux Docker Engine 的模式 B 要改用 gateway IP
        for rel in (".env.docker.example", os.path.join("docs", "fork", "esun.md")):
            text = _read(os.path.join(REPO_ROOT, rel))
            self.assertIn("http://172.17.0.1:8090", text, rel)
            self.assertIn("/etc/hosts", text, rel)


if __name__ == "__main__":
    unittest.main()
