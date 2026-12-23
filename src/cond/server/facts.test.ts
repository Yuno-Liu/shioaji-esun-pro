// @vitest-environment node
// 送給核心的合約與庫存事實：只看伺服器送出的事件內容。
import { afterEach, describe, expect, it } from 'vitest';
import type { CoreInput } from '../core/model';
import { ACCOUNT_KEY, priceInput, quoteTime, Rig } from '../testing/rig';

let rig: Rig;
let events: CoreInput[];
const start = async () => {
    rig = await Rig.create();
    rig.hold('2330', 5_000);
    await rig.boot();
    events = [];
    const host = rig.engine.host;
    const step = host.step.bind(host);
    host.step = event => { events.push(event); return step(event); };
};
afterEach(async () => { await rig.close(); });

const of = <T extends CoreInput['type']>(type: T) => events.filter((e): e is Extract<CoreInput, { type: T }> => e.type === type);
const lastSession = () => of('session').at(-1)?.info;
const DAY = 86_400_000;

describe('合約', () => {
    it('合約標示暫停交易：照實送出，不送單', async () => {
        await start();
        rig.sidecar.stock('2330', 1_000, { suspended: true });
        const plan = await rig.arm(priceInput({ accountKey: ACCOUNT_KEY }));
        expect(lastSession()).toMatchObject({ suspended: true });
        await rig.trade('2330', 940);
        await rig.clock.advance(5_000);
        expect(rig.sidecar.placed).toHaveLength(0);
        expect(['armed', 'held']).toContain(rig.plan(plan.id).status);
    });

    it.each(['成交', '五檔'])('%s帶暫停旗標：判斷為暫停，解除後恢復；另一種行情沒有旗標時不會解除', async kind => {
        await start();
        await rig.arm(priceInput({ accountKey: ACCOUNT_KEY }));
        const send = async (which: string, suspend: boolean) => {
            const over = suspend ? { suspend: true } : {};
            if (which === '成交') rig.sidecar.tick('2330', 1_000, quoteTime(rig.clock.now()), over);
            else rig.sidecar.book('2330', [[999, 50]], [[1_001, 60]], quoteTime(rig.clock.now()), over);
            await new Promise(resolve => { setTimeout(resolve, 20); });
            await rig.clock.advance(1_000);
        };
        await send(kind, true);
        expect(lastSession()).toMatchObject({ suspended: true });
        await send(kind === '成交' ? '五檔' : '成交', false);
        expect(lastSession()).toMatchObject({ suspended: true });
        await send(kind, false);
        expect(lastSession()).toMatchObject({ suspended: false });
    });

    it('換日重送；合約還是昨天的，參考價與漲跌停給 null，更新後才給', async () => {
        await start();
        await rig.arm({ ...priceInput({ accountKey: ACCOUNT_KEY }), validity: { kind: 'date', date: '2026-12-31', session: 'day' } });
        expect(lastSession()).toMatchObject({ tradingDay: '2026-12-23', reference: 1_000 });
        events = [];
        await rig.clock.sleep(DAY);
        await rig.clock.advance(5_000);
        expect(lastSession()).toMatchObject({ tradingDay: '2026-12-24', reference: null, limitUp: null, limitDown: null });
        rig.sidecar.stock('2330', 1_010);
        await rig.clock.advance(120_000);
        expect(lastSession()).toMatchObject({ tradingDay: '2026-12-24', reference: 1_010 });
    });
});

describe('庫存', () => {
    it('沒有庫存時明確給 0；讀取失敗時不送', async () => {
        await start();
        await rig.arm(priceInput({ accountKey: ACCOUNT_KEY }));
        rig.sidecar.positions = [];
        events = [];
        await rig.clock.advance(60_000);
        const sent = of('positions');
        expect(sent.length).toBeGreaterThan(0);
        expect(sent.at(-1)!.snapshots).toMatchObject([{ position: { code: '2330' }, quantity: 0 }]);
        rig.engine.client.positions = () => Promise.reject(new Error('down'));
        events = [];
        await rig.clock.advance(60_000);
        expect(of('positions')).toEqual([]);
    });
});
