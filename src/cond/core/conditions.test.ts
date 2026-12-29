import { describe, expect, it } from 'vitest';
import { core } from './index';
import type { Leaf } from './model';
import { at, DAY, leaf, NEXT_DAY, prepares, World } from './test-kit';

/** 目前這個條件的判斷值 */
const val = (w: World, id: string) => core.leaves(w.state, id, w.now)[0]!;
const fired = (w: World, id: string) => w.effects.some(e => e.type === 'prepare' && e.planId === id);
const watch = (l: Leaf | Leaf[], start = at('10:00')): [World, string] => {
    const w = new World(start);
    return [w, w.arm(Array.isArray(l) ? l : [l])];
};
const five = (vol: number, first = 100): [number, number][] => [0, 1, 2, 3, 4].map(i => [first - i * 0.5, vol]);
const asks: [number, number][] = [0, 1, 2, 3, 4].map(i => [100.5 + i * 0.5, 50]);

describe('到價、突破、跌破', () => {
    it('到價只看目前在哪一側', () => {
        const [w, id] = watch(leaf('price', { mode: 'touchLte', price: 95 }));
        expect(val(w, id).value).toBe('unknown');
        w.trade(96);
        expect(val(w, id)).toMatchObject({ value: 'false', observed: 96 });
        expect(prepares(w.trade(95))).toEqual([id]);
    });

    it('設定時已在停損價之下，下一筆成交就觸發', () => {
        const [w, id] = watch(leaf('price', { mode: 'touchLte', price: 95 }));
        expect(prepares(w.trade(90))).toEqual([id]);
    });

    it('跌破要先看過另一側', () => {
        const [w, id] = watch(leaf('price', { mode: 'crossDown', price: 95 }));
        expect(prepares(w.trade(94))).toEqual([]);
        expect(val(w, id)).toMatchObject({ value: 'unknown', reason: 'waitOtherSide' });
        w.trade(95.5);
        expect(val(w, id).value).toBe('false');
        expect(prepares(w.trade(95))).toEqual([id]);
    });

    it('突破與跌破對稱', () => {
        const [w, id] = watch(leaf('price', { mode: 'crossUp', price: 105 }));
        expect(prepares(w.trade(106))).toEqual([]);
        w.trade(104);
        expect(prepares(w.trade(105))).toEqual([id]);
    });

    it('試撮不觸發，也不算看過另一側', () => {
        const [w, id] = watch(leaf('price', { mode: 'crossDown', price: 95 }));
        w.trade(100, { simulated: true });
        expect(val(w, id)).toMatchObject({ value: 'unknown', reason: 'trialMatch' });
        expect(prepares(w.trade(94))).toEqual([]);
        const [w2] = watch(leaf('price', { mode: 'touchLte', price: 95 }));
        expect(prepares(w2.trade(90, { simulated: true }))).toEqual([]);
        expect(prepares(w2.trade(0))).toEqual([]);
        expect(prepares(w2.trade(95))).toHaveLength(1);
    });

    it('較舊的成交、其他日期、盤前與盤後的成交不採用', () => {
        const [w] = watch(leaf('price', { mode: 'touchLte', price: 95 }));
        w.trade(100);
        expect(prepares(w.trade(90, { at: w.now - 1000 }))).toEqual([]);
        expect(prepares(w.trade(90, { at: at('10:00', '2026-12-22') }))).toEqual([]);
        const [w2] = watch(leaf('price', { mode: 'touchLte', price: 95 }), at('08:50'));
        expect(prepares(w2.trade(90))).toEqual([]);
    });

    it('超過 15 秒沒有行情也沒有核對，就是不知道', () => {
        const [w, id] = watch(leaf('price', { mode: 'touchLte', price: 95 }));
        w.trade(100);
        w.now += 16_000;
        expect(val(w, id)).toMatchObject({ value: 'unknown', reason: 'feedDown' });
        w.verified();
        expect(val(w, id).value).toBe('false');
    });

    it('五檔：只核對到訂閱存在不夠，快照的最佳買賣也要一致', () => {
        const [w, id] = watch(leaf('bookLevel', { book: 'bid', price: 99, cmp: 'lte', volume: 10, holdSec: 0 }));
        w.book([[100, 1], [99, 30]], [[101, 5]]);
        w.now += 16_000;
        w.verified();
        expect(val(w, id)).toMatchObject({ value: 'unknown', reason: 'feedDown' });
        w.verified(false, true);
        expect(val(w, id).value).toBe('false');
    });
});

