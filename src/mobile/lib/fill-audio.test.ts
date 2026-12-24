// 成交音效播放器：手勢解鎖只綁一次、解鎖不出聲（靜音 buffer）、開關與頁面隱藏時不播、與桌面 playDeal 同音色
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ sound: true, contexts: [] as FakeAudioContext[] }));
vi.mock('../../lib/sounds', () => ({ soundEnabled: () => m.sound, setSoundEnabled: (on: boolean) => { m.sound = on; } }));

type FakeAudioContext = InstanceType<ReturnType<typeof makeAudioContext>>;

function makeAudioContext() {
    return class FakeAudioContext {
        state: 'suspended' | 'running' = 'suspended';
        currentTime = 0;
        destination = {};
        oscillators: { type: string; freq: number }[] = [];
        bufferSources = 0;
        resumeCalls = 0;
        resumeResult: 'running' | 'suspended' = 'running';
        constructor() { m.contexts.push(this); }
        resume() {
            this.resumeCalls++;
            // 與瀏覽器相同：state 在 promise 完成後才改變
            return Promise.resolve().then(() => { this.state = this.resumeResult; });
        }
        createBuffer() { return {}; }
        createBufferSource() {
            this.bufferSources++;
            return { buffer: null as unknown, connect: () => undefined, start: () => undefined };
        }
        createOscillator() {
            const osc = { type: '', frequency: { value: 0 }, connect: (g: unknown) => g, start: () => undefined, stop: () => { this.oscillators.push({ type: osc.type, freq: osc.frequency.value }); } };
            return osc;
        }
        createGain() {
            const ramp = () => undefined;
            return { gain: { setValueAtTime: ramp, linearRampToValueAtTime: ramp, exponentialRampToValueAtTime: ramp }, connect: (d: unknown) => d };
        }
    };
}

import { armFillAudioUnlock, playAlertSound, playFillSound, RESUME_GRACE_MS, resetFillAudioForTest, setAlertSoundNeeded, unlockFillAudio } from './fill-audio';
import { resetMobileDeviceSettingsForTest, setMobileDeviceSettings } from './mobile-device-settings';

const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0));

function spyTarget() {
    const target = new EventTarget();
    const add = vi.spyOn(target, 'addEventListener');
    const remove = vi.spyOn(target, 'removeEventListener');
    return { target, add, remove };
}

beforeEach(() => {
    m.sound = true;
    m.contexts = [];
    vi.stubGlobal('AudioContext', makeAudioContext());
    vi.stubGlobal('document', { visibilityState: 'visible' });
});
afterEach(() => {
    resetFillAudioForTest();
    vi.unstubAllGlobals();
});

describe('gesture unlock', () => {
    it('binds pointerdown/touchend/click once even when armed repeatedly', () => {
        const { target, add } = spyTarget();
        armFillAudioUnlock(target);
        armFillAudioUnlock(target);
        armFillAudioUnlock(target);
        const types = add.mock.calls.map(c => c[0]);
        expect(types.sort()).toEqual(['click', 'pointerdown', 'touchend']);
    });

    it('first gesture resumes the context with a silent buffer (no oscillator) and removes the listeners', async () => {
        const { target, remove } = spyTarget();
        armFillAudioUnlock(target);
        target.dispatchEvent(new Event('touchend'));
        await flush();
        expect(m.contexts).toHaveLength(1);
        const ac = m.contexts[0]!;
        expect(ac.resumeCalls).toBe(1);
        expect(ac.bufferSources).toBe(1);
        expect(ac.oscillators).toHaveLength(0);
        expect(remove.mock.calls.map(c => c[0]).sort()).toEqual(['click', 'pointerdown', 'touchend']);
        // 之後的手勢不再處理
        target.dispatchEvent(new Event('click'));
        expect(ac.bufferSources).toBe(1);
    });

    it('keeps listening while the context stays suspended, then unlocks on a later gesture', async () => {
        const Base = makeAudioContext();
        vi.stubGlobal('AudioContext', class extends Base { resumeResult = 'suspended' as const; });
        const { target, remove } = spyTarget();
        armFillAudioUnlock(target);
        target.dispatchEvent(new Event('touchend'));
        await flush();
        expect(m.contexts[0]!.state).toBe('suspended');
        expect(remove).not.toHaveBeenCalled();
        m.contexts[0]!.resumeResult = 'running';
        target.dispatchEvent(new Event('click'));
        await flush();
        expect(m.contexts).toHaveLength(1);
        expect(remove).toHaveBeenCalledTimes(3);
    });

    it('does not create a context while sound is off', () => {
        m.sound = false;
        expect(unlockFillAudio()).toBe(false);
        expect(m.contexts).toHaveLength(0);
    });
});

