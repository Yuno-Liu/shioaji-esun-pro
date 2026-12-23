// 匯入邊界：手機首屏不可載入觸價引擎、括號單與條件單 store；瀏覽器端只匯入 core 的 model／schema
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';

const SRC = resolve(__dirname, '../..');
const name = (file: string) => relative(SRC, file).replace(/\\/g, '/');

/** 執行期的靜態匯入（不含 import type 與動態 import） */
function staticImports(file: string): string[] {
    const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, false, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    return source.statements.flatMap(s => {
        if (!(ts.isImportDeclaration(s) || ts.isExportDeclaration(s)) || !s.moduleSpecifier || !ts.isStringLiteral(s.moduleSpecifier)) return [];
        if (ts.isExportDeclaration(s) ? s.isTypeOnly : s.importClause?.isTypeOnly) return [];
        const named = ts.isImportDeclaration(s) ? s.importClause?.namedBindings : undefined;
        if (ts.isImportDeclaration(s) && named && ts.isNamedImports(named) && !s.importClause?.name && named.elements.length && named.elements.every(e => e.isTypeOnly)) return [];
        const spec = s.moduleSpecifier.text;
        const base = spec.startsWith('.') ? resolve(dirname(file), spec) : spec.startsWith('@/') ? resolve(SRC, spec.slice(2)) : null;
        const found = base && ['', '.ts', '.tsx', '/index.ts', '/index.tsx'].map(x => base + x).find(p => /\.tsx?$/.test(p) && existsSync(p));
        return found ? [found] : [];
    });
}

function closure(entry: string): Set<string> {
    const seen = new Set<string>();
    const queue = [resolve(SRC, entry)];
    for (let file = queue.pop(); file; file = queue.pop()) {
        if (seen.has(file)) continue;
        seen.add(file);
        queue.push(...staticImports(file));
    }
    return new Set([...seen].map(name));
}

it('手機首屏載入 risk-lease，但不載入 trigger-engine、bracket、store', () => {
    const files = closure('mobile/main.tsx');
    expect(files).toContain('cond/client/risk-lease.ts');
    for (const f of ['lib/trigger-engine.ts', 'lib/bracket.ts', 'lib/conditional/runtime.ts', 'cond/client/exit-digest.ts', 'cond/client/desktop.ts', 'cond/client/store.ts']) {
        expect(files).not.toContain(f);
    }
});

it('exit-guard 與它的相依都不會反過來匯入 trigger-engine', () => {
    expect(closure('cond/client/exit-guard.ts')).not.toContain('lib/trigger-engine.ts');
    expect(closure('cond/client/account-key.ts')).toEqual(new Set(['cond/client/account-key.ts']));
});

it('瀏覽器端只匯入 core/model 與 core/schema，不匯入 server', () => {
    const files = readdirSync(resolve(SRC, 'cond/client')).filter(f => /\.tsx?$/.test(f) && !/\.test\./.test(f));
    for (const f of files) {
        const bad = staticImports(resolve(SRC, 'cond/client', f)).map(name).filter(x => /^cond\/(server|testing|core)\//.test(x) && !/^cond\/core\/(model|schema)\.ts$/.test(x));
        expect([f, bad]).toEqual([f, []]);
    }
});
