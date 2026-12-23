"""Dockerfile 建置階段的輸入檢查（fork 專屬）。

web 映像在 builder 階段執行 `pnpm exec tsc -b && pnpm exec vite build --config vite.fork.config.ts`，
但只複製列舉的檔案與目錄。上游在 tsconfig 或 vite.config.ts 新增建置期依賴（例如 2026-11 的
scripts/dev-etf-proxy.ts）時，若 Dockerfile 沒跟上，映像會在 tsc 階段失敗，而本機與上游 CI 都看不出來。
"""

from __future__ import annotations

import json
import os
import re
import unittest

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def _read(name: str) -> str:
    with open(os.path.join(REPO_ROOT, name), encoding="utf-8") as fh:
        return fh.read().replace("\r\n", "\n")


def stage(name: str) -> str:
    """`FROM ... AS <name>` 階段的內容（含 FROM 行，去掉註解行）。"""
    m = re.search(r"^FROM \S+ AS " + re.escape(name) + r"\n(?:(?!FROM ).*\n?)*", _read("Dockerfile"), re.M)
    assert m, name
    return "\n".join(line for line in m.group(0).split("\n") if not line.lstrip().startswith("#"))


def builder_copy_sources() -> list[str]:
    """builder 階段（第一個 FROM 到下一個 FROM 之間）COPY 的來源路徑（不含 --from 的跨階段複製）。"""
    text = _read("Dockerfile")
    stages = re.split(r"^FROM\s", text, flags=re.M)
    builder = stages[1]
    sources: list[str] = []
    for line in builder.split("\n"):
        line = line.split("#", 1)[0].strip()
        if not line.startswith("COPY ") or "--from=" in line:
            continue
        parts = [p for p in line[len("COPY "):].split() if not p.startswith("--")]
        sources.extend(p.rstrip("/") for p in parts[:-1])
    return sources


def covered(path: str, sources: list[str]) -> bool:
    path = path.rstrip("/")
    return any(path == src or path.startswith(src + "/") for src in sources)


def tsconfig_includes(name: str) -> list[str]:
    raw = _read(name)
    # tsconfig 允許註解；本專案的 tsconfig 只有整行 // 註解
    raw = "\n".join(line for line in raw.split("\n") if not line.strip().startswith("//"))
    return list(json.loads(raw).get("include", []))


class BuilderCopiesBuildInputsTest(unittest.TestCase):
    def setUp(self) -> None:
        self.sources = builder_copy_sources()

    def test_tsconfig_includes_are_copied(self) -> None:
        for name in ("tsconfig.node.json", "tsconfig.app.json"):
            for include in tsconfig_includes(name):
                # modules 是桌面閉源層的掛載點（tsconfig.app.json），web 映像以 stub 建置，不在 repo 內
                if include == "modules":
                    continue
                with self.subTest(tsconfig=name, include=include):
                    self.assertTrue(covered(include, self.sources), f"{include} 不在 Dockerfile builder 階段的 COPY 內")

    def test_vite_config_local_imports_are_copied(self) -> None:
        for config in ("vite.config.ts", "vite.fork.config.ts", "vite.engine.config.ts"):
            # 引擎的設定檔由伺服器端的變更加入；合併前還不存在
            if config == "vite.engine.config.ts" and not os.path.exists(os.path.join(REPO_ROOT, config)):
                continue
            for spec in re.findall(r"""from\s+['"](\./[^'"]+)['"]""", _read(config)):
                path = os.path.normpath(spec).replace("\\", "/")
                # './vite.config' 沒有副檔名（.config 不是副檔名）：只有已知的程式副檔名才視為帶副檔名
                exts = (".ts", ".mts", ".tsx", ".js", ".mjs")
                candidates = [path] if path.endswith(exts) else [path + ext for ext in exts]
                existing = [c for c in candidates if os.path.exists(os.path.join(REPO_ROOT, c))]
                with self.subTest(config=config, spec=spec):
                    self.assertTrue(existing, f"{spec} 在 repo 內找不到")
                    self.assertTrue(covered(existing[0], self.sources), f"{existing[0]} 不在 Dockerfile builder 階段的 COPY 內")


class CondEngineStageTest(unittest.TestCase):
    """條件單引擎映像（docs/fork/conditional-orders.md §2.2）：只含打包結果、非 root。"""

    def test_bundled_from_builder_with_engine_config(self) -> None:
        build = stage("cond-engine-builder")
        self.assertTrue(build.startswith("FROM builder AS "))
        self.assertIn("RUN pnpm exec vite build --config vite.engine.config.ts", build)
        self.assertIn("vite.engine.config.ts", builder_copy_sources())

    def test_runtime_contains_only_the_bundle(self) -> None:
        runtime = stage("cond-engine")
        copies = re.findall(r"^(?:COPY|ADD) .*$", runtime, re.M)
        self.assertEqual(copies, ["COPY --from=cond-engine-builder /app/dist-engine/main.mjs ./main.mjs"])
        self.assertNotRegex(runtime, r"\b(?:npm|pnpm|yarn|corepack|apt-get|curl)\b")
        self.assertIn('CMD ["node", "main.mjs"]', runtime)

    def test_runs_as_non_root_with_private_state_dir(self) -> None:
        runtime = stage("cond-engine")
        self.assertIn("useradd --uid 10002", runtime)
        self.assertRegex(runtime, r"chown cond:cond /app/state")
        self.assertRegex(runtime, r"chmod 700 /app/state")
        self.assertLess(runtime.index("USER cond"), runtime.index("CMD "))

    def test_other_images_do_not_contain_the_engine(self) -> None:
        for name in ("runner", "shioaji", "esun-bridge"):
            self.assertNotIn("cond-engine", stage(name), name)


class NginxEnvsubstTest(unittest.TestCase):
    def test_every_template_variable_is_filtered_and_has_a_default(self) -> None:
        # 漏列的變數會以 ${NAME} 原文留在設定裡，nginx 起不來
        runner = stage("runner")
        names = re.search(r'^ENV NGINX_ENVSUBST_FILTER="\^\((.+)\)\\\$"$', runner, re.M).group(1).split("|")
        template = "\n".join(line.split("#", 1)[0] for line in _read("deploy/nginx.conf.template").split("\n"))
        self.assertEqual(set(re.findall(r"\$\{([A-Z_]+)\}", template)), set(names))
        for name in set(names) - {"NGINX_LOCAL_RESOLVERS"}:
            self.assertRegex(runner, rf"(?m)^ENV {name}=", name)
        # 引擎不存在時 nginx 也要能啟動：預設上游是 IP，不需要解析名稱
        self.assertIn("ENV COND_ENGINE_UPSTREAM=http://127.0.0.1:8091\n", runner)
        self.assertIn("ENV COND_ENGINE_TOKEN=\n", runner)


if __name__ == "__main__":
    unittest.main()
