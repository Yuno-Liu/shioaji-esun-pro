// 永豐已實現損益的沖銷明細（手機已實現損益卡展開區）：
// - 單位：手機的列來自 fetchProfitLoss（不帶 unit，股票 quantity 是「張」，零股為 0 或小數）；真正的 fetchTwProfitDetail
//   以列的日期重查當天（股票 unit=Share，股數）再以 sameRealizedRow 找回同一列 —— 以手機實際的列（含零股）證明能對到正確的一列。
// - 日期：股票 YYYYMMDD、期貨 YYYY-MM-DD 皆以台北日期 YYYY-MM-DD 帶入重查。
// - 欄位、有值才顯示、遮蔽、模擬環境空資料、不符提示＋重試、暫時性錯誤中性樣式。
// fetchProfitLossDetailOf 以等效實作替身（同 src/lib/tw-account-detail.test.ts 作法：查當天列表 → pick → 以找回的 id 查明細）。
// 測試資料全部合成：帳號、委託書號、金額皆為虛構。
import { createElement } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
    /** 當天 profit_loss 列表（market, day, unit）→ 列 */
    dayList: vi.fn(),
    /** profit_loss_detail（market, detail_id, unit）→ 明細 */
    detail: vi.fn(),
    serverInfo: null as { simulation: boolean } | null,
}));
vi.mock('../../../lib/shioaji', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../../lib/shioaji')>()),
    // 與 lib 相同的兩步：股票以 unit=Share 重查當天、期貨不帶 unit；pick 找回列後以它的 id 查明細
    fetchProfitLossDetailOf: async (market: 'S' | 'F', _account: unknown, day: string, pick: (rows: unknown[]) => { id: number } | undefined) => {
        const row = pick(await m.dayList(market, day, market === 'S' ? 'Share' : undefined));
        return row ? { row, detail: await m.detail(market, row.id, market === 'S' ? 'Share' : 'Common') } : null;
    },
}));
vi.mock('../../../lib/server-info-store', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../../lib/server-info-store')>()),
    useServerInfo: () => m.serverInfo,
}));

import { setPrivacyMoney } from '../../../lib/privacy';
import type { FutureProfitLoss, StockProfitLoss } from '../../../lib/shioaji';
import { TW_PNL_DETAIL_MISMATCH } from '../../../lib/tw-account-detail';
import type { Account } from '../../../lib/types/portfolio';
import { aggregateRealizedPnl, type RealizedPnlRow } from '../../lib/account-pnl';
import { TW_DETAIL_TEXT } from '../tw-detail-status';
import { TwPnlDetail, twProfitRowOf } from './tw-pnl-detail';

const S: Account = { account_type: 'S', broker_id: '9A95', account_id: '0000001', signed: true, person_id: '', username: '' };
const F: Account = { ...S, account_type: 'F', broker_id: 'F002000', account_id: '0000002' };

// fetchProfitLoss 不帶 unit（SDK 預設 Common）時券商回的股票列：quantity 為張；零股（未滿 1 張）為 0
const stockRow = (over: Partial<StockProfitLoss> = {}): StockProfitLoss => ({
    id: 0, code: '2330', quantity: 2, pnl: 20000, date: '20261120', dseq: 'WA001', price: 1010, pr_ratio: 0.01, cond: 'Cash', seqno: 'S0001', ...over,
});
const futRow = (over: Partial<FutureProfitLoss> = {}): FutureProfitLoss => ({
    id: 0, code: 'TXFL6', quantity: 1, pnl: 4000, date: '2026-11-20', direction: 'Buy', entry_price: 23000, cover_price: 23020, fee: 60, tax: 92, ...over,
});

/** 手機實際拿到的列：fetchProfitLoss 的結果經 aggregateRealizedPnl（附 market、accountKey，依 |損益| 排序） */
function mobileRows(market: 'S' | 'F', list: (StockProfitLoss | FutureProfitLoss)[]): RealizedPnlRow[] {
    return aggregateRealizedPnl([{ market, accountKey: `${market === 'S' ? S.broker_id : F.broker_id}:${market === 'S' ? S.account_id : F.account_id}`, list, sum: null, errors: [] }]).rows;
}

