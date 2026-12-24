// src/mobile/components/cond/cond-detail-sheet.tsx — 一筆條件單的詳細內容與操作（延遲載入）
//
// - 內容取自 plan(id)，與清單的同一筆比 rev，用較新的那份；清單每次更新就重讀。
// - 一次只做一件事：按下操作後，頁尾換成那件事的說明與確認。會讓委託送出、刪除，或結案的動作一律滑動確認；
//   暫停點一下就執行，取消條件要再按一次確定。
// - 目前狀態未知時（連不到、太久沒更新）：停用恢復、確認送出、核對、刪單、修改；暫停與取消仍可按（減少風險，由伺服器決定）。
// - 遮蔽金額：數量以 ••••• 顯示。按下操作、正在確認時（pending）整個面板照實顯示；結果不明、等使用者核對的委託也照實顯示。
// - 結果不明的委託不會重送，由使用者核對後指定是哪一筆，或確認沒有送出。

import { useEffect, useState } from 'react';
import { condApi, condFailureText, type CondFailure } from '../../../cond/client/api';
import { applyPlanView, condNow, refreshCond, type CondSnapshot } from '../../../cond/client/store';
import {
    PLAN_TRANSITIONS, type ApiResponse, type BrowserDigest, type ConfirmOffer, type OrderRow, type PlanView, type ReasonCode, type SendIntent,
} from '../../../cond/core/model';
import { usePrivacyMoney } from '../../../lib/privacy';
import { formatRoute } from '../../lib/hash-router';
import { maskBrokerMessage, maskQuantitiesIn } from '../../lib/mask-quantity';
import { taipeiClock } from '../../lib/taipei-clock';
import { GroupedSection, ValueRow } from '../../ui/grouped';
import { InlineNote } from '../../ui/inline-note';
import { Skeleton } from '../../ui/skeleton';
import { BottomSheet, SheetFooter } from '../bottom-sheet';
import { SlideToConfirm, type SlideTone } from '../slide-to-confirm';
import { ActionNoteView, applied, CheckRow, useCondAction, type ActionNote, type CondAction } from './cond-action';
import { openCondWizard } from './cond-link';
import { cancelNote, cancelPending, cancelText, confirmNote, lastCancel, resumeNote } from './cond-outcome';
import {
    actionPriceText, canCancelIntent, candidateText, guardRows, intentText, isEnded, leafStateText, leafText, nameOf, observedText,
    orderText, planStatusText, priceText, reasonNeedsAction, reasonText, rulesText, sideQuantityText, sideWord, untilText, whenText,
} from './cond-text';
import * as s from './cond.css';
import { GuardList } from './guard-list';
import { accountText, conflictBrowsers, engineReady, isUnknown, SHADOW_TITLE } from './engine-view';

type Detail = ApiResponse<'GET /cond/v1/plans/:id'>;
type Pending =
    | { kind: 'resume' | 'cancel' }
    | { kind: 'confirm'; offer: ConfirmOffer }
    | { kind: 'cancelOrder' | 'notSent'; intent: SendIntent }
    | { kind: 'found'; intent: SendIntent; row: OrderRow }
    | { kind: 'dismiss'; browser: BrowserDigest };

function useDetail(id: string, dataAt: number | null) {
    const [detail, setDetail] = useState<Detail | null>(null);
    const [failure, setFailure] = useState<CondFailure | null>(null);
    const [nonce, setNonce] = useState(0);
    useEffect(() => {
        const abort = new AbortController();
        void condApi.plan(id, { signal: abort.signal }).then(r => {
            if (abort.signal.aborted) return;
            if (r.ok) { setDetail(r.value); setFailure(null); } else setFailure(r.failure);
        });
        return () => abort.abort();
    }, [id, dataAt, nonce]);
    return { detail, failure, reload: () => setNonce(n => n + 1) };
}

/** 每秒更新的剩餘秒數（依伺服器時間）；逾時為 0 */
function useCountdown(until: number | null): number {
    const [now, setNow] = useState(condNow);
    useEffect(() => {
        if (until === null) return;
        setNow(condNow());
        const t = setInterval(() => setNow(condNow()), 1_000);
        return () => clearInterval(t);
    }, [until]);
    return until === null ? 0 : Math.max(0, Math.ceil((until - now) / 1000));
}

