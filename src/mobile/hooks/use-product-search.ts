// src/mobile/hooks/use-product-search.ts — 商品搜尋（debounce＋取消舊查詢；規格 §6.1）
//
// 自選的搜尋面板（search-sheet.tsx）與交易頁的切換商品面板（trade-switch-sheet.tsx）共用：
// - 輸入停頓 SEARCH_DEBOUNCE_MS 才以 searchProducts(q, SEARCH_LIMIT, { signal }) 查詢；
// - 新的輸入（或關閉、清空）會 abort 前一次查詢，晚到的舊結果不會蓋掉新結果；
// - 關閉或查詢字串為空白時回到 idle、清空結果，不發查詢。
// - paused（例如面板退場中：內容凍結、畫面還看得到）：只取消 debounce 計時與進行中的查詢，不發新查詢，
//   結果與狀態維持原樣（退場中的畫面不變回空白，晚到的結果也不會換掉它）。
// - 美股（比照桌面 src/hooks/use-product-search.ts）：輸入像美股代碼（英文字母開頭）時才 ensureUsContracts() 載入美股代碼清單
//   （約 1.3 萬檔、回應約 1.15 MB，不進首屏）；清單就緒（subscribeUsContracts）後以同一查詢重查，searchProducts 會併入美股列。
// - 美股指數（COMP、那斯達克；34 檔的清單）：比照桌面，輸入含非數字時才 ensureUsIndices()，就緒後重查。
// - 美股公司名稱（蘋果、apple）：比照桌面，輸入中文或 2 字以上英文時才讀 shioaji-data 的名稱（公司分頁同一個來源，
//   依 manifest 快取）；命中名稱才載入美股清單。讀不到名稱時只是查不到中文名，代碼與內建英文名照常。

import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { useProductNamesVersion } from '../../hooks/use-product-names-version';
import { useProductCatalogVersion } from '../../lib/product-catalog-version';
import { searchProducts, type ProductSuggestion } from '../../lib/product-search';
import { loadStockCatalog } from '../../lib/stock-index';
import { ensureUsContracts, subscribeUsContracts, usCatalogStatus } from '../../lib/us/us-contracts';
import { ensureUsIndices, subscribeUsIndices, usIndexCatalogStatus } from '../../lib/us/us-indices';
import { ensureUsNames, hasUsNameHit, subscribeUsNames, usNamesVersion, wantsUsNameData } from '../../lib/us/us-names';

/** 輸入停頓多久才查詢（ms） */
export const SEARCH_DEBOUNCE_MS = 250;
/** 每次查詢的結果上限（規格 §6.1） */
export const SEARCH_LIMIT = 10;

export type SearchStatus = 'idle' | 'loading' | 'done' | 'error';

/** 像美股代碼：英文字母開頭（與上游 lib/product-search looksLikeUsCode 相同；在這裡判斷，不必為了它多讀上游搜尋模組的匯出） */
export function looksLikeUsQuery(raw: string): boolean {
    return /^[A-Za-z][A-Za-z0-9.-]{0,9}$/.test(raw.trim());
}

const usCatalogReady = () => usCatalogStatus() === 'ready';
const usIndexReady = () => usIndexCatalogStatus() === 'ready';

const TYPE_TEXT: Record<string, string> = { STK: '股票', FUT: '期貨', OPT: '選擇權', IND: '指數', WRT: '權證' };

/** 商品種類文字（未知種類原樣） */
export function securityTypeText(type: string | null | undefined): string {
    return type ? TYPE_TEXT[type] ?? type : '';
}

/** 結果列第二行：種類 · 細節（例如「股票 · 上市」） */
export function suggestionSubText(s: Pick<ProductSuggestion, 'security_type' | 'detail'>): string {
    return [securityTypeText(s.security_type), s.detail].filter(Boolean).join(' · ');
}

export function useProductSearch(
    query: string,
    active: boolean,
    options?: { paused?: boolean },
): { results: ProductSuggestion[]; status: SearchStatus } {
    const [results, setResults] = useState<ProductSuggestion[]>([]);
    const [status, setStatus] = useState<SearchStatus>('idle');
    const paused = options?.paused === true;
    // 上游搜尋（2026-11 同步）：商品目錄或名稱目錄改版時，進行中的查詢會失敗並要求重新搜尋；版本一變就自動重查
    const catalogVersion = useProductCatalogVersion();
    const namesVersion = useProductNamesVersion();
    // 美股代碼清單：第一次輸入像美股代碼的字時才載入（載入中重複呼叫共用同一個請求），就緒後重查
    const usReady = useSyncExternalStore(subscribeUsContracts, usCatalogReady, usCatalogReady);
    const usNames = useSyncExternalStore(subscribeUsNames, usNamesVersion, usNamesVersion);
    const wantsNames = active && !paused && wantsUsNameData(query);
    useEffect(() => {
        if (wantsNames) void ensureUsNames();
    }, [wantsNames, query]);
    const nameHit = useMemo(() => active && !paused && hasUsNameHit(query), [active, paused, query, usNames]); // eslint-disable-line react-hooks/exhaustive-deps
    const wantsUs = active && !paused && (looksLikeUsQuery(query) || nameHit);
    useEffect(() => {
        if (wantsUs && !usReady) void ensureUsContracts().catch(() => undefined);
    }, [wantsUs, usReady]);

    const usIndicesReady = useSyncExternalStore(subscribeUsIndices, usIndexReady, usIndexReady);
    const wantsUsIndex = active && !paused && /[^\d\s]/.test(query.trim());
    useEffect(() => {
        if (wantsUsIndex && !usIndicesReady) void ensureUsIndices().catch(() => undefined);
    }, [wantsUsIndex, usIndicesReady]);

    // 開啟時預熱股票目錄（不帶 signal）：每次搜尋讀目錄有 1.2 秒期限，期限到會取消唯一的讀取者；
    // 預熱讓共享請求能完成並寫入快取，高延遲網路下名稱搜尋才不會一直失敗（同桌面頂欄 focus 時的預熱）
    useEffect(() => {
        if (active && !paused) void loadStockCatalog().catch(() => undefined);
    }, [active, paused]);

    useEffect(() => {
        // 暫停：上一次 effect 的 cleanup 已 clearTimeout＋abort；這裡不動結果與狀態
        if (paused) return;
        const q = query.trim();
        if (!active || !q) {
            setResults([]);
            setStatus('idle');
            return;
        }
        const controller = new AbortController();
        setStatus('loading');
        const timer = setTimeout(() => {
            searchProducts(q, SEARCH_LIMIT, { signal: controller.signal }).then(
                rows => {
                    if (controller.signal.aborted) return;
                    setResults(rows);
                    setStatus('done');
                },
                () => {
                    if (controller.signal.aborted) return;
                    setResults([]);
                    setStatus('error');
                },
            );
        }, SEARCH_DEBOUNCE_MS);
        return () => {
            clearTimeout(timer);
            controller.abort();
        };
    }, [query, active, paused, catalogVersion, namesVersion, usReady, usIndicesReady, usNames]);

    return { results, status };
}
