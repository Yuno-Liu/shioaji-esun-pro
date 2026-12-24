// 清單的目前值與距離：只有單純又算得準的條件才寫，其他一律不寫
import { describe, expect, it } from 'vitest';
import type { Leaf, LeafResult, Plan, PlanView } from '../../../cond/core/model';
import { intent, NOW, REF, view } from './cond-test-data';
import { leafNowText, planNowLines } from './cond-text';

const leaf = (kind: string, params: object, over: object = {}) => ({ id: 'c1', kind, contract: REF, params, latchSec: 0, ...over }) as unknown as Leaf;
const result = (observed: number | null, value: LeafResult['value'] = 'false', over: Partial<LeafResult> = {}): LeafResult => ({ leafId: 'c1', value, askFirst: null, observed, reason: null, asOf: NOW, ...over });
const now = (l: Leaf, r: LeafResult | undefined, at = NOW) => leafNowText(l, r, true, true, at);

describe('leafNowText', () => {
    it('價格：往上、往下的四種寫法', () => {
        for (const mode of ['touchGte', 'crossUp']) expect(now(leaf('price', { mode, price: 584 }), result(572))).toBe('現在 572 元，還差 12 元（2.1%）');
        for (const mode of ['touchLte', 'crossDown']) expect(now(leaf('price', { mode, price: 560 }), result(572))).toBe('現在 572 元，還差 12 元（2.1%）');
    });

    it('漲跌幅、總量、某價位的量', () => {
        expect(now(leaf('changePct', { cmp: 'gte', pct: 3 }), result(1.2))).toBe('現在 +1.2%，還差 1.8 個百分點');
        expect(now(leaf('changePct', { cmp: 'lte', pct: -3 }), result(-2.996))).toBe('現在 -3%，還差不到 0.01 個百分點');
        expect(now(leaf('dayVolume', { volume: 15_000 }), result(12_000))).toBe('現在 12,000 張，還差 3,000 張');
        expect(now(leaf('bookLevel', { book: 'bid', price: 580, cmp: 'gte', volume: 500, holdSec: 0 }), result(320))).toBe('現在 320 張，還差 180 張');
        expect(now(leaf('bookLevel', { book: 'bid', price: 580, cmp: 'lte', volume: 500, holdSec: 0 }), result(820))).toBe('現在 820 張，還多 320 張');
    });

    it('時間：用伺服器時間算；已到、或引擎沒辦法判斷時不寫', () => {
        const at = leaf('atTime', { at: NOW + 27 * 3600_000 + 60_000 });
        expect(now(at, result(null))).toBe('還有 1 天 3 小時');
        const flat = leaf('flatten', { time: '13:20' }); // NOW 是台北 10:00
        expect(now(flat, result(null))).toBe('還有 3 小時 20 分');
        expect(now(flat, result(null), NOW + 3 * 3600_000 + 19.5 * 60_000)).toBe('還有不到 1 分鐘');
        expect(now(flat, result(null), NOW + 4 * 3600_000)).toBeNull();
        expect(now(flat, result(null, 'unknown'))).toBeNull();
        expect(leafNowText(flat, result(null), false, true, NOW)).toBeNull();
    });

    it('已成立、數值已到但還沒算成立（例如要持續幾秒）：只寫現在的值', () => {
        expect(now(leaf('price', { mode: 'touchLte', price: 560 }), result(555, 'true'))).toBe('現在 555 元');
        expect(now(leaf('price', { mode: 'crossDown', price: 560 }), result(555, 'unknown', { reason: 'waitOtherSide' }))).toBe('現在 555 元');
        expect(now(leaf('bookLevel', { book: 'bid', price: 580, cmp: 'gte', volume: 500, holdSec: 5 }), result(600, 'false', { reason: 'warmingUp' }))).toBe('現在 600 張');
    });

    it('行情中斷、五檔太久沒更新：值是之前留下的，只寫上次', () => {
        const touch = leaf('price', { mode: 'touchLte', price: 950 });
        expect(now(touch, result(1000, 'unknown', { reason: 'feedDown' }))).toBe('上次 1,000 元');
        expect(now(leaf('bookLevel', { book: 'bid', price: 580, cmp: 'gte', volume: 500, holdSec: 5 }), result(600, 'unknown', { reason: 'staleBook' }))).toBe('上次 600 張');
        expect(now(touch, result(1000, 'unknown'))).toBe('上次 1,000 元');
    });

    it('算不準的種類、沒有值：不寫', () => {
        expect(now(leaf('dayExtreme', { extreme: 'high' }), result(572))).toBeNull();
        expect(now(leaf('bookDrop', { book: 'bid', price: 580, dropPct: 50, windowSec: 5, minBase: 100 }), result(20))).toBeNull();
        expect(now(leaf('bookRatio', { cmp: 'gte', ratio: 2, holdSec: 0 }), result(1.2))).toBeNull();
        expect(now(leaf('price', { mode: 'touchGte', price: 584 }), result(null, 'unknown'))).toBeNull();
        expect(now(leaf('price', { mode: 'touchGte', price: 584 }), undefined)).toBeNull();
    });
});