function PendingFooter({ pending, view, action, unknown, blocked, shadow, ready, onBack, onDone, onOffer }: {
    pending: Pending;
    view: PlanView;
    action: CondAction;
    unknown: boolean;
    /** 不能送單或恢復的原因 */
    blocked: string | null;
    shadow: boolean;
    ready: boolean;
    onBack: () => void;
    onDone: () => void;
    onOffer: () => void;
}) {
    const { plan } = view;
    const [checked, setChecked] = useState(false);
    const left = useCountdown(pending.kind === 'confirm' ? pending.offer.expiresAt : null);
    const settle = (note: (v: PlanView) => ActionNote) => (v: PlanView) => { onDone(); applyPlanView(v); void refreshCond(); return note(v); };
    const finish = (text: string) => settle(() => ({ tone: 'info', text }));
    const mustCheck = pending.kind === 'notSent' || pending.kind === 'dismiss' || (pending.kind === 'resume' && plan.reason !== null && reasonNeedsAction(plan.reason));

    if (pending.kind === 'cancel') {
        const exit = plan.action.intent === 'exit';
        return (
            <div className={s.stack}>
                <p className={s.note}>{exit ? '取消後，這筆條件不會再幫你賣出，請自行留意部位。' : '取消後就不會再監看。'}要再使用需要重新建立。</p>
                <div className={s.buttonRow}>
                    <button type='button' className={s.button.plain} disabled={action.busy} onClick={onBack}>先不要</button>
                    <button
                        type='button' className={s.button.danger} disabled={action.busy} data-testid='cond-cancel-confirm'
                        onClick={() => { void action.run(() => condApi.cancel(plan.id, plan.rev), finish('已取消這個條件')); }}
                    >
                        {action.busy ? '取消中…' : '確定取消條件'}
                    </button>
                </div>
            </div>
        );
    }

    let text: string;
    let label: string;
    let tone: SlideTone = 'neutral';
    let check: string | null = null;
    let go: () => void;
    switch (pending.kind) {
        case 'resume': {
            text = '恢復後繼續監看。暫停期間價格已經到了的話，不會直接送單，會先問你。';
            check = mustCheck ? `我知道：${reasonText(plan.reason!)}` : null;
            label = '滑動恢復監看';
            const ack: ReasonCode[] = plan.reason && mustCheck ? [plan.reason] : [];
            go = () => { void action.run(() => condApi.resume(plan.id, plan.rev, ack), settle(v => resumeNote(v.plan, ready))); };
            break;
        }
        case 'confirm': {
            const { offer } = pending;
            text = left > 0 ? `請在 ${left} 秒內確認。價格超出範圍就不會送出，要重新確認。` : '確認時間已過，請重新取得報價。';
            const o = offer.orders[0];
            label = shadow ? '滑動確認（測試）' : `滑動確認${o ? ` ${sideWord(o.side)} ${o.contract.code}` : '送出'}`;
            if (!shadow && o) tone = o.side === 'Buy' ? 'buy' : 'sell';
            const before = new Set(view.intents.map(i => i.key));
            go = () => { void action.run(() => condApi.confirm(plan.id, offer.confirmDigest), settle(v => confirmNote(v, before, shadow)), f => {
                if (f.kind === 'rejected' && f.code === 'CONFIRM_BLOCKED') {
                    // 報價已作廢，要重新取得
                    onDone();
                    void refreshCond();
                    const why = f.detail?.reason;
                    return { tone: 'danger', text: `沒有送出：${typeof why === 'string' ? reasonText(why as ReasonCode) : f.message}` };
                }
                if (f.kind === 'rejected' && (f.code === 'CONFIRM_EXPIRED' || f.code === 'REV_CONFLICT')) { onDone(); return { tone: 'warn', text: '價格或內容已經變了，請重新取得報價再確認。' }; }
            }); };
            break;
        }
        case 'cancelOrder':
            text = `刪除這筆委託還沒成交的部分：${orderText(pending.intent.order)}`;
            label = '滑動刪單';
            tone = 'danger';
            go = () => { void action.run(() => condApi.cancelIntentOrder(plan.id, pending.intent.key), settle(v => cancelNote(v, pending.intent.key))); };
            break;
        case 'found':
            text = `確認是這一筆：${candidateText(pending.row, condNow())}。之後的成交與刪單都會對到它。`;
            label = '滑動確認是這一筆';
            go = () => { void action.run(() => condApi.resolve(plan.id, pending.intent.key, { result: 'found', tradeId: pending.row.ref.tradeId! }), finish('已對上這筆委託')); };
            break;
        case 'notSent':
            text = '確認後就以「沒有送出」結案。如果委託其實已經成立，再下一次會重複買賣。';
            check = '我已經到委託頁和券商確認過，沒有這筆委託';
            label = '滑動結案：沒有送出';
            tone = 'danger';
            go = () => { void action.run(() => condApi.resolve(plan.id, pending.intent.key, { result: 'notSent' }), finish('已結案為沒有送出')); };
            break;
        case 'dismiss':
            text = `「${pending.browser.label}」最後在 ${whenText(pending.browser.receivedAt, condNow())} 回報有同一部位的停損停利。如果它其實還在，兩邊可能都會賣出。`;
            check = '我已經看過那個瀏覽器，停損停利已不存在';
            label = '滑動確認已不存在';
            tone = 'danger';
            go = () => { void action.run(() => condApi.dismissBrowser(pending.browser.clientId), () => { onDone(); void refreshCond(); return { tone: 'info', text: '已記錄。如果這個條件還沒有恢復監看，請按「恢復監看」。' }; }); };
            break;
    }
    const needSend = pending.kind !== 'cancelOrder';
    const reason = action.busy ? '處理中…'
        : unknown || action.unsure ? '目前狀態未知，讀到後才能操作'
            : needSend && blocked ? blocked
                : pending.kind === 'confirm' && left === 0 ? '確認時間已過'
                    : mustCheck && !checked ? '請先勾選上面的確認' : null;
    return (
        <div className={s.stack}>
            <p className={s.note} data-testid='cond-pending-text'>{text}</p>
            {check && <CheckRow checked={checked} onChange={setChecked} disabled={action.busy} testId='cond-pending-check'>{check}</CheckRow>}
            {pending.kind === 'confirm' && left === 0
                ? <button type='button' className={s.button.primary} disabled={action.busy || unknown} onClick={onOffer} data-testid='cond-reoffer'>重新取得報價</button>
                : <SlideToConfirm key={pending.kind} label={label} tone={tone} testId='cond-detail-slide' disabled={reason !== null} disabledReason={reason} resetKey={action.resetKey} onConfirm={go} />}
            <button type='button' className={s.button.text} disabled={action.busy} onClick={onBack}>返回</button>
        </div>
    );
}

