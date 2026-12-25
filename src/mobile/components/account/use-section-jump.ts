// src/mobile/components/account/use-section-jump.ts — 從其他畫面跳來時捲到帳戶頁的區塊並聚焦（lib/account-jump.ts）
import { useLayoutEffect } from 'react';
import { onAccountJump, takeAccountJump } from '../../lib/account-jump';

/** id 的區塊掛載時、或已在帳戶頁時收到跳轉：捲動並聚焦（延到微任務：殼層 ScrollRestorer 同一次提交會還原捲動位置） */
export function useSectionJump(id: string): void {
    useLayoutEffect(() => {
        let cancelled = false;
        const run = () => queueMicrotask(() => {
            if (cancelled || !takeAccountJump(id) || typeof document === 'undefined') return;
            const el = document.getElementById(id);
            if (!el) return;
            if (typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'start' });
            el.focus({ preventScroll: true });
        });
        run();
        const stop = onAccountJump(run);
        return () => {
            cancelled = true;
            stop();
        };
    }, [id]);
}
