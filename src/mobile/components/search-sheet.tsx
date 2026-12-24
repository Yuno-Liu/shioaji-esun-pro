// src/mobile/components/search-sheet.tsx — 商品搜尋面板（規格 §6.1；設計規格 §7.2）
//
// - searchProducts(query, 10)：輸入以 SEARCH_DEBOUNCE_MS debounce；新的輸入會 abort 前一次查詢（signal），
//   晚到的舊結果不會蓋掉新結果（hooks/use-product-search.ts，與交易頁切換商品面板共用）。
// - 還沒輸入時顯示「最近查看」（lib/recent-codes，本機紀錄；資料與列樣式同交易頁切換商品面板），點一列開交易頁，不發請求。
// - 每筆結果可「加入自選」（由父層呼叫 useWatchlist().addSymbol）或直接開交易頁。
// - 只做查詢與導覽，不會下單。
// - 美股（輸入英文字母開頭時併入結果）：以商品鍵（product-key.ts suggestionKey：US:AAPL）判斷「已在自選」、開交易頁與記錄訊息；
//   畫面顯示 AAPL，第二行種類後加「美股」。
// - 版面：面板 large；搜尋框在 body 內 position: sticky; top: 0（不透明、不模糊）；結果列與自選列同樣式
//   （代碼 headline＋名稱、第二行種類），列尾「加入自選／已在自選」與「交易」晶片（沿用 ui/chip.css 外觀，
//   按鈕文字節點恰為標籤）。

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { isUsIndexKey } from '../../lib/contract-key';
import type { ProductSuggestion } from '../../lib/product-search';
import { securityTypeText, suggestionSubText, useProductSearch } from '../hooks/use-product-search';
import { displayCode, isUsKey, suggestionKey } from '../lib/product-key';
import { loadRecentCodes } from '../lib/recent-codes';
import { focusRing, pressable, pressableRow } from '../styles/primitives.css';
import * as sw from '../styles/trade-switch.css';
import * as styles from '../styles/watchlist.css';
import { chip } from '../ui/chip.css';
import { InlineNote } from '../ui/inline-note';
import { BottomSheet } from './bottom-sheet';

// debounce 與上限沿用共用 hook（交易頁切換商品面板同一套）；保留從這裡匯出
export { SEARCH_DEBOUNCE_MS, SEARCH_LIMIT } from '../hooks/use-product-search';

export interface SearchSheetProps {
    open: boolean;
    onClose: () => void;
    /** 目前自選清單已有的商品鍵（台股代碼、美股 US:CODE；顯示「已在自選」） */
    watchedCodes: ReadonlySet<string>;
    /** false：清單載入中或更新中，暫不能加入 */
    canAdd: boolean;
    /** 加入自選；失敗時丟出錯誤（訊息會顯示在該列） */
    onAdd: (suggestion: ProductSuggestion) => Promise<void>;
    /** 開啟交易頁（商品鍵） */
    onOpenTrade: (code: string) => void;
}

