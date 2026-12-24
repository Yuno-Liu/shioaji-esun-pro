// 成交回饋：onOrderEvent 的成交（deal）→ 音效＋震動；被拒或失敗（err）→ 另一組音效＋震動；一般委託回報不觸發；開關關閉、頁面隱藏時不觸發；卸載解除訂閱
import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
    sound: true,
    listener: null as ((ev: { kind: string }) => void) | null,
    oscillators: 0,
    freqs: [] as number[],
}));
vi.mock('../../lib/sounds', () => ({ soundEnabled: () => m.sound, setSoundEnabled: (on: boolean) => { m.sound = on; } }));
vi.mock('../../lib/stream', () => ({
    onOrderEvent: (l: (ev: { kind: string }) => void) => {
        m.listener = l;
        return () => { if (m.listener === l) m.listener = null; };
    },
}));
vi.mock('../../lib/order-report', () => ({
    describeOrderReport: (ev: { kind: string; failed?: boolean }) => ({ kind: ev.kind === 'deal' || ev.kind === 'err' ? ev.kind : ev.failed ? 'err' : 'info', title: '', lines: [] }),
}));

import { resetFillAudioForTest } from '../lib/fill-audio';
import { FILL_VIBRATE_MS, ORDER_FAILURE_VIBRATE, resetMobileDeviceSettingsForTest, setMobileDeviceSettings } from '../lib/mobile-device-settings';
import { notStarted } from '../lib/errors';
import { rejectionFeedback, resetRejectionsForTest, SAME_REJECTION_MS, useFillSound } from './use-fill-sound';

class FakeAudioContext {
    state = 'running';
    currentTime = 0;
    destination = {};
    resume() { return Promise.resolve(); }
    createBuffer() { return {}; }
    createBufferSource() { return { buffer: null as unknown, connect: () => undefined, start: () => undefined }; }
    createOscillator() {
        m.oscillators++;
        return { type: '', frequency: { set value(v: number) { m.freqs.push(v); } }, connect: (g: unknown) => g, start: () => undefined, stop: () => undefined };
    }
    createGain() {
        const f = () => undefined;
        return { gain: { setValueAtTime: f, linearRampToValueAtTime: f, exponentialRampToValueAtTime: f }, connect: (d: unknown) => d };
    }
}

const vibrate = vi.fn(() => true);
let view: ReactTestRenderer | undefined;

function Probe() {
    useFillSound();
    return null;
}

async function mount() {
    await act(async () => { view = create(createElement(Probe)); });
}

const emit = (kind: string) => act(() => { m.listener?.({ kind }); });

beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('AudioContext', FakeAudioContext);
    vi.stubGlobal('document', { visibilityState: 'visible' });
    vi.stubGlobal('window', new EventTarget());
    vi.stubGlobal('navigator', { vibrate });
    vi.stubGlobal('localStorage', undefined);
    resetMobileDeviceSettingsForTest();
    resetFillAudioForTest();
    resetRejectionsForTest();
    m.sound = true;
    m.oscillators = 0;
    m.freqs = [];
    vibrate.mockClear();
});
afterEach(async () => {
    await act(async () => view?.unmount());
    view = undefined;
    resetFillAudioForTest();
    vi.unstubAllGlobals();
});

