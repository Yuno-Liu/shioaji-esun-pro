// src/mobile/components/cond/cond-page.tsx — 委託頁「條件單」（#/orders/conditional；延遲載入）
//
// - 頂部固定列：伺服器狀態、環境、［全部暫停］／［恢復全部］。全部暫停點一下就執行（減少風險的動作），恢復要滑動。
// - 連不到伺服器：明說「目前狀態未知」，舊清單改標「上次讀到的內容」並停用建立；不可把舊資料當成現況。
// - 分「需要你處理」「監看中」「已結束」；點一列開詳細面板。
// - 輪詢用 useCond('page')：每 5 秒，離開這個畫面或切到背景就停止（src/cond/client/store）。
// - 沒有部署伺服器（notDeployed）：呼叫 onAbsent，由委託頁回到一般委託。

import { ListChecks } from 'lucide-react';
import { useEffect, useState } from 'react';
import { condApi } from '../../../cond/client/api';
import { condNow, refreshCond, useCond, type CondSnapshot } from '../../../cond/client/store';
import type { PlanView } from '../../../cond/core/model';
import { usePrivacyMoney } from '../../../lib/privacy';
import { useRiskSettings } from '../../../lib/risk';
import { EmptyState } from '../../ui/empty-state';
import { GroupedSection } from '../../ui/grouped';
import { InlineNote } from '../../ui/inline-note';
import { Skeleton } from '../../ui/skeleton';
import { BottomSheet, SheetFooter } from '../bottom-sheet';
import { SlideToConfirm } from '../slide-to-confirm';
import { ActionNoteView, useCondAction, type ActionNote } from './cond-action';
import { CondDetailSheet } from './cond-detail-sheet';
import { openCondWizard } from './cond-link';
import { resumeAllNote } from './cond-outcome';
import { actionText, groupPlans, isEnded, nameOf, planNowLines, planStatusText, reasonText, rulesText, validityText, whenText, type PlanGroup } from './cond-text';
import * as s from './cond.css';
import { createProblem, engineHeadline, engineNotes, engineReady, envLabel, isUnknown, NOT_READY_TITLE, unprotectedText } from './engine-view';

export const COND_PAGE_TEXT = {
    limits: '條件由家裡的電腦監看並送單，手機鎖屏或關掉都有效；電腦關機、睡眠或斷網時不會動作。需要你處理時不會推播通知，要打開這裡才看得到。',
    empty: '還沒有條件單',
    emptyBody: '例如：跌到某個價格就賣出，或漲到某個價格就買進。',
} as const;

function ResumeAllSheet({ open, snapshot, onClose, onNote }: { open: boolean; snapshot: CondSnapshot; onClose: () => void; onNote: (note: ActionNote) => void }) {
    const action = useCondAction();
    const { locked } = useRiskSettings();
    const unknown = isUnknown(snapshot);
    const st = snapshot.status;
    const resume = async () => {
        if (!st) return;
        const ok = await action.run(() => condApi.resumeAll(st.rev), () => undefined);
        if (!ok) return;
        onClose();
        onNote(resumeAllNote(await refreshCond()));
    };
    return (
        <BottomSheet open={open} onClose={onClose} dismissible={!action.busy} title='恢復全部' testId='cond-resume-all-sheet'>
            <div className={s.sheet}>
                <p className={s.text}>恢復後會繼續監看。暫停期間價格已經到了的條件，不會直接送單，會先問你。</p>
                {locked && (
                    <InlineNote tone='danger' role='alert' testId='cond-resume-locked'>
                        <strong className={s.noteTitle}>這個裝置目前鎖單中</strong>
                        鎖單只擋這個裝置的新單。恢復後，伺服器條件單成立時仍會送單。
                    </InlineNote>
                )}
                <SheetFooter>
                    <div className={s.stack}>
                        <ActionNoteView action={action} />
                        <SlideToConfirm
                            label={locked ? '滑動確認：鎖單中仍要恢復' : '滑動恢復全部'}
                            tone={locked ? 'danger' : 'neutral'}
                            testId='cond-resume-all-slide'
                            disabled={action.busy || action.unsure || unknown}
                            disabledReason={action.busy ? '處理中…' : unknown || action.unsure ? '目前狀態未知，讀到後才能恢復' : null}
                            resetKey={action.resetKey}
                            onConfirm={() => { void resume(); }}
                        />
                        <button type='button' className={s.button.text} disabled={action.busy} onClick={onClose}>取消</button>
                    </div>
                </SheetFooter>
            </div>
        </BottomSheet>
    );
}

