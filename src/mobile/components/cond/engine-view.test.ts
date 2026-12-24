// 伺服器狀態的說明、能不能建立、清單分組與文字
import { describe, expect, it } from 'vitest';
import { FIRST_BATCH_FEATURES, REASONS, WARNINGS, type FeedHealth } from '../../../cond/core/model';
import { ACCOUNT, INFO, intent, NOW, plan, REF, rejected, snap, status, unreachable, view } from './cond-test-data';
import { groupPlans, intentText, leafText, reasonText, taipeiDate, taipeiEpoch, whenText } from './cond-text';
import { conflictBrowsers, createProblem, engineHeadline, engineNotes, envLabel, productProblem, SHADOW_TITLE, warningText } from './engine-view';

const keys = (s: Parameters<typeof engineNotes>[0]) => engineNotes(s, NOW).map(n => n.key);

describe('連不到伺服器', () => {
    const down = snap({ connection: 'unreachable', stale: true, failure: unreachable });
    it('狀態與環境都說未知，不用舊資料推論，也不能建立', () => {
        expect(engineHeadline(down)).toEqual({ text: '目前狀態未知', tone: 'danger' });
        expect(envLabel(down)).toBe('環境未知');
        expect(engineNotes(down, NOW)).toEqual([expect.objectContaining({ key: 'unreachable', title: expect.stringContaining('目前狀態未知'), body: expect.stringContaining('不是現在的狀態') })]);
        expect(createProblem(down)).toContain('狀態未知');
    });
    it('讀到內容的時間：今天只寫時間，不是今天（台北）就加上日期', () => {
        expect(engineNotes(down, NOW + 3600_000)[0]!.body).toContain('下面是 10:00 讀到的內容');
        expect(engineNotes(down, NOW + 24 * 3600_000)[0]!.body).toContain('下面是 12/23 10:00 讀到的內容');
    });
    it('舊狀態是全部暫停或測試中時，也不沿用', () => {
        expect(keys({ ...down, status: status({ send: 'off', pausedAll: { on: true, reason: 'userPaused', at: NOW } }) })).toEqual(['unreachable']);
    });
    it('被拒絕讀取、太久沒更新', () => {
        expect(engineNotes(snap({ connection: 'rejected', stale: true, failure: rejected('FORBIDDEN', '沒有權限') }), NOW)[0]!.title).toBe('沒有權限');
        expect(keys(snap({ stale: true }))).toEqual(['stale']);
        expect(engineHeadline(snap({ stale: true })).text).toBe('更新中…');
        expect(createProblem(snap({ stale: true }))).toContain('正在讀取');
    });
});

describe('伺服器回報的狀態', () => {
    it('正常時沒有說明', () => {
        expect(keys(snap())).toEqual([]);
        expect(engineHeadline(snap())).toEqual({ text: '監看中', tone: 'ok' });
        expect(envLabel(snap())).toBe('模擬環境');
        expect(createProblem(snap())).toBeNull();
    });
    it.each([{ ready: false }, { env: null }, { ready: false, pausedAll: { on: true, reason: 'userPaused', at: NOW } }, { ready: false, send: 'off' }] as const)('尚未就緒 %j：不可是綠色', over => {
        const s = snap({ status: status(over as never) });
        expect(engineHeadline(s)).toEqual({ text: '尚未就緒，沒有在監看', tone: 'warn' });
        expect(keys(s)).toContain('notReady');
    });
    it('測試中：明說只記錄、不會送單，仍可建立', () => {
        const s = snap({ status: status({ send: 'off' }) });
        expect(engineNotes(s, NOW)[0]).toMatchObject({ title: SHADOW_TITLE, body: expect.stringContaining('沒有停損保護') });
        expect(engineHeadline(s).text).toContain('不會送單');
        expect(createProblem(s)).toBeNull();
    });
    it('暫停、停止進場、網頁中斷、時鐘、行情中斷', () => {
        const gap: FeedHealth = { contract: REF, channel: 'Tick', subscribed: 'true', lastEventAt: NOW, lastVerifiedAt: NOW, gap: { kind: 'stream', from: NOW - 60_000, to: null } };
        const s = snap({
            status: status({
                pausedAll: { on: true, reason: 'instanceChanged', at: NOW }, entryStopped: { on: true, reason: 'entryStopped' }, webReachable: false, clockSkewMs: -6_000,
                feed: [gap, { ...gap, channel: 'BidAsk' }, { ...gap, contract: { ...REF, code: '2317' }, gap: { kind: 'stream', from: 0, to: 1 } }],
            }),
        });
        expect(keys(s)).toEqual(['web', 'pausedAll', 'entryStopped', 'feed', 'clock']);
        const notes = engineNotes(s, NOW);
        expect(notes[1]!.body).toContain('重新啟動');
        expect(notes[2]!.title).toContain('停損停利仍會送出');
        expect(notes[3]).toMatchObject({ title: '行情中斷，暫停判斷', body: '2330，從 09:59 開始。' });
    });
    it('安全模式、只能查看的網站、正式環境、沒有帳戶、達上限都不能建立並說明', () => {
        const why = (over: Parameters<typeof status>[0]) => createProblem(snap({ status: status(over) }));
        expect(why({ safeMode: true })).toContain('只能查看');
        expect(why({ exposure: { bind: 'network', basicAuth: false, serverNames: false, writable: false } })).toContain('沒有設定密碼');
        expect(why({ env: 'production' })).toContain('正式環境');
        expect(why({ env: null })).toContain('還讀不到');
        expect(why({ accounts: [] })).toContain('永豐模擬');
        expect(why({ accounts: [{ ...ACCOUNT, env: 'production' }, { ...ACCOUNT, account: { ...ACCOUNT.account, broker: 'esun' } }, { ...ACCOUNT, usable: false }] })).toContain('玉山');
        const full = snap({ status: status({ usage: { ...status().usage, activePlans: 30 } }) });
        expect(createProblem(full)).toContain('上限');
        expect(createProblem(full, true)).toBeNull();
        expect(keys(snap({ status: status({ safeMode: true }) }))).toEqual(['safeMode']);
        // 要告訴使用者怎麼恢復，而且不可刪除紀錄
        const body = engineNotes(snap({ status: status({ safeMode: true }) }), NOW)[0]!.body;
        expect(body).toContain('docker compose restart cond-engine');
        expect(body).toContain('不要刪除');
        // 已送出的委託可能還有效：沒先查就手動下單會重複賣出
        expect(body).toContain('手動下單前請先到券商查今天的委託與成交');
        expect(keys(snap({ status: status({ exposure: { bind: 'loopback', basicAuth: false, serverNames: true, writable: true } }) }))).toEqual(['shared']);
    });
});

