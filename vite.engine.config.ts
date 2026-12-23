// vite.engine.config.ts — fork：條件單引擎打包成單檔 dist-engine/main.mjs（Node 22，執行期沒有 npm 套件）。
// 建置：npx vite build --config vite.engine.config.ts
// 說明：docs/fork/conditional-orders.md §3.2。不繼承 vite.config.ts：那是瀏覽器用的設定。
import path from 'node:path';
import { defineConfig, normalizePath, type Plugin } from 'vite';
import { FORBIDDEN } from './src/cond/server/bundle-rules';

const root = import.meta.dirname;
const lib = (file: string) => normalizePath(path.resolve(root, 'src/lib', file));
const shim = (file: string) => path.resolve(root, 'src/cond/server/shims', file);

/** 上游模組 → 引擎自己的實作；切掉 react、localStorage 與瀏覽器 API 層 */
const REPLACED: ReadonlyMap<string, string> = new Map([
    [lib('server-info-store.ts'), shim('server-info-store.ts')],
    [lib('tick-bands.ts'), shim('tick-bands.ts')],
    [lib('number-format-prefs.ts'), shim('number-format-prefs.ts')],
    [lib('trading-state.ts'), shim('trading-state.ts')],
]);

/** 依解析後的路徑替換，所以不論上游用哪一種相對路徑匯入都有效 */
function replaceBrowserModules(): Plugin {
    return {
        name: 'cond-engine-replace-browser-modules',
        enforce: 'pre',
        async resolveId(source, importer, options) {
            if (!importer || !/^[.@]/.test(source)) return null;
            const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
            return (resolved && REPLACED.get(normalizePath(resolved.id))) ?? null;
        },
    };
}

function checkBundle(): Plugin {
    return {
        name: 'cond-engine-check-bundle',
        generateBundle(_options, bundle) {
            const files = Object.values(bundle);
            if (files.length !== 1 || files[0]?.type !== 'chunk') this.error(`引擎必須是單一檔案，實際為 ${files.map(f => f.fileName).join('、')}`);
            const chunk = files[0];
            if (chunk?.type !== 'chunk') return;
            for (const [name, pattern] of FORBIDDEN) if (pattern.test(chunk.code)) this.error(`引擎打包內容不可包含 ${name}`);
        },
    };
}

export default defineConfig({
    root,
    publicDir: false,
    plugins: [replaceBrowserModules(), checkBundle()],
    resolve: { alias: { '@': path.resolve(root, 'src') } },
    ssr: { noExternal: true, target: 'node' },
    build: {
        ssr: path.resolve(root, 'src/cond/server/main.ts'),
        target: 'node22',
        outDir: path.resolve(root, 'dist-engine'),
        emptyOutDir: true,
        minify: false,
        sourcemap: false,
        rolldownOptions: {
            output: { format: 'es', entryFileNames: 'main.mjs', codeSplitting: false },
        },
    },
});
