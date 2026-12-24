// src/mobile/components/cond/cond-wizard-sheet.tsx — 建立／修改條件單（app.tsx 根層延遲掛載；由 openCondWizard() 開啟）
//
// 五步：想做什麼 → 什麼時候 → 怎麼下單 → 到什麼時候 → 確認內容（wizard-preview.tsx，滑動後才啟用）。
// - 只有永豐模擬帳戶可用時才能建立；其他情況整個面板換成原因說明（engine-view 的 createProblem）。
// - 每一步沒有問題才能往下；問題在離開欄位所在的步驟前就顯示。
// - 修改＝用同樣的表單建立新內容，並帶 replaces；啟用時伺服器同時取消舊的。畫面做不出來的內容不開放修改，避免默默改掉。

import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { condApi } from '../../../cond/client/api';
import { condNow, refreshCond, useCond, type CondSnapshot } from '../../../cond/client/store';
import { MAX_LEAVES, type EngineStatus } from '../../../cond/core/model';
import { ensureContract, useContract } from '../../../lib/contracts-cache';
import { maskMoney, usePrivacyMoney } from '../../../lib/privacy';
import { useLiveSnapshot } from '../../hooks/use-live-snapshot';
import { sameBest, usePacedQuote } from '../../hooks/use-paced-quote';
import { navigate } from '../../lib/hash-router';
import { fmtInt } from '../../lib/num-format';
import { InlineNote } from '../../ui/inline-note';
import { Segmented } from '../../ui/segmented';
import { Skeleton } from '../../ui/skeleton';
import { BottomSheet, SheetFooter } from '../bottom-sheet';
import { closeCondWizard, contractRefOf, type CondWizardRequest } from './cond-link';
import { addDays, nameOf, sideWord, taipeiDate } from './cond-text';
import { notWatchingText } from './cond-outcome';
import * as s from './cond.css';
import { accountText, createProblem, engineNotes, engineReady, isUnknown, productProblem, SHADOW_TITLE, usableAccounts } from './engine-view';
import { DateTimeField, Field, lastPriceOf, LeafCard, NumberField, PriceField, ProductPicker } from './wizard-fields';
import {
    closedFeatures, enabledKinds, fillDefaultPrices, fixedPriceFix, formFromPlan, hints, LEAF_SPECS, maxLeaves, newForm, newLeaf, nextLeafId,
    stepProblems, STEPS, toPlanInput, type BatchKind, type CheckContext, type PriceMode, type Purpose, type WizardForm,
} from './wizard-model';
import { WizardPreview } from './wizard-preview';

type Request = CondWizardRequest & { id: number };

const PURPOSES: readonly { id: Purpose; title: string; about: string }[] = [
    { id: 'entry', title: '到價買進', about: '股價到了你要的位置，自動買進。' },
    { id: 'exit', title: '停損或停利', about: '跌到某個價格就賣出止住虧損，或漲到某個價格就賣出獲利。' },
    { id: 'flatten', title: '收盤前出清', about: '到了指定時間就賣掉，不留到明天。只會執行一次。' },
    { id: 'custom', title: '自己設定', about: '看掛單量、漲跌幅、成交量或時間，最多四個條件一起成立才下單。' },
];
const PURPOSE_TEXT = Object.fromEntries(PURPOSES.map(p => [p.id, p.title])) as Record<Purpose, string>;

const priceModes = (buy: boolean): readonly { value: PriceMode; label: string; about: string }[] => [
    { value: 'market', label: '市價', about: '用當時的價格立刻成交，最容易成交，但成交價可能比預期差。沒成交的部分會取消。' },
    { value: 'offset', label: buy ? '觸發價加幾檔' : '觸發價減幾檔', about: buy ? '用觸發時的價格再往上加幾檔掛出，加越多越容易買到。' : '用觸發時的價格再往下減幾檔掛出，減越多越容易賣掉。' },
    { value: 'fixed', label: '自己指定', about: '固定用這個價格掛出，價格不到就不會成交。' },
    { value: 'limit', label: buy ? '漲停價' : '跌停價', about: buy ? '用今天最高可以買的價格掛出，實際通常以當時的賣價成交。' : '用今天最低可以賣的價格掛出，實際通常以當時的買價成交。' },
];
const BASE_TEXT = { trigger: '觸發時的價格', last: '最新價', bid1: '最高買價', ask1: '最低賣價' } as const;

