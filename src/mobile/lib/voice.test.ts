// 手機語音播報：切到背景就停、手勢內解鎖一次、只用本機中文語音
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
    paused: vi.fn(), stop: vi.fn(), urgent: vi.fn(),
    voices: [] as { uri: string; name: string; lang: string }[],
    watchers: new Set<() => void>(),
    available: true,
}));
vi.mock('../../lib/broadcast/broadcast-hub', () => ({ setBroadcastPaused: m.paused, stopBroadcast: m.stop, broadcastUrgent: m.urgent }));
vi.mock('../../lib/tts', () => ({
    getTtsEngine: () => ({
        available: m.available,
        listVoices: () => m.voices,
        subscribeVoices: (fn: () => void) => { m.watchers.add(fn); return () => m.watchers.delete(fn); },
    }),
}));

import { previewVoice, resetVoiceForTest, startVoice, watchVoiceProblem } from './voice';

const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
const synth = { speak: vi.fn(), getVoices: vi.fn(() => [] as unknown[]) };
const win = Object.assign(new EventTarget(), {
    speechSynthesis: synth,
    SpeechSynthesisUtterance: class { volume = 1; voice: unknown; constructor(public text: string) {} },
});
const setVisible = (state: 'visible' | 'hidden') => { doc.visibilityState = state; doc.dispatchEvent(new Event('visibilitychange')); };

beforeEach(() => {
    vi.stubGlobal('document', doc);
    vi.stubGlobal('window', win);
    doc.visibilityState = 'visible';
    resetVoiceForTest();
    m.available = true;
    m.voices = [];
    for (const f of [m.paused, m.stop, m.urgent, synth.speak]) f.mockClear();
    synth.getVoices.mockReturnValue([{ lang: 'zh-TW', localService: false }, { lang: 'en-US', localService: true }, { lang: 'zh-TW', localService: true, id: 'local' }]);
});
afterEach(() => vi.unstubAllGlobals());

describe('voice', () => {
    it('切到背景就暫停並清掉排隊的句子，回前景恢復；停止後不再監聽', () => {
        const stop = startVoice();
        expect(m.paused).toHaveBeenLastCalledWith(false);
        expect(m.stop).not.toHaveBeenCalled();
        setVisible('hidden');
        expect(m.paused).toHaveBeenLastCalledWith(true);
        expect(m.stop).toHaveBeenCalledTimes(1);
        setVisible('visible');
        expect(m.paused).toHaveBeenLastCalledWith(false);
        stop();
        m.paused.mockClear();
        setVisible('hidden');
        expect(m.paused).not.toHaveBeenCalled();
    });

    it('第一次觸控念一句無聲的本機語音，只做一次；不用雲端語音', () => {
        const stop = startVoice();
        win.dispatchEvent(new Event('touchend'));
        win.dispatchEvent(new Event('click'));
        expect(synth.speak).toHaveBeenCalledTimes(1);
        expect(synth.speak.mock.calls[0]![0]).toMatchObject({ volume: 0, voice: { id: 'local' } });
        stop();
    });

    it('沒有本機中文語音：觸控時不念任何東西', () => {
        synth.getVoices.mockReturnValue([{ lang: 'zh-TW', localService: false }]);
        const stop = startVoice();
        win.dispatchEvent(new Event('touchend'));
        expect(synth.speak).not.toHaveBeenCalled();
        stop();
    });

    it('試聽用急件念一句', () => {
        previewVoice();
        expect(m.urgent).toHaveBeenCalledWith('語音播報測試');
    });

    it('語音清單晚到時更新可用狀態；瀏覽器不支援時說明', () => {
        const seen: (string | null)[] = [];
        const off = watchVoiceProblem(p => seen.push(p));
        m.voices = [{ uri: 'a', name: 'a', lang: 'zh-TW' }];
        m.watchers.forEach(fn => fn());
        expect(seen[0]).toContain('找不到裝置內建的中文語音');
        expect(seen.at(-1)).toBeNull();
        off();
        expect(m.watchers.size).toBe(0);
        m.available = false;
        watchVoiceProblem(p => seen.push(p))();
        expect(seen.at(-1)).toContain('不支援');
    });
});