function Body({ planId, snapshot, onClose, onBusy }: { planId: string; snapshot: CondSnapshot; onClose: () => void; onBusy: (busy: boolean) => void }) {
    const action = useCondAction();
    const { detail, failure, reload } = useDetail(planId, snapshot.dataAt);
    const [pending, setPending] = useState<Pending | null>(null);
    const mask = usePrivacyMoney() && pending === null;
    const listed = snapshot.plans?.find(v => v.plan.id === planId) ?? null;
    const view: PlanView | null = detail && (!listed || detail.plan.rev >= listed.plan.rev) ? detail : listed;
    const rev = view?.plan.rev;
    useEffect(() => { onBusy(action.busy); return () => onBusy(false); }, [action.busy, onBusy]);
    // 內容變了：先前的確認不再適用
    useEffect(() => { setPending(null); }, [rev]);

    const unknown = isUnknown(snapshot) || failure !== null;
    if (!view) {
        return (
            <div className={s.sheet}>
                {failure
                    ? <InlineNote tone='danger' role='alert' testId='cond-detail-error' action={{ label: '重試', onClick: reload }}>{condFailureText(failure)}</InlineNote>
                    : <Skeleton label='讀取中…' rows={5} />}
            </div>
        );
    }

    const { plan, leaves, intents, cancels } = view;
    const st = isUnknown(snapshot) ? null : snapshot.status;
    const now = condNow();
    const ready = unknown || engineReady(st);
    const shadow = st?.send === 'off';
    const ended = isEnded(plan.status);
    const can = (to: 'paused' | 'armed' | 'cancelled') => PLAN_TRANSITIONS[plan.status].includes(to);
    const conflict = plan.reason === 'browserConflict';
    const browsers = conflict ? conflictBrowsers(st, plan) : [];
    const candidates = detail?.candidates ?? [];
    const blocked = !st ? null : !st.exposure.writable ? '這個網站只能查看、暫停與取消' : st.safeMode ? '狀態異常，已停止送單' : st.pausedAll.on ? '全部暫停中，請先回清單按「恢復全部」' : null;
    const resumable = (plan.status === 'paused' || (plan.status === 'held' && plan.reason !== null && reasonNeedsAction(plan.reason) && !(conflict && browsers.length > 0)));
    const editable = plan.status === 'armed' || plan.status === 'paused' || plan.status === 'held';

    const getOffer = () => { void action.run(() => condApi.confirmOffer(plan.id, plan.rev), offer => { setPending({ kind: 'confirm', offer }); }); };
    const pause = () => { void action.run(() => condApi.pause(plan.id, plan.rev), v => { reload(); return applied('已暫停，條件成立也不會送單')(v); }); };

    return (
        <div className={s.sheet} data-testid='cond-detail'>
            {shadow && <InlineNote tone='warn' testId='cond-detail-shadow'>{SHADOW_TITLE}</InlineNote>}
            {unknown && (
                <InlineNote tone='danger' role='alert' testId='cond-detail-unknown' action={{ label: '重新讀取', onClick: () => { reload(); void refreshCond(); } }}>
                    {failure ? condFailureText(failure) : snapshot.failure ? condFailureText(snapshot.failure) : '正在更新，下面不是目前的狀態'}
                    {snapshot.dataAt ? `。下面是 ${whenText(snapshot.dataAt, now)} 之前讀到的內容。` : ''}
                </InlineNote>
            )}
            <ActionNoteView action={action} />

            {plan.alert && (
                <GroupedSection header='需要你看過' testId='cond-alert'>
                    <div className={s.item}>
                        <span className={s.strong}>{reasonText(plan.alert)}</span>
                        <a className={s.button.plain} href={formatRoute({ name: 'orders' })}>到委託頁核對</a>
                        <button
                            type='button' className={s.button.plain} disabled={action.busy || unknown} data-testid='cond-acknowledge'
                            onClick={() => { void action.run(() => condApi.acknowledge(plan.id, plan.rev), v => { reload(); return applied('已記下你看過了')(v); }); }}
                        >
                            我知道了
                        </button>
                    </div>
                </GroupedSection>
            )}

            <GroupedSection>
                <p className={s.sentence}>{rulesText(plan.rule.all)}，就{plan.onFire === 'ask' ? '先問你，再' : ''}{sideQuantityText(plan.action, mask)}</p>
                <ValueRow label={unknown ? '上次讀到的狀態' : '狀態'} value={!ready && plan.status === 'armed' ? '尚未就緒' : planStatusText(plan)} testId='cond-detail-status' />
                {plan.reason && <p className={`${s.item} ${s.strong}`} data-testid='cond-detail-reason'>{reasonText(plan.reason)}</p>}
                <ValueRow label='出價' value={actionPriceText(plan.action)} />
                <GuardList rows={guardRows(plan, st?.limits.entryGuardPct ?? null)} />
                <ValueRow label='期限' value={untilText(plan.validity, now)} />
                <ValueRow label='帳戶' value={accountText({ account: plan.account })} />
            </GroupedSection>

            {conflict && (
                <GroupedSection header='瀏覽器已有停損停利' testId='cond-conflict' footer='兩邊都留著可能會重複賣出，所以這個條件先停住，目前不會送單。'>
                    <ul className={s.list}>
                        {browsers.map(b => (
                            <li key={b.clientId} className={s.item}>
                                <span className={s.strong}>{b.label}</span>
                                <span className={s.sub}>最後回報 {whenText(b.receivedAt, now)}。要用這個條件：先到那個瀏覽器刪除停損停利，它會自動更新。</span>
                                <button type='button' className={s.button.plain} disabled={action.busy || unknown} onClick={() => setPending({ kind: 'dismiss', browser: b })} data-testid='cond-dismiss'>
                                    那個瀏覽器的停損停利已不存在
                                </button>
                            </li>
                        ))}
                        {browsers.length === 0 && <li className={`${s.item} ${s.sub}`}>{unknown ? '目前讀不到是哪個瀏覽器。' : '目前已沒有瀏覽器回報停損停利，可以恢復監看。'}</li>}
                        <li className={s.item}><span className={s.sub}>要用瀏覽器的：按下面的「取消條件」。</span></li>
                    </ul>
                </GroupedSection>
            )}

            {!ended && (
                <GroupedSection header={unknown ? '上次讀到的條件' : '條件目前的情況'} testId='cond-detail-leaves'>
                    <ul className={s.list}>
                        {plan.rule.all.map(l => {
                            const r = leaves.find(x => x.leafId === l.id);
                            const why = r?.askFirst ?? r?.reason ?? null;
                            return (
                                <li key={l.id} className={s.item}>
                                    <span className={s.itemRow}><span className={s.strong}>{leafText(l)}</span><span className={s.itemValue}>{observedText(l, r)}</span></span>
                                    <span className={s.sub}>{leafStateText(r)}{why ? `：${reasonText(why)}` : ''}{r?.asOf ? `（${taipeiClock(r.asOf)}）` : ''}</span>
                                </li>
                            );
                        })}
                    </ul>
                </GroupedSection>
            )}

            {intents.length > 0 && (
                <GroupedSection header='送出的委託' testId='cond-detail-intents'>
                    <ul className={s.list}>
                        {intents.map(i => {
                            const last = lastCancel(cancels, i.key);
                            const hide = mask && i.dispatch !== 'unknown';
                            return (
                                <li key={i.key} className={s.item}>
                                    <span className={s.strong}>{orderText(i.order, hide)}</span>
                                    <span className={s.sub}>{intentText(i, hide)}{i.error ? `：${maskBrokerMessage(i.error.message, hide)}` : ''}</span>
                                    {last && !(last.status === 'confirmed' && i.progress.terminal) && <span className={s.strong} data-testid='cond-cancel-state'>{cancelText(last)}</span>}
                                    {canCancelIntent(i) && !cancelPending(last) && (
                                        <button type='button' className={s.button.danger} disabled={action.busy || unknown} onClick={() => setPending({ kind: 'cancelOrder', intent: i })} data-testid='cond-cancel-order'>刪單…</button>
                                    )}
                                    {i.dispatch === 'unknown' && (
                                        <div className={s.stack} data-testid='cond-unknown-intent'>
                                            <p className={s.note}>{reasonText('unknownOutcome')}。{candidates.length > 0 ? '下面是可能的委託，內容相同也不一定是它，請核對時間後選一筆：' : '目前沒有找到可能的委託。'}</p>
                                            {candidates.map((c, n) => (
                                                <button
                                                    key={c.ref.tradeId ?? n} type='button' className={s.option} disabled={action.busy || unknown || !c.ref.tradeId}
                                                    aria-pressed={pending?.kind === 'found' && pending.row.ref.tradeId === c.ref.tradeId}
                                                    onClick={() => setPending({ kind: 'found', intent: i, row: c })} data-testid='cond-candidate'
                                                >
                                                    <span>{candidateText(c, now)}</span>
                                                </button>
                                            ))}
                                            <div className={s.buttonRow}>
                                                <a className={s.button.plain} href={formatRoute({ name: 'orders' })}>到委託頁核對</a>
                                                <button type='button' className={s.button.plain} disabled={action.busy || unknown} onClick={() => setPending({ kind: 'notSent', intent: i })} data-testid='cond-not-sent'>沒有送出…</button>
                                            </div>
                                        </div>
                                    )}
                                </li>
                            );
                        })}
                    </ul>
                </GroupedSection>
            )}

            {pending?.kind === 'confirm' && (
                <GroupedSection header='這次要送出的委託' testId='cond-offer'>
                    {pending.offer.orders.map((o, i) => <p key={i} className={s.sentence}>{orderText(o)}</p>)}
                    <ValueRow label='最新價' value={pending.offer.lastPrice === null ? '讀不到' : `${priceText(pending.offer.lastPrice)} 元`} />
                    <ValueRow label='允許的價格' value={`${priceText(pending.offer.priceRange.min)}～${priceText(pending.offer.priceRange.max)} 元`} />
                    <ValueRow label='環境' value={pending.offer.env === 'simulation' ? '模擬' : '正式'} />
                </GroupedSection>
            )}

            {detail && detail.history.length > 0 && (
                <GroupedSection header='歷程' testId='cond-detail-history'>
                    <ul className={s.list}>
                        {[...detail.history].sort((a, b) => b.seq - a.seq).map(h => (
                            <li key={h.seq} className={s.item}><span className={s.sub}>{whenText(h.at, now)}</span><span className={s.strong}>{maskQuantitiesIn(h.text, mask)}</span></li>
                        ))}
                    </ul>
                </GroupedSection>
            )}

            {(pending || !ended) && (
                <SheetFooter>
                    {pending
                        ? (
                            <PendingFooter
                                key={`${pending.kind}:${pending.kind === 'found' ? pending.row.ref.tradeId : pending.kind === 'dismiss' ? pending.browser.clientId : ''}`}
                                pending={pending} view={view} action={action} unknown={unknown} blocked={blocked} shadow={shadow} ready={ready}
                                onBack={() => setPending(null)} onDone={() => { setPending(null); reload(); }} onOffer={getOffer}
                            />
                        )
                        : (
                            <div className={s.stack}>
                                {plan.status === 'needsConfirm' && (
                                    <button type='button' className={s.button.primary} disabled={action.busy || unknown || blocked !== null} onClick={getOffer} data-testid='cond-offer-get'>
                                        {action.busy ? '讀取中…' : '取得目前報價並確認'}
                                    </button>
                                )}
                                {plan.status === 'needsConfirm' && blocked && <p className={s.note}>{blocked}</p>}
                                <div className={s.buttonRow}>
                                    {resumable && <button type='button' className={s.button.primary} disabled={action.busy || unknown || blocked !== null} onClick={() => setPending({ kind: 'resume' })} data-testid='cond-resume'>恢復監看…</button>}
                                    {plan.status !== 'paused' && can('paused') && <button type='button' className={s.button.plain} disabled={action.busy} onClick={pause} data-testid='cond-pause'>暫停</button>}
                                    {editable && <button type='button' className={s.button.plain} disabled={action.busy || unknown} onClick={() => { onClose(); openCondWizard({ edit: view }); }} data-testid='cond-edit'>修改</button>}
                                    {can('cancelled') && <button type='button' className={s.button.danger} disabled={action.busy} onClick={() => setPending({ kind: 'cancel' })} data-testid='cond-cancel'>取消條件</button>}
                                </div>
                                {resumable && blocked && <p className={s.note}>{blocked}</p>}
                                {plan.status === 'firing' && <p className={s.note}>已經觸發，不能再暫停或取消。要停止還沒成交的部分，請用「刪單」。</p>}
                            </div>
                        )}
                </SheetFooter>
            )}
        </div>
    );
}

export function CondDetailSheet({ planId, snapshot, onClose }: { planId: string | null; snapshot: CondSnapshot; onClose: () => void }) {
    const [busy, setBusy] = useState(false);
    const plan = snapshot.plans?.find(v => v.plan.id === planId)?.plan;
    return (
        <BottomSheet open={planId !== null} onClose={onClose} dismissible={!busy} detent='large' title={plan ? nameOf(plan.contract) : '條件單'} testId='cond-detail-sheet'>
            {planId !== null && <Body key={planId} planId={planId} snapshot={snapshot} onClose={onClose} onBusy={setBusy} />}
        </BottomSheet>
    );
}