function Blocked({ text, retry }: { text: string; retry: boolean }) {
    return (
        <div className={s.sheet}>
            <InlineNote tone='warn' role='alert' testId='cond-wizard-blocked' action={retry ? { label: '重試', onClick: () => { void refreshCond(); } } : undefined}>{text}</InlineNote>
            <SheetFooter><button type='button' className={s.button.plain} onClick={closeCondWizard}>關閉</button></SheetFooter>
        </div>
    );
}

/** 啟用成功之後：依伺服器回報的狀態說明是不是真的在監看 */
function Armed({ planId, snapshot, edit, titleRef }: { planId: string; snapshot: CondSnapshot; edit: boolean; titleRef: RefObject<HTMLHeadingElement | null> }) {
    const unknown = isUnknown(snapshot);
    const plan = unknown ? undefined : snapshot.plans?.find(v => v.plan.id === planId)?.plan;
    const shadow = snapshot.status?.send === 'off';
    const why = plan ? notWatchingText(plan, engineReady(snapshot.status)) : null;
    let title: string;
    let text: string;
    if (!plan) {
        title = '已啟用';
        text = snapshot.failure ? '目前讀不到伺服器的狀態，不知道有沒有開始。請稍後到「條件單」查看。' : '正在讀取目前的狀態…';
    } else if (why) {
        title = plan.status === 'needsConfirm' || plan.status === 'firing' || plan.status === 'done' ? '條件已經成立' : '已啟用，但目前沒有在監看';
        text = `${why}。`;
    } else {
        title = shadow ? '已啟用（測試中）' : edit ? '已改用新的條件，監看中' : '已啟用，監看中';
        text = shadow ? '條件成立時只會留下紀錄，不會送單。' : '條件成立時，家裡的電腦會幫你處理。請讓電腦保持開機、不要睡眠。';
    }
    return (
        <div className={s.sheet} data-testid='cond-armed'>
            <h3 className={s.stepTitle} tabIndex={-1} ref={titleRef}>{title}</h3>
            <p className={s.text} role='status'>{text}</p>
            <p className={s.note}>需要你確認時不會推播通知，請打開「委託」裡的「條件單」查看。</p>
            <SheetFooter>
                <div className={s.buttonRow}>
                    <button type='button' className={s.button.plain} onClick={closeCondWizard}>完成</button>
                    <button type='button' className={s.button.primary} onClick={() => { closeCondWizard(); navigate({ name: 'orders', view: 'conditional' }); }} data-testid='cond-armed-view'>查看條件單</button>
                </div>
            </SheetFooter>
        </div>
    );
}

