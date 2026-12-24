// 條件單的延遲載入模組都不可載入觸價引擎與括號單（載入就會啟動瀏覽器端的觸價執行器）
import { expect, it, vi } from 'vitest';

const loaded = vi.hoisted(() => [] as string[]);
vi.mock('../../../lib/trigger-engine', () => { loaded.push('trigger-engine'); return {}; });
vi.mock('../../../lib/bracket', () => { loaded.push('bracket'); return {}; });
vi.mock('../../../lib/conditional/runtime', () => { loaded.push('conditional/runtime'); return {}; });
// 這兩個上游模組匯入時需要瀏覽器環境，本身不在檢查範圍
vi.mock('../../../hooks/use-stream', () => ({ useQuote: () => undefined }));
vi.mock('../../../lib/quote-ownership', () => ({ pinQuote: () => () => undefined }));

it('清單、建立面板、背景讀取', async () => {
    vi.stubGlobal('window', new EventTarget());
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined, removeItem: () => undefined });
    await import('./cond-page');
    await import('./cond-wizard-sheet');
    await import('./cond-watch');
    expect(loaded).toEqual([]);
    vi.unstubAllGlobals();
}, 60_000); // 匯入整個條件單畫面：電腦忙的時候會超過預設的 5 秒
