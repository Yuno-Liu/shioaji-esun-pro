// 永豐台股庫存明細（手機持倉展開區）：掛載才查一次、參數；股票與期貨欄位、有值才顯示的欄位；
// 舊 SDK（unit 不是 Share）張數說明；模擬環境空資料說明；不符提示＋重試；暫時性錯誤中性樣式、其他錯誤；遮蔽金額。
// 測試資料全部合成：帳號、委託書號、金額皆為虛構。
import { createElement, StrictMode } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
    fetchTwPositionDetail: vi.fn(),
    serverInfo: null as { simulation: boolean } | null,
}));
vi.mock('../../lib/tw-account-detail', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../lib/tw-account-detail')>()),
    fetchTwPositionDetail: m.fetchTwPositionDetail,
}));
vi.mock('../../lib/server-info-store', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../lib/server-info-store')>()),
    useServerInfo: () => m.serverInfo,
}));

import { setPrivacyMoney } from '../../lib/privacy';
import { TW_POSITION_DETAIL_MISMATCH, type TwFuturePositionDetail, type TwPositionKey, type TwStockPositionDetail } from '../../lib/tw-account-detail';
import type { Account } from '../../lib/types/portfolio';
import { TW_DETAIL_TEXT } from './tw-detail-status';
import { TW_POSITION_DETAIL_TEXT, TwPositionDetail } from './tw-position-detail';

const S: Account = { account_type: 'S', broker_id: '9A95', account_id: '0000001', signed: true, person_id: '', username: '' };
const F: Account = { ...S, account_type: 'F', broker_id: 'F002000' };

const stockLot = (over: Partial<TwStockPositionDetail> = {}): TwStockPositionDetail => ({
    market: 'S', date: '2026-11-03', code: '2330', quantity: 1500, unit: 'Share', price: 1000, last_price: 1100, dseq: 'AA1',
    direction: 'Buy', pnl: 148500, fee: 1425, cond: 'Cash', ex_dividends: 0, interest: 0, margintrading_amt: 0, collateral: 0, ...over,
});
const futLot = (over: Partial<TwFuturePositionDetail> = {}): TwFuturePositionDetail => ({
    market: 'F', date: '2026-11-03', code: 'TXFL6', quantity: 1, entry_quantity: 2, price: 23000, last_price: 22900, dseq: 'BB1',
    direction: 'Sell', pnl: 20000, fee: 60.5, ...over,
});

let view: ReactTestRenderer | undefined;
async function render(account = S, market: 'S' | 'F' = 'S', row: TwPositionKey = { id: 4, code: '2330', direction: 'Buy', cond: 'Cash' }) {
    await act(async () => { view = create(createElement(TwPositionDetail, { account, market, row })); });
}
const textOf = (node: ReactTestInstance): string => node.children.map(c => (typeof c === 'string' ? c : textOf(c))).join('');
const all = (id: string) => view!.root.findAll(n => n.props['data-testid'] === id && typeof n.type === 'string');
const one = (id: string) => view!.root.find(n => n.props['data-testid'] === id && typeof n.type === 'string');
const lotText = (i: number, id: string) => textOf(all('tw-position-lot')[i]!.find(n => n.props['data-testid'] === id && typeof n.type === 'string'));
const lotHas = (i: number, id: string) => all('tw-position-lot')[i]!.findAll(n => n.props['data-testid'] === id && typeof n.type === 'string').length > 0;

beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    m.fetchTwPositionDetail.mockReset();
    m.serverInfo = { simulation: false };
});
afterEach(async () => {
    await act(async () => view?.unmount());
    view = undefined;
    setPrivacyMoney(false);
    vi.unstubAllGlobals();
});

