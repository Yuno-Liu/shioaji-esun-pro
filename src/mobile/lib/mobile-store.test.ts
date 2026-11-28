// openTicket 美股總閘（手機規格 S1）：美股鍵不開下單面板、只發通知；台股照舊。loadCode 接受美股鍵。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ notify: vi.fn() }));
vi.mock('../../lib/trade', () => ({ notify: m.notify }));

import { getMobileUi, openTicket, resetMobileUiForTest, setCurrentCode, US_NO_TRADE_TEXT } from './mobile-store';

const data = new Map<string, string>();
beforeEach(() => {
    data.clear();
    m.notify.mockReset();
    vi.stubGlobal('localStorage', {
        getItem: (k: string) => data.get(k) ?? null,
        setItem: (k: string, v: string) => void data.set(k, v),
        removeItem: (k: string) => void data.delete(k),
    });
    resetMobileUiForTest();
});
afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
});

describe('openTicket 美股總閘', () => {
    it('openTicket({ code: "US:AAPL" })：ticket 仍為 null、發一則說明通知', async () => {
        openTicket({ code: 'US:AAPL', action: 'Buy', price: 190, source: 'button' });
        expect(getMobileUi().ticket).toBeNull();
        await vi.waitFor(() => expect(m.notify).toHaveBeenCalledTimes(1));
        expect(m.notify.mock.calls[0]![0]).toMatchObject({ kind: 'info', body: US_NO_TRADE_TEXT });
        expect(US_NO_TRADE_TEXT).toBe('美股僅供看盤，手機版不提供美股下單');
    });

    it('台股照舊開啟面板', async () => {
        openTicket({ code: '2330', action: 'Sell', price: 1000, source: 'depth' });
        expect(getMobileUi().ticket).toMatchObject({ code: '2330', action: 'Sell', price: 1000, source: 'depth' });
        await new Promise(r => setTimeout(r, 0));
        expect(m.notify).not.toHaveBeenCalled();
    });
});

describe('目前商品的本機紀錄', () => {
    it('重新載入時接受美股鍵（正規化）、丟棄不合法的值', async () => {
        setCurrentCode('US:AAPL');
        expect(data.get('sj-mobile-current-code')).toBe('US:AAPL');
        vi.resetModules();
        expect((await import('./mobile-store')).getMobileUi().currentCode).toBe('US:AAPL');
        data.set('sj-mobile-current-code', 'us:tsla');
        vi.resetModules();
        expect((await import('./mobile-store')).getMobileUi().currentCode).toBe('US:TSLA');
        data.set('sj-mobile-current-code', 'US:../x');
        vi.resetModules();
        expect((await import('./mobile-store')).getMobileUi().currentCode).toBeNull();
        data.set('sj-mobile-current-code', '2330');
        vi.resetModules();
        expect((await import('./mobile-store')).getMobileUi().currentCode).toBe('2330');
    });
});
