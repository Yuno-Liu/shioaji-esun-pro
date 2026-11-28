// 美股行情狀態的判斷（純函式）：四種狀態（不支援、收不到行情、非交易時段、訂閱失敗）與「有快照就不是收不到行情」。
import { describe, expect, it } from 'vitest';
import { usFeedStatusOf, usSessionBadgeOf, type UsFeedInputs } from './use-us-feed-status';

const base: UsFeedInputs = {
    catalog: 'idle', historyAvailable: true, snapStatus: 'empty', hasLive: false, waited: true, streamLive: true, registered: true, owner: true,
};

describe('usFeedStatusOf', () => {
    it('不支援：代碼清單 unsupported、沒有美股歷史（黏著）或快照丟 UsHistoryUnavailable；優先於其他狀態', () => {
        expect(usFeedStatusOf({ ...base, catalog: 'unsupported' })).toBe('unsupported');
        expect(usFeedStatusOf({ ...base, historyAvailable: false, hasLive: true })).toBe('unsupported');
        expect(usFeedStatusOf({ ...base, snapStatus: 'unavailable' })).toBe('unsupported');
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

describe('usSessionBadgeOf（非交易時段）', () => {
    it('資料的 session 優先：即時成交其次快照；一般盤沒有徽章', () => {
        expect(usSessionBadgeOf('AfterHours', 'Regular', 'regular')).toBe('盤後');
        expect(usSessionBadgeOf(undefined, 'PreMarket', 'regular')).toBe('盤前');
        expect(usSessionBadgeOf('Overnight', null, 'post')).toBe('夜盤');
        expect(usSessionBadgeOf('Regular', 'AfterHours', 'post')).toBeNull();
    });

    it('資料沒有 session（Unknown／缺）才看時鐘；週末收盤一律「休市」（資料是週五盤後的舊值）', () => {
        expect(usSessionBadgeOf('Unknown', null, 'pre')).toBe('盤前');
        expect(usSessionBadgeOf(undefined, undefined, 'overnight')).toBe('夜盤');
        expect(usSessionBadgeOf(undefined, undefined, 'regular')).toBeNull();
        expect(usSessionBadgeOf('AfterHours', 'AfterHours', 'closed')).toBe('休市');
    });
});
