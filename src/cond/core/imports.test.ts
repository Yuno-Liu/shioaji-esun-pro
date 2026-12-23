// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const dir = import.meta.dirname;
const files = readdirSync(dir).filter(f => f.endsWith('.ts') && !f.endsWith('.test.ts') && f !== 'test-kit.ts');
const read = (f: string) => readFileSync(path.join(dir, f), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
const imports = (f: string) => [...read(f).matchAll(/from '([^']+)'/g)].map(m => m[1]!);

describe('核心的匯入與純度', () => {
    it('只匯入核心內的檔案與沒有副作用的 contract-market', () => {
        for (const f of files) for (const i of imports(f)) expect(i, f).toMatch(/^\.\/[\w-]+$|^\.\.\/\.\.\/lib\/contract-market$/);
        const lib = readFileSync(path.join(dir, '../../lib/contract-market.ts'), 'utf8');
        expect([...lib.matchAll(/^import (?!type)/gm)]).toEqual([]);
    });

    it('schema 只匯入 model 與 time，瀏覽器可直接使用', () => {
        expect(new Set(imports('schema.ts'))).toEqual(new Set(['./model', './time']));
        expect(imports('time.ts')).toEqual([]);
    });

    it('不讀時鐘、不用亂數、不做 I/O', () => {
        for (const f of files) expect(read(f), f).not.toMatch(/Date\.now|new Date\(\)|Math\.random|crypto|fetch\(|localStorage|window\.|setTimeout|setInterval|\basync\b|\bawait\b|process\./);
    });
});
