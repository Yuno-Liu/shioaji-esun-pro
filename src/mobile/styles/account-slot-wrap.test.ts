// 帳號列：360 寬＋最大字級時，標籤、帳號、環境標示放不下就整項換行，帳號不省略（node 環境沒有版面，只做靜態檢查）
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const source = readFileSync(new URL('./account.css.ts', import.meta.url), 'utf8');
const block = (name: string) => new RegExp(`export const ${name} = style\\(\\{[\\s\\S]*?\\n\\}\\);`).exec(source)![0];

it('帳號列可換行，帳號不裁切、不省略', () => {
    expect(block('slot')).toMatch(/flexWrap: 'wrap'/);
    const value = block('slotValue');
    expect(value).not.toMatch(/nowrap|ellipsis|overflow: 'hidden'/);
    expect(value).toMatch(/overflowWrap: 'anywhere'/);
});

it('就地說明（面板內也用）：沒有空格的長檔名會換行', () => {
    const note = readFileSync(new URL('../ui/inline-note.css.ts', import.meta.url), 'utf8');
    expect(/export const content = style\(\{[\s\S]*?\n\}\);/.exec(note.replace(/\r/g, ''))![0]).toMatch(/overflowWrap: 'anywhere'/);
});
