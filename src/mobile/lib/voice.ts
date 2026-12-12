// src/mobile/lib/voice.ts — 手機語音播報（延遲載入；開啟過或進帳戶頁才下載）
//
// 沿用桌面的播報中樞（lib/broadcast：文案、佇列、去重、帳號與金額遮蔽），手機只開「成交／委託回報」，不訂閱任何行情。
// - 只在畫面可見時出聲：切到背景或鎖屏時清掉排隊的句子，期間的回報不念，回來也不補念。
// - 只用本機語音（引擎規則）：雲端語音會把委託內容送出，不使用。沒有本機中文語音時明講，不靜默。
// - iOS 必須在使用者手勢內呼叫過一次 speak() 才允許之後出聲：第一次觸控時念一句無聲的字。

import { broadcastUrgent, setBroadcastPaused, stopBroadcast } from '../../lib/broadcast/broadcast-hub';
import { getTtsEngine } from '../../lib/tts';

const UNLOCK_EVENTS = ['touchend', 'click'] as const;
const LISTEN_OPTS: AddEventListenerOptions = { capture: true, passive: true };

const hidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';

function localChineseVoice(): SpeechSynthesisVoice | null {
    try {
        return window.speechSynthesis.getVoices().find(v => v.localService === true && /^zh/i.test(v.lang)) ?? null;
    } catch {
        return null;
    }
}

let unlocked = false;

/** 在使用者手勢內呼叫：念一句無聲的本機語音取得播放許可（不發出聲音） */
export function unlockVoice(): void {
    if (unlocked) return;
    const voice = localChineseVoice();
    if (!voice) return;
    try {
        const warmup = new window.SpeechSynthesisUtterance(' ');
        warmup.volume = 0;
        warmup.voice = voice;
        window.speechSynthesis.speak(warmup);
        unlocked = true;
        for (const type of UNLOCK_EVENTS) window.removeEventListener(type, unlockVoice, LISTEN_OPTS);
    } catch {
        // 下一次手勢再試
    }
}

const applyVisibility = () => {
    const off = hidden();
    setBroadcastPaused(off);
    if (off) stopBroadcast();
};

/** 開始播報：掛上手勢解鎖與前景判斷。回傳停止函式 */
export function startVoice(): () => void {
    getTtsEngine();
    if (!unlocked) for (const type of UNLOCK_EVENTS) window.addEventListener(type, unlockVoice, LISTEN_OPTS);
    applyVisibility();
    document.addEventListener('visibilitychange', applyVisibility);
    return () => {
        for (const type of UNLOCK_EVENTS) window.removeEventListener(type, unlockVoice, LISTEN_OPTS);
        document.removeEventListener('visibilitychange', applyVisibility);
        stopBroadcast();
    };
}

/** 試聽（使用者點擊時） */
export function previewVoice(): void {
    unlockVoice();
    broadcastUrgent('語音播報測試');
}

/** 這個瀏覽器能不能念中文：null＝可以，字串＝原因 */
function voiceProblem(): string | null {
    const engine = getTtsEngine();
    if (!engine.available) return '此瀏覽器不支援語音播報。';
    return engine.listVoices().some(v => /^zh/i.test(v.lang)) ? null : '找不到裝置內建的中文語音，無法播報（請先在系統設定安裝中文語音）。';
}

/** 訂閱可用狀態：語音清單常晚到（voiceschanged），立即回呼一次目前結果 */
export function watchVoiceProblem(fn: (problem: string | null) => void): () => void {
    fn(voiceProblem());
    return getTtsEngine().subscribeVoices?.(() => fn(voiceProblem())) ?? (() => undefined);
}

export function resetVoiceForTest(): void {
    unlocked = false;
}