const stockClose = (over: Record<string, unknown> = {}) => ({
    date: '20261118', code: '2330', quantity: 1500, dseq: 'X1', fee: 1425, tax: 0, currency: 'TWD', price: 1000, cost: 1501425,
    rep_margintrading_amt: 0, rep_collateral: 0, rep_margin: 0, shortselling_fee: 0, ex_dividend_amt: 0, interest: 0, trade_type: 'Common', cond: 'Cash', ...over,
});
const futClose = (over: Record<string, unknown> = {}) => ({
    date: '20261120', code: 'TXFL6', quantity: 1, dseq: 'Y1', fee: 60.5, tax: 92, currency: 'TWD', direction: 'Buy', entry_date: '20261118',
    entry_quantity: 2, entry_seqno: 'E1', entry_price: 23000, cover_price: 23020, pnl: 4000, ...over,
});

let view: ReactTestRenderer | undefined;
async function render(account: Account, market: 'S' | 'F', row: RealizedPnlRow) {
    await act(async () => { view = create(createElement(TwPnlDetail, { account, market, row })); });
}
const textOf = (node: ReactTestInstance): string => node.children.map(c => (typeof c === 'string' ? c : textOf(c))).join('');
const all = (id: string) => view!.root.findAll(n => n.props['data-testid'] === id && typeof n.type === 'string');
const one = (id: string) => view!.root.find(n => n.props['data-testid'] === id && typeof n.type === 'string');
const closeText = (i: number, id: string) => textOf(all('pnl-tw-close')[i]!.find(n => n.props['data-testid'] === id && typeof n.type === 'string'));
const closeHas = (i: number, id: string) => all('pnl-tw-close')[i]!.findAll(n => n.props['data-testid'] === id && typeof n.type === 'string').length > 0;

beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    m.dayList.mockReset();
    m.detail.mockReset();
    m.serverInfo = { simulation: false };
});
afterEach(async () => {
    await act(async () => view?.unmount());
    view = undefined;
    setPrivacyMoney(false);
    vi.unstubAllGlobals();
});

describe('沖銷明細：手機的列（張）對到 unit=Share 重查的同一列', () => {
    // 同一天、同代碼的三列（含零股）＋別的代碼；Share 重查時 id（sidecar 快取索引）與手機列不同、quantity 為股數
    const commonList = [
        stockRow({ id: 0 }),
        stockRow({ id: 1, quantity: 0, pnl: 300, dseq: 'WA002', seqno: 'S0002', price: 1012 }), // 零股 300 股：張數 0
        stockRow({ id: 2, quantity: 1, pnl: 9000, dseq: 'WA003', seqno: 'S0003', price: 1009 }),
        stockRow({ id: 3, code: '2317', quantity: 1, pnl: 300, dseq: 'WB001', seqno: 'S0009', price: 200 }),
    ];
    const shareList = [
        stockRow({ id: 10, code: '2317', quantity: 1000, pnl: 300, dseq: 'WB001', seqno: 'S0009', price: 200 }),
        stockRow({ id: 11, quantity: 1000, pnl: 9000, dseq: 'WA003', seqno: 'S0003', price: 1009 }),
        stockRow({ id: 12, quantity: 300, pnl: 300, dseq: 'WA002', seqno: 'S0002', price: 1012 }),
        stockRow({ id: 13, quantity: 2000 }),
    ];

    it('整張的列：以台北日期重查當天（unit=Share），以找回列的 id 查明細', async () => {
        const rows = mobileRows('S', commonList);
        const row = rows.find(r => r.code === '2330' && r.pnl === 20000)!;
        expect(row.quantity).toBe(2); // 手機列是張
        m.dayList.mockResolvedValue(shareList);
        m.detail.mockResolvedValue([stockClose()]);
        await render(S, 'S', row);
        expect(m.dayList).toHaveBeenCalledWith('S', '2026-11-20', 'Share');
        expect(m.detail).toHaveBeenCalledWith('S', 13, 'Share');
        expect(all('pnl-tw-close')).toHaveLength(1);
        expect(all('tw-detail-error')).toHaveLength(0);
    });

    it('零股的列（張數 0）也對得上', async () => {
        const row = mobileRows('S', commonList).find(r => (r as StockProfitLoss).dseq === 'WA002')!;
        expect(row.quantity).toBe(0);
        m.dayList.mockResolvedValue(shareList);
        m.detail.mockResolvedValue([stockClose({ quantity: 300, price: 1000, cost: 300020, fee: 20 })]);
        await render(S, 'S', row);
        expect(m.detail).toHaveBeenCalledWith('S', 12, 'Share');
        expect(closeText(0, 'pnl-tw-qty')).toBe('300股');
    });

    it('零股的列（張數為小數）也對得上', async () => {
        const row = mobileRows('S', [stockRow({ id: 1, quantity: 0.3, pnl: 300, dseq: 'WA002', seqno: 'S0002', price: 1012 })])[0]!;
        expect(sameShape(twProfitRowOf(row))).toBe(true);
        m.dayList.mockResolvedValue(shareList);
        m.detail.mockResolvedValue([stockClose({ quantity: 300 })]);
        await render(S, 'S', row);
        expect(m.detail).toHaveBeenCalledWith('S', 12, 'Share');
    });

    it('twProfitRowOf 只去掉手機附加欄位，不改數量與日期', () => {
        const row = mobileRows('S', commonList)[0]!;
        const plain = twProfitRowOf(row);
        expect(plain).not.toHaveProperty('market');
        expect(plain).not.toHaveProperty('accountKey');
        expect(plain).toMatchObject({ code: row.code, quantity: row.quantity, date: '20261120', pnl: row.pnl });
        // 原列不被改動（卡片的退佣估算仍讀張數）
        expect(row.market).toBe('S');
    });

    it('期貨（日期 YYYY-MM-DD、口數不受單位影響）：不帶 unit 重查當天，方向與價格對上', async () => {
        const rows = mobileRows('F', [futRow({ id: 0 }), futRow({ id: 1, direction: 'Sell', pnl: -2000, entry_price: 23100, cover_price: 23120 })]);
        const row = rows.find(r => r.pnl === 4000)!;
        m.dayList.mockResolvedValue([futRow({ id: 7, direction: 'Sell', pnl: -2000, entry_price: 23100, cover_price: 23120 }), futRow({ id: 8, date: '20261120' })]);
        m.detail.mockResolvedValue([futClose(), futClose({ direction: 'Sell', dseq: 'Y2' })]);
        await render(F, 'F', row);
        expect(m.dayList).toHaveBeenCalledWith('F', '2026-11-20', undefined);
        expect(m.detail).toHaveBeenCalledWith('F', 8, 'Common');
        // 同一天的空方平倉不列入這一列
        expect(all('pnl-tw-close')).toHaveLength(1);
    });

    it('當天已找不到同一列（損益或成交價不同）：不符提示＋重試，不查明細', async () => {
        const row = mobileRows('S', commonList).find(r => r.pnl === 20000)!;
        m.dayList.mockResolvedValue([stockRow({ id: 13, quantity: 2000, pnl: 19999 })]);
        await render(S, 'S', row);
        expect(m.detail).not.toHaveBeenCalled();
        expect(one('tw-detail-error').props['data-kind']).toBe('mismatch');
        expect(textOf(one('tw-detail-error'))).toContain(TW_PNL_DETAIL_MISMATCH);
        m.dayList.mockResolvedValue(shareList);
        m.detail.mockResolvedValue([stockClose()]);
        await act(async () => { one('tw-detail-retry').props.onClick(); });
        expect(m.dayList).toHaveBeenCalledTimes(2);
        expect(all('pnl-tw-close')).toHaveLength(1);
    });
});

