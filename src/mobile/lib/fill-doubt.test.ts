// 可能漏掉成交的判斷：只排除確定屬於別的帳戶的原因，分不出時不下結論，一定寫明要按哪裡
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/shioaji', () => ({ fetchTrades: vi.fn() }));
vi.mock('../../lib/stream', () => ({ streamConnectionEpoch: () => 1 }));
vi.mock('../../lib/trading-state', () => ({ getTradingState: () => ({}) }));
vi.mock('../../lib/esun', () => ({ isEsunAccount: (a?: { broker_id: string } | null) => a?.broker_id === '884A' }));
vi.mock('../../lib/flash-account', () => ({
    accountMatches: (a?: { account_type: string; account_id: string }, b?: { account_type: string; account_id: string }) => !!a && !!b && a.account_type === b.account_type && a.account_id === b.account_id,
}));

import { fillDoubt } from './fill-doubt';

const STOCK = { account_type: 'S', broker_id: '9A95', account_id: '1234567' } as never;
const ESUN = { account_type: 'S', broker_id: '884A', account_id: '7654321' } as never;
const FUT = { account_type: 'F', broker_id: 'F002000', account_id: '1234567' } as never;
const ok = { updatedAt: 1, needsReconcile: false, reasons: [] as string[], error: null as string | null };
const q = (error: string, reason = 'snapshot-boundary') => ({ ...ok, needsReconcile: true, reasons: [reason], error });
const doubt = (state: Record<string, unknown>, account = STOCK, live = true) =>
    fillDoubt({ positionIssues: [], ...state, queries: { orders: ok, positions: ok, ...(state.queries as object) } } as never, account, null, live);
const issue = (account: unknown, reason = 'snapshot-boundary') => ({ account, code: '2330', reason, message: '持倉查詢期間收到成交，快照已採用；等待一次對帳', reportKey: 'k', cause: 'c' });
const ISSUE_TEXT = '2330：持倉查詢期間收到成交，快照已採用；等待一次對帳';