describe('漲跌幅', () => {
    it('以當天參考價計算；沒有參考價是不知道', () => {
        const [w, id] = watch(leaf('changePct', { cmp: 'lte', pct: -5 }));
        w.trade(95.5);
        expect(val(w, id)).toMatchObject({ value: 'false' });
        w.sendSession({ reference: null });
        w.trade(90);
        expect(val(w, id)).toMatchObject({ value: 'unknown', reason: 'noReference' });
        expect(prepares(w.sendSession({ reference: 100 }))).toEqual([id]);
    });

    it('剛好等於門檻時成立（浮點誤差不影響）', () => {
        const [w, id] = watch(leaf('changePct', { cmp: 'gte', pct: 7 }));
        expect(prepares(w.trade(107))).toEqual([id]);
    });
});

describe('當日總量', () => {
    it('達到才成立，試撮的總量不算', () => {
        const [w, id] = watch(leaf('dayVolume', { volume: 2000 }));
        w.trade(100, { total: 1999 });
        expect(val(w, id)).toMatchObject({ value: 'false', observed: 1999 });
        expect(prepares(w.trade(100, { total: 9999, simulated: true }))).toEqual([]);
        expect(prepares(w.trade(100, { total: 2000 }))).toEqual([id]);
    });
});

describe('創今日新高／新低', () => {
    it('第一筆只建立基準；之後要成交在新高才成立', () => {
        const [w, id] = watch(leaf('dayExtreme', { extreme: 'high' }));
        w.trade(103, { high: 103 });
        expect(val(w, id).value).toBe('false');
        expect(prepares(w.trade(103, { high: 103 }))).toEqual([]);
        // 高點在漏掉的成交裡出現，現價不在高點
        expect(prepares(w.trade(103.5, { high: 104 }))).toEqual([]);
        expect(prepares(w.trade(104, { high: 104 }))).toEqual([]);
        expect(prepares(w.trade(104.5, { high: 104.5 }))).toEqual([id]);
    });

    it('新低對稱', () => {
        const [w, id] = watch(leaf('dayExtreme', { extreme: 'low' }));
        w.trade(98, { low: 97 });
        expect(prepares(w.trade(97, { low: 97 }))).toEqual([]);
        expect(prepares(w.trade(96.5, { low: 96.5 }))).toEqual([id]);
    });

    it('缺口後重新建立基準，缺口中的新高不算', () => {
        const [w, id] = watch(leaf('dayExtreme', { extreme: 'high' }));
        w.trade(103, { high: 103 });
        w.gapOpen('stream');
        w.now += 5000;
        w.gapClose('stream', w.now - 5000);
        w.now += 100;
        expect(prepares(w.trade(106, { high: 106 }))).toEqual([]);
        expect(prepares(w.trade(107, { high: 107 }))).toEqual([id]);
    });

    it('收盤前的試撮不清掉基準：收盤成交創新高仍會通知', () => {
        const [w, id] = watch(leaf('dayExtreme', { extreme: 'high' }), at('13:20'));
        w.trade(103, { high: 103 });
        w.goto(at('13:26'));
        w.trade(108, { simulated: true });
        w.goto(at('13:30'));
        w.trade(104, { high: 104 });
        expect(w.plan(id)).toMatchObject({ status: 'needsConfirm', reason: 'closingTrade' });
    });
});

