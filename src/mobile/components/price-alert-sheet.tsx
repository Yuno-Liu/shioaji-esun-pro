// src/mobile/components/price-alert-sheet.tsx — 到價提醒面板：設定一則、看全部、刪除、再設一次（延遲載入）
//
// 只設定通知，沒有任何下單、改單、刪單的入口。方向由現價決定並寫成一句話；現在已經成立的條件不收。
// 現價的規則和下單面板相同（訂閱中斷過的成交、上一個時段的價不算現價），沒有現價就不能設。

import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useLastOpen } from '../../hooks/use-session-values';
import { ensureContract, useContract } from '../../lib/contracts-cache';
import { marketTime } from '../../lib/display-book';
import { lastOpen } from '../../lib/limit-state';
import { realTrade } from '../../lib/trial-frame';
import type { ContractInfo } from '../../lib/types/contract';
import type { Snapshot } from '../../lib/types/market';
import { stepPrice } from '../../lib/utils/ticksize';
import { useLiveSnapshot } from '../hooks/use-live-snapshot';
import { ROW_PRICE_MS } from '../hooks/use-live-prices';
import { pacedFeed, usePacedQuote, type PacedQuote, type SameQuote } from '../hooks/use-paced-quote';
import { taipeiDate } from '../lib/ca-expiry-check';
import { unlockFillAudio } from '../lib/fill-audio';
import { navigate } from '../lib/hash-router';
import { formatQuotePrice } from '../lib/num-format';
import type { AlertSheetView } from '../lib/price-alert-link';
import { alertName, conditionText, firedText, NEED_PRICE_TEXT, pctText, planAlert, snapshotPrices, tickPrices, todayPrices, trialSnapshot, type AlertMode, type AlertPrices } from '../lib/price-alert-rules';
import { getAlertWatchStates, subscribeAlertWatchStates, type AlertWatchState } from '../lib/price-alert-watch';
import { createAlert, CREATE_PROBLEM_TEXT, MAX_ALERTS, removeAlert, useAlerts, type PriceAlert } from '../lib/price-alerts';
import { sessionMarket } from '../lib/session-market';
import { taipeiClock } from '../lib/taipei-clock';
import * as controls from '../styles/controls.css';
import * as styles from '../styles/price-alert.css';
import { EmptyState } from '../ui/empty-state';
import { InlineNote } from '../ui/inline-note';
import { Segmented } from '../ui/segmented';
import { Stepper } from '../ui/stepper';
import { BottomSheet } from './bottom-sheet';

const sameLastTrade: SameQuote = (a, b) => a?.tick === b?.tick && a?.tradeOld === b?.tradeOld;

/** 現在的價；沒有、或不確定是不是這個時段的，是 null */
function currentPrices(c: ContractInfo, quote: PacedQuote | undefined, snapshot: Snapshot | undefined, opened: number, now: number): AlertPrices | null {
    const market = sessionMarket(quote, quote?.tradeOld ? undefined : realTrade(quote), snapshot, opened);
    if (market.unproven) return null;
    if (market.trade) return tickPrices(c, market.trade, now);
    return market.snapshot && !trialSnapshot(c, market.snapshot) ? snapshotPrices(c, market.snapshot, now) : null;
}

const MODES = [{ value: 'price', label: '到價', testId: 'alert-mode-price' }, { value: 'pct', label: '漲跌幅', testId: 'alert-mode-pct' }] as const;
const DEFAULT_PCT = '3';
/** 按一下加減多少百分點 */
const PCT_STEP = 0.5;

/** again：「再設一次」的那一則 */
interface FormStart { mode: AlertMode; text: string; again?: PriceAlert }