it('商品範圍：只有上市上櫃股票', () => {
    expect(productProblem(INFO)).toBeNull();
    for (const over of [{ security_type: 'FUT' }, { security_type: 'WRT' }, { exchange: 'OES' }, { region: 'US' }] as const) {
        expect(productProblem({ ...INFO, ...over } as typeof INFO)).toContain('還沒開放');
    }
});

it('衝突的瀏覽器：同一帳戶、商品、方向；代碼為空表示整個帳戶', () => {
    const base = { clientId: 'a', label: '桌面', locked: false, entryBlocked: false, receivedAt: NOW, leaseUntil: NOW };
    const exit = { id: '1', source: 'trigger', env: 'simulation', accountKey: 'key-sim', code: '2330', side: 'Sell', lot: 'Common', cond: 'Cash' } as const;
    const st = status({
        browsers: [
            { ...base, exits: [exit] }, { ...base, clientId: 'b', exits: [{ ...exit, code: null, side: null, cond: null }] },
            { ...base, clientId: 'c', exits: null }, { ...base, clientId: 'd', exits: [{ ...exit, code: '2317' }, { ...exit, accountKey: 'other' }, { ...exit, side: 'Buy' }] },
        ],
    });
    expect(conflictBrowsers(st, plan()).map(b => b.clientId)).toEqual(['a', 'b']);
});

describe('清單分組與文字', () => {
    it('需要你處理、監看中、已結束；草稿不列', () => {
        const g = groupPlans([
            view({ id: 'a' }), view({ id: 'b', status: 'needsConfirm', reason: 'askFirst' }), view({ id: 'c', status: 'done', result: 'filled' }),
            view({ id: 'd', status: 'held', reason: 'browserConflict' }), view({ id: 'e', status: 'firing' }, { intents: [intent({ dispatch: 'unknown' })] }),
            view({ id: 'f', status: 'held', reason: 'feedDown' }), view({ id: 'g', status: 'draft' }), view({ id: 'h', status: 'firing' }, { intents: [intent({ progress: { ...intent().progress, reserved: true } })] }),
        ]);
        expect(g.attention.map(v => v.plan.id).sort()).toEqual(['b', 'd', 'e', 'h']);
        expect(g.watching.map(v => v.plan.id).sort()).toEqual(['a', 'f']);
        expect(g.ended.map(v => v.plan.id)).toEqual(['c']);
    });
    it('原因與提醒都有文字；不認得的代碼照實說明', () => {
        for (const code of Object.keys(REASONS)) expect(reasonText(code as keyof typeof REASONS)).toBeTruthy();
        for (const code of Object.keys(WARNINGS)) expect(warningText(code)).toBe(WARNINGS[code as keyof typeof WARNINGS]);
        expect(warningText('newCode')).toContain('newCode');
        expect(reasonText('newReason' as never)).toContain('newReason');
    });
    it('結果不明的委託不會說成沒送出', () => {
        expect(intentText(intent({ dispatch: 'unknown' }))).toContain('可能已成立');
        expect(intentText(intent({ dispatch: 'shadow' }))).toContain('沒有送單');
    });
    it('時間以台北為準', () => {
        expect(taipeiDate(Date.UTC(2026, 11, 23, 16, 30))).toBe('2026-12-24');
        expect(taipeiEpoch('2026-12-24', '09:00')).toBe(Date.UTC(2026, 11, 24, 1));
        expect(whenText(Date.UTC(2026, 11, 24, 1), NOW)).toBe('12/24 09:00');
        expect(whenText(NOW, NOW)).toBe('10:00');
    });
    it('第一批的條件都有白話描述', () => {
        expect(FIRST_BATCH_FEATURES).toContain('and');
        expect(leafText({ id: 'c', kind: 'bookLevel', contract: REF, params: { book: 'bid', price: 580, cmp: 'lte', volume: 100, holdSec: 3 }, latchSec: 0 })).toBe('580 元的委買剩 100 張以下，持續 3 秒');
        expect(leafText({ id: 'c', kind: 'changePct', contract: REF, params: { cmp: 'lte', pct: -3 }, latchSec: 0 })).toBe('今天跌 3% 以上');
    });
});