describe('playAlertSound', () => {
    it('三聲同音高的短音，和成交、失敗都不同；成交音效關閉時照樣可以響', async () => {
        m.sound = false;
        expect(unlockFillAudio(true)).toBe(false);
        await flush();
        expect(playAlertSound()).toBe(true);
        const notes = m.contexts[0]!.oscillators;
        expect(notes).toHaveLength(3);
        expect(new Set(notes.map(n => n.freq)).size).toBe(1);
        expect(notes[0]!.type).toBe('square');
    });
    it('有提醒時才為它解鎖；自己的開關關閉時不響、不解鎖', async () => {
        m.sound = false;
        const { target } = spyTarget();
        armFillAudioUnlock(target);
        target.dispatchEvent(new Event('click'));
        expect(m.contexts).toHaveLength(0);
        setAlertSoundNeeded(true);
        target.dispatchEvent(new Event('click'));
        expect(m.contexts).toHaveLength(1);
        await flush();
        setMobileDeviceSettings({ alertSound: false });
        expect(playAlertSound()).toBe(false);
        expect(unlockFillAudio(true)).toBe(false);
        resetMobileDeviceSettingsForTest();
    });
});

describe('playFillSound', () => {
    it('plays the desktop playDeal timbre: 880 Hz then 1320 Hz sine', async () => {
        unlockFillAudio();
        await flush();
        expect(playFillSound()).toBe(true);
        expect(m.contexts[0]!.oscillators).toEqual([{ type: 'sine', freq: 880 }, { type: 'sine', freq: 1320 }]);
    });

    it('is silent when the shared sound switch is off', () => {
        m.sound = false;
        expect(playFillSound()).toBe(false);
        expect(m.contexts).toHaveLength(0);
    });

    it('is silent while the page is hidden', () => {
        vi.stubGlobal('document', { visibilityState: 'hidden' });
        expect(playFillSound()).toBe(false);
        expect(m.contexts).toHaveLength(0);
    });

    it('re-arms the unlock listeners when the context is not running (iOS after background)', () => {
        const win = spyTarget();
        vi.stubGlobal('window', win.target);
        // M-PLAT-5：非 running 時不立即排程，回傳 false
        expect(playFillSound()).toBe(false);
        expect(m.contexts[0]!.resumeCalls).toBe(1);
        expect(win.add.mock.calls.map(c => c[0]).sort()).toEqual(['click', 'pointerdown', 'touchend']);
    });

    // M-PLAT-5：suspended 的 context 上排程的音效會在之後無關的觸控解鎖時補響，誤導使用者「剛剛成交」
    it('does not schedule tones on a suspended context; a much later unlock does not replay the fill', async () => {
        const Base = makeAudioContext();
        // 手勢外 resume 不會成功（iOS）
        vi.stubGlobal('AudioContext', class extends Base { resumeResult = 'suspended' as const; });
        const win = spyTarget();
        vi.stubGlobal('window', win.target);
        let clock = 0;
        vi.stubGlobal('performance', { now: () => clock });
        expect(playFillSound()).toBe(false);
        expect(playFillSound()).toBe(false);
        await flush();
        const ac = m.contexts[0]!;
        expect(ac.oscillators).toHaveLength(0);
        // 幾分鐘後使用者觸控畫面 → 解鎖成功，但不應補響先前的成交音
        clock = 5 * 60_000;
        ac.resumeResult = 'running';
        win.target.dispatchEvent(new Event('touchend'));
        await flush();
        expect(ac.state).toBe('running');
        expect(ac.oscillators).toHaveLength(0);
    });

    it('plays once resume completes within the grace window (preview: unlock then play in the same click)', async () => {
        let clock = 0;
        vi.stubGlobal('performance', { now: () => clock });
        unlockFillAudio();
        expect(playFillSound()).toBe(false);
        clock = RESUME_GRACE_MS - 1;
        await flush();
        expect(m.contexts[0]!.oscillators).toEqual([{ type: 'sine', freq: 880 }, { type: 'sine', freq: 1320 }]);
    });

    it('skips the tone when resume completes after the grace window', async () => {
        let clock = 0;
        vi.stubGlobal('performance', { now: () => clock });
        expect(playFillSound()).toBe(false);
        clock = RESUME_GRACE_MS + 1;
        await flush();
        expect(m.contexts[0]!.state).toBe('running');
        expect(m.contexts[0]!.oscillators).toHaveLength(0);
    });

    it('returns false without Web Audio', () => {
        vi.stubGlobal('AudioContext', undefined);
        expect(playFillSound()).toBe(false);
    });
});