describe('某價位委買／委賣量', () => {
    const level = (cmp: 'gte' | 'lte', volume: number, holdSec = 0, price = 99) => leaf('bookLevel', { book: 'bid', price, cmp, volume, holdSec });

    it('五檔內正常比較', () => {
        const [w, id] = watch(level('lte', 10));
        w.book(five(50), asks);
        expect(val(w, id)).toMatchObject({ value: 'false', observed: 50 });
        expect(prepares(w.book([[100, 50], [99.5, 50], [99, 10]], asks))).toEqual([id]);
    });

    it('比第五檔更差、那一側全空、只有市價檔：不知道', () => {
        const [w, id] = watch(level('lte', 10, 0, 90));
        w.book(five(5), asks);
        expect(val(w, id)).toMatchObject({ value: 'unknown', reason: 'levelOutOfBook' });
        w.book([], asks);
        expect(val(w, id)).toMatchObject({ value: 'unknown', reason: 'oneSideEmpty' });
        w.book([[0, 999]], asks);
        expect(val(w, id)).toMatchObject({ value: 'unknown', reason: 'oneSideEmpty' });
        expect(fired(w, id)).toBe(false);
    });

    it('優於最佳一檔：≤ N 只先問，≥ N 不成立', () => {
        const [w, id] = watch(level('lte', 10, 0, 105));
        w.book(five(50), asks);
        expect(fired(w, id)).toBe(false);
        expect(w.plan(id)).toMatchObject({ status: 'needsConfirm', reason: 'levelEmpty' });
        const [w2, id2] = watch(level('gte', 10, 0, 105));
        w2.book(five(50), asks);
        expect(val(w2, id2).value).toBe('false');
    });

    it('夾在兩檔之間、沒有顯示的價位也只先問', () => {
        const [w, id] = watch(level('lte', 10));
        w.book([[100, 5], [98, 5], [97, 5], [96, 5], [95, 5]], asks);
        expect(w.plan(id)).toMatchObject({ status: 'needsConfirm', reason: 'levelEmpty' });
    });

    it('委賣側方向相反', () => {
        const [w, id] = watch(leaf('bookLevel', { book: 'ask', price: 100, cmp: 'lte', volume: 10, holdSec: 0 }));
        w.book(five(50, 99.5), asks);
        expect(w.plan(id).reason).toBe('levelEmpty');
        const [w2, id2] = watch(leaf('bookLevel', { book: 'ask', price: 110, cmp: 'lte', volume: 10, holdSec: 0 }));
        w2.book(five(50), asks);
        expect(val(w2, id2).reason).toBe('levelOutOfBook');
    });

    it('持續秒數：到期後要有新的五檔才成立', () => {
        const [w, id] = watch(level('lte', 10, 10));
        w.book([[99, 5]], asks);
        w.now += 9000;
        w.book([[99, 5]], asks);
        expect(val(w, id).value).toBe('false');
        w.now += 1000;
        expect(prepares(w.tick(500))).toEqual([]);
        expect(val(w, id)).toMatchObject({ value: 'unknown', reason: 'staleBook' });
        expect(prepares(w.book([[99, 6]], asks))).toEqual([id]);
    });

    it('持續秒數：到期後的快照可以證明；到期前的不行', () => {
        const [w, id] = watch(level('lte', 10, 5));
        w.book([[99, 5]], asks);
        w.now += 4900;
        expect(prepares(w.verified(true))).toEqual([]);
        w.now += 200;
        expect(prepares(w.verified(false))).toEqual([]);
        expect(prepares(w.verified(true))).toEqual([id]);
    });

    it('持續秒數：5 秒內沒有證明就重新計算', () => {
        const [w] = watch(level('lte', 10, 5));
        w.book([[99, 5]], asks);
        w.now += 5000;
        w.tick(5100);
        expect(prepares(w.book([[99, 5]], asks))).toEqual([]);
        w.now += 5000;
        expect(prepares(w.book([[99, 5]], asks))).toHaveLength(1);
    });

    it('持續期間中斷、試撮都要重來；期間曾完全消失就先問', () => {
        const [w] = watch(level('lte', 10, 5));
        w.book([[99, 5]], asks);
        w.now += 3000;
        w.book([[99, 50]], asks);
        w.book([[99, 5]], asks);
        w.now += 3000;
        expect(prepares(w.book([[99, 5]], asks))).toEqual([]);
        w.book([[99, 5]], asks, true);
        w.now += 3000;
        expect(prepares(w.book([[99, 5]], asks))).toEqual([]);

        const [w2, id2] = watch(level('lte', 10, 5));
        w2.book([[98.5, 5]], asks);
        w2.now += 2000;
        w2.book([[99, 5]], asks);
        w2.now += 3000;
        w2.book([[99, 5]], asks);
        expect(fired(w2, id2)).toBe(false);
        expect(w2.plan(id2).reason).toBe('levelEmpty');
    });
});

