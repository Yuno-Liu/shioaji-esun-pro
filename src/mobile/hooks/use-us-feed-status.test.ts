// 美股行情狀態的判斷（純函式）：四種狀態（不支援、收不到行情、非交易時段、訂閱失敗）與「有快照就不是收不到行情」。
// 時間用 Date.UTC 建立（美東冬令 UTC−5 明確換算），CI（UTC）與本機（台北）結果相同。
import { describe, expect, it } from 'vitest';
import { usMarketPhase } from '../../lib/us/us-session-view';
import { usFeedStatusOf, usSessionBadgeOf, type UsFeedInputs } from './use-us-feed-status';

const base: UsFeedInputs = {
    catalog: 'idle', historyAvailable: true, snapStatus: 'empty', hasLive: false, waited: true, streamLive: true, registered: true, owner: true,
};

describe('usFeedStatusOf', () => {
    it('不支援：沒有美股歷史（黏著）或快照丟 UsHistoryUnavailable；優先於其他狀態', () => {
        expect(usFeedStatusOf({ ...base, historyAvailable: false, hasLive: true })).toBe('unsupported');
        expect(usFeedStatusOf({ ...base, snapStatus: 'unavailable', hasLive: true })).toBe('unsupported');
    });

    it('代碼清單 unsupported（請求失敗一次也會黏著）：沒有反證（快照為空或失敗、沒有即時資料）才算不支援', () => {
        expect(usFeedStatusOf({ ...base, catalog: 'unsupported' })).toBe('unsupported');
        expect(usFeedStatusOf({ ...base, catalog: 'unsupported', snapStatus: 'error', waited: false })).toBe('unsupported');
        // 有快照或即時資料：伺服器有美股行情，照一般判斷
        expect(usFeedStatusOf({ ...base, catalog: 'unsupported', snapStatus: 'ready' })).toBe('snapshot-only');
        expect(usFeedStatusOf({ ...base, catalog: 'unsupported', hasLive: true })).toBe('live');
        expect(usFeedStatusOf({ ...base, catalog: 'unsupported', snapStatus: 'ready', registered: false })).toBe('subscribe-failed');
        // 快照還在載入：先不下判斷
        expect(usFeedStatusOf({ ...base, catalog: 'unsupported', snapStatus: 'loading' })).toBe('connecting');
    });

    it('收不到行情：10 秒後串流 live、訂閱已登記、沒有即時資料、快照為空或失敗', () => {
        expect(usFeedStatusOf(base)).toBe('no-data');
        expect(usFeedStatusOf({ ...base, snapStatus: 'error' })).toBe('no-data');
        // 等待期內、串流未連上、快照還在載入：不下判斷
        expect(usFeedStatusOf({ ...base, waited: false })).toBe('connecting');
        expect(usFeedStatusOf({ ...base, streamLive: false })).toBe('connecting');
        expect(usFeedStatusOf({ ...base, snapStatus: 'loading' })).toBe('connecting');
    });

    it('有快照（例如休市的收盤快照）就不是收不到行情：snapshot-only', () => {
        expect(usFeedStatusOf({ ...base, snapStatus: 'ready' })).toBe('snapshot-only');
        expect(usFeedStatusOf({ ...base, snapStatus: 'ready', waited: false })).toBe('snapshot-only');
    });

    it('訂閱失敗：10 秒後 Tick／BidAsk 都沒有登記、本頁是串流擁有者、串流 live（有沒有快照都算）', () => {
        expect(usFeedStatusOf({ ...base, registered: false })).toBe('subscribe-failed');
        expect(usFeedStatusOf({ ...base, registered: false, snapStatus: 'ready' })).toBe('subscribe-failed');
        // 不是擁有者（彈出視窗等）不判斷訂閱失敗
        expect(usFeedStatusOf({ ...base, registered: false, owner: false, snapStatus: 'ready' })).toBe('snapshot-only');
        expect(usFeedStatusOf({ ...base, registered: false, waited: false })).toBe('connecting');
    });

    it('收到過即時成交或一檔：live（即使快照失敗、訂閱登記不見）', () => {
        expect(usFeedStatusOf({ ...base, hasLive: true, snapStatus: 'error', registered: false })).toBe('live');
    });
});