function PlanRow({ view, now, past, ready, current, pausedAll, onOpen }: { view: PlanView; now: number; past: boolean; ready: boolean; current: boolean; pausedAll: boolean; onOpen: (id: string) => void }) {
    const { plan } = view;
    const privMoney = usePrivacyMoney();
    const conflict = plan.reason === 'browserConflict';
    return (
        <li>
            <button type='button' className={s.plan} onClick={() => onOpen(plan.id)} aria-haspopup='dialog' data-testid='cond-plan' data-plan-id={plan.id}>
                <span className={s.planTop}>
                    <span className={s.planName}>{nameOf(plan.contract)}</span>
                    <span className={s.planStatus} data-testid='cond-plan-status'>{past ? '上次：' : ''}{!ready && plan.status === 'armed' ? '尚未就緒' : planStatusText(plan)}</span>
                </span>
                <span className={s.strong}>{rulesText(plan.rule.all)}</span>
                {!isEnded(plan.status) && planNowLines(view, current, pausedAll, now).map((line, i) => <span key={i} className={s.sub} data-testid='cond-plan-now'>{line}</span>)}
                <span className={s.sub}>{plan.onFire === 'ask' ? '先問我，再' : ''}{actionText(plan.action, privMoney)}</span>
                {plan.reason && <span className={s.strong} data-testid='cond-plan-reason'>{reasonText(plan.reason)}{conflict ? '。點開處理' : ''}</span>}
                {plan.alert && <span className={s.strong} data-testid='cond-plan-alert'>{reasonText(plan.alert)}</span>}
                <span className={s.sub}>{validityText(plan.validity, now)}</span>
            </button>
        </li>
    );
}

const GROUPS: readonly { id: PlanGroup; title: string; empty: string | null }[] = [
    { id: 'attention', title: '需要你處理', empty: null },
    { id: 'watching', title: '監看中', empty: '目前沒有監看中的條件' },
    { id: 'ended', title: '已結束', empty: null },
];

