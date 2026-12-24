// src/mobile/components/cond/wizard-preview.tsx — 建立的最後一步：向伺服器取得預覽、逐項勾選提醒、滑動啟用（延遲載入）
//
// - 只在這裡送出 arm，而且只由滑動確認觸發；sending 以 ref 同步擋下重複送出。
// - 這是啟用前的最後確認：遮蔽金額時，數量、最多花費與可賣張數仍照實顯示。
// - 網路失敗的草稿請求用同一個 requestId 再試（伺服器回同一份）；過期或內容不符則換新的 requestId，並清掉已勾選的提醒。
// - 啟用送出後面板被關掉（換商品、離開交易頁）：結果改用通知告知，不可默默沒有啟用。
//   面板退場動畫期間內容還掛著，也算已經關掉。
// - 啟用結果不明：鎖住滑動，先重新讀取清單。清單裡有這個條件就算成功；讀到了但沒有，才能由使用者再滑一次。

import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { condApi, condFailureText, type CondFailure } from '../../../cond/client/api';
import { pinPlanQuotes } from '../../../cond/client/pin-quotes';
import { condNow, refreshCond } from '../../../cond/client/store';
import type { ApiResponse, PlanInput, WarningCode } from '../../../cond/core/model';
import { notify } from '../../../lib/trade';
import { fmtInt } from '../../lib/num-format';
import { taipeiClock } from '../../lib/taipei-clock';
import { trackUnsettled } from '../../lib/unsettled';
import { GroupedSection, ValueRow } from '../../ui/grouped';
import { InlineNote } from '../../ui/inline-note';
import { SheetPresenceContext } from '../../ui/sheet-context';
import { Skeleton } from '../../ui/skeleton';
import { SheetFooter } from '../bottom-sheet';
import { SlideToConfirm } from '../slide-to-confirm';
import { CheckRow, UNSURE_TEXT, type ActionNote } from './cond-action';
import { FLATTEN_ONCE_TEXT, guardRows, leafStateText, leafText, observedText, nameOf, orderText, reasonText, untilText } from './cond-text';
import * as s from './cond.css';
import { GuardList } from './guard-list';
import { SHADOW_TITLE, warningText } from './engine-view';

type Draft = ApiResponse<'POST /cond/v1/drafts'>;

/** 草稿已經不能用：重新取得預覽再確認 */
const REDRAFT: ReadonlySet<string> = new Set(['DRAFT_EXPIRED', 'DIGEST_MISMATCH', 'REV_CONFLICT', 'NOT_FOUND', 'ENV_MISMATCH']);
export const REDRAFT_TEXT = '內容已更新，請重新看過再確認。';
export const NOT_ARMED_TEXT = '已重新讀取：這個條件還沒有啟用。確認內容後可以再滑一次。';

const UNSURE_TITLE = '不確定條件單有沒有啟用';
const SEE_LIST_TEXT = '請到「委託」的「條件單」查看目前狀態';

