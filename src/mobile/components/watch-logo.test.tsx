// 自選列公司標誌：先顯示第一個字，圖載入後才蓋上；失敗退回字；外部圖片不帶來源網址；只有可見的股票列才讀索引
import { createElement } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const env = vi.hoisted(() => ({ width: 390, fontScale: 1 }));
vi.mock('../motion/haptics', () => ({ haptic: vi.fn(() => false) }));
vi.mock('../hooks/use-media-query', () => ({ useMediaQuery: (q: string) => env.width <= Number(/max-width: (\d+)px/.exec(q)?.[1] ?? 0) }));
vi.mock('../../lib/theme-store', async original => ({ ...(await original<object>()), useThemeSettings: () => ({ mode: 'dark', convention: 'tw', fontScale: env.fontScale }) }));

import { setSymbolLogosSourceForTest } from '../../lib/symbol-logos';
import * as styles from '../styles/watchlist.css';
import { QuoteRow, useLogoColumn, type LogoContract, type QuoteRowProps } from './quote-row';

const TW = 'a'.repeat(64);
const US = 'b'.repeat(64);
const getDataset = vi.fn(async (kind: string) => ({
    data: kind === 'tw/logos' ? [{ code: '2330', png: TW }, { code: 'T', png: TW }] : [{ code: 'AAPL', png: US }, { code: 'T', png: US }],
    meta: { sha256: kind, stale: false },
}));

let view: ReactTestRenderer | undefined;
const stock = (code: string, name: string, over: Partial<LogoContract> = {}): LogoContract => ({ code, name, security_type: 'STK', ...over });
const props = (logo: LogoContract | undefined, over: Partial<QuoteRowProps> = {}): QuoteRowProps => ({
    testPrefix: 'watch', code: logo?.code ?? '2330', name: logo?.name ?? '', tag: '市', tradable: true, index: 0,
    tracker: { supported: false, observe: () => () => undefined, disconnect: () => undefined },
    metric: 'pct', spark: false, sparkContract: null, punished: false, onOpen: vi.fn(), logo, ...over,
});
async function render(...rows: QuoteRowProps[]) {
    await act(async () => { view = create(createElement('ul', null, rows.map((p, i) => createElement(QuoteRow, { key: i, ...p })))); });
    for (let i = 0; i < 5; i++) await act(async () => { await vi.dynamicImportSettled(); });
}
const all = (id: string) => view!.root.findAll(n => n.props['data-testid'] === id && typeof n.type === 'string');
const charOf = (n: ReactTestInstance) => n.children.filter(c => typeof c === 'string').join('');

beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    getDataset.mockClear();
    setSymbolLogosSourceForTest({ getDataset } as never);
});
afterEach(async () => {
    await act(async () => view?.unmount());
    view = undefined;
    setSymbolLogosSourceForTest(null);
    vi.unstubAllGlobals();
});

it('台股與美股同代碼各取各的標誌；第一個字：台股名稱、美股代碼；圖有固定尺寸、延遲載入、不帶來源網址', async () => {
    await render(props(stock('T', '測試')), props(stock('T', '美國電話', { region: 'US' })));
    expect(all('watch-logo').map(charOf)).toEqual(['測', 'T']);
    const imgs = all('watch-logo-image');
    expect(imgs.map(i => (i.props.src as string).slice(-68))).toEqual([`${TW}.png`, `${US}.png`]);
    for (const i of imgs) {
        expect(i.props).toMatchObject({ width: 28, height: 28, loading: 'lazy', decoding: 'async', referrerPolicy: 'no-referrer', alt: '' });
        expect(i.props['data-ready']).toBeUndefined();
    }
    await act(async () => { imgs[0]!.props.onLoad(); });
    expect(all('watch-logo-image').map(i => i.props['data-ready'])).toEqual([true, undefined]);
    // 純裝飾：不進無障礙名稱
    expect(all('watch-logo').every(n => n.props['aria-hidden'] === 'true')).toBe(true);
});

it('圖載入失敗、沒有標誌：只剩第一個字，外框與列版面不變', async () => {
    await render(props(stock('2330', '台積電')), props(stock('0050', '元大台灣50')));
    expect(all('watch-logo-image')).toHaveLength(1);
    await act(async () => { all('watch-logo-image')[0]!.props.onError(); });
    expect(all('watch-logo-image')).toHaveLength(0);
    expect(all('watch-logo').map(charOf)).toEqual(['台', '元']);
    expect(all('watch-logo').every(n => n.props.className === styles.logo)).toBe(true);
});

it('指數與期權：各讀自己的索引，指數不和同代碼的股票混用', async () => {
    getDataset.mockImplementation(async (kind: string) => ({
        data: kind === 'indexes/logos' ? [{ region: 'TW', exchange: 'TSE', code: '001', png: TW }] : kind === 'derivatives/logos' ? [{ root: 'TXF', kind: 'futures', png: US }] : [],
        meta: { sha256: kind, stale: false },
    }) as never);
    await render(
        props(stock('001', '加權指數', { security_type: 'IND', exchange: 'TSE' })),
        props(stock('TXFR1', '臺股期貨近月', { security_type: 'FUT', exchange: 'TAIFEX' })),
    );
    expect(getDataset.mock.calls.map(c => c[0]).sort()).toEqual(['derivatives/logos', 'indexes/logos']);
    expect(all('watch-logo-image').map(i => String(i.props.src).includes(TW) ? 'TW' : 'US')).toEqual(['TW', 'US']);
});

it('不可見的列、權證與沒給 logo 時不讀索引', async () => {
    await render(
        props(stock('2330', '台積電'), { index: 999 }),
        props(stock('030001', '權證', { security_type: 'WRT' })),
        props(undefined),
    );
    expect(getDataset).not.toHaveBeenCalled();
    expect(all('watch-logo').map(charOf)).toEqual(['台', '權']);
    const buttons = all('watch-row-button');
    expect(buttons[0]!.props.className).toContain(styles.rowHasLogo);
    expect(buttons[2]!.props.className).not.toContain(styles.rowHasLogo);
});

it('索引讀不到：不顯示錯誤，仍是第一個字', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    getDataset.mockRejectedValueOnce(new Error('offline'));
    await render(props(stock('2330', '台積電')));
    expect(all('watch-logo-image')).toHaveLength(0);
    expect(charOf(all('watch-logo')[0]!)).toBe('台');
    vi.useRealTimers();
});

it.each([
    [390, 1, 'standard', true], [360, 1, 'standard', true], [360, 1.3, 'standard', false], [390, 1.3, 'compact', true],
    [390, 1, 'large', true], [360, 1, 'large', false], [430, 1.15, 'large', false], [500, 1.3, 'large', true],
] as const)('寬 %i、字級 %f、%s：放得下標誌＝%s（放不下就不掛載、不請求）', async (width, fontScale, density, fits) => {
    Object.assign(env, { width, fontScale });
    let got: boolean | undefined;
    const Probe = () => { got = useLogoColumn(density); return null; };
    await act(async () => { view = create(createElement(Probe)); });
    Object.assign(env, { width: 390, fontScale: 1 });
    expect(got).toBe(fits);
});