describe('某價位掛單量快速減少', () => {
    const drop = (more = {}) => leaf('bookDrop', { book: 'bid', price: 100, dropPct: 50, windowSec: 10, minBase: 50, ...more });

    it('窗口內由最大量減少到門檻；第一筆只累積', () => {
        const [w, id] = watch(drop());
        w.book(five(200), asks);
        expect(val(w, id)).toMatchObject({ value: 'false', observed: 200 });
        w.now += 3000;
        expect(prepares(w.book(five(101), asks))).toEqual([]);
        w.now += 3000;
        expect(prepares(w.book(five(100), asks))).toEqual([id]);
    });

    it('低於基準量不成立', () => {
        const [w] = watch(drop());
        w.book(five(49), asks);
        expect(prepares(w.book(five(1), asks))).toEqual([]);
    });

    it('慢慢減少、每一段都在窗口外不成立；安靜很久後突然減少會成立', () => {
        const [w] = watch(drop());
        for (const v of [200, 150, 110, 80, 60]) {
            expect(prepares(w.book(five(v), asks))).toEqual([]);
            w.now += 9000;
        }
        const [w2, id2] = watch(drop());
        w2.book(five(200), asks);
        for (let i = 0; i < 12; i++) { w2.now += 5000; w2.verified(false, true); }
        expect(prepares(w2.book(five(20), asks))).toEqual([id2]);
    });

    it('完全消失只先問；跑出五檔是不知道並重新累積', () => {
        const [w, id] = watch(drop());
        w.book(five(200), asks);
        w.book(five(200, 99.5), asks);
        expect(w.plan(id)).toMatchObject({ status: 'needsConfirm', reason: 'levelEmpty' });
        const [w2, id2] = watch(drop());
        w2.book(five(200), asks);
        w2.book(five(200, 105), asks);
        expect(val(w2, id2).reason).toBe('levelOutOfBook');
        expect(prepares(w2.book(five(20), asks))).toEqual([]);
    });

    it('試撮與缺口清空窗口', () => {
        const [w] = watch(drop());
        w.book(five(200), asks);
        w.book(five(200), asks, true);
        expect(prepares(w.book(five(20), asks))).toEqual([]);
        const [w2] = watch(drop());
        w2.book(five(200), asks);
        w2.gapOpen('subscription');
        w2.now += 1000;
        w2.gapClose('subscription', w2.now - 1000);
        expect(prepares(w2.book(five(20), asks))).toEqual([]);
    });
});

describe('五檔委買委賣比', () => {
    it('市價檔不計；任一側全空是不知道', () => {
        const [w, id] = watch(leaf('bookRatio', { cmp: 'gte', ratio: 2, holdSec: 0 }));
        w.book([[0, 9999], [100, 90]], [[100.5, 50]]);
        expect(val(w, id)).toMatchObject({ value: 'false', observed: 1.8 });
        w.book([[100, 90]], [[0, 10]]);
        expect(val(w, id)).toMatchObject({ value: 'unknown', reason: 'oneSideEmpty' });
        expect(prepares(w.book([[100, 100]], [[100.5, 50]]))).toEqual([id]);
    });
});

describe('時間條件', () => {
    it('指定時間後 60 秒內自動，逾時先問', () => {
        const [w, id] = watch(leaf('atTime', { at: at('10:30') }));
        expect(prepares(w.goto(at('10:29:59')))).toEqual([]);
        expect(prepares(w.goto(at('10:30')))).toEqual([id]);
        const [w2, id2] = watch(leaf('atTime', { at: at('10:30') }));
        w2.goto(at('10:31:01'));
        expect(w2.plan(id2)).toMatchObject({ status: 'needsConfirm', reason: 'lateTime' });
    });

    it('收盤前出清：到時間才成立，今天沒有成交是不知道', () => {
        const [w, id] = watch(leaf('flatten', { time: '13:20' }));
        w.goto(at('13:19:59'));
        expect(val(w, id).value).toBe('false');
        expect(prepares(w.goto(at('13:20')))).toEqual([id]);
        const holiday = new World();
        holiday.sendSession({ tradedToday: false });
        const id2 = holiday.arm([leaf('flatten', { time: '13:20' })]);
        expect(prepares(holiday.goto(at('13:20')))).toEqual([]);
        expect(val(holiday, id2)).toMatchObject({ value: 'unknown', reason: 'noTradeToday' });
    });

    it('時間差超過 5 秒：只暫停時間條件，恢復後先問', () => {
        const w = new World();
        const time = w.arm([leaf('flatten', { time: '13:20' })]);
        const price = w.arm([leaf('price', { mode: 'touchLte', price: 95 })]);
        w.goto(at('13:19'));
        w.sendGates({ clockSkewMs: -6000 });
        expect(w.plan(time)).toMatchObject({ status: 'held', reason: 'clockBad' });
        expect(w.plan(price).status).toBe('armed');
        w.goto(at('13:21'));
        w.sendGates({ clockSkewMs: 0 });
        expect(w.plan(time)).toMatchObject({ status: 'needsConfirm', reason: 'crossedInGap' });
    });
});