describe('fillDoubt', () => {
    // src/lib/esun/dispatch.ts 與 stream.ts 的實際訊息
    it.each([
        '玉山回報串流中斷，期間可能漏收委託／成交回報；重新連線後請確認',
        '玉山 bridge 重新連線後未能重讀委託，快取可能缺少斷線期間的成交／取消；請按更新確認',
        '玉山 bridge 已重新連上券商並重讀委託；持倉稍後自動重新查詢，未解除時請按更新',
        '玉山 bridge 與券商的回報連線中斷，暫以查詢更新委託；持倉可能不完整，請按更新確認',
        'bridge 已依失敗回報重讀委託，快取同步中',
        '玉山興櫃委託 A1 的回報缺少股數欄位、單位未知，已略過；請按更新確認委託',
        '玉山委託 A1 收到失敗回報（88），券商最近一次委託查詢沒有列出這筆，仍無法判定被拒的操作；請稍後按更新確認',
        '玉山委託 A1 的成交回報晚於委託快照，持倉的即時估算可能不準；請按更新確認持倉',
        '玉山回報無法解析（欄位不足或環境未知），已略過；請手動對帳',
        '玉山回報漏收超過 bridge 補送範圍；以 bridge 委託快取重建中，必要時請手動對帳',
    ])('只有玉山的原因：不影響永豐帳戶，玉山帳戶照樣有疑慮（%s）', message => {
        for (const scope of ['orders', 'positions']) {
            expect(doubt({ queries: { [scope]: q(message) } }).text).toBeNull();
            expect(doubt({ queries: { [scope]: q(message) } }, ESUN).text).toContain('按「更新交割款」');
        }
    });

    it.each([
        '玉山回報串流中斷，期間可能漏收委託／成交回報；重新連線後請確認；串流曾中斷；重新連線後請手動對帳',
        '回報識別格式不支援，無法偵測漏收；請手動對帳；玉山委託 A1 收到失敗回報，已保留本地資料；請按更新確認',
        '玉山回報串流中斷，期間可能漏收委託／成交回報；沒看過的說明',
        '伺服器委託快取偵測到回報跳號；請手動對帳',
        'S 委託查詢失敗，保留上次資料',
        '',
    ])('混著分不出帳戶的原因：維持無法判斷（%s）', message => {
        expect(doubt({ queries: { orders: q(message) } })).toMatchObject({ text: expect.stringContaining('按「更新交割款」'), reread: true });
    });

    it('期貨帳戶讀取失敗和股票交割無關', () => {
        expect(doubt({ queries: { orders: q('F 委託查詢失敗，保留上次資料', 'query-failed') } }).text).toBeNull();
        expect(doubt({ queries: { orders: q('F 委託查詢失敗，保留上次資料；S 委託查詢失敗，保留上次資料', 'query-failed') } }).text).not.toBeNull();
    });

    it('持倉讀取失敗：這個帳戶已讀到才排除', () => {
        const queries = { positions: q('S 持倉查詢失敗，保留上次資料', 'query-failed') };
        expect(doubt({ queries, positionStatusByAccount: { 'S:9A95:1234567': 'ready', 'S:884A:7654321': 'error' } }).text).toBeNull();
        for (const status of ['error', 'loading', undefined]) expect(doubt({ queries, positionStatusByAccount: { 'S:9A95:1234567': status } }).text).not.toBeNull();
        // 委託讀取失敗不能用持倉的結果推論
        expect(doubt({ queries: { orders: q('S 委託查詢失敗，保留上次資料', 'query-failed') }, positionStatusByAccount: { 'S:9A95:1234567': 'ready' } }).text).not.toBeNull();
    });

    it('有寫帳戶的持倉原因只算到那個帳戶；不知道帳戶的算到每一個', () => {
        const at = (account: unknown) => doubt({ queries: { positions: q(ISSUE_TEXT) }, positionIssues: [issue(account)] }).text;
        expect(at(ESUN)).toBeNull();
        expect(at(FUT)).toBeNull();
        expect(at(STOCK)).not.toBeNull();
        expect(at(undefined)).not.toBeNull();
    });

    it('自己的成本估算和漏掉成交無關，但不能蓋掉同時存在的其他原因', () => {
        const positions = (error: string) => ({ ...q(error), reasons: ['cost-estimate', 'disconnect'] });
        const positionIssues = [issue(STOCK, 'cost-estimate')];
        expect(doubt({ queries: { positions: positions(`${ISSUE_TEXT}；玉山回報串流中斷，期間可能漏收委託／成交回報；重新連線後請確認`) }, positionIssues }).text).toBeNull();
        expect(doubt({ queries: { positions: positions(`${ISSUE_TEXT}；串流曾中斷；重新連線後請手動對帳`) }, positionIssues }).text).not.toBeNull();
    });

    it('重讀委託也解決不了的：寫明真正要按的鍵，不要求重讀', () => {
        expect(doubt({ queries: { orders: { ...ok, updatedAt: null } } })).toEqual({ text: '委託還沒讀到，請到委託頁按「更新」', reread: false, since: null });
        expect(doubt({ queries: { orders: q('委託回報訂閱失敗；請使用更新圖示重試', 'not-subscribed') } })).toMatchObject({ text: expect.stringContaining('請到委託頁按「更新」'), reread: false });
        // 委託頁更新成功後只剩持倉有這個原因：同一個鍵解不掉，要改走「更新交割款」；讀到後疑慮解除
        const left = { queries: { positions: q('委託回報訂閱失敗；請使用更新圖示重試', 'not-subscribed') } };
        expect(doubt(left)).toMatchObject({ text: expect.stringContaining('請按「更新交割款」'), reread: true });
        const trading = { positionIssues: [], queries: { orders: ok, ...left.queries } };
        const read = { key: 'S:9A95:1234567', at: 5, epoch: 1, orders: trading.queries.orders, positions: trading.queries.positions, state: 'ok' as const };
        expect(fillDoubt(trading as never, STOCK, read, true)).toEqual({ text: null, reread: false, since: 5 });
        // 訂閱失敗的是永豐；玉山有自己的回報串流，重讀自己的委託就能解除
        expect(doubt({ queries: { orders: { ...q('委託回報訂閱失敗；請使用更新圖示重試', 'not-subscribed'), updatedAt: null } } }, ESUN).reread).toBe(true);
        expect(doubt({ queries: { orders: q('玉山回報串流中斷，期間可能漏收委託／成交回報；重新連線後請確認', 'disconnect') } }, ESUN, false)).toMatchObject({ text: expect.stringContaining('按「重新檢查玉山」'), reread: false });
    });
});