/** 美東牆鐘（2026 年 11、12 月是冬令 EST＝UTC−5）→ epoch ms */
const et = (month: 11 | 12, day: number, h: number, m = 0) => Date.UTC(2026, month - 1, day, h + 5, m);
// 2026-11-30 週一、12-01 週二
const clockAt = (ms: number) => { const c = usMarketPhase(ms); return { phase: c.phase, date: c.date }; };

describe('usSessionBadgeOf（非交易時段）', () => {
    it('時鐘（測試前提）：美東牆鐘換算的時段與交易日', () => {
        expect(clockAt(et(11, 30, 17))).toEqual({ phase: 'post', date: '2026-11-30' });
        expect(clockAt(et(11, 30, 21))).toEqual({ phase: 'overnight', date: '2026-12-01' });
        expect(clockAt(et(12, 1, 2))).toEqual({ phase: 'overnight', date: '2026-12-01' });
        expect(clockAt(et(12, 1, 8))).toEqual({ phase: 'pre', date: '2026-12-01' });
    });

    it('屬於目前時段的資料：用資料的 session（即時成交與快照取較新的一筆）', () => {
        // 11-27（感恩節隔天）提早收盤：時鐘仍是一般盤，快照已是盤後
        expect(usSessionBadgeOf(null, { session: 'AfterHours', ts: et(11, 27, 14) }, { phase: 'regular', date: '2026-11-27' })).toBe('盤後');
        expect(usSessionBadgeOf({ session: 'AfterHours', ts: et(11, 30, 16, 30) }, { session: 'Regular', ts: et(11, 30, 15, 59) }, clockAt(et(11, 30, 17)))).toBe('盤後');
        expect(usSessionBadgeOf({ session: 'Regular', ts: et(11, 30, 10) }, { session: 'PreMarket', ts: et(11, 30, 9) }, clockAt(et(11, 30, 10)))).toBeNull();
        expect(usSessionBadgeOf({ session: 'Overnight', ts: et(11, 30, 21) }, null, clockAt(et(11, 30, 22)))).toBe('夜盤');
    });

    it('不屬於目前時段的資料不用：盤後結束後的快照、收盤前最後一筆 Regular、前一天盤後的成交', () => {
        // 台灣平日白天（夜盤時段，2026-12-06 前等於收盤）：快照仍是 AfterHours →「休市」，不是「盤後」
        expect(usSessionBadgeOf(undefined, { session: 'AfterHours', ts: et(11, 30, 19, 59) }, clockAt(et(12, 1, 2)))).toBe('休市');
        expect(usSessionBadgeOf(undefined, { session: 'Unknown', ts: et(12, 1, 1) }, clockAt(et(12, 1, 2)))).toBe('休市');
        expect(usSessionBadgeOf(undefined, undefined, clockAt(et(11, 30, 21)))).toBe('休市');
        // 冷門股最後一筆是 15:58 的 Regular：盤後時段仍是「盤後」
        expect(usSessionBadgeOf({ session: 'Regular', ts: et(11, 30, 15, 58) }, null, clockAt(et(11, 30, 17)))).toBe('盤後');
        expect(usSessionBadgeOf({ session: 'Regular', ts: et(11, 30, 15, 58) }, { session: 'Regular', ts: et(11, 30, 15, 58) }, clockAt(et(11, 30, 17)))).toBe('盤後');
        // 前一天盤後的成交：隔天盤前是「盤前」
        expect(usSessionBadgeOf({ session: 'AfterHours', ts: et(11, 30, 19) }, null, clockAt(et(12, 1, 8)))).toBe('盤前');
        // 快照沒有時間：無法對時段，用時鐘
        expect(usSessionBadgeOf(null, { session: 'AfterHours', ts: null }, clockAt(et(12, 1, 10)))).toBeNull();
    });

    it('資料沒有 session（Unknown／缺）看時鐘；週末收盤一律「休市」', () => {
        expect(usSessionBadgeOf({ session: 'Unknown', ts: et(12, 1, 8) }, null, clockAt(et(12, 1, 8)))).toBe('盤前');
        expect(usSessionBadgeOf(undefined, undefined, clockAt(et(12, 1, 10)))).toBeNull();
        expect(usSessionBadgeOf({ session: 'AfterHours', ts: et(11, 27, 19) }, { session: 'AfterHours', ts: et(11, 27, 19) }, { phase: 'closed', date: '2026-11-30' })).toBe('休市');
    });
});