describe('多條件同時成立', () => {
    it('任一為假是假；沒有假但有不知道是不知道；全部為真才觸發', () => {
        const [w, id] = watch([leaf('price', { mode: 'touchLte', price: 95 }), leaf('dayVolume', { volume: 5000 }), leaf('bookRatio', { cmp: 'lte', ratio: 1, holdSec: 0 })]);
        w.trade(94, { total: 6000 });
        expect(core.leaves(w.state, id, w.now).map(l => l.value)).toEqual(['true', 'true', 'unknown']);
        expect(fired(w, id)).toBe(false);
        expect(prepares(w.book([[94, 10]], [[95, 20]]))).toEqual([id]);
    });

    it('瞬間條件維持 latchSec，過了就要重來', () => {
        const both = () => [leaf('dayExtreme', { extreme: 'high' }, 5), leaf('dayVolume', { volume: 5000 })];
        const [w, id] = watch(both());
        w.trade(101, { high: 101 });
        w.trade(102, { high: 102 });
        w.now += 5000;
        expect(prepares(w.trade(101, { high: 102, total: 5000 }))).toEqual([id]);
        const [w2] = watch(both());
        w2.trade(101, { high: 101 });
        w2.trade(102, { high: 102 });
        w2.now += 5001;
        expect(prepares(w2.trade(101, { high: 102, total: 5000 }))).toEqual([]);
    });

    it('任一條件要先問就整組先問', () => {
        const [w, id] = watch([leaf('bookLevel', { book: 'bid', price: 105, cmp: 'lte', volume: 1, holdSec: 0 }), leaf('dayVolume', { volume: 10 })]);
        w.trade(100);
        w.book(five(50), asks);
        expect(w.plan(id)).toMatchObject({ status: 'needsConfirm', reason: 'levelEmpty' });
    });
});

describe('暫停交易', () => {
    it('五檔兩側全空且超過 60 秒沒有成交：不判斷', () => {
        const [w, id] = watch(leaf('flatten', { time: '13:20' }), at('13:18'));
        w.trade(100);
        w.book([], []);
        w.goto(at('13:20'));
        expect(val(w, id)).toMatchObject({ value: 'unknown', reason: 'suspended' });
        expect(prepares(w.trade(100))).toEqual([id]);
    });
});