describe('沒有在判斷的條件單不寫離成立多遠', () => {
    const at = (observed: number, over: Partial<Plan> = {}, rest: Partial<PlanView> = {}) => view(over, { leaves: [result(observed)], ...rest });
    const flat = { rule: { all: [leaf('flatten', { time: '13:20' })] } };

    it('已觸發、待確認、已暫停、暫時無法監看：只寫現在的值，時間不倒數', () => {
        expect(planNowLines(at(955), true, false, NOW)).toEqual(['現在 955 元，還差 5 元（0.5%）']);
        expect(planNowLines(view(flat, { leaves: [result(null)] }), true, false, NOW)).toEqual(['還有 3 小時 20 分']);
        for (const status of ['firing', 'needsConfirm', 'paused', 'held'] as const) {
            expect(planNowLines(at(955, { status }), true, false, NOW), status).toEqual(['現在 955 元']);
            expect(planNowLines(view({ ...flat, status }, { leaves: [result(null)] }), true, false, NOW), status).toEqual([]);
        }
    });

    it('全部暫停中、已經送過委託（不會再自動觸發）也一樣', () => {
        expect(planNowLines(at(955), true, true, NOW)).toEqual(['現在 955 元']);
        expect(planNowLines(view(flat, { leaves: [result(null)] }), true, true, NOW)).toEqual([]);
        expect(planNowLines(at(955, {}, { intents: [intent()] }), true, false, NOW)).toEqual(['現在 955 元']);
    });
});

it('好幾個條件各一行並寫是哪一個；看別的商品時寫商品', () => {
    const index = { ...REF, code: '2317', name: '鴻海' };
    const v = view({ rule: { all: [
        leaf('price', { mode: 'touchGte', price: 1010 }),
        leaf('bookLevel', { book: 'ask', price: 1005, cmp: 'lte', volume: 100, holdSec: 0 }, { id: 'c2' }),
        leaf('dayExtreme', { extreme: 'high' }, { id: 'c3' }),
    ] } }, { leaves: [result(1000), result(150, 'false', { leafId: 'c2' }), result(1000, 'false', { leafId: 'c3' })] });
    expect(planNowLines(v, true, false, NOW)).toEqual(['成交價：現在 1,000 元，還差 10 元（1%）', '1,005 元委賣：現在 150 張，還多 50 張']);
    const other = view({ rule: { all: [leaf('price', { mode: 'touchGte', price: 210 }, { contract: index })] } }, { leaves: [result(200)] });
    expect(planNowLines(other, true, false, NOW)).toEqual(['鴻海 2317 成交價：現在 200 元，還差 10 元（5%）']);
});
