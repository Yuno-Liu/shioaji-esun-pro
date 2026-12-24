// @vitest-environment node
// 手機頁的內容安全政策（vite.fork.config.ts 的 withMobileCsp）
import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { LOGO_BASE_URL, SHIOAJI_DATA_BASE_URL } from './src/lib/company-data/client';
import { withMobileCsp } from './vite.fork.config';

const sha = (text: string) => `'sha256-${createHash('sha256').update(text, 'utf8').digest('base64')}'`;
const page = (body: string) => `<!doctype html>\n<html>\n<head>\n<meta charset="UTF-8" />\n<link rel="icon" href="/a.svg" />\n${body}\n</head>\n<body></body>\n</html>\n`;

function policy(html: string): Record<string, string[]> {
    const content = /<meta http-equiv="Content-Security-Policy" content="([^"]*)"/.exec(html)![1]!;
    return Object.fromEntries(content.split('; ').map(part => {
        const [name, ...sources] = part.split(' ');
        return [name!, sources];
    }));
}

it('緊接在 charset 之後，其餘內容不變', () => {
    const html = page('<title>t</title>');
    const out = withMobileCsp(html);
    expect(out).toMatch(/<meta charset="UTF-8" \/>\n\s*<meta http-equiv="Content-Security-Policy"/);
    expect(out.replace(/\n\s*<meta http-equiv="Content-Security-Policy"[^>]*>/, '')).toBe(html);
});

it('每段直接寫在頁面裡的 script 都有雜湊，外部檔案與註解裡的不算', () => {
    const first = "\n  var a = '<!-- 不是註解';\n";
    const second = ' b(); ';
    const out = withMobileCsp(page([
        '<!-- 說明：<script> 開機檢查 -->', `<script>${first}</script>`, `<script data-src="x">${second}</script>`,
        '<script type="module" crossorigin src="/mobile-x.js"></script>',
    ].join('\n')));
    expect(policy(out)['script-src']).toEqual(["'self'", sha(first), sha(second)]);
});

it('CRLF 的檔案以 LF 計算雜湊（與瀏覽器解析後的內容相同）', () => {
    const lf = page('<script>\n  a();\n  b();\n</script>');
    const csp = policy(withMobileCsp(lf.replace(/\n/g, '\r\n')));
    expect(csp).toEqual(policy(withMobileCsp(lf)));
    expect(csp['script-src']).toContain(sha('\n  a();\n  b();\n'));
});

it('不放行 inline 與 eval，外部只有公司資料網站', () => {
    const csp = policy(withMobileCsp(page('<script>a()</script>')));
    expect(Object.values(csp).flat()).not.toContain("'unsafe-eval'");
    expect(Object.keys(csp).filter(name => csp[name]!.includes("'unsafe-inline'"))).toEqual(['style-src']);
    const [data, logos] = [SHIOAJI_DATA_BASE_URL, LOGO_BASE_URL].map(url => new URL(url).origin);
    expect(csp['connect-src']).toEqual(["'self'", data]);
    expect(csp['img-src']).toEqual(["'self'", 'data:', logos]);
    expect(csp).toMatchObject({ 'default-src': ["'self'"], 'object-src': ["'none'"], 'base-uri': ["'none'"], 'form-action': ["'self'"] });
});

it('沒有 charset 時建置失敗，不會產出沒有政策的頁面', () => {
    expect(() => withMobileCsp('<html><head></head></html>')).toThrow('charset');
});
