// src/mobile/hooks/use-voice-broadcast.ts — 殼層啟停語音播報（預設關；開啟時才下載 lib/voice.ts）
//
// 開關沿用桌面的語音播報設定（'sj-pro-broadcast'）：總開關與「成交／委託」都開才算開。
// 下載失敗（離線、剛換版）時在下次回到前景再試。

import { useEffect } from 'react';
import { setBroadcastSettings, useBroadcastSettings } from '../../lib/broadcast/broadcast-settings';

export const loadVoice = () => import('../lib/voice');

export function useVoiceEnabled(): boolean {
    const s = useBroadcastSettings();
    return s.enabled && s.dealEnabled;
}

/** 手機只提供成交／委託播報：關閉只關總開關，保留桌面勾選的其他項目 */
export function setVoiceEnabled(on: boolean): void {
    setBroadcastSettings(on ? { enabled: true, dealEnabled: true } : { enabled: false });
}

export function useVoiceBroadcast(): void {
    const enabled = useVoiceEnabled();
    useEffect(() => {
        if (!enabled) return undefined;
        let stop: (() => void) | null = null;
        let off = false;
        let loading = false;
        const load = () => {
            if (stop || loading || off) return;
            loading = true;
            loadVoice().then(
                v => { if (!off) stop = v.startVoice(); },
                (e: unknown) => { console.warn('[voice] 語音播報載入失敗，回到前景時再試', e); },
            ).finally(() => { loading = false; });
        };
        const onVisible = () => { if (document.visibilityState === 'visible') load(); };
        load();
        document.addEventListener('visibilitychange', onVisible);
        return () => {
            off = true;
            document.removeEventListener('visibilitychange', onVisible);
            stop?.();
        };
    }, [enabled]);
}