function Form({ request, initial, status, snapshot, blocked, onBusy }: { request: Request; initial: WizardForm; status: EngineStatus; snapshot: CondSnapshot; blocked: string | null; onBusy: (busy: boolean) => void }) {
    const [form, setForm] = useState(initial);
    const [step, setStep] = useState(initial.contract && initial.accountKey && (request.purpose || request.edit) ? 1 : 0);
    const [picking, setPicking] = useState<{ replace: string | null } | null>(null);
    const [changing, setChanging] = useState(false);
    const [armed, setArmed] = useState<string | null>(null);
    const [rangeOpen, setRangeOpen] = useState(initial.min !== '' || initial.max !== '');
    const [pickProblem, setPickProblem] = useState<string | null>(null);
    const [closable, setClosable] = useState<{ key: string; lots: number | null; odd: number } | null>(null);
    const titleRef = useRef<HTMLHeadingElement | null>(null);
    const patch = (p: Partial<WizardForm>) => setForm(f => ({ ...f, ...p }));

    const code = form.contract?.code ?? null;
    const contract = useContract(code);
    // 現價：一直訂閱著的成交，否則重讀一次快照（訂閱中斷過的成交不算）；都還沒有是 undefined，價格先不帶入，由使用者自己填也可以
    const trade = lastPriceOf(usePacedQuote(code, { same: sameBest }));
    const { snapshot: priced } = useLiveSnapshot(contract, trade === null);
    const known = trade ?? (priced ? (priced.close > 0 ? priced.close : null) : undefined);
    const last = known ?? null;
    useEffect(() => { if (code) ensureContract(code).catch(() => undefined); }, [code]);
    // 價格預設：合約與現價到了才帶入，每個條件只帶一次；使用者改過（含清空）的不再帶
    useEffect(() => { if (contract) setForm(f => fillDefaultPrices(f, contract, known, condNow())); }, [contract, known === undefined]); // eslint-disable-line react-hooks/exhaustive-deps

    // 可賣張數（伺服器以股計，扣掉其他在途的賣單）
    const sell = form.side === 'Sell';
    const closableKey = sell && code && form.accountKey ? `${form.accountKey}|${code}` : null;
    useEffect(() => {
        if (!closableKey || !code || !form.accountKey) return;
        const abort = new AbortController();
        void condApi.closable(form.accountKey, code, { signal: abort.signal }).then(r => {
            if (abort.signal.aborted) return;
            setClosable({ key: closableKey, lots: r.ok && r.value.available !== null ? Math.floor(r.value.available / 1000) : null, odd: r.ok ? r.value.oddShares : 0 });
        });
        return () => abort.abort();
    }, [closableKey]); // eslint-disable-line react-hooks/exhaustive-deps
    const closableNow = closable && closable.key === closableKey ? closable : null;
    // 可賣張數等於持股量：遮蔽金額時這一步不顯示，最後的預覽（啟用前）照實顯示
    const privMoney = usePrivacyMoney();
    const closableHint = closableNow === null ? '正在讀取可賣張數…'
        : closableNow.lots === null ? '目前讀不到可賣張數，會在送出前再確認。'
            : privMoney ? `目前可賣 ${maskMoney('', true)} 張，預覽時會顯示`
                : `目前可賣 ${fmtInt(closableNow.lots)} 張${closableNow.odd > 0 ? `；另有 ${closableNow.odd} 股零股不會賣出` : ''}`;

    const features = status.features;
    const ctx: CheckContext = { now: condNow(), contract, limits: status.limits ?? null, closableLots: closableNow?.lots ?? null, last };
    const current = STEPS[step]!.id;
    const problems = stepProblems(form, current, ctx);
    const kinds = enabledKinds(features, form.purpose);
    const accounts = usableAccounts(status);
    const ready = Object.keys(problems).length === 0 && !picking && (current !== 'rules' || kinds.length > 0);

    const go = (to: number) => {
        setPicking(null);
        setStep(to);
    };
    // 換步驟：焦點移到標題，報讀第幾步
    const first = useRef(true);
    useEffect(() => {
        if (first.current) { first.current = false; return; }
        titleRef.current?.focus({ preventScroll: true });
        titleRef.current?.scrollIntoView?.({ block: 'start' });
    }, [step, picking, armed]);

    const choosePurpose = (purpose: Purpose) => setForm(f => {
        const next = newForm(purpose, condNow(), { contract: f.contract, accountKey: f.accountKey });
        return contract ? fillDefaultPrices(next, contract, known, condNow()) : next;
    });
    const pickProduct = (picked: string) => {
        setPickProblem(null);
        void ensureContract(picked).then(c => {
            const problem = productProblem(c);
            if (problem) { setPickProblem(problem); return; }
            // 換商品：價格要重新帶入
            setForm(f => ({ ...f, contract: contractRefOf(c), leaves: f.leaves.map(l => ('price' in l.f ? { ...l, priced: undefined, f: { ...l.f, price: '' } } : l)), fixed: '', min: '', max: '' }));
            setChanging(false);
        }).catch(() => setPickProblem('讀不到這檔股票的資料，請稍後再試'));
    };
    const pickKind = (kind: BatchKind) => {
        setForm(f => {
            const at = picking?.replace ?? null;
            const leaf = newLeaf(kind, at ?? nextLeafId(f.leaves));
            const next = { ...f, leaves: at ? f.leaves.map(l => (l.id === at ? leaf : l)) : [...f.leaves, leaf] };
            return contract ? fillDefaultPrices(next, contract, known, condNow()) : next;
        });
        setPicking(null);
    };
    const changeLeaf = (id: string, p: Record<string, string>) => setForm(f => {
        const next = {
            ...f, leaves: f.leaves.map(l => {
                if (l.id !== id) return l;
                // 停損改停利（或反過來）：原本的價格一定不對，重新帶入
                const flip = f.purpose === 'exit' && l.kind === 'price' && p.mode !== undefined && p.mode !== l.f.mode;
                const priced = flip ? undefined : p.price !== undefined ? true as const : l.priced;
                return { ...l, priced, f: { ...l.f, ...p, ...(flip ? { price: '' } : {}) } };
            }),
        };
        return contract && p.mode !== undefined ? fillDefaultPrices(next, contract, known, condNow()) : next;
    });

    if (armed) return <Armed planId={armed} snapshot={snapshot} edit={request.edit !== undefined} titleRef={titleRef} />;

    const idle = status.pausedAll.on ? '目前全部暫停中：啟用後不會開始監看，要到條件單清單按「恢復全部」。'
        : !engineReady(status) ? '伺服器尚未就緒：啟用後要等它就緒才會開始監看。' : null;
    // 全部可賣的「大約 N 元」由可賣張數算出：遮蔽金額時一起略過
    const notes = hints(form, current, privMoney ? { ...ctx, closableLots: null } : ctx);
    const today = taipeiDate(ctx.now);
    const days = { min: today, max: addDays(today, status.limits?.validityDays ?? 30) };
    const modes = priceModes(!sell);
    const priceFix = current === 'action' ? fixedPriceFix(form, ctx) : null;
    const mode = modes.find(m => m.value === form.priceMode)!;

    return (
        <div className={s.sheet} data-testid='cond-wizard' data-step={current}>
            <div>
                <p className={s.note}>第 {step + 1} 步，共 {STEPS.length} 步{step > 0 && form.contract ? `・${PURPOSE_TEXT[form.purpose]}・${nameOf(form.contract)}` : ''}</p>
                <h3 className={s.stepTitle} tabIndex={-1} ref={titleRef}>{picking ? '選一個條件' : STEPS[step]!.title}</h3>
            </div>
            {status.send === 'off' && current !== 'preview' && <InlineNote tone='warn' testId='cond-wizard-shadow'>{SHADOW_TITLE}</InlineNote>}
            {!blocked && status.pausedAll.on && current !== 'preview' && <InlineNote tone='warn' role='status' testId='cond-wizard-paused'>目前全部暫停中：啟用後也不會動作，要到條件單清單按「恢復全部」。</InlineNote>}
            {blocked && current !== 'preview' && <InlineNote tone='danger' role='alert' testId='cond-wizard-unavailable'>{blocked}</InlineNote>}

            {current === 'purpose' && (
                <>
                    <div className={s.stack}>
                        <h4 className={s.heading}>股票</h4>
                        {form.contract && !changing
                            ? (
                                <div className={`${s.card} ${s.cardHead}`}>
                                    <span className={s.strong} data-testid='cond-contract'>{nameOf(form.contract)}</span>
                                    <button type='button' className={s.button.text} onClick={() => setChanging(true)}>更換</button>
                                </div>
                            )
                            : <ProductPicker onPick={pickProduct} />}
                        {pickProblem && <InlineNote tone='warn' role='alert'>{pickProblem}</InlineNote>}
                    </div>
                    <div className={s.stack} role='group' aria-label='想做什麼'>
                        {PURPOSES.filter(p => enabledKinds(features, p.id).length > 0).map(p => (
                            <button key={p.id} type='button' className={s.option} aria-pressed={form.purpose === p.id} onClick={() => choosePurpose(p.id)} data-testid={`cond-purpose-${p.id}`}>
                                <span className={s.optionTitle}>{p.title}</span>
                                <span className={s.note}>{p.about}</span>
                            </button>
                        ))}
                    </div>
                    {accounts.length > 1
                        ? (
                            <Field label='帳戶' problem={problems.accountKey}>
                                {() => <Segmented items={accounts.map(a => ({ value: a.account.key, label: accountText(a) }))} value={form.accountKey} onChange={k => patch({ accountKey: k })} semantics='toggle' variant='wrap' ariaLabel='帳戶' />}
                            </Field>
                        )
                        : <p className={s.note}>帳戶：{accounts[0] ? accountText(accounts[0]) : '—'}</p>}
                    <p className={s.note}>目前只支援永豐模擬帳戶、上市上櫃股票與 ETF 的整張買賣。尚未開放：{closedFeatures(features).join('、')}。</p>
                </>
            )}

            {current === 'rules' && (picking
                ? (
                    <div className={s.stack}>
                        {kinds.filter(k => !form.leaves.some(l => l.kind === k && l.id !== picking.replace && k !== 'price' && k !== 'bookLevel' && k !== 'bookDrop')).map(k => (
                            <button key={k} type='button' className={s.option} aria-pressed={form.leaves.find(l => l.id === picking.replace)?.kind === k} onClick={() => pickKind(k)} data-testid={`cond-kind-${k}`}>
                                <span className={s.optionTitle}>{LEAF_SPECS[k].title}</span>
                                <span className={s.note}>{LEAF_SPECS[k].about}</span>
                            </button>
                        ))}
                    </div>
                )
                : (
                    <div className={s.stack}>
                        {kinds.length === 0 && <InlineNote tone='warn'>伺服器目前沒有開放這種條件，請回上一步改選其他目的。</InlineNote>}
                        {form.leaves.map((l, i) => (
                            <LeafCard
                                key={`${l.id}:${l.kind}`} leaf={l} exit={form.purpose === 'exit' && l.kind === 'price' && i === 0} contract={contract} code={code!} problems={problems} days={days}
                                onChange={p => changeLeaf(l.id, p)}
                                onReplace={form.purpose === 'flatten' ? null : () => setPicking({ replace: l.id })}
                                onRemove={form.leaves.length > 1 ? () => patch({ leaves: form.leaves.filter(x => x.id !== l.id) }) : null}
                            />
                        ))}
                        {form.purpose !== 'flatten' && (form.leaves.length < maxLeaves(features, form.purpose)
                            ? <button type='button' className={s.button.plain} onClick={() => setPicking({ replace: null })} data-testid='cond-add-leaf'>再加一個條件（要同時成立）</button>
                            : <p className={s.note}>{maxLeaves(features, form.purpose) === 1 ? '目前一次只能設一個條件。' : `最多 ${MAX_LEAVES} 個條件。`}</p>)}
                    </div>
                ))}

            {current === 'action' && (
                <>
                    {form.purpose === 'custom' && (
                        <Field label='買進或賣出'>
                            {() => (
                                <Segmented
                                    items={[{ value: 'Buy' as const, label: '買進' }, { value: 'Sell' as const, label: '賣出（現股）' }]} value={form.side} semantics='toggle' ariaLabel='買進或賣出' testId='cond-side'
                                    onChange={side => patch({ side, all: side === 'Sell', priceMode: side === 'Sell' ? 'market' : 'offset', base: 'trigger', min: '', max: '' })}
                                />
                            )}
                        </Field>
                    )}
                    {sell && (
                        <Field label='賣多少' problem={problems.all} hint={closableHint}>
                            {() => <Segmented items={[{ value: 'all', label: '全部可賣的' }, { value: 'some', label: '指定張數' }]} value={form.all ? 'all' : 'some'} onChange={v => patch({ all: v === 'all' })} semantics='toggle' ariaLabel='賣多少' testId='cond-all' />}
                        </Field>
                    )}
                    {!(sell && form.all) && (
                        <NumberField label={sell ? '賣出張數' : '買進張數'} value={form.lots} onChange={lots => patch({ lots })} min={1} max={status.limits?.lotsPerOrder ?? 10} step={1} unit='張' decimals={0} problem={problems.lots} hint={`一次最多 ${fmtInt(status.limits?.lotsPerOrder ?? 10)} 張（1 張＝1,000 股）`} testId='cond-lots' />
                    )}
                    <Field label='用什麼價格' hint={mode.about}>
                        {() => <Segmented items={modes.map(m => ({ value: m.value, label: m.label, testId: `cond-price-${m.value}` }))} value={form.priceMode} onChange={priceMode => patch({ priceMode })} semantics='toggle' variant='wrap' ariaLabel='用什麼價格' testId='cond-price-mode' />}
                    </Field>
                    {form.priceMode === 'offset' && (
                        <NumberField label={sell ? '往下減幾檔' : '往上加幾檔'} value={form.ticks} onChange={ticks => patch({ ticks })} min={0} max={50} step={1} unit='檔' decimals={0} problem={problems.ticks} hint={`以${BASE_TEXT[form.base]}為準。1 檔是這檔股票最小的跳動單位。`} testId='cond-ticks' />
                    )}
                    {form.priceMode === 'fixed' && <PriceField label={`${sideWord(form.side)}價格`} value={form.fixed} onChange={fixed => patch({ fixed })} contract={contract} last={last} problem={problems.fixed} testId='cond-fixed' />}
                    {priceFix && (
                        <InlineNote tone='warn' role='status' testId='cond-fixed-limit' action={{ label: priceFix.label, onClick: () => patch({ fixed: priceFix.price }), testId: 'cond-fixed-limit-use' }}>
                            {priceFix.text}
                        </InlineNote>
                    )}
                    {rangeOpen
                        ? (
                            <div className={s.card}>
                                <h4 className={s.heading}>價格範圍（選填）</h4>
                                <p className={s.note}>超出範圍時不會自動送單，會先問你。{sell ? '' : '沒填最高價時，超過觸發價 2% 也會先問你。'}</p>
                                <PriceField label='最低價' value={form.min} onChange={min => patch({ min })} contract={contract} last={last} problem={problems.min} testId='cond-min' />
                                <PriceField label='最高價' value={form.max} onChange={max => patch({ max })} contract={contract} last={last} problem={problems.max} testId='cond-max' />
                            </div>
                        )
                        : <button type='button' className={s.button.text} onClick={() => setRangeOpen(true)} data-testid='cond-range-open'>設定可接受的價格範圍（選填）</button>}
                    <Field label='條件成立時' hint={form.onFire === 'ask' ? '不會推播通知，要打開 App 才看得到。適合不急的單，停損請選直接送單。' : '不用你在旁邊，直接送出委託。'}>
                        {() => <Segmented items={[{ value: 'send' as const, label: '直接送單' }, { value: 'ask' as const, label: '先問我' }]} value={form.onFire} onChange={onFire => patch({ onFire })} semantics='toggle' ariaLabel='條件成立時' testId='cond-on-fire' />}
                    </Field>
                </>
            )}

            {current === 'validity' && (
                <>
                    <Field label='監看到什麼時候' problem={problems.validity} hint={form.validity === 'today' ? '到今天 13:30 收盤為止，之後自動失效。' : '到那天 13:30 收盤為止，中間每個交易日都會監看。'}>
                        {() => <Segmented items={[{ value: 'today' as const, label: '只有今天' }, { value: 'date' as const, label: '指定日期', testId: 'cond-validity-date' }]} value={form.validity} onChange={validity => patch({ validity })} semantics='toggle' ariaLabel='監看到什麼時候' testId='cond-validity' />}
                    </Field>
                    {form.validity === 'date' && <DateTimeField type='date' label='最後一天' value={form.date} onChange={date => patch({ date })} problem={problems.date} {...days} testId='cond-date' />}
                    <Field label='備註（選填）'>
                        {() => <input type='text' className={s.input} value={form.note} maxLength={60} aria-label='備註' onChange={e => patch({ note: e.target.value })} />}
                    </Field>
                </>
            )}

            {current !== 'preview' && notes.map(n => <InlineNote key={n} tone='info'>{n}</InlineNote>)}

            {current === 'preview'
                ? <WizardPreview input={toPlanInput(form)} replaces={request.edit?.plan.id ?? null} shadow={status.send === 'off'} idle={idle} entryGuardPct={status.limits?.entryGuardPct ?? null} blocked={blocked} onBack={() => go(step - 1)} onArmed={setArmed} onBusy={onBusy} />
                : (
                    <SheetFooter>
                        {!picking && Object.keys(problems).length > 0 && <p className={s.note} data-testid='cond-next-reason'>{Object.values(problems)[0]}</p>}
                        <div className={s.buttonRow}>
                            {(step > 0 || picking) && <button type='button' className={s.button.plain} onClick={() => (picking ? setPicking(null) : go(step - 1))} data-testid='cond-prev'>{picking ? '返回' : '上一步'}</button>}
                            {!picking && <button type='button' className={s.button.primary} disabled={!ready} onClick={() => go(step + 1)} data-testid='cond-next'>{current === 'validity' ? '看預覽' : '下一步'}</button>}
                        </div>
                    </SheetFooter>
                )}
        </div>
    );
}

