// vite.fork.config.ts — fork 擁有：不修改上游 vite.config.ts，加入手機入口（mobile.html）
// 建置：pnpm exec vite build --config vite.fork.config.ts（Dockerfile 使用）
// 規格：docs/fork/mobile-trading-spec.md §4.3
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { defineConfig, loadEnv, mergeConfig, normalizePath, type ConfigEnv, type Plugin, type UserConfig } from 'vite';
import upstream from './vite.config';
import { buildVersionLabel } from './src/lib/build-version';
import {
    buildMobileManifest,
    MANIFEST_CONTENT_TYPE,
    MOBILE_MANIFEST_FILE,
    MOBILE_MANIFEST_PATH,
    readPngSize,
    serializeManifest,
} from './src/mobile/lib/pwa-manifest';

/**
 * 手機版 PWA manifest（規格 §13 Phase 3）：建置時輸出 dist/mobile.webmanifest，開發伺服器提供同一份。
 * 只有 manifest：不加 service worker、不快取任何 API。內容由 src/mobile/lib/pwa-manifest.ts 的純函式產生。
 */
function mobileManifestPlugin(): Plugin {
    const iconPath = path.resolve(__dirname, 'public/apple-touch-icon.png');
    const source = () => serializeManifest(buildMobileManifest(readPngSize(fs.readFileSync(iconPath))));
    return {
        name: 'shioaji-mobile-manifest',
        configureServer(server) {
            server.middlewares.use((req, res, next) => {
                if (req.url?.split('?')[0] !== MOBILE_MANIFEST_PATH) return next();
                res.setHeader('Content-Type', MANIFEST_CONTENT_TYPE);
                res.setHeader('Cache-Control', 'no-cache');
                res.end(source());
            });
        },
        generateBundle() {
            this.emitFile({ type: 'asset', fileName: MOBILE_MANIFEST_FILE, source: source() });
        },
    };
}

/**
 * 手機頁的內容安全政策（docs/fork/mobile.md「nginx 安全設定」）：只能執行自己的程式，只能連自己與公司資料網站。
 * 直接寫進建置出來的 mobile.html，桌面頁與開發伺服器不受影響。frame-ancestors 不能寫在 meta，仍由 nginx 標頭送出。
 * 新增外部來源時要改這裡（vite.fork.config.test.ts 會比對公司資料的網址）。
 */
const COMPANY_DATA_ORIGIN = 'https://sinotrade.github.io';

/** 直接寫在 HTML 裡的 script 的雜湊。瀏覽器解析時會把 CRLF 換成 LF，雜湊也要以 LF 計算（Windows 的工作目錄是 CRLF） */
function inlineScriptHashes(html: string): string[] {
    return [...html.replace(/\r\n?/g, '\n').matchAll(/<!--[\s\S]*?-->|<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)]
        .filter(([, attrs]) => attrs !== undefined && !/\ssrc\s*=/i.test(attrs))
        .map(([, , body]) => `'sha256-${createHash('sha256').update(body!, 'utf8').digest('base64')}'`);
}

/** 緊接在 charset 之後插入政策：之後的所有內容都受限制 */
export function withMobileCsp(html: string): string {
    const policy = [
        "default-src 'self'",
        ['script-src', "'self'", ...inlineScriptHashes(html)].join(' '),
        // React 與圖表套件會直接設定元素的 style
        "style-src 'self' 'unsafe-inline'",
        `img-src 'self' data: ${COMPANY_DATA_ORIGIN}`,
        `connect-src 'self' ${COMPANY_DATA_ORIGIN}`,
        "object-src 'none'",
        "base-uri 'none'",
        "form-action 'self'",
    ].join('; ');
    const charset = /<meta\s+charset=[^>]*>/i;
    // 找不到就讓建置失敗，不可默默產出沒有政策的頁面
    if (!charset.test(html)) throw new Error('mobile.html 沒有 <meta charset>，無法加入內容安全政策');
    return html.replace(charset, tag => `${tag}\n        <meta http-equiv="Content-Security-Policy" content="${policy}" />`);
}

function mobileCspPlugin(): Plugin {
    return {
        name: 'shioaji-mobile-csp',
        apply: 'build',
        // approval.html 是另外一次建置（vite.config.ts），那次沒有手機頁
        applyToEnvironment: environment => environment.name === 'client',
        generateBundle: {
            // 排在 Vite 產生 HTML 之後，雜湊才是最終內容的
            order: 'post',
            handler(_options, bundle) {
                const page = bundle['mobile.html'];
                if (page?.type !== 'asset') throw new Error('建置結果沒有 mobile.html，無法加入內容安全政策');
                page.source = withMobileCsp(String(page.source));
            },
        },
    };
}

/**
 * lucide 圖示不進上游的 vendor 群組（規格 §13 首次載入體積）。
 * 上游 vendor 群組（test: node_modules）會把桌面＋手機用到的全部圖示（約 160 個）合成一個 chunk，
 * mobile.html 首屏只用到十幾個卻得整包下載。排除後 lucide-react 回到 rolldown 的自動切分（依實際引用它的
 * 入口／延遲載入模組放置），各入口只載入自己用到的圖示。只改 chunk 切法，不改任何程式碼的行為。
 * 找不到上游 vendor 群組（或其 test 不是 RegExp）時不動：只會失去這項體積最佳化，不影響建置。
 */
