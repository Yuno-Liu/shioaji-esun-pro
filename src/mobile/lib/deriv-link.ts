// src/mobile/lib/deriv-link.ts — 「股期・權證」面板在首屏需要的最小部分：哪一檔股票的面板開著
//
// 放在這裡（不是交易頁的 state）：面板第一次開啟要等模組載入，這段時間上一檔／下一檔也要知道有面板要開
// （hooks/use-symbol-nav.ts），換商品、離開交易頁時由殼層關掉（hooks/use-symbol-sheets.ts）。

let view: string | null = null;
const listeners = new Set<() => void>();

function set(next: string | null): void {
    if (view === next) return;
    view = next;
    listeners.forEach(l => l());
}

/** code：標的股票 */
export const openDerivSheet = (code: string): void => set(code);
export const closeDerivSheet = (): void => set(null);
/** 面板開著的股票；沒有開時 null（還在載入也算開著） */
export const getDerivSheet = (): string | null => view;
export function subscribeDerivSheet(listener: () => void): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}
