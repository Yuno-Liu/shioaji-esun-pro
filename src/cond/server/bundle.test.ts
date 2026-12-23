// @vitest-environment node
import path from 'node:path';
import { build, type Rolldown } from 'vite';
import { expect, it } from 'vitest';
import { FORBIDDEN } from './bundle-rules';

const root = path.resolve(import.meta.dirname, '../../..');

it('打包成單一檔案，只依賴 Node 內建模組，不含 react、瀏覽器儲存與測試用程式', async () => {
    const result = await build({ configFile: path.join(root, 'vite.engine.config.ts'), logLevel: 'silent', build: { write: false } }) as Rolldown.RolldownOutput;
    expect(result.output.map(o => o.fileName)).toEqual(['main.mjs']);
    const [chunk] = result.output;
    for (const [name, pattern] of FORBIDDEN) expect(pattern.test(chunk.code), name).toBe(false);
    expect(chunk.imports.every(i => i.startsWith('node:'))).toBe(true);
    const modules = chunk.moduleIds.map(id => path.relative(root, id).replaceAll('\\', '/'));
    expect(modules.filter(id => id.includes('node_modules'))).toEqual([]);
    // 重用的上游模組確實打包進來，不是另寫一份
    for (const id of ['src/lib/order-outcome.ts', 'src/lib/order-refusal.ts', 'src/lib/order-report.ts']) expect(modules).toContain(id);
    expect(modules).not.toContain('src/lib/server-info-store.ts');
    expect(modules.filter(id => /fake-sidecar|manual-clock|rig\.ts/.test(id))).toEqual([]);
    expect(Buffer.byteLength(chunk.code)).toBeLessThan(400 * 1024);
}, 30_000);

it('檢查規則抓得到不該有的內容', () => {
    for (const code of ['import x from "react";', 'localStorage.setItem("a", "b")', 'window.x = 1', 'await import("lodash")', 'node_modules/react-dom/index.js']) {
        expect(FORBIDDEN.some(([, pattern]) => pattern.test(code)), code).toBe(true);
    }
});