export function CondPage({ onAbsent }: { onAbsent?: () => void }) {
    const snapshot = useCond('page');
    const action = useCondAction();
    const [detail, setDetail] = useState<string | null>(null);
    const [resumeOpen, setResumeOpen] = useState(false);
    const now = condNow();

    const { failure } = snapshot;
    // 沒有設定 token 的伺服器一律拒絕（FORBIDDEN），和沒有部署一樣不能用
    const absent = !snapshot.deployed && ((failure?.kind === 'unreachable' && failure.cause === 'notDeployed') || (failure?.kind === 'rejected' && failure.code === 'FORBIDDEN'));
    useEffect(() => { if (absent) onAbsent?.(); }, [absent, onAbsent]);
    if (absent) return null;

    const failed = snapshot.connection === 'unreachable' || snapshot.connection === 'rejected';
    const head = engineHeadline(snapshot);
    const notes = engineNotes(snapshot, now);
    const blocked = createProblem(snapshot);
    const paused = !isUnknown(snapshot) && snapshot.status!.pausedAll.on;
    const groups = snapshot.plans ? groupPlans(snapshot.plans) : null;
    // 不是現況時照上次的內容列出，由「上次」標示
    const ready = isUnknown(snapshot) || engineReady(snapshot.status);
    const current = !isUnknown(snapshot) && engineReady(snapshot.status);
    const header = (id: PlanGroup, title: string): string => {
        const list = groups![id];
        if (failed && id === 'watching') return `上次是監看中${list.length > 0 ? `（${list.length}）` : ''}`;
        if (id === 'watching' && list.length > 0) {
            const watching = list.filter(v => v.plan.status === 'armed').length;
            const other = list.length - watching;
            return `${ready ? '監看中' : NOT_READY_TITLE}（${watching}）${other > 0 ? `・其他狀態（${other}）` : ''}`;
        }
        return `${title}${list.length > 0 ? `（${list.length}）` : ''}`;
    };
    const total = groups ? groups.attention.length + groups.watching.length + groups.ended.length : 0;
    const unprotected = isUnknown(snapshot) ? [] : snapshot.status!.unprotected ?? [];

    // 重複執行沒有副作用；結果不明時也可以再按
    const pauseAll = () => action.run(() => condApi.pauseAll('userPaused'), v => {
        void refreshCond();
        const sent = v.alreadyDispatched.length;
        return {
            tone: sent > 0 ? 'warn' as const : 'info' as const,
            text: `已全部暫停${v.paused > 0 ? `（${v.paused} 筆）` : ''}。已經送到券商的委託不會自動刪除${sent > 0 ? `；有 ${sent} 筆已經送出，不受暫停影響` : ''}。`,
            orders: true,
        };
    }, f => (f.kind === 'rejected' ? undefined : { tone: 'danger', text: '尚未暫停：連不到條件單伺服器，請檢查連線後再按一次' }));

    return (
        <div className={s.page} data-testid='cond-page'>
            <div className={s.engineBar} data-testid='cond-engine-bar'>
                <span className={s.engineState} role='status'>
                    <span className={s.dot[head.tone]} aria-hidden='true' />
                    <span data-testid='cond-headline'>{head.text}</span>
                    <span className={s.envTag} data-testid='cond-env'>{envLabel(snapshot)}</span>
                </span>
                {paused
                    ? <button type='button' className={`${s.button.plain} ${s.noShrink}`} onClick={() => setResumeOpen(true)} data-testid='cond-resume-all'>恢復全部…</button>
                    : <button type='button' className={`${s.button.danger} ${s.noShrink}`} disabled={action.busy} onClick={() => { void pauseAll(); }} data-testid='cond-pause-all'>{action.busy ? '暫停中…' : '全部暫停'}</button>}
            </div>

            {(notes.length > 0 || action.note || unprotected.length > 0) && (
                <div className={s.inset}>
                    <ActionNoteView action={action} />
                    {notes.map(n => (
                        <InlineNote
                            key={n.key}
                            tone={n.tone}
                            role={n.tone === 'danger' ? 'alert' : 'status'}
                            testId={`cond-note-${n.key}`}
                            action={n.key === 'unreachable' ? { label: '重試', onClick: () => { void refreshCond(); }, testId: 'cond-retry' }
                                : n.key === 'entryStopped' && !paused ? { label: '恢復全部…', onClick: () => setResumeOpen(true), testId: 'cond-resume-entry' } : undefined}
                        >
                            <strong className={s.noteTitle}>{n.title}</strong>
                            {n.body}
                        </InlineNote>
                    ))}
                    {unprotected.length > 0 && (
                        <InlineNote tone='danger' role='alert' testId='cond-unprotected'>
                            <strong className={s.noteTitle}>這些部位可能沒有停損保護</strong>
                            {unprotected.map(unprotectedText).join('、')}
                        </InlineNote>
                    )}
                </div>
            )}

            <div className={s.inset}>
                <button type='button' className={s.button.primary} disabled={blocked !== null} aria-describedby={blocked ? 'cond-create-blocked' : undefined} onClick={() => openCondWizard()} data-testid='cond-create'>
                    新增條件單
                </button>
                {/* 連不到時上面已經說明，不重複 */}
                {blocked && !failed && <p className={s.note} id='cond-create-blocked' data-testid='cond-create-blocked'>{blocked}</p>}
            </div>

            {groups === null
                ? !failed && <div className={s.inset}><Skeleton label='條件單載入中…' rows={4} testId='cond-loading' /></div>
                : (
                    <>
                        {failed && total > 0 && <p className={s.foot} data-testid='cond-stale-list'>上次（{snapshot.dataAt ? whenText(snapshot.dataAt, now) : '—'}）讀到的內容，不是目前狀態：</p>}
                        {total === 0 && !failed && <EmptyState icon={ListChecks} title={COND_PAGE_TEXT.empty} description={COND_PAGE_TEXT.emptyBody} testId='cond-empty' />}
                        {total > 0 && GROUPS.map(g => (groups[g.id].length > 0 || g.empty) && (
                            <GroupedSection key={g.id} header={header(g.id, g.title)} testId={`cond-group-${g.id}`}>
                                {groups[g.id].length === 0
                                    ? <p className={`${s.item} ${s.sub}`}>{g.empty}</p>
                                    : <ul className={s.list}>{groups[g.id].map(v => <PlanRow key={v.plan.id} view={v} now={now} past={failed} ready={ready} current={current} pausedAll={paused} onOpen={setDetail} />)}</ul>}
                            </GroupedSection>
                        ))}
                    </>
                )}
            <p className={s.foot}>{COND_PAGE_TEXT.limits}</p>

            <ResumeAllSheet open={resumeOpen} snapshot={snapshot} onClose={() => setResumeOpen(false)} onNote={action.setNote} />
            <CondDetailSheet planId={detail} snapshot={snapshot} onClose={() => setDetail(null)} />
        </div>
    );
}