export function SearchSheet({ open, onClose, watchedCodes, canAdd, onAdd, onOpenTrade }: SearchSheetProps) {
    const [query, setQuery] = useState('');
    const { results, status } = useProductSearch(query, open);
    const [adding, setAdding] = useState<string | null>(null);
    const [messages, setMessages] = useState<Record<string, string>>({});
    const recentTitle = useId();
    // 開啟時讀一次
    const recent = useMemo(() => (open ? loadRecentCodes() : []), [open]);
    const mounted = useRef(true);
    useEffect(() => () => { mounted.current = false; }, []);

    // 關閉時清空，下次開啟是乾淨的搜尋
    useEffect(() => {
        if (open) return;
        setQuery('');
        setMessages({});
        setAdding(null);
    }, [open]);

    const add = async (s: ProductSuggestion) => {
        if (adding) return;
        const key = suggestionKey(s);
        setAdding(key);
        setMessages(m => ({ ...m, [key]: '' }));
        try {
            await onAdd(s);
        } catch (e) {
            if (mounted.current) setMessages(m => ({ ...m, [key]: e instanceof Error && e.message ? e.message : '加入自選失敗，請稍後再試' }));
        } finally {
            if (mounted.current) setAdding(null);
        }
    };

    const chipClass = `${chip} ${pressable} ${focusRing} ${styles.resultChip}`;

    return (
        <BottomSheet open={open} onClose={onClose} title='搜尋商品' testId='search-sheet' detent='large'>
            <div className={styles.searchBar}>
                <input
                    className={styles.searchInput}
                    type='search'
                    inputMode='search'
                    enterKeyHint='search'
                    autoComplete='off'
                    autoCorrect='off'
                    autoCapitalize='off'
                    spellCheck={false}
                    placeholder='代碼或名稱，例如 2330、台積電、台指期'
                    aria-label='搜尋商品'
                    value={query}
                    maxLength={40}
                    onChange={e => setQuery(e.target.value)}
                    data-testid='search-input'
                />
            </div>
            {!query.trim() && recent.length > 0 && (
                <section aria-labelledby={recentTitle}>
                    <h3 id={recentTitle} className={sw.sectionTitle}>最近查看</h3>
                    <ul className={styles.resultList} data-testid='search-recent'>
                        {recent.map(r => {
                            const code = displayCode(r.code);
                            return (
                                <li key={r.code} className={styles.resultItem}>
                                    <div className={styles.resultRow}>
                                        <button
                                            type='button'
                                            className={`${styles.resultMain} ${pressableRow}`}
                                            onClick={() => onOpenTrade(r.code)}
                                            aria-label={`開啟 ${code}${r.name ? ` ${r.name}` : ''} 交易頁`}
                                            data-testid='search-recent-item'
                                        >
                                            <span className={styles.rowTitleLine}>
                                                <span className={styles.rowCode}>{code}</span>
                                                {r.name && <span className={styles.resultName}>{r.name}</span>}
                                            </span>
                                            <span className={styles.rowSub}>
                                                {isUsKey(r.code) ? (isUsIndexKey(r.code) ? '美股指數' : '美股') : securityTypeText(r.securityType)}
                                            </span>
                                        </button>
                                    </div>
                                </li>
                            );
                        })}
                    </ul>
                </section>
            )}
            {status === 'loading' && <p className={styles.searchStatus} role='status'>搜尋中…</p>}
            {status === 'error' && <p className={styles.searchStatus} role='status'>搜尋失敗，請稍後再試。</p>}
            {status === 'done' && results.length === 0 && <p className={styles.searchStatus} role='status'>找不到符合的商品。</p>}
            {results.length > 0 && (
                <ul className={styles.resultList} data-testid='search-results'>
                    {results.map(s => {
                        const key = suggestionKey(s);
                        const us = s.region === 'US';
                        const watched = watchedCodes.has(key);
                        const message = messages[key];
                        return (
                            <li key={`${s.security_type}:${s.exchange}:${s.code}`} className={styles.resultItem} data-testid='search-result'>
                                <div className={styles.resultRow}>
                                    <button
                                        type='button'
                                        className={`${styles.resultMain} ${pressableRow}`}
                                        onClick={() => onOpenTrade(key)}
                                        aria-label={`開啟 ${s.code} ${s.name} 交易頁`}
                                    >
                                        <span className={styles.rowTitleLine}>
                                            <span className={styles.rowCode}>{s.code}</span>
                                            <span className={styles.resultName}>{s.name}</span>
                                        </span>
                                        <span className={styles.rowSub}>{us ? `${suggestionSubText(s)} · 美股` : suggestionSubText(s)}</span>
                                    </button>
                                    <button
                                        type='button'
                                        className={chipClass}
                                        disabled={watched || !canAdd || adding !== null}
                                        aria-label={watched ? `${s.code} 已在自選` : adding === key ? `${s.code} 加入中` : `${s.code} 加入自選`}
                                        onClick={() => void add(s)}
                                        data-testid='search-add'
                                    >
                                        {watched ? '已在自選' : adding === key ? '加入中…' : '加入自選'}
                                    </button>
                                    <button
                                        type='button'
                                        className={chipClass}
                                        aria-label={`${s.code} ${us ? '看盤' : '交易'}`}
                                        onClick={() => onOpenTrade(key)}
                                        data-testid='search-trade'
                                    >
                                        {us ? '看盤' : '交易'}
                                    </button>
                                </div>
                                {message && (
                                    <div className={styles.resultMessage}>
                                        <InlineNote tone='warn' role='alert'>{message}</InlineNote>
                                    </div>
                                )}
                            </li>
                        );
                    })}
                </ul>
            )}
            {!canAdd && results.length > 0 && <p className={styles.searchStatus}>自選清單載入或更新中，稍後才能加入。</p>}
        </BottomSheet>
    );
}