describe('TwPositionDetail', () => {
    it('掛載時查一次，參數為帳戶、市場與持倉列（id、代碼、方向、條件）；查詢中顯示骨架', async () => {
        let resolve!: (v: unknown) => void;
        m.fetchTwPositionDetail.mockReturnValue(new Promise(r => { resolve = r; }));
        await render();
        expect(m.fetchTwPositionDetail).toHaveBeenCalledTimes(1);
        expect(m.fetchTwPositionDetail).toHaveBeenCalledWith(S, 'S', { id: 4, code: '2330', direction: 'Buy', cond: 'Cash' });
        expect(all('tw-detail-loading')).toHaveLength(1);
        await act(async () => { resolve([stockLot()]); });
        expect(all('tw-detail-loading')).toHaveLength(0);
        expect(all('tw-position-lot')).toHaveLength(1);
        // 重繪不重查
        await act(async () => { view!.update(createElement(TwPositionDetail, { account: S, market: 'S', row: { id: 4, code: '2330', direction: 'Buy', cond: 'Cash' } })); });
        expect(m.fetchTwPositionDetail).toHaveBeenCalledTimes(1);
    });

    it('StrictMode（開發模式重跑 effect）也只查一次', async () => {
        m.fetchTwPositionDetail.mockResolvedValue([stockLot()]);
        await act(async () => {
            view = create(createElement(StrictMode, null, createElement(TwPositionDetail, { account: S, market: 'S', row: { id: 4, code: '2330', direction: 'Buy', cond: 'Cash' } })));
        });
        expect(m.fetchTwPositionDetail).toHaveBeenCalledTimes(1);
        expect(all('tw-position-lot')).toHaveLength(1);
    });

    it('股票欄位：成交日、條件、股數（張＋股）、成交價、現價、損益、手續費；融資等只在有值時顯示', async () => {
        m.fetchTwPositionDetail.mockResolvedValue([
            stockLot(),
            stockLot({ date: '2026-11-04', dseq: 'AA2', quantity: 500, cond: 'MarginTrading', pnl: -2000, margintrading_amt: 300000, collateral: 0, interest: 12, ex_dividends: 0 }),
            stockLot({ date: '2026-11-05', dseq: 'AA3', quantity: 2000, collateral: 800000, ex_dividends: 3500 }),
        ]);
        await render();
        expect(textOf(one('tw-position-detail'))).toContain('券商庫存明細（3 筆）');
        expect(lotText(0, 'tw-lot-date')).toBe('2026-11-03');
        expect(lotText(0, 'tw-lot-cond')).toBe('現股');
        expect(lotText(0, 'tw-lot-qty')).toBe('1張+500股');
        expect(lotText(0, 'tw-lot-price')).toBe('1,000');
        expect(lotText(0, 'tw-lot-last')).toBe('1,100');
        expect(lotText(0, 'tw-lot-pnl')).toBe('+148,500');
        expect(lotText(0, 'tw-lot-fee')).toBe('1,425');
        for (const id of ['tw-lot-margin', 'tw-lot-collateral', 'tw-lot-interest', 'tw-lot-dividend']) expect(lotHas(0, id)).toBe(false);
        // 零股與融資
        expect(lotText(1, 'tw-lot-qty')).toBe('500股');
        expect(lotText(1, 'tw-lot-cond')).toBe('融資');
        expect(lotText(1, 'tw-lot-pnl')).toBe('-2,000');
        expect(lotText(1, 'tw-lot-margin')).toBe('300,000');
        expect(lotText(1, 'tw-lot-interest')).toBe('12');
        expect(lotHas(1, 'tw-lot-collateral')).toBe(false);
        expect(lotText(2, 'tw-lot-qty')).toBe('2張');
        expect(lotText(2, 'tw-lot-collateral')).toBe('800,000');
        expect(lotText(2, 'tw-lot-dividend')).toBe('3,500');
        expect(all('tw-lot-unit-note')).toHaveLength(0);
        // 只讀：明細區沒有任何按鈕（無下單／平倉入口）
        expect(one('tw-position-detail').findAll(n => n.type === 'button')).toHaveLength(0);
    });

    it('sidecar 不支援 unit=Share（列的 unit 為 Common）：顯示張數，零股為「未滿 1 張」，並附說明', async () => {
        m.fetchTwPositionDetail.mockResolvedValue([stockLot({ unit: 'Common', quantity: 3 }), stockLot({ unit: 'Common', quantity: 0, dseq: 'AA2' })]);
        await render();
        expect(lotText(0, 'tw-lot-qty')).toBe('3 張');
        expect(lotText(1, 'tw-lot-qty')).toBe('未滿 1 張');
        expect(textOf(one('tw-lot-unit-note'))).toBe(TW_POSITION_DETAIL_TEXT.commonUnitNote);
    });

    it('期貨欄位：成交日、方向、口數（原始）、成交價、現價、損益、手續費（小數）', async () => {
        m.fetchTwPositionDetail.mockResolvedValue([futLot()]);
        await render(F, 'F', { id: 0, code: 'TXFL6', direction: 'Sell', cond: undefined });
        expect(m.fetchTwPositionDetail).toHaveBeenCalledWith(F, 'F', { id: 0, code: 'TXFL6', direction: 'Sell', cond: undefined });
        expect(lotText(0, 'tw-lot-date')).toBe('2026-11-03');
        expect(lotText(0, 'tw-lot-side')).toBe('空');
        expect(lotText(0, 'tw-lot-qty')).toBe('1（2）口');
        expect(lotText(0, 'tw-lot-price')).toBe('23,000');
        expect(lotText(0, 'tw-lot-last')).toBe('22,900');
        expect(lotText(0, 'tw-lot-pnl')).toBe('+20,000');
        expect(lotText(0, 'tw-lot-fee')).toBe('60.5');
    });

    it('遮蔽金額：數量、成交價、損益、手續費與融資金額遮蔽，現價不遮', async () => {
        setPrivacyMoney(true);
        m.fetchTwPositionDetail.mockResolvedValue([stockLot({ margintrading_amt: 300000 })]);
        await render();
        for (const id of ['tw-lot-qty', 'tw-lot-price', 'tw-lot-pnl', 'tw-lot-fee', 'tw-lot-margin']) expect(lotText(0, id)).toBe('•••••');
        expect(lotText(0, 'tw-lot-last')).toBe('1,100');
    });

    it('空資料：模擬環境說明正式環境才有；正式環境「沒有庫存明細」', async () => {
        m.serverInfo = { simulation: true };
        m.fetchTwPositionDetail.mockResolvedValue([]);
        await render();
        expect(textOf(one('tw-detail-empty'))).toBe('模擬環境不提供台股庫存明細（正式環境由券商帳務提供）');
        await act(async () => view!.unmount());
        m.serverInfo = { simulation: true };
        await render(F, 'F', { id: 1, code: 'TXFL6', direction: 'Buy', cond: undefined });
        expect(textOf(one('tw-detail-empty'))).toBe('模擬環境不提供期貨／選擇權庫存明細（正式環境由券商帳務提供）');
        await act(async () => view!.unmount());
        m.serverInfo = { simulation: false };
        await render();
        expect(textOf(one('tw-detail-empty'))).toBe(TW_DETAIL_TEXT.empty('庫存明細', 'S', false));
        expect(textOf(one('tw-detail-empty'))).toBe('沒有庫存明細');
    });

    it('明細與列不符：一般提示＋重試；按重試才再查', async () => {
        m.fetchTwPositionDetail.mockRejectedValueOnce(new Error(TW_POSITION_DETAIL_MISMATCH)).mockResolvedValueOnce([stockLot()]);
        await render();
        const box = one('tw-detail-error');
        expect(box.props['data-kind']).toBe('mismatch');
        expect(textOf(box)).toContain(TW_POSITION_DETAIL_MISMATCH);
        expect(box.find(n => n.props['data-tone-note'] !== undefined).props['data-tone-note']).toBe('info');
        expect(m.fetchTwPositionDetail).toHaveBeenCalledTimes(1);
        await act(async () => { one('tw-detail-retry').props.onClick(); });
        expect(m.fetchTwPositionDetail).toHaveBeenCalledTimes(2);
        expect(all('tw-detail-error')).toHaveLength(0);
        expect(all('tw-position-lot')).toHaveLength(1);
    });

    it('暫時性錯誤（503）：中性樣式＋重試，原始訊息可見；其他錯誤為錯誤樣式；模擬環境不分類', async () => {
        m.fetchTwPositionDetail.mockRejectedValue(new Error('503 Service Unavailable'));
        await render();
        let box = one('tw-detail-error');
        expect(box.props['data-kind']).toBe('temporary');
        expect(box.find(n => n.props['data-tone-note'] !== undefined).props['data-tone-note']).toBe('info');
        expect(box.find(n => n.props.role !== undefined).props.role).toBe('status');
        expect(textOf(box)).toContain(TW_DETAIL_TEXT.temporary);
        expect(textOf(one('tw-detail-raw-error'))).toBe('原始訊息：503 Service Unavailable');
        expect(all('tw-detail-retry')).toHaveLength(1);
        await act(async () => view!.unmount());

        m.fetchTwPositionDetail.mockRejectedValue(new Error('detail_id 不存在'));
        await render();
        box = one('tw-detail-error');
        expect(box.props['data-kind']).toBe('error');
        expect(box.find(n => n.props['data-tone-note'] !== undefined).props['data-tone-note']).toBe('danger');
        expect(textOf(box)).toContain('庫存明細查詢失敗');
        expect(textOf(one('tw-detail-raw-error'))).toBe('原始訊息：detail_id 不存在');
        await act(async () => view!.unmount());

        m.serverInfo = { simulation: true };
        m.fetchTwPositionDetail.mockRejectedValue(new Error('503 Service Unavailable'));
        await render();
        expect(one('tw-detail-error').props['data-kind']).toBe('error');
    });
});