describe('每種行情條件的共同規則', () => {
    const kinds: [string, () => Leaf, (w: World, hit: boolean, trial?: boolean) => unknown][] = [
        ['bookLevel', () => leaf('bookLevel', { book: 'bid', price: 99, cmp: 'gte', volume: 30, holdSec: 0 }), (w, hit, trial) => w.book([[100, 1], [99, hit ? 30 : 29]], asks, trial)],
        ['bookDrop', () => leaf('bookDrop', { book: 'bid', price: 100, dropPct: 50, windowSec: 60, minBase: 10 }), (w, hit, trial) => w.book([[100, hit ? 50 : 100]], asks, trial)],
        ['bookRatio', () => leaf('bookRatio', { cmp: 'gte', ratio: 2, holdSec: 0 }), (w, hit, trial) => w.book([[100, hit ? 20 : 19]], [[101, 10]], trial)],
        ['price 到價', () => leaf('price', { mode: 'touchLte', price: 95 }), (w, hit, simulated) => w.trade(hit ? 95 : 96, { simulated })],
        ['price 跌破', () => leaf('price', { mode: 'crossDown', price: 95 }), (w, hit, simulated) => w.trade(hit ? 95 : 96, { simulated })],
        ['changePct', () => leaf('changePct', { cmp: 'lte', pct: -5 }), (w, hit, simulated) => w.trade(hit ? 95 : 96, { simulated })],
        ['dayExtreme', () => leaf('dayExtreme', { extreme: 'low' }), (w, hit, simulated) => w.trade(hit ? 95 : 96, { low: hit ? 95 : 96, simulated })],
        ['dayVolume', () => leaf('dayVolume', { volume: 5000 }), (w, hit, simulated) => w.trade(100, { total: hit ? 5000 : 4999, simulated })],
    ];
    const rebuilt = ['bookDrop', 'dayExtreme'];

    it.each(kinds)('%s：沒有資料不知道 → 不成立 → 試撮不判斷 → 成立', (_name, make, feed) => {
        const [w, id] = watch(make());
        expect(val(w, id).value).toBe('unknown');
        feed(w, false);
        expect(val(w, id).value).toBe('false');
        feed(w, true, true);
        expect(val(w, id)).toMatchObject({ value: 'unknown', reason: 'trialMatch' });
        expect(fired(w, id)).toBe(false);
        feed(w, false);
        feed(w, true);
        expect(fired(w, id)).toBe(true);
    });

    it.each(kinds)('%s：長缺口中成立不自動送；瞬間條件重新建立基準', (name, make, feed) => {
        const [w, id] = watch(make());
        feed(w, false);
        w.gapOpen('stream');
        w.now += 61_000;
        expect(val(w, id)).toMatchObject({ value: 'unknown', reason: 'feedDown' });
        w.gapClose('stream', w.now - 61_000);
        w.now += 1;
        feed(w, true);
        expect(fired(w, id)).toBe(false);
        expect(w.plan(id).status).toBe(rebuilt.includes(name) ? 'armed' : 'needsConfirm');
    });

    it.each(kinds)('%s：隔天不用前一天的資料', (_name, make, feed) => {
        const w = new World();
        const id = w.arm([make()], {}, { validity: { kind: 'date', date: NEXT_DAY, session: 'day' } });
        feed(w, false);
        w.trade(100, { total: 1, low: 100 });
        w.goto(at('13:36'));
        w.now = at('09:00', NEXT_DAY);
        w.sendSession({ tradingDay: NEXT_DAY, reference: 100 });
        expect(val(w, id)).toMatchObject({ value: 'unknown', reason: 'warmingUp' });
        feed(w, false);
        feed(w, true);
        expect(fired(w, id)).toBe(true);
    });
});

