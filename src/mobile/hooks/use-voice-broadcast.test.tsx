// 語音播報的啟停：預設關不下載；開啟才啟動、關閉就停止；載入失敗回前景再試
import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ stop: vi.fn(), start: vi.fn() }));
vi.mock('../lib/voice', () => ({ startVoice: () => { m.start(); return m.stop; } }));

import { getBroadcastSettings, setBroadcastSettings } from '../../lib/broadcast/broadcast-settings';
import { setVoiceEnabled, useVoiceBroadcast } from './use-voice-broadcast';

const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
let view: ReactTestRenderer | undefined;
function Probe() { useVoiceBroadcast(); return null; }
const settle = () => act(async () => { await vi.dynamicImportSettled(); });

beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('document', doc);
    setBroadcastSettings({ enabled: false, dealEnabled: false, noticeEnabled: false });
    m.start.mockClear();
    m.stop.mockClear();
});
afterEach(async () => {
    await act(async () => view?.unmount());
    view = undefined;
    vi.unstubAllGlobals();
});

it('開啟才啟動、關閉就停止；關閉只關總開關', async () => {
    await act(async () => { view = create(createElement(Probe)); });
    await settle();
    expect(m.start).not.toHaveBeenCalled();
    await act(async () => setVoiceEnabled(true));
    await settle();
    expect(m.start).toHaveBeenCalledTimes(1);
    await act(async () => { doc.dispatchEvent(new Event('visibilitychange')); });
    expect(m.start).toHaveBeenCalledTimes(1); // 已啟動：回前景不重複
    await act(async () => setVoiceEnabled(false));
    expect(m.stop).toHaveBeenCalledTimes(1);
    expect(getBroadcastSettings()).toMatchObject({ enabled: false, dealEnabled: true });
});
