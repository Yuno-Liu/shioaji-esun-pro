// src/mobile/components/cond/cond-action.tsx — 條件單寫入動作的共用流程（暫停、恢復、確認…）與結果說明
//
// - 進行中再按不會送第二次（busyRef 同步擋下）。
// - rejected／unreachable：確定沒有執行，顯示原因，可以再試。
// - unknownOutcome：可能已執行，**不重送**；先重新讀取目前狀態（refreshCond），讀到之前 unsure 為 true，畫面停用送出。
// - 送出中與 unsure 期間登記在 lib/unsettled.ts（不提示更新版本）；離開畫面後說明已經看不到，不再為 unsure 保留。

import { useCallback, useEffect, useRef, useState } from 'react';
import { condFailureText, type CondFailure, type CondResult } from '../../../cond/client/api';
import { applyPlanView, refreshCond, type CondSnapshot } from '../../../cond/client/store';
import type { ApiErrorCode, PlanView } from '../../../cond/core/model';
import { formatRoute } from '../../lib/hash-router';
import { trackUnsettled } from '../../lib/unsettled';
import { InlineNote } from '../../ui/inline-note';
import * as s from './cond.css';

export interface ActionNote {
    tone: 'info' | 'warn' | 'danger';
    text: string;
    /** 附「到委託頁查看」 */
    orders?: boolean;
}

/** 內容或狀態已經變了：拒絕後重新讀取 */
const RELOAD_CODES: ReadonlySet<ApiErrorCode> = new Set<ApiErrorCode>([
    'REV_CONFLICT', 'CONFIRM_EXPIRED', 'ENV_MISMATCH', 'BAD_STATE', 'ALREADY_DISPATCHED', 'NOT_FOUND', 'DIGEST_MISMATCH', 'BROWSER_CONFLICT',
]);
const isCurrent = (snap: CondSnapshot) => snap.connection === 'ok' && !snap.stale;

export const RECHECKED_TEXT = '沒有收到伺服器的確認。已重新讀取，請以畫面上目前的狀態為準，再決定要不要操作。';
export const UNSURE_TEXT = '沒有收到伺服器的確認，可能已經執行。目前還讀不到狀態，請先不要重複操作。';

export interface CondAction {
    busy: boolean;
    /** 結果不明而且還沒讀到目前狀態 */
    unsure: boolean;
    note: ActionNote | null;
    /** 失敗後改變：給 SlideToConfirm 重新啟用 */
    resetKey: number;
    setNote(note: ActionNote | null): void;
    recheck(): Promise<void>;
    run<T>(call: () => Promise<CondResult<T>>, onOk: (value: T) => ActionNote | null | void, onFail?: (f: CondFailure) => ActionNote | null | void): Promise<boolean>;
}

export function useCondAction(): CondAction {
    const [busy, setBusy] = useState(false);
    const [unsure, setUnsure] = useState(false);
    const [note, setNote] = useState<ActionNote | null>(null);
    const [resetKey, setResetKey] = useState(0);
    const lock = useRef(false);
    useEffect(() => (unsure ? trackUnsettled('cond', '') : undefined), [unsure]);

    const recheck = useCallback(async () => {
        const current = isCurrent(await refreshCond());
        setUnsure(!current);
        setNote({ tone: 'warn', text: current ? RECHECKED_TEXT : UNSURE_TEXT });
        setResetKey(k => k + 1);
    }, []);

    const run = useCallback<CondAction['run']>(async (call, onOk, onFail) => {
        if (lock.current) return false;
        lock.current = true;
        const settled = trackUnsettled('cond', '');
        setBusy(true);
        setNote(null);
        try {
            const r = await call();
            if (r.ok) {
                setNote(onOk(r.value) ?? null);
                setResetKey(k => k + 1);
                return true;
            }
            const f = r.failure;
            if (f.kind === 'unknownOutcome') {
                setUnsure(true);
                setNote({ tone: 'warn', text: UNSURE_TEXT });
                await recheck();
                return false;
            }
            const custom = onFail?.(f);
            setNote(custom ?? { tone: 'danger', text: condFailureText(f), orders: f.kind === 'rejected' && f.code === 'ALREADY_DISPATCHED' });
            if (f.kind === 'rejected' && f.code !== null && RELOAD_CODES.has(f.code)) void refreshCond();
            setResetKey(k => k + 1);
            return false;
        } finally {
            settled();
            lock.current = false;
            setBusy(false);
        }
    }, [recheck]);

    return { busy, unsure, note, resetKey, setNote, recheck, run };
}

/** 回傳 PlanView 的寫入：先套用到清單，再由輪詢更新 */
export const applied = (text: string) => (view: PlanView): ActionNote => {
    applyPlanView(view);
    void refreshCond();
    return { tone: 'info', text };
};

export function ActionNoteView({ action, testId = 'cond-action-note' }: { action: CondAction; testId?: string }) {
    const { note } = action;
    if (!note) return null;
    return (
        <div className={s.stack}>
            <InlineNote
                tone={note.tone}
                role={note.tone === 'info' ? 'status' : 'alert'}
                testId={testId}
                action={action.unsure ? { label: '重新讀取', onClick: () => { void action.recheck(); }, testId: 'cond-recheck' } : undefined}
            >
                {note.text}
            </InlineNote>
            {note.orders && <a className={s.button.text} href={formatRoute({ name: 'orders' })} data-testid='cond-orders-link'>到委託頁查看</a>}
        </div>
    );
}

/** 需要勾選的一列（整列可點，至少 44px 高） */
export function CheckRow({ checked, onChange, children, testId, disabled }: { checked: boolean; onChange: (v: boolean) => void; children: string; testId?: string; disabled?: boolean }) {
    return (
        <label className={s.check}>
            <input type='checkbox' className={s.checkbox} checked={checked} disabled={disabled} data-testid={testId} onChange={e => onChange(e.target.checked)} />
            <span>{children}</span>
        </label>
    );
}
