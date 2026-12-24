// 到價提醒的儲存：檢查內容、上限、每則只通知一次（兩個分頁、重新整理）、存不了要說
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { alertsWanted, PRICE_ALERTS_KEY } from './price-alert-link';
import { claimFired, createAlert, getAlerts, MAX_ALERT_CODES, MAX_ALERTS, parseAlerts, removeAlert, saveSeen, type AlertDraft } from './price-alerts';

const draft = (over: Partial<AlertDraft> = {}): AlertDraft => ({ code: '2330', name: '台積電', type: 'STK', kind: 'above', level: 600, seen: null, ...over });
let data: Map<string, string>;
let failWrite = false;
beforeEach(() => {
    data = new Map();
    failWrite = false;
    vi.stubGlobal('localStorage', {
        getItem: (k: string) => data.get(k) ?? null,
        setItem: (k: string, v: string) => { if (failWrite) throw new Error('QuotaExceededError'); data.set(k, v); },
    });
    vi.stubGlobal('navigator', {});
});
afterEach(() => vi.unstubAllGlobals());

describe('讀取時逐筆檢查', () => {
    const good = { id: 'a', code: '2330', name: '台積電', type: 'STK', kind: 'above', level: 600, createdAt: 1, state: 'active', seen: { key: '1', high: 590, low: null } };
    it.each([
        ['壞掉的 JSON', '{'], ['別的版本', JSON.stringify({ v: 2, alerts: [good] })], ['不是清單', JSON.stringify({ v: 1, alerts: {} })], ['沒有資料', null],
    ])('%s：當成沒有', (_n, raw) => expect(parseAlerts(raw)).toEqual([]));
    it('不合格的丟掉、合格的留下', () => {
        const bad = [{ ...good, id: 'b', code: 'US:AAPL' }, { ...good, id: 'c', type: 'IND' }, { ...good, id: 'd', level: -1 }, { ...good, id: 'e', level: '600' },
            { ...good, id: 'f', kind: 'order' }, { ...good, id: 'g', kind: 'change', level: 0 }, { ...good, id: 'h', state: 'x' }, null, 3, { ...good }];
        expect(parseAlerts(JSON.stringify({ v: 1, alerts: [good, ...bad] }))).toEqual([good]);
    });
    it('最多讀 30 則', () => {
        expect(parseAlerts(JSON.stringify({ v: 1, alerts: Array.from({ length: 40 }, (_, i) => ({ ...good, id: `x${i}` })) }))).toHaveLength(MAX_ALERTS);
    });
});

describe('新增與刪除', () => {
    it('存進這台裝置；相同的不重複；刪除後沒有', async () => {
        expect(alertsWanted()).toBe(false);
        expect(await createAlert(draft())).toBeNull();
        expect(alertsWanted()).toBe(true);
        expect(await createAlert(draft())).toBe('duplicate');
        await removeAlert(getAlerts()[0]!.id);
        expect(getAlerts()).toEqual([]);
        expect(alertsWanted()).toBe(false);
    });
    it('30 則、20 個商品滿了會說', async () => {
        for (let i = 0; i < MAX_ALERT_CODES; i++) expect(await createAlert(draft({ code: String(1101 + i) }))).toBeNull();
        expect(await createAlert(draft({ code: '9999' }))).toBe('codes');
        for (let i = MAX_ALERT_CODES; i < MAX_ALERTS; i++) expect(await createAlert(draft({ code: '1101', level: 600 + i }))).toBeNull();
        expect(await createAlert(draft({ code: '1101', level: 1 }))).toBe('full');
    });
    it('美股、指數不能設；存不了要說，不當成已設定', async () => {
        expect(await createAlert(draft({ code: 'US:AAPL' }))).toBe('invalid');
        expect(await createAlert(draft({ type: 'IND' as 'STK' }))).toBe('invalid');
        failWrite = true;
        expect(await createAlert(draft())).toBe('storage');
        expect(getAlerts()).toEqual([]);
    });
    it('再設一次會換掉原本那則', async () => {
        await createAlert(draft());
        const id = getAlerts()[0]!.id;
        await claimFired([{ id, price: 601, how: 'live' }], 5);
        expect(await createAlert(draft(), id)).toBeNull();
        expect(getAlerts()).toHaveLength(1);
        expect(getAlerts()[0]).toMatchObject({ state: 'active', level: 600 });
    });
});

describe('每則只通知一次', () => {
    it('存成已通知之後才回傳；第二次（重新整理、另一個分頁）拿不到', async () => {
        await createAlert(draft());
        const hit = { id: getAlerts()[0]!.id, price: 601, how: 'live' as const };
        const fired = await claimFired([hit], 1234);
        expect(fired).toMatchObject([{ state: 'fired', firedPrice: 601, firedAt: 1234 }]);
        expect(JSON.parse(data.get(PRICE_ALERTS_KEY)!).alerts[0]).toMatchObject({ state: 'fired', firedPrice: 601 });
        expect(await claimFired([hit])).toEqual([]);
        expect(alertsWanted()).toBe(false);
    });
    it('兩個分頁同時觸發：用同一把鎖排隊，只有一個拿到', async () => {
        let tail: Promise<unknown> = Promise.resolve();
        vi.stubGlobal('navigator', { locks: { request: (_n: string, fn: () => Promise<void>) => (tail = tail.then(fn)) } });
        await createAlert(draft());
        const id = getAlerts()[0]!.id;
        vi.resetModules();
        const other = await import('./price-alerts');
        const [a, b] = await Promise.all([claimFired([{ id, price: 601, how: 'live' }]), other.claimFired([{ id, price: 602, how: 'live' }])]);
        expect(a.length + b.length).toBe(1);
    });
    it('鎖不能用時照樣記下', async () => {
        vi.stubGlobal('navigator', { locks: { request: () => Promise.reject(new Error('SecurityError')) } });
        expect(await createAlert(draft())).toBeNull();
        expect(await claimFired([{ id: getAlerts()[0]!.id, price: 601, how: 'live' }])).toHaveLength(1);
    });
    it('已刪除的不通知', async () => {
        expect(await claimFired([{ id: 'gone', price: 1, how: 'live' }])).toEqual([]);
    });
    it('補查過的高低點存起來，已通知的不改', async () => {
        await createAlert(draft());
        const id = getAlerts()[0]!.id;
        await saveSeen(new Map([[id, { key: 'k', high: 595, low: 580 }]]));
        expect(getAlerts()[0]!.seen).toEqual({ key: 'k', high: 595, low: 580 });
    });
});
