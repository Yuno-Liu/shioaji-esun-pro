// src/mobile/components/watch-list-sheet.tsx — 自選清單名稱面板：新增清單、重新命名目前清單（設計規格 §7.2）
//
// - 名稱先去頭尾空白；空白、與其他清單同名都不送出（重新命名時不和自己比）。
// - 送出由父層處理：新增＝useMobileWatchlist().createList（失敗丟錯）；重新命名＝renameCurrentList
//   （回傳 false＝被拒或失敗，面板保持開啟、顯示原因；注意改名會換清單 id）。成功才關閉面板。
// - 改名沒有收到結果時，伺服器上可能已有新名稱的清單；用同樣的名稱再存一次由 hook 接著完成，所以那個名稱不當成重複擋下。
// - 列大小（lib/watch-prefs）以清單 id 為鍵：改名換 id 後帶到新的 id。
// - 只做清單管理，不會下單。

import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { getWatchDensity, setWatchDensity } from '../lib/watch-prefs';
import { useOptionalMobileWatchlist } from '../lib/watchlist-context';
import { button } from '../styles/controls.css';
import * as styles from '../styles/watchlist.css';
import { InlineNote } from '../ui/inline-note';
import { BottomSheet } from './bottom-sheet';

/** 改名沒有完成；確切原因（結果未確認、名稱重複、清單載入中）由 hook 的通知說明 */
export const RENAME_UNFINISHED = '改名還沒有完成，原因請看通知。通知寫「清單名稱重複」時，請換一個名稱；其他情況名稱不用改，再按一次「儲存」。';

/** 清單名稱長度上限（字元） */
export const LIST_NAME_MAX = 20;

export type ListNameCheck = { ok: true; name: string } | { ok: false; error: string };

/** 檢查清單名稱：去頭尾空白後不可空白、不可與其他清單同名（current＝重新命名時目前的名稱，不算重複） */
export function checkListName(raw: string, names: readonly string[], current?: string): ListNameCheck {
    const name = raw.trim();
    if (!name) return { ok: false, error: '請輸入清單名稱' };
    if (name !== current && names.includes(name)) return { ok: false, error: `已有名為「${name}」的清單` };
    return { ok: true, name };
}

/** 沒有完成的改名（清單 id 與新名稱）。放在模組層：離開自選頁再回來也能接著做，和 hook 的記錄一樣 */
let unfinished: { id: string | undefined; name: string } | null = null;
export const resetWatchListSheetForTest = () => { unfinished = null; };

export interface WatchListSheetProps {
    /** null：關閉 */
    mode: 'create' | 'rename' | null;
    /** 目前清單名稱（重新命名的初始值） */
    currentName: string;
    /** 所有清單名稱（重複檢查） */
    names: readonly string[];
    /** 清單結構更新中：停用送出 */
    busy: boolean;
    onCreate: (name: string) => Promise<void>;
    onRename: (name: string) => Promise<boolean>;
    onClose: () => void;
}

export function WatchListSheet({ mode, currentName, names, busy, onCreate, onRename, onClose }: WatchListSheetProps) {
    const [value, setValue] = useState('');
    const [error, setError] = useState<string | null>(null);
    const [saving, setSaving] = useState(false);
    const mounted = useRef(true);
    useEffect(() => () => { mounted.current = false; }, []);
    const [shownMode, setShownMode] = useState<'create' | 'rename'>('create');

    // 每次開啟重設內容（關閉動畫期間保留上一次的標題）
    useEffect(() => {
        if (!mode) return;
        setShownMode(mode);
        setValue(mode === 'rename' ? currentName : '');
        setError(null);
        setSaving(false);
        // currentName 只在開啟當下取用
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [mode]);

    // 改名成功後 hook 切到新 id 的清單（可能晚於 onRename 完成才重繪）：以新名稱確認是同一份，把列大小帶過去
    const wl = useOptionalMobileWatchlist();
    const listId = wl?.activeListId;
    const listName = wl?.serverLists.find(l => l.id === listId)?.name;
    const renaming = useRef<{ id: string; name: string } | null>(null);
    useLayoutEffect(() => {
        const from = renaming.current;
        if (!from || !listId || listId === from.id) return;
        renaming.current = null;
        if (listName === from.name) setWatchDensity(listId, getWatchDensity(from.id));
    }, [listId, listName]);

    const rename = shownMode === 'rename';
    const submit = async (e?: FormEvent) => {
        e?.preventDefault();
        if (saving || busy || !mode) return;
        const again = rename && unfinished?.id === listId && unfinished?.name === value.trim();
        const check = checkListName(value, again ? [] : names, rename ? currentName : undefined);
        if (!check.ok) {
            setError(check.error);
            return;
        }
        if (rename && check.name === currentName) {
            onClose();
            return;
        }
        setSaving(true);
        setError(null);
        renaming.current = rename && listId ? { id: listId, name: check.name } : null;
        try {
            const ok = rename ? await onRename(check.name) : (await onCreate(check.name), true);
            if (rename) unfinished = ok ? null : { id: listId, name: check.name };
            if (!mounted.current) return;
            if (ok) {
                onClose();
            } else {
                renaming.current = null;
                setError(RENAME_UNFINISHED);
            }
        } catch (err) {
            if (mounted.current) setError(`${rename ? '重新命名' : '新增清單'}失敗：${err instanceof Error && err.message ? err.message : '請稍後再試'}`);
        } finally {
            if (mounted.current) setSaving(false);
        }
    };

    const label = rename ? '清單名稱' : '新清單名稱';
    return (
        <BottomSheet open={mode !== null} onClose={onClose} title={rename ? '重新命名清單' : '新增自選清單'} testId='watch-list-sheet'>
            <form className={styles.listForm} onSubmit={e => void submit(e)} noValidate>
                <input
                    className={styles.searchInput}
                    type='text'
                    enterKeyHint='done'
                    autoComplete='off'
                    autoCorrect='off'
                    spellCheck={false}
                    placeholder='例如：半導體、觀察中'
                    aria-label={label}
                    aria-invalid={error ? true : undefined}
                    value={value}
                    maxLength={LIST_NAME_MAX}
                    onChange={e => {
                        setValue(e.target.value);
                        if (error) setError(null);
                    }}
                    data-testid='watch-list-name-input'
                />
                {error && <InlineNote tone='danger' role='alert' testId='watch-list-name-error'>{error}</InlineNote>}
                <p className={styles.listFormNote}>自選清單與桌面共用。</p>
                <button
                    type='submit'
                    className={button.primary}
                    disabled={saving || busy}
                    data-testid='watch-list-name-submit'
                >
                    {saving ? (rename ? '儲存中…' : '建立中…') : rename ? '儲存' : '建立'}
                </button>
            </form>
        </BottomSheet>
    );
}