/** 股票列沒有手機附加欄位、保留比對欄位 */
function sameShape(r: object): boolean {
    return !('market' in r) && !('accountKey' in r) && 'dseq' in r && 'seqno' in r && 'price' in r;
}

describe('沖銷明細的欄位與狀態', () => {
    const sRow = () => mobileRows('S', [stockRow()])[0]!;
    const fRow = () => mobileRows('F', [futRow()])[0]!;
    beforeEach(() => {
        m.dayList.mockImplementation(async (market: string) => (market === 'S' ? [stockRow({ id: 5, quantity: 2000 })] : [futRow({ id: 6 })]));
    });

    it('股票：原成交日、條件、股數、原成交價、成本、手續費、交易稅；利息等只在有值時顯示', async () => {
        m.detail.mockResolvedValue([
            stockClose(),
            stockClose({ date: '2026-11-19', dseq: 'X2', quantity: 500, cond: 'ShortSelling', interest: 7, shortselling_fee: 40, ex_dividend_amt: 0, rep_collateral: 450000, rep_margin: 405000 }),
            stockClose({ dseq: 'X3', cond: 'MarginTrading', rep_margintrading_amt: 600000, ex_dividend_amt: 2500 }),
        ]);
        await render(S, 'S', sRow());
        expect(closeText(0, 'pnl-tw-date')).toBe('原成交日 2026-11-18');
        expect(closeText(0, 'pnl-tw-cond')).toBe('現股');
        expect(closeText(0, 'pnl-tw-qty')).toBe('1張+500股');
        expect(closeText(0, 'pnl-tw-price')).toBe('1,000');
        expect(closeText(0, 'pnl-tw-cost')).toBe('1,501,425');
        expect(closeText(0, 'pnl-tw-fee')).toBe('1,425');
        expect(closeText(0, 'pnl-tw-tax')).toBe('0');
        for (const id of ['pnl-tw-interest', 'pnl-tw-short-fee', 'pnl-tw-dividend', 'pnl-tw-rep-margin-amt', 'pnl-tw-rep-collateral', 'pnl-tw-rep-margin']) {
            expect(closeHas(0, id)).toBe(false);
        }
        expect(closeText(1, 'pnl-tw-cond')).toBe('融券');
        expect(closeText(1, 'pnl-tw-qty')).toBe('500股');
        expect(closeText(1, 'pnl-tw-interest')).toBe('7');
        expect(closeText(1, 'pnl-tw-short-fee')).toBe('40');
        expect(closeText(1, 'pnl-tw-rep-collateral')).toBe('450,000');
        expect(closeText(1, 'pnl-tw-rep-margin')).toBe('405,000');
        expect(closeHas(1, 'pnl-tw-dividend')).toBe(false);
        expect(closeText(2, 'pnl-tw-rep-margin-amt')).toBe('600,000');
        expect(closeText(2, 'pnl-tw-dividend')).toBe('2,500');
        // 只讀：明細區沒有任何按鈕
        expect(one('pnl-tw-detail').findAll(n => n.type === 'button')).toHaveLength(0);
    });

    it('期貨：開倉日、方向、口數、開倉價、平倉價、損益、手續費（小數）、交易稅', async () => {
        m.detail.mockResolvedValue([futClose()]);
        await render(F, 'F', fRow());
        expect(closeText(0, 'pnl-tw-date')).toBe('開倉日 2026-11-18');
        expect(closeText(0, 'pnl-tw-side')).toBe('多');
        expect(closeText(0, 'pnl-tw-qty')).toBe('1 口');
        expect(closeText(0, 'pnl-tw-price')).toBe('23,000');
        expect(closeText(0, 'pnl-tw-cover')).toBe('23,020');
        expect(closeText(0, 'pnl-tw-pnl')).toBe('+4,000');
        expect(closeText(0, 'pnl-tw-fee')).toBe('60.5');
        expect(closeText(0, 'pnl-tw-tax')).toBe('92');
    });

    it('遮蔽金額：股數、原成交價、成本、手續費、交易稅與損益遮蔽；平倉價不遮', async () => {
        setPrivacyMoney(true);
        m.detail.mockResolvedValue([stockClose({ interest: 7 })]);
        await render(S, 'S', sRow());
        for (const id of ['pnl-tw-qty', 'pnl-tw-price', 'pnl-tw-cost', 'pnl-tw-fee', 'pnl-tw-tax', 'pnl-tw-interest']) expect(closeText(0, id)).toBe('•••••');
        await act(async () => view!.unmount());
        m.detail.mockResolvedValue([futClose()]);
        await render(F, 'F', fRow());
        for (const id of ['pnl-tw-qty', 'pnl-tw-price', 'pnl-tw-pnl', 'pnl-tw-fee']) expect(closeText(0, id)).toBe('•••••');
        expect(closeText(0, 'pnl-tw-cover')).toBe('23,020');
    });

    it('空資料：模擬環境說明；正式環境「沒有沖銷明細」', async () => {
        m.serverInfo = { simulation: true };
        m.detail.mockResolvedValue([]);
        await render(S, 'S', sRow());
        expect(textOf(one('tw-detail-empty'))).toBe('模擬環境不提供台股沖銷明細（正式環境由券商帳務提供）');
        await act(async () => view!.unmount());
        m.serverInfo = { simulation: false };
        await render(F, 'F', fRow());
        expect(textOf(one('tw-detail-empty'))).toBe(TW_DETAIL_TEXT.empty('沖銷明細', 'F', false));
    });

    it('暫時性錯誤（6044）：中性樣式＋重試、原始訊息可見；按重試才再查', async () => {
        m.dayList.mockRejectedValueOnce(new Error('500 Internal Server Error'));
        m.detail.mockResolvedValue([stockClose()]);
        await render(S, 'S', sRow());
        const box = one('tw-detail-error');
        expect(box.props['data-kind']).toBe('temporary');
        expect(box.find(n => n.props['data-tone-note'] !== undefined).props['data-tone-note']).toBe('info');
        expect(textOf(one('tw-detail-raw-error'))).toBe('原始訊息：500 Internal Server Error');
        expect(m.dayList).toHaveBeenCalledTimes(1);
        await act(async () => { one('tw-detail-retry').props.onClick(); });
        expect(m.dayList).toHaveBeenCalledTimes(2);
        expect(all('pnl-tw-close')).toHaveLength(1);
    });
});