export function WizardPreview({ input, replaces, shadow, idle, entryGuardPct, blocked, onBack, onArmed, onBusy }: {
    input: PlanInput;
    replaces: string | null;
    shadow: boolean;
    /** 啟用後不會馬上開始監看的原因（全部暫停中、尚未就緒） */
    idle: string | null;
    entryGuardPct: number | null;
    /** 目前不能啟用的原因（例如連不到伺服器） */
    blocked: string | null;
    onBack: () => void;
    onArmed: (planId: string) => void;
    onBusy: (busy: boolean) => void;
}) {
    const [draft, setDraft] = useState<Draft | null>(null);
    const [failure, setFailure] = useState<CondFailure | null>(null);
    const [acks, setAcks] = useState<ReadonlySet<WarningCode>>(new Set());
    const [note, setNote] = useState<ActionNote | null>(null);
    const [phase, setPhase] = useState<'idle' | 'sending' | 'checking' | 'unsure'>('idle');
    const [expired, setExpired] = useState(false);
    const [resetKey, setResetKey] = useState(0);
    const [round, setRound] = useState(0);
    const requestId = useRef<string | null>(null);
    const sending = useRef(false);
    const mounted = useRef(true);
    useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
    // 同下單面板（use-mobile-ticket.ts）：退場動畫期間視同卸載，結果不寫進即將消失的面板
    const presence = useContext(SheetPresenceContext);
    const presenceRef = useRef(presence);
    presenceRef.current = presence;
    const alive = () => mounted.current && !presenceRef.current.isExiting();
    const busy = phase === 'sending' || phase === 'checking';
    useEffect(() => { onBusy(busy); return () => onBusy(false); }, [busy, onBusy]);
    const unsure = phase === 'unsure';
    useEffect(() => (unsure ? trackUnsettled('cond', '') : undefined), [unsure]);

    // 同一次預覽的內容不變：父層以 key 重掛才會換 input
    const latest = useRef({ input, replaces });
    useEffect(() => {
        const abort = new AbortController();
        requestId.current ??= newRequestId();
        setFailure(null);
        void condApi.createDraft({ requestId: requestId.current, plans: [latest.current.input], group: 'none', replaces: latest.current.replaces }, { signal: abort.signal }).then(r => {
            if (abort.signal.aborted) return;
            if (!r.ok) { setFailure(r.failure); return; }
            setDraft(r.value);
            setExpired(r.value.expiresAt <= condNow());
            setResetKey(k => k + 1);
        });
        return () => abort.abort();
    }, [round]);

    const expiresAt = draft?.expiresAt ?? null;
    useEffect(() => {
        if (expiresAt === null) return;
        const t = setTimeout(() => setExpired(true), Math.max(0, expiresAt - condNow()));
        return () => clearTimeout(t);
    }, [expiresAt]);

    /** fresh：換新的草稿；否則用同一個 requestId 再試 */
    const load = useCallback((fresh: boolean) => {
        if (fresh) requestId.current = null;
        setDraft(null);
        setAcks(new Set());
        setExpired(false);
        setRound(n => n + 1);
    }, []);

    const preview = draft?.previews[0];
    const planId = preview?.plan.id;

    /** 面板已經關掉：用通知告知啟用的結果 */
    const tell = (kind: 'ok' | 'err', title: string, body: string) => notify({ kind, title, body: `${nameOf(input.contract)}：${body}` });

    const check = async () => {
        if (!planId) return;
        setPhase('checking');
        const snap = await refreshCond();
        if (!alive()) {
            tell('err', UNSURE_TITLE, SEE_LIST_TEXT);
            return;
        }
        if (snap.connection !== 'ok' || snap.stale || !snap.plans) {
            setPhase('unsure');
            setNote({ tone: 'warn', text: UNSURE_TEXT });
            return;
        }
        setPhase('idle');
        if (snap.plans.some(v => v.plan.id === planId && v.plan.status !== 'draft')) { onArmed(planId); return; }
        setNote({ tone: 'warn', text: NOT_ARMED_TEXT });
        setResetKey(k => k + 1);
    };

    const arm = async () => {
        if (sending.current || !draft || !planId) return;
        sending.current = true;
        const settled = trackUnsettled('cond', '');
        setPhase('sending');
        setNote(null);
        try {
            // 啟用之前先釘住行情，離開頁面也不會退訂
            pinPlanQuotes(input.contract);
            const r = await condApi.arm(draft.draftId, draft.digest, [...acks]);
            if (!alive()) {
                void refreshCond();
                if (r.ok) tell('ok', '條件單已啟用', SEE_LIST_TEXT);
                else if (r.failure.kind === 'unknownOutcome') tell('err', UNSURE_TITLE, SEE_LIST_TEXT);
                else tell('err', '條件單沒有啟用', condFailureText(r.failure));
                return;
            }
            if (r.ok) {
                void refreshCond();
                setPhase('idle');
                onArmed(r.value.planIds[0] ?? planId);
                return;
            }
            const f = r.failure;
            if (f.kind === 'unknownOutcome') {
                setNote({ tone: 'warn', text: UNSURE_TEXT });
                await check();
                return;
            }
            setPhase('idle');
            if (f.kind === 'rejected' && f.code !== null && REDRAFT.has(f.code)) {
                setNote({ tone: 'warn', text: `${f.message}。${REDRAFT_TEXT}` });
                load(true);
                return;
            }
            setNote({ tone: 'danger', text: `沒有啟用：${condFailureText(f)}` });
            setResetKey(k => k + 1);
        } finally {
            settled();
            sending.current = false;
        }
    };

    const noteView = note && (
        <InlineNote
            tone={note.tone} role='alert' testId='cond-preview-note'
            action={phase === 'unsure' ? { label: '重新讀取目前狀態', onClick: () => { void check(); }, testId: 'cond-preview-recheck' } : undefined}
        >
            {note.text}
        </InlineNote>
    );

    if (!draft || !preview) {
        return (
            <div className={s.stack}>
                {noteView}
                {failure
                    ? (
                        <InlineNote
                            tone='danger' role='alert' testId='cond-draft-failure'
                            action={{ label: '再試一次', onClick: () => load(failure.kind === 'rejected') }}
                        >
                            無法建立預覽：{condFailureText(failure)}。{failure.kind === 'rejected' ? '請回上一步修改。' : ''}尚未啟用任何條件。
                        </InlineNote>
                    )
                    : <Skeleton label='正在請伺服器檢查內容…' rows={5} testId='cond-preview-loading' />}
                <SheetFooter><button type='button' className={s.button.plain} onClick={onBack} data-testid='cond-prev'>上一步</button></SheetFooter>
            </div>
        );
    }

    const { plan } = preview;
    const missing = preview.warnings.filter(w => !acks.has(w)).length;
    const now = condNow();
    const rows = guardRows(plan, entryGuardPct);
    const reason = phase === 'sending' ? '啟用中…'
        : phase === 'checking' ? '正在重新讀取目前狀態…'
            : phase === 'unsure' ? '還不知道有沒有啟用，請先重新讀取'
                : blocked ?? (expired ? '預覽已過期，請重新取得' : missing > 0 ? `還有 ${missing} 項提醒要勾選` : null);

    return (
        <div className={s.stack} data-testid='cond-preview'>
            <GroupedSection header='這個條件會做的事'>
                <p className={s.sentence} data-testid='cond-sentence'>{preview.sentence}</p>
            </GroupedSection>
            <GroupedSection header='觸發後的委託' footer={plan.action.price.kind === 'limitOffset' ? '實際價格會依觸發當下重新計算。' : undefined} testId='cond-preview-orders'>
                <ul className={s.list}>
                    {preview.orders.map((o, i) => <li key={i} className={`${s.item} ${s.strong}`}>{orderText(o)}</li>)}
                    {preview.orders.length === 0 && <li className={`${s.item} ${s.sub}`}>目前沒有可以送出的數量</li>}
                </ul>
                <GuardList rows={rows} />
                <ValueRow label={plan.action.side === 'Buy' ? '最多花費' : '最低收回'} value={preview.worstAmount === null ? '無法估計' : `${fmtInt(Math.round(preview.worstAmount))} 元`} testId='cond-worst' />
                {preview.closable && <ValueRow label='目前可賣' value={preview.closable.available === null ? '讀不到庫存' : `${fmtInt(Math.floor(preview.closable.available / 1000))} 張`} />}
                <ValueRow label='觸發後' value={plan.onFire === 'ask' ? '先問我' : '直接送單'} />
                <ValueRow label='期限' value={untilText(plan.validity, now)} />
                <ValueRow label='環境' value={plan.env === 'simulation' ? '模擬' : '正式'} />
            </GroupedSection>
            <GroupedSection header='現在的情況' testId='cond-preview-leaves'>
                <ul className={s.list}>
                    {plan.rule.all.map(l => {
                        const r = preview.leaves.find(x => x.leafId === l.id);
                        const why = r?.askFirst ?? r?.reason ?? null;
                        return (
                            <li key={l.id} className={s.item}>
                                <span className={s.itemRow}><span className={s.strong}>{leafText(l)}</span><span className={s.itemValue}>{observedText(l, r)}</span></span>
                                <span className={s.sub}>{leafStateText(r)}{why ? `：${reasonText(why)}` : ''}</span>
                            </li>
                        );
                    })}
                </ul>
            </GroupedSection>
            {preview.warnings.length > 0 && (
                <GroupedSection header='啟用前請逐項確認' testId='cond-warnings'>
                    {preview.warnings.map(w => (
                        <CheckRow
                            key={w} checked={acks.has(w)} disabled={busy} testId={`cond-ack-${w}`}
                            onChange={on => setAcks(old => { const next = new Set(old); if (on) next.add(w); else next.delete(w); return next; })}
                        >
                            {warningText(w)}
                        </CheckRow>
                    ))}
                </GroupedSection>
            )}
            {plan.validity.kind === 'date' && plan.rule.all.some(l => l.kind === 'flatten') && <InlineNote tone='warn' testId='cond-preview-once'>{FLATTEN_ONCE_TEXT}</InlineNote>}
            <p className={s.note}>條件由家裡的電腦監看，手機關掉也有效；電腦關機、睡眠或斷網時不會動作。{replaces ? '啟用後會取代原本的條件。' : ''}</p>
            <SheetFooter>
                <div className={s.stack}>
                    {shadow && <InlineNote tone='warn' testId='cond-preview-shadow'>{SHADOW_TITLE}</InlineNote>}
                    {idle && <InlineNote tone='warn' role='status' testId='cond-preview-idle'>{idle}</InlineNote>}
                    {noteView}
                    {expired && phase === 'idle' && !blocked && <button type='button' className={s.button.primary} onClick={() => { setNote(null); load(true); }} data-testid='cond-redraft'>重新取得預覽</button>}
                    <SlideToConfirm
                        label={idle ? '滑動啟用（先不監看）' : shadow ? '滑動啟用（測試）' : replaces ? '滑動啟用新的條件' : '滑動啟用'}
                        tone={shadow ? 'neutral' : plan.action.side === 'Buy' ? 'buy' : 'sell'} testId='cond-arm-slide'
                        disabled={reason !== null} disabledReason={reason} resetKey={resetKey} onConfirm={() => { void arm(); }}
                    />
                    <button type='button' className={s.button.text} disabled={busy || phase === 'unsure'} onClick={onBack} data-testid='cond-prev'>上一步</button>
                    <p className={s.note}>預覽在 {taipeiClock(draft.expiresAt)} 前有效</p>
                </div>
            </SheetFooter>
        </div>
    );
}

function newRequestId(): string {
    return globalThis.crypto.randomUUID();
}