function AlertForm({ contract, start, onDone }: { contract: ContractInfo; start: FormStart; onDone: () => void }) {
    const quote = usePacedQuote(contract.code, { tickOnly: true, every: ROW_PRICE_MS, same: sameLastTrade });
    const opened = useLastOpen(contract);
    const trade = quote?.tradeOld ? undefined : realTrade(quote);
    const { snapshot, loading } = useLiveSnapshot(contract, !trade || marketTime(trade.date, trade.time) < opened, opened);
    const [mode, setMode] = useState(start.mode);
    const [priceText, setPriceText] = useState(start.mode === 'price' ? start.text : '');
    const [pctInput, setPctInput] = useState(start.mode === 'pct' ? start.text : DEFAULT_PCT);
    const [message, setMessage] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const now = Date.now();
    const prices = currentPrices(contract, quote, snapshot, opened, now);
    // 第一次有現價時帶入，之後不再跟著跳
    const known = prices?.price;
    useEffect(() => {
        if (known !== undefined) setPriceText(t => t || formatQuotePrice(contract, known, { grouping: false }));
    }, [known === undefined]); // eslint-disable-line react-hooks/exhaustive-deps

    const text = mode === 'price' ? priceText : pctInput;
    const plan = planAlert(contract, mode, text, prices, now, start.again);
    const problem = 'problem' in plan ? plan.problem : null;
    const pct = prices && todayPrices(contract, prices, now).pct;
    const edit = (next: string) => {
        setMessage(null);
        (mode === 'price' ? setPriceText : setPctInput)(next);
    };
    const step = (dir: 1 | -1) => {
        const value = Number(text.replaceAll(',', ''));
        if (mode === 'pct') { edit(pctText(Math.max(PCT_STEP, (value || 0) + dir * PCT_STEP)).replaceAll(',', '')); return; }
        const from = value > 0 ? value : prices?.price;
        const next = from ? stepPrice(contract, from, dir) : 0;
        if (next > 0) edit(formatQuotePrice(contract, next, { grouping: false }));
    };
    const submit = async () => {
        if ('problem' in plan || busy) return;
        // 在點擊裡解鎖，之後到價才會出聲（iPhone）
        unlockFillAudio(true);
        // 畫面最多半秒更新一次：用最新的成交再判斷一次，方向變了就請使用者重看
        const at = Date.now();
        const fresh = planAlert(contract, mode, text, currentPrices(contract, pacedFeed(contract.code).get(), snapshot, lastOpen(contract, at), at), at, start.again);
        if ('problem' in fresh) { setMessage(fresh.problem); return; }
        if (fresh.draft.kind !== plan.draft.kind) { setMessage('價格剛剛變動，已經過了這個價。請看清楚方向後再按一次。'); return; }
        setBusy(true);
        const failed = await createAlert(fresh.draft, start.again?.id).catch(() => 'storage' as const);
        setBusy(false);
        if (failed) setMessage(CREATE_PROBLEM_TEXT[failed]);
        else onDone();
    };
    return (
        <section className={styles.form} data-testid='alert-form'>
            <h3 className={styles.heading}>{alertName(contract)}</h3>
            <p className={styles.now} data-testid='alert-now'>
                {prices ? `現價 ${formatQuotePrice(contract, prices.price)}${pct === null ? '' : `（${pct > 0 ? '+' : ''}${pct.toFixed(2)}%）`}` : loading ? '讀取現價中…' : '沒有現價'}
            </p>
            <Segmented items={MODES} value={mode} onChange={v => { setMode(v); setMessage(null); }} semantics='toggle' ariaLabel='提醒條件' />
            <Stepper
                value={text}
                onChange={edit}
                onStep={step}
                inputMode='decimal'
                ariaLabel={mode === 'price' ? '提醒價格' : '漲跌幅百分比'}
                decLabel={mode === 'price' ? '價格減一檔' : '減少 0.5%'}
                incLabel={mode === 'price' ? '價格加一檔' : '增加 0.5%'}
                unit={mode === 'pct' ? '%' : undefined}
                invalid={'problem' in plan && !plan.atPrice && prices !== null}
                testId='alert-value'
            />
            {problem === null
                ? <p className={styles.sentence} data-testid='alert-sentence'>{(plan as { sentence: string }).sentence}</p>
                : <p className={styles.problem} data-testid='alert-problem'>{problem === NEED_PRICE_TEXT && loading ? '讀取現價中…' : problem}</p>}
            {message && <InlineNote tone='warn' role='alert' testId='alert-message'>{message}</InlineNote>}
            <button type='button' className={controls.button.primary} disabled={problem !== null || busy} onClick={() => { void submit(); }} data-testid='alert-create'>
                {start.again && ('problem' in plan || plan.draft.kind === start.again.kind) ? '再設一次' : '設定提醒'}
            </button>
        </section>
    );
}

/** 讀到商品資料才顯示表單 */
function FormFor({ code, ...rest }: { code: string; start: FormStart; onDone: () => void }) {
    const contract = useContract(code);
    const [failed, setFailed] = useState(false);
    const [attempt, setAttempt] = useState(0);
    useEffect(() => {
        let active = true;
        setFailed(false);
        ensureContract(code).catch(() => { if (active) setFailed(true); });
        return () => { active = false; };
    }, [code, attempt]);
    if (contract) return <AlertForm contract={contract} {...rest} />;
    if (failed) return <InlineNote tone='warn' action={{ label: '重試', onClick: () => setAttempt(n => n + 1) }} testId='alert-contract-failed'>讀不到 {code} 的商品資料，暫時不能設定。</InlineNote>;
    return <p className={styles.state}>讀取商品資料中…</p>;
}

const WATCH_TEXT: Record<AlertWatchState, string> = {
    watching: '提醒中',
    unchecked: '提醒中，但之前漏掉的價格還沒查到，會再查',
    waiting: '還沒開始提醒：等待商品資料或行情連線，好了會補查',
    failed: '讀不到這個商品的行情，現在不會提醒；會再試',
    gone: '已失效：查無這個商品（可能已到期或下市），不會再提醒，請刪除',
};
function firedTime(ts: number): string {
    const date = taipeiDate(ts);
    return `${date === taipeiDate(Date.now()) ? '' : `${date.slice(5).replace('-', '/')} `}${taipeiClock(ts)}`;
}