function Body({ request, onBusy }: { request: Request; onBusy: (busy: boolean) => void }) {
    const snapshot = useCond('page');
    const editing = request.edit !== undefined;
    const problem = request.problem ?? createProblem(snapshot, editing);
    // 表單在第一次確定可以建立時才產生；之後連線中斷也保留已填的內容，只是不能啟用
    const [ready, setReady] = useState<{ initial: WizardForm; status: EngineStatus } | { reason: string } | null>(null);
    useEffect(() => {
        if (ready || problem || isUnknown(snapshot)) return;
        const status = snapshot.status!;
        const accounts = usableAccounts(status);
        if (request.edit) {
            const form = formFromPlan(request.edit.plan);
            setReady(form ? { initial: form, status } : { reason: '這個條件的內容不能在手機修改。可以取消後重新建立。' });
            return;
        }
        if (request.accountKey && !accounts.some(a => a.account.key === request.accountKey)) {
            setReady({ reason: '這筆持股的帳戶不能用條件單。第一批只支援永豐模擬帳戶，玉山和正式帳戶還沒開放。' });
            return;
        }
        const accountKey = request.accountKey ?? (accounts.length === 1 ? accounts[0]!.account.key : null);
        setReady({ initial: newForm(request.purpose ?? 'exit', condNow(), { contract: request.contract ?? null, accountKey }), status });
    }, [ready, problem, snapshot, request]);

    if (request.problem) return <Blocked text={request.problem} retry={false} />;
    if (ready && 'reason' in ready) return <Blocked text={ready.reason} retry={false} />;
    if (ready) return <Form request={request} initial={ready.initial} status={isUnknown(snapshot) ? ready.status : snapshot.status!} snapshot={snapshot} blocked={problem} onBusy={onBusy} />;
    if (snapshot.connection === 'idle' || snapshot.connection === 'loading' || (snapshot.connection === 'ok' && isUnknown(snapshot))) {
        return <div className={s.sheet}><Skeleton label='讀取條件單伺服器的狀態…' rows={4} testId='cond-wizard-loading' /></div>;
    }
    return problem ? <Blocked text={problem} retry={engineNotes(snapshot, condNow()).some(n => n.key === 'unreachable')} /> : null;
}

export function CondWizardSheet({ request }: { request: Request | null }) {
    const [busy, setBusy] = useState(false);
    // 退場動畫期間保留最後一次的內容
    const lastRequest = useRef(request);
    if (request) lastRequest.current = request;
    const shown = lastRequest.current;
    const onBusy = useCallback((b: boolean) => setBusy(b), []);
    return (
        <BottomSheet open={request !== null} onClose={closeCondWizard} dismissible={!busy} detent='large' title={shown?.edit ? '修改條件單' : '設定條件單'} testId='cond-wizard-sheet'>
            {request && <Body key={request.id} request={request} onBusy={onBusy} />}
        </BottomSheet>
    );
}