const LUCIDE_MODULE = /node_modules[\\/]lucide-react[\\/]/;

function excludeFromVendorGroup(config: UserConfig, excluded: RegExp): UserConfig {
    const output = config.build?.rolldownOptions?.output;
    if (!output || Array.isArray(output)) return config;
    const splitting = output.codeSplitting;
    if (!splitting || typeof splitting !== 'object' || !splitting.groups) return config;
    const index = splitting.groups.findIndex(group => group.name === 'vendor');
    const vendor = splitting.groups[index];
    if (!vendor || !(vendor.test instanceof RegExp)) return config;
    const original = vendor.test;
    splitting.groups[index] = { ...vendor, test: (id: string) => original.test(id) && !excluded.test(id) };
    return config;
}

/**
 * 手機與桌面首屏都靜態載入的 src 模組合成一個 chunk（首屏預算見 scripts/check_mobile_budget.py，docs/fork/mobile-trading-spec.md §9.4）。
 * 自動切分會依「哪些延遲載入模組也用到」把它們切成近二十個小檔，gzip 各自獨立壓縮、體積較大。
 * 只收兩個入口靜態圖的交集：相依模組必定也在交集內，任何一個入口都不會多載入原本不需要的程式。
 * 不要另外把「只有手機用」的模組設成群組：群組會連同相依一起收走，桌面反而得下載手機的程式。
 * node_modules 仍歸上游各群組。
 */
const MOBILE_ENTRY = normalizePath(path.resolve(__dirname, 'mobile.html'));
const DESKTOP_ENTRY = normalizePath(path.resolve(__dirname, 'index.html'));
const SRC_DIR = `${normalizePath(path.resolve(__dirname, 'src'))}/`;

interface ModuleGraph {
    getModuleInfo(id: string): { importedIds: readonly string[] } | null;
}

function staticGraph(entry: string, ctx: ModuleGraph): Set<string> {
    const seen = new Set<string>();
    const queue = [entry];
    for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
        if (seen.has(id)) continue;
        seen.add(id);
        queue.push(...(ctx.getModuleInfo(id)?.importedIds ?? []));
    }
    return seen;
}

function addSharedShellGroup(config: UserConfig): UserConfig {
    const output = config.build?.rolldownOptions?.output;
    if (!output || Array.isArray(output)) return config;
    const splitting = output.codeSplitting;
    if (!splitting || typeof splitting !== 'object' || !splitting.groups) return config;
    let graphs: { mobile: Set<string>; desktop: Set<string> } | null = null;
    splitting.groups.push({
        name: (id, ctx) => {
            if (!normalizePath(id).startsWith(SRC_DIR)) return null;
            graphs ??= { mobile: staticGraph(MOBILE_ENTRY, ctx), desktop: staticGraph(DESKTOP_ENTRY, ctx) };
            return graphs.mobile.has(id) && graphs.desktop.has(id) ? 'shell-shared' : null;
        },
        priority: 0,
    });
    return config;
}

/**
 * 部署版本標籤：Docker 建置環境沒有 .git，上游 vite.config.ts 只能得到「dev · unknown」。
 * Dockerfile 以 build arg GIT_REVISION 傳入 SHIOAJI_BUILD_REVISION（git rev-parse --short HEAD），
 * 這裡用上游同一個 buildVersionLabel 產生相同格式（「dev · <8 碼 commit>」，正式 tag 建置仍為 vX.Y.Z）。
 * 沒有這個變數、或不是 7–40 碼十六進位（例如預設的 unknown）時不覆寫，維持上游原行為。
 */
function buildRevisionDefine(command: ConfigEnv['command']): Record<string, string> {
    const revision = process.env.SHIOAJI_BUILD_REVISION?.trim().toLowerCase();
    if (!revision || !/^[0-9a-f]{7,40}$/.test(revision)) return {};
    const label = buildVersionLabel({
        command,
        revision,
        refType: process.env.GITHUB_REF_TYPE,
        refName: process.env.GITHUB_REF_NAME,
    });
    return { __SHIOAJI_BUILD_VERSION__: JSON.stringify(label) };
}

export default defineConfig(async (env: ConfigEnv) => {
    // 上游設定是函式型（依 mode／command 產生），用同一組 env 取得實際設定
    const base = (typeof upstream === 'function' ? await upstream(env) : upstream) as UserConfig;
    const vars = loadEnv(env.mode, process.cwd(), '');
    // mergeConfig 會深層合併：rolldownOptions.input 保留 main、approval，再加上 mobile；plugins 陣列串接
    const merged = mergeConfig(base, {
        plugins: [mobileManifestPlugin(), mobileCspPlugin()],
        define: buildRevisionDefine(env.command),
        server: {
            proxy: {
                // 條件單引擎；token 只在代理端注入，瀏覽器不持有。退訂攔截只在 nginx 做，開發伺服器的退訂直接到 sidecar
                '/cond/': {
                    target: vars.VITE_COND_ENGINE_TARGET ?? 'http://127.0.0.1:8091',
                    headers: vars.COND_ENGINE_TOKEN ? { 'X-Cond-Engine-Token': vars.COND_ENGINE_TOKEN } : {},
                },
            },
        },
        build: {
            rolldownOptions: {
                input: { mobile: path.resolve(__dirname, 'mobile.html') },
            },
        },
    });
    return addSharedShellGroup(excludeFromVendorGroup(merged, LUCIDE_MODULE));
});