function AlertRow({ alert, watch, onOpen, onAgain }: { alert: PriceAlert; watch: AlertWatchState | undefined; onOpen: () => void; onAgain: () => void }) {
    const contract = useContract(alert.code);
    const name = alertName(alert);
    const fired = alert.state === 'fired';
    const label = `${name} ${conditionText(alert, contract)}`;
    const state = watch ?? 'waiting';
    return (
        <li className={styles.item} data-testid='alert-item' data-state={alert.state}>
            <button type='button' className={styles.itemName} onClick={onOpen} aria-label={`開啟 ${name} 的交易頁`} data-testid='alert-open'>{name}</button>
            <p className={styles.condition}>{conditionText(alert, contract)}</p>
            <p className={fired || state === 'watching' ? styles.state : styles.stateWarn} data-testid='alert-state'>
                {fired ? `已通知 ${firedTime(alert.firedAt ?? alert.createdAt)} · ${firedText(alert, contract)}` : WATCH_TEXT[state]}
            </p>
            <div className={styles.actions}>
                {fired && <button type='button' className={controls.button.neutral} onClick={onAgain} aria-label={`再設一次：${label}`} data-testid='alert-again'>再設一次</button>}
                <button type='button' className={controls.button.neutral} onClick={() => { void removeAlert(alert.id); }} aria-label={`刪除：${label}`} data-testid='alert-delete'>刪除</button>
            </div>
        </li>
    );
}

const order = (a: PriceAlert, b: PriceAlert) => (a.state === b.state ? (b.firedAt ?? b.createdAt) - (a.firedAt ?? a.createdAt) : a.state === 'active' ? -1 : 1);

export function PriceAlertSheet({ view, onClose }: { view: AlertSheetView | null; onClose: () => void }) {
    const alerts = useAlerts();
    const watch = useSyncExternalStore(subscribeAlertWatchStates, getAlertWatchStates);
    // 關閉動畫期間保留最後的內容
    const last = useRef<AlertSheetView | null>(null);
    if (view) last.current = view;
    const [form, setForm] = useState<{ view: AlertSheetView | null; code: string; start: FormStart; key: number } | null>(null);
    const [done, setDone] = useState(false);
    const shown = view ?? last.current;
    // 每次打開都是新的表單；「再設一次」換成那一則的條件
    const current = form && form.view === shown ? form : null;
    const code = current?.code ?? shown?.code ?? null;
    useEffect(() => { setDone(false); }, [view]);
    // 「再設一次」可能是從下面的清單按的：捲到表單並移動焦點
    const formRef = useRef<HTMLDivElement | null>(null);
    const againKey = current?.start.again ? current.key : 0;
    useEffect(() => {
        if (!againKey) return;
        formRef.current?.scrollIntoView?.({ block: 'start' });
        formRef.current?.focus({ preventScroll: true });
    }, [againKey]);

    const again = (a: PriceAlert) => {
        setDone(false);
        setForm(f => ({
            view: shown, code: a.code, key: (f?.key ?? 0) + 1,
            start: { mode: a.kind === 'change' ? 'pct' : 'price', text: String(a.level), again: a },
        }));
    };
    const created = () => {
        setDone(true);
        // 清空表單，再設下一則；「再設一次」設完就收起來，回到原本的商品
        setForm(f => (shown?.code ? { view: shown, code: shown.code, key: (f?.key ?? 0) + 1, start: { mode: 'price', text: '' } } : null));
    };
    const openTrade = (target: string) => {
        onClose();
        navigate({ name: 'trade', code: target });
    };
    const sorted = [...alerts].sort(order);
    return (
        <BottomSheet open={view !== null} onClose={onClose} title='到價提醒' testId='price-alert-sheet' detent='large'>
            <div className={styles.sheet}>
                {done && <InlineNote tone='info' role='status' testId='alert-done'>已設定，可以在下面的清單看到。</InlineNote>}
                {code && (
                    <div ref={formRef} className={styles.formArea} tabIndex={-1} role='group' aria-label={againKey ? '再設一次' : '設定提醒'} data-testid='alert-form-area'>
                        <FormFor key={`${code}|${current?.key ?? 0}`} code={code} start={current?.start ?? { mode: 'price', text: '' }} onDone={created} />
                    </div>
                )}
                <InlineNote tone='info' testId='alert-limits'>
                    只在這個 App 開著、停留在畫面上時有效。關掉或切到別的 App 時不會通知，回來時會補查當天的價格，查不到的會在清單寫明。只會通知，不會送出任何委託。
                </InlineNote>
                <section>
                    <h3 className={styles.heading}>全部提醒（{alerts.length}／{MAX_ALERTS}）</h3>
                    {sorted.length === 0
                        ? <EmptyState title='還沒有提醒' description={code ? undefined : '到商品的交易頁按鈴，或長按自選清單的商品來設定。'} testId='alert-empty' />
                        : (
                            <ul className={styles.list} data-testid='alert-list'>
                                {sorted.map(a => <AlertRow key={a.id} alert={a} watch={watch.get(a.code)} onOpen={() => openTrade(a.code)} onAgain={() => again(a)} />)}
                            </ul>
                        )}
                </section>
            </div>
        </BottomSheet>
    );
}