describe('跨日', () => {
    const overnight = (w: World, info: Parameters<World['sendSession']>[0]) => {
        w.goto(at('13:36'));
        w.now = at('08:30', NEXT_DAY);
        w.sendSession({ tradingDay: NEXT_DAY, tradedToday: false, phase: 'closed', ...info });
        w.now = at('09:00', NEXT_DAY);
        w.sendSession({ phase: 'continuous', tradedToday: true });
    };
    const nextDay = { validity: { kind: 'date', date: NEXT_DAY, session: 'day' } } as const;

    it('參考價等於記錄的收盤：繼續監看；前一天的資料不可拿來判斷', () => {
        const w = new World();
        const id = w.arm([leaf('price', { mode: 'touchLte', price: 95 })], {}, nextDay);
        w.trade(98);
        overnight(w, { reference: 98 });
        expect(w.plan(id)).toMatchObject({ status: 'armed', lastClose: { price: 98 } });
        expect(val(w, id)).toMatchObject({ value: 'unknown', reason: 'warmingUp' });
        expect(prepares(w.trade(95))).toEqual([id]);
    });

    it('參考價不同（除權息）：停下，使用者確認後恢復，同一天不再問', () => {
        const w = new World();
        const id = w.arm([leaf('price', { mode: 'touchLte', price: 95 })], {}, nextDay);
        w.trade(98);
        overnight(w, { reference: 94 });
        expect(w.plan(id)).toMatchObject({ status: 'held', reason: 'referenceChanged' });
        expect(prepares(w.trade(94))).toEqual([]);
        w.now += 1000;
        w.command({ op: 'resume', planId: id });
        w.sendSession();
        expect(w.plan(id).status).toBe('armed');
        w.now += 1000;
        w.trade(94);
        expect(w.plan(id)).toMatchObject({ status: 'needsConfirm', reason: 'crossedInGap' });
        w.expectReplayEqual();
    });

    it('沒有記錄到前一日收盤，或伺服器判定已變動：停下', () => {
        for (const [trade, check] of [[null, 'ok'], [98, 'changed']] as const) {
            const w = new World();
            const id = w.arm([leaf('price', { mode: 'touchLte', price: 95 })], {}, nextDay);
            if (trade) w.trade(trade);
            overnight(w, { reference: 98, referenceCheck: check });
            expect(w.plan(id)).toMatchObject({ status: 'held', reason: 'referenceChanged' });
        }
    });

    it('只記收盤後讀到的收盤價，不用手上最後一筆成交；斷線中也照樣記錄', () => {
        const w = new World(at('13:20'));
        const id = w.arm([leaf('price', { mode: 'touchLte', price: 95 })], {}, nextDay);
        w.trade(98);
        w.gapOpen('stream');
        w.tick(16 * 60_000);
        expect(w.plan(id).lastClose).toBeNull();
        w.sendSession({ close: { date: DAY, price: 97.5 } });
        w.tick(1000);
        expect(w.plan(id).lastClose).toEqual({ date: DAY, price: 97.5 });
    });

    it('盤中停止監看後，收盤後再建立的條件不可把當時的舊成交價記成收盤', () => {
        const w = new World(at('10:30'));
        const first = w.arm([leaf('price', { mode: 'touchGte', price: 105 })], {}, nextDay);
        w.trade(98);
        w.command({ op: 'cancel', planId: first });
        // 停止監看期間繼續成交，實際收盤 97.5；由快照讀到
        w.last = 97.5;
        w.close = { date: DAY, price: 97.5 };
        w.goto(at('23:45'));
        const id = w.arm([leaf('price', { mode: 'touchLte', price: 95 })], {}, nextDay);
        w.tick(1000);
        expect(w.plan(id).lastClose).toEqual({ date: DAY, price: 97.5 });
        overnight(w, { reference: 97.5 });
        expect(w.plan(id)).toMatchObject({ status: 'armed', reason: null });
        expect(prepares(w.trade(95))).toEqual([id]);
        w.expectReplayEqual();
    });

    it('還有其他條件在看同一檔時，保留行情並照常記錄收盤', () => {
        const w = new World(at('13:20'));
        const first = w.arm([leaf('price', { mode: 'touchGte', price: 105 })], {}, nextDay);
        const id = w.arm([leaf('price', { mode: 'touchLte', price: 95 })], {}, nextDay);
        w.trade(98);
        w.command({ op: 'cancel', planId: first });
        w.goto(at('13:36'));
        expect(w.plan(id).lastClose).toEqual({ date: DAY, price: 98 });
    });

    it('盤中停止監看再重新監看：等到新的成交才判斷，不用停止前的價格', () => {
        const w = new World(at('10:30'));
        const first = w.arm([leaf('price', { mode: 'touchGte', price: 105 })], {}, nextDay);
        w.trade(94);
        w.command({ op: 'cancel', planId: first });
        w.now += 60_000;
        w.last = 98;
        const id = w.arm([leaf('price', { mode: 'touchLte', price: 95 })], {}, nextDay);
        expect(prepares(w.verified())).toEqual([]);
        expect(w.plan(id).status).toBe('armed');
        w.now += 1000;
        expect(prepares(w.trade(95))).toEqual([id]);
    });

    it('當天新高新低基準每天重設；跌破的「看過另一側」保留', () => {
        const w = new World();
        const high = w.arm([leaf('dayExtreme', { extreme: 'high' })], {}, nextDay);
        const cross = w.arm([leaf('price', { mode: 'crossDown', price: 95 })], {}, nextDay);
        w.trade(98, { high: 105 });
        overnight(w, { reference: 98 });
        w.trade(96, { high: 96 });
        expect(prepares(w.trade(96.5, { high: 96.5 }))).toEqual([high]);
        expect(prepares(w.trade(94, { high: 96.5 }))).toEqual([cross]);
    });

    it('當天有效的條件收盤後到期', () => {
        const w = new World();
        const id = w.arm([leaf('price', { mode: 'touchLte', price: 95 })]);
        w.goto(at('13:34'));
        expect(w.plan(id).status).toBe('armed');
        w.goto(at('13:35'));
        expect(w.plan(id)).toMatchObject({ status: 'expired', reason: 'expired' });
    });
});