describe('useFillSound', () => {
    it('plays the fill sound and vibrates on a deal', async () => {
        await mount();
        await emit('deal');
        expect(m.oscillators).toBe(2);
        expect(vibrate).toHaveBeenCalledWith(FILL_VIBRATE_MS);
    });

    it('委託被拒或失敗：每筆回報一次，聲音往下走、震動和成交不同', async () => {
        await mount();
        await emit('err');
        expect(m.freqs).toHaveLength(2);
        expect(m.freqs[1]!).toBeLessThan(m.freqs[0]!);
        expect(vibrate.mock.calls).toEqual([[ORDER_FAILURE_VIBRATE]]);
    });

    it('委託失敗沿用同一組開關與前景限制', async () => {
        m.sound = false;
        setMobileDeviceSettings({ vibrate: false });
        await mount();
        await emit('err');
        m.sound = true;
        setMobileDeviceSettings({ vibrate: true });
        vi.stubGlobal('document', { visibilityState: 'hidden' });
        await emit('err');
        expect(m.oscillators).toBe(0);
        expect(vibrate).not.toHaveBeenCalled();
    });

    it('ignores order reports that are not deals', async () => {
        await mount();
        await emit('order');
        expect(m.oscillators).toBe(0);
        expect(vibrate).not.toHaveBeenCalled();
    });

    it('sound switch off → no sound, vibration still follows its own switch', async () => {
        m.sound = false;
        await mount();
        await emit('deal');
        expect(m.oscillators).toBe(0);
        expect(vibrate).toHaveBeenCalledOnce();
    });

    it('vibration switch off → no vibration, sound still plays', async () => {
        setMobileDeviceSettings({ vibrate: false });
        await mount();
        await emit('deal');
        expect(vibrate).not.toHaveBeenCalled();
        expect(m.oscillators).toBe(2);
    });

    it('both switches off → nothing', async () => {
        m.sound = false;
        setMobileDeviceSettings({ vibrate: false });
        await mount();
        await emit('deal');
        expect(m.oscillators).toBe(0);
        expect(vibrate).not.toHaveBeenCalled();
    });

    it('page hidden → neither sound nor vibration', async () => {
        vi.stubGlobal('document', { visibilityState: 'hidden' });
        await mount();
        await emit('deal');
        expect(m.oscillators).toBe(0);
        expect(vibrate).not.toHaveBeenCalled();
    });

    it('unsubscribes on unmount', async () => {
        await mount();
        expect(m.listener).not.toBeNull();
        await act(async () => view?.unmount());
        view = undefined;
        expect(m.listener).toBeNull();
    });
});

describe('送出的回應就被券商拒絕', () => {
    const stock = { code: '2330', target_code: null };
    const refused = (extra: object = { brokerRejected: true }) => Object.assign(notStarted('價格不合法'), extra);
    const report = (over: object = {}) => act(() => { m.listener?.({ kind: 'order', opType: 'New', failed: true, id: 'o1', code: '2330', ...over } as { kind: string }); });
    const cues = () => vibrate.mock.calls.length;

    it.each<[string, object]>([
        ['永豐回應 Failed、玉山拒單', { brokerRejected: true }],
        ['伺服器回 400 拒絕', { orderRefused: true }],
        ['玉山 bridge 回報 rejected', { outcome: 'rejected' }],
        ['分單平倉的零股腳', { cause: refused() }],
    ])('%s：響一次', (_, extra) => {
        rejectionFeedback(refused(extra), stock);
        expect(m.oscillators).toBe(2);
        expect(vibrate.mock.calls).toEqual([[ORDER_FAILURE_VIBRATE]]);
    });

    it('送出前的檢查、結果未知、取消：不響；頁面在背景不響', () => {
        for (const err of [notStarted('風控鎖單中'), refused({ outcome: 'not_sent' }), Object.assign(new Error('timeout'), { mutationOutcomeUnknown: true }), null, 'x']) rejectionFeedback(err, stock);
        vi.stubGlobal('document', { visibilityState: 'hidden' });
        rejectionFeedback(refused(), stock);
        expect(cues()).toBe(0);
    });

    it('同一筆委託只響一次，回應和回報誰先到都一樣；另一筆、改刪單失敗照常響', async () => {
        await mount();
        rejectionFeedback(refused({ brokerRejected: true, orderId: 'o1' }), stock);
        await report();
        await report();
        expect(cues()).toBe(1);
        await report({ id: 'o2' });
        expect(cues()).toBe(2);
        rejectionFeedback(refused({ brokerRejected: true, orderId: 'o2' }), stock);
        expect(cues()).toBe(2);
        await report({ opType: 'Cancel' });
        expect(cues()).toBe(3);
    });

    it('回應沒有委託編號：短時間內同商品的一筆回報視為同一筆（連續月以實際商品比對）', async () => {
        vi.useFakeTimers();
        await mount();
        rejectionFeedback(refused(), { code: 'TXFR1', target_code: 'TXFL6' });
        await report({ code: '2317' });
        expect(cues()).toBe(2);
        await report({ code: 'TXFL6', id: 'o2' });
        expect(cues()).toBe(2);
        await report({ code: 'TXFL6', id: 'o3' });
        expect(cues()).toBe(3);
        rejectionFeedback(refused(), stock);
        vi.advanceTimersByTime(SAME_REJECTION_MS + 1);
        await report({ id: 'o4' });
        expect(cues()).toBe(5);
        vi.useRealTimers();
    });
});
