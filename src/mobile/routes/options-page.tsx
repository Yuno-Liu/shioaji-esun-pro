// src/mobile/routes/options-page.tsx — 台指選擇權 T 字報價（#/options；延遲載入，設計規格 §7.9.2）
//
// ┌ 標題
// ├（捲動時固定在上方）到期日選單・［回到價平］／剩餘天數、價平的基準與時間／現在的時段與報價狀態／讀取失敗的說明／欄位名稱
// ├ 每個履約價一列：買權（買價、賣價、成交）｜履約價（價平、即時或快照時間）｜賣權
// └ 說明
// 從入口開啟時價平在畫面中間；返回時回到原本的到期日與位置。點買權或賣權只開那個合約的交易頁，沒有下單入口。
// 行情（訂閱上限、快照）在 components/options/chain-feed；合約讀取在 chain-contracts；純計算在 chain-model。
// 每一格自己讀自己的報價：報價很密時只重繪那一格，頁面與列都不重繪。

import { Crosshair, Layers } from 'lucide-react';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { ensureContract } from '../../lib/contracts-cache';
import {
    buildExpiries, chainUnderlying, contractsForExpiry, daysLeftLabel, DAY_SESSION_CLOSE, msUntilNextBoundary, resolveExpiry, taipeiClock as expiryClock, unverifiedContracts,
    MONTHLY_ROOT, type ExpiryClock, type OptionExpiry,
} from '../../lib/option-expiry';
import { centeredRange, scrollTopFor, visibleRange, type StrikeRange } from '../../lib/option-window';
import { ensureStream } from '../../lib/stream';
import { contractsDay, loadChainContracts, resetChainContracts, type ChainContracts } from '../components/options/chain-contracts';
import { chainFeed, SNAPSHOT_GAP_MS, type FeedStatus } from '../components/options/chain-feed';
import {
    buildRows, contractsFrom, expiryLabel, expiryName, guessIndex, liveWindow, NEAR_SPAN, nearestIndex, priceText, quoteText, referenceText, sideAriaLabel, tradeText,
    type ChainRow, type Side, type SideView,
} from '../components/options/chain-model';
import { chainPlace, savedOptionExpiry, saveChainPlace, saveOptionExpiry } from '../components/options/options-entry';
import { useDocumentVisible } from '../components/trade-info/use-document-visible';
import { navigate } from '../lib/hash-router';
import { rememberSymbolList } from '../lib/symbol-list';
import { taipeiClock } from '../lib/taipei-clock';
import * as s from '../styles/options.css';
import { EmptyState } from '../ui/empty-state';
import { InlineNote } from '../ui/inline-note';
import { PageHeader } from '../ui/page-header';
import { PopUpButton } from '../ui/pop-up-button';
import { Skeleton } from '../ui/skeleton';

/** 捲動停下多久才換即時報價的範圍 */
export const SCROLL_REST_MS = 400;
/** 等台指期近月的商品資料多久；等不到先用加權 */
const FUTURE_WAIT_MS = 3_000;
const MORE = 'more';

// ---- 一格 ----

function useSideView(code: string | undefined): SideView {
    const subscribe = useCallback((l: () => void) => (code ? chainFeed.subscribe(code, l) : () => undefined), [code]);
    return useSyncExternalStore(subscribe, () => chainFeed.view(code), () => chainFeed.view(undefined));
}

function SideCell({ side, row, inMoney, onOpen }: { side: Side; row: ChainRow; inMoney: boolean; onOpen: (side: Side, code: string) => void }) {
    const contract = row[side];
    const view = useSideView(contract?.code);
    if (!contract) return <div className={s.noSide}>沒有合約</div>;
    return (
        <button
            type='button'
            className={`${s.side} ${inMoney ? s.inMoney : ''} ${view.quote === 'live' ? s.live : s.stale}`}
            aria-label={sideAriaLabel(side, row.strike, view, inMoney, taipeiClock(view.at))}
            onClick={() => onOpen(side, contract.code)}
            data-testid={`chain-${side}`}
            data-code={contract.code}
            data-quote={view.quote}
        >
            <span className={s.prices}>
                <span className={s.price}>{quoteText(view, 'bid')}</span>
                <span className={s.price}>{quoteText(view, 'ask')}</span>
            </span>
            <span className={s.trade}>{tradeText(view)}</span>
        </button>
    );
}

/** 履約價下面的小字：即時，或快照是幾點讀的 */
export function stampText(sides: readonly SideView[], atm: boolean): string {
    const prefix = atm ? '價平' : '';
    const old = sides.filter(v => v.quote !== 'live');
    if (sides.length > 0 && old.length === 0) return prefix ? `${prefix}・即時` : '即時';
    const read = old.filter(v => v.at !== null && v.quote !== 'missing').map(v => v.at!);
    if (read.length === 0) return prefix || (old.some(v => v.quote === 'missing') ? '沒有資料' : '等待報價');
    const clock = taipeiClock(Math.min(...read));
    return prefix ? `${prefix}・${clock.slice(0, 5)}` : clock;
}

function Stamp({ row, atm }: { row: ChainRow; atm: boolean }) {
    const call = useSideView(row.call?.code);
    const put = useSideView(row.put?.code);
    return <span className={s.stamp} data-testid='chain-stamp'>{stampText([...(row.call ? [call] : []), ...(row.put ? [put] : [])], atm)}</span>;
}

/** place：這一列在價平的哪一邊；基準還沒讀到時 null，不標價內 */
const Row = memo(function Row({ row, place, onOpen }: { row: ChainRow; place: 'below' | 'atm' | 'above' | null; onOpen: (side: Side, code: string) => void }) {
    return (
        <div className={s.row} data-testid='chain-row' data-strike={row.strike} data-atm={place === 'atm' ? 'true' : undefined}>
            <SideCell side='call' row={row} inMoney={place === 'below'} onOpen={onOpen} />
            <div className={place === 'atm' ? s.strikeAtm : s.strike}>
                <span className={s.strikePrice}>{priceText(row.strike)}</span>
                <Stamp row={row} atm={place === 'atm'} />
            </div>
            <SideCell side='put' row={row} inMoney={place === 'above'} onOpen={onOpen} />
        </div>
    );
});

// ---- 上方的說明 ----

function ReferenceLine({ expiry }: { expiry: OptionExpiry }) {
    const ref = useSyncExternalStore(chainFeed.subscribeReference, chainFeed.getReference);
    const tried = useSyncExternalStore(chainFeed.subscribeReference, chainFeed.referenceTried);
    return (
        <p className={s.reference} data-testid='chain-reference'>
            {`${daysLeftLabel(expiry.daysLeft)}・`}
            {ref ? referenceText(ref) : tried ? '沒有讀到加權或台指期的價格，不標價平' : '加權與台指期讀取中…'}
            {expiry.shiftedFrom !== null ? '。這個到期日因假日調整過' : ''}
        </p>
    );
}

export function statusText(st: FeedStatus): string {
    switch (st.session) {
        case 'ended': return '這個到期日今天 13:30 已停止交易，等待結算。下面是最後的報價';
        case 'closed': return '休市中，下面是最後的報價，不是現在的價';
        case 'preopen': return '還沒開盤，報價可能是試撮，不是成交';
        default: return st.streaming ? `${st.session === 'night' ? '夜盤' : '日盤'}・粗字即時，淡字是快照（附時間）` : '即時連線中斷，下面都是快照（附時間）';
    }
}

function StatusLines() {
    const st = useSyncExternalStore(chainFeed.subscribeStatus, chainFeed.getStatus);
    return (
        <>
            <p className={s.status} data-testid='chain-status'>{statusText(st)}</p>
            {st.failed > 0 ? (
                <InlineNote tone='warn' role='status' testId='chain-sub-failed' action={{ label: '重試', onClick: chainFeed.retry, testId: 'chain-sub-retry' }}>
                    {`${st.failed} 個合約的即時報價沒有訂閱成功，先顯示快照。`}
                </InlineNote>
            ) : null}
            {st.stalled > 0 ? (
                <InlineNote tone='warn' role='status' testId='chain-sub-stalled'>
                    {`${st.stalled} 個合約的即時報價停住了，先顯示快照。最快每分鐘重新訂閱一次。`}
                </InlineNote>
            ) : null}
            {st.error ? (
                <InlineNote tone='warn' role='status' testId='chain-read-error'>
                    {`${st.error}。${st.readAt ? `淡字停在 ${taipeiClock(st.readAt)} 或更早。` : ''}`}
                </InlineNote>
            ) : null}
        </>
    );
}

// ---- 表格 ----

interface Geometry { main: HTMLElement; listTop: number; headHeight: number; rowHeight: number; viewport: number }

function ChainTable({ expiry, rows, underlying, active, toolbar, notes }: {
    expiry: OptionExpiry; rows: ChainRow[]; underlying: string; active: boolean; toolbar: ReactNode; notes: ReactNode;
}) {
    const headRef = useRef<HTMLDivElement | null>(null);
    const listRef = useRef<HTMLDivElement | null>(null);
    const geometry = useRef<Geometry | null>(null);
    const liveRange = useRef<StrikeRange | null>(null);
    /** 使用者捲動過、或回到上次的位置：不再自動置中 */
    const placed = useRef(false);
    const autoTop = useRef<number | null>(null);
    const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

    const tried = useSyncExternalStore(chainFeed.subscribeReference, chainFeed.referenceTried);
    const atmIndex = useSyncExternalStore(chainFeed.subscribeReference, () => nearestIndex(rows, chainFeed.getReference()?.value));
    const center = atmIndex >= 0 ? atmIndex : guessIndex(rows);
    // 離開一陣子再進來，手上的基準可能是幾分鐘前的：先照它放，讀到新的（或讀取失敗）才算定案，也才開始訂閱
    const openedAt = useRef(Date.now());
    const fresh = useSyncExternalStore(chainFeed.subscribeStatus, () => {
        const { error, readAt } = chainFeed.getStatus();
        return error !== null || (readAt !== null && readAt >= openedAt.current - 2 * SNAPSHOT_GAP_MS);
    });
    const ready = tried && fresh;
    const latest = useRef({ center, ready });
    latest.current = { center, ready };

    const measure = useCallback((): { g: Geometry; top: number } | null => {
        const list = listRef.current, head = headRef.current;
        const main = list?.closest?.('main') as HTMLElement | null | undefined;
        const rowHeight = list?.firstElementChild?.getBoundingClientRect().height ?? 0;
        if (!list || !head || !main || !(rowHeight > 0)) return null;
        const g: Geometry = {
            main,
            rowHeight,
            listTop: list.getBoundingClientRect().top - main.getBoundingClientRect().top + main.scrollTop,
            headHeight: head.getBoundingClientRect().height,
            // main 延伸到底部分頁列下面，用內距讓出來
            viewport: main.clientHeight - (parseFloat(getComputedStyle(main).paddingBottom) || 0),
        };
        geometry.current = g;
        return { g, top: main.scrollTop - g.listTop + g.headHeight };
    }, []);

    const note = useCallback(() => {
        const g = geometry.current;
        if (!g) return;
        const top = g.main.scrollTop - g.listTop + g.headHeight;
        const i = Math.min(rows.length - 1, Math.max(0, Math.floor(top / g.rowHeight)));
        saveChainPlace({ key: expiry.key, strike: rows[i]!.strike, offset: top - i * g.rowHeight });
    }, [rows, expiry.key]);

    /** 捲動停下來之後：看得到的列換成即時，附近的列讀快照 */
    const settle = useCallback(() => {
        const m = measure();
        const visible = (m && visibleRange(m.top, m.g.viewport, m.g.headHeight, m.g.rowHeight, rows.length)) ?? centeredRange(latest.current.center, rows.length, 5);
        const middle = Math.round((visible.first + visible.last) / 2);
        const range = liveWindow(visible, rows.length, liveRange.current);
        liveRange.current = range;
        const probe = rows[0]!.call ?? rows[0]!.put!;
        chainFeed.setWant({
            probe,
            underlying,
            // 基準還沒讀到就訂，訂到的是估計位置的，馬上又要整批換掉
            live: latest.current.ready || (placed.current && chainFeed.referenceTried()) ? contractsFrom(rows, range, middle) : [],
            near: contractsFrom(rows, centeredRange(middle, rows.length, NEAR_SPAN), middle),
            screen: contractsFrom(rows, visible, middle),
        });
        if (m) note();
    }, [measure, note, rows, underlying]);

    const settleRef = useRef(settle);

    const scrollTo = useCallback((top: (g: Geometry) => number) => {
        const m = measure();
        if (!m) return;
        m.g.main.scrollTop = top(m.g) + m.g.listTop - m.g.headHeight;
        autoTop.current = m.g.main.scrollTop;
    }, [measure]);
    const toAtm = useCallback(() => {
        scrollTo(g => scrollTopFor(latest.current.center, g.viewport, g.headHeight, g.rowHeight));
    }, [scrollTo]);

    // 第一次：回到上次的位置，沒有就把（估計的）價平放中間
    useLayoutEffect(() => {
        const last = chainPlace();
        const at = last?.key === expiry.key ? rows.findIndex(r => r.strike === last.strike) : -1;
        const offset = last?.offset ?? 0;
        if (at >= 0) {
            placed.current = true;
            scrollTo(g => at * g.rowHeight + offset);
        } else {
            placed.current = latest.current.ready;
            toAtm();
        }
        settle();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    // 基準讀到了：使用者還沒捲動就移到價平，並開始訂閱
    useLayoutEffect(() => {
        if (!ready) return;
        if (!placed.current) toAtm();
        placed.current = true;
        settle();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [ready]);

    useEffect(() => {
        const main = listRef.current?.closest?.('main') as HTMLElement | null | undefined;
        const rest = () => {
            clearTimeout(timer.current);
            timer.current = setTimeout(settle, SCROLL_REST_MS);
        };
        const onScroll = () => {
            if (autoTop.current === null || Math.abs(main!.scrollTop - autoTop.current) > 1) placed.current = true;
            note();
            rest();
        };
        main?.addEventListener('scroll', onScroll, { passive: true });
        // 轉向、上方說明變高：看得到的列不同
        const observer = typeof ResizeObserver === 'function' && main ? new ResizeObserver(rest) : null;
        if (observer && main) { observer.observe(main); if (headRef.current) observer.observe(headRef.current); }
        return () => {
            clearTimeout(timer.current);
            main?.removeEventListener('scroll', onScroll);
            observer?.disconnect();
        };
    }, [settle, note]);

    useEffect(() => {
        settleRef.current = settle;
        settle(); // 合約更新過（例如加入更遠的月份）：重新交出範圍，不必放掉訂閱
    }, [settle]);
    useEffect(() => {
        if (!active) return undefined;
        ensureStream();
        settleRef.current();
        chainFeed.setActive(true);
        return () => chainFeed.setActive(false);
    }, [active]);
    useEffect(() => () => chainFeed.stop(), []);

    const open = useCallback((side: Side, code: string) => {
        note();
        rememberSymbolList(
            `${expiryName(expiry)} ${side === 'call' ? '買權' : '賣權'}`,
            rows.flatMap(r => (r[side] ? [{ key: r[side]!.code, name: r[side]!.name }] : [])),
            code,
        );
        navigate({ name: 'trade', code });
    }, [note, rows, expiry]);
    const openRef = useRef(open);
    openRef.current = open;
    const onOpen = useCallback((side: Side, code: string) => openRef.current(side, code), []);

    return (
        <>
            <div ref={headRef} className={s.head} data-testid='chain-head'>
                <div className={s.toolbar}>
                    {toolbar}
                    <button type='button' className={s.toAtm} onClick={toAtm} data-testid='chain-to-atm'>
                        <Crosshair className={s.toAtmIcon} aria-hidden='true' focusable='false' />
                        回到價平
                    </button>
                </div>
                <ReferenceLine expiry={expiry} />
                <StatusLines />
                {notes}
                <div className={s.columns} aria-hidden='true'>
                    <span className={s.columnSide}><b className={s.columnTitle}>買權</b><span>買價</span><span>賣價</span></span>
                    <span className={s.columnStrike}>履約價</span>
                    <span className={s.columnSide}><b className={s.columnTitle}>賣權</b><span>買價</span><span>賣價</span></span>
                </div>
            </div>
            <div ref={listRef} data-testid='chain-list'>
                {rows.map((row, i) => (
                    <Row key={row.strike} row={row} place={atmIndex < 0 ? null : i === atmIndex ? 'atm' : i < atmIndex ? 'below' : 'above'} onOpen={onOpen} />
                ))}
            </div>
            <div className={s.legend}>
                <p className={s.legendLine}>點買權或賣權，開啟那個合約的交易頁。有底色的是價內；價平以上面寫的加權或台指期為準。</p>
                <p className={s.legendLine}>即時報價最多 12 個履約價，捲動停下後才換成看得到的那些。其他列與全部的成交價，大約每 10 秒更新一次。</p>
                <p className={s.legendLine}>「無」是這一邊沒有人掛單。「舊成交」是之前交易時段的成交。</p>
            </div>
        </>
    );
}

// ---- 頁面 ----

interface PageClock extends ExpiryClock { day: string }
const readClock = (): PageClock => ({ ...expiryClock(), day: contractsDay() });

/** 到期日列表會改變的時刻：13:45、午夜、08:30（換新的合約）；回到前景時重看一次 */
function useChainClock(active: boolean): PageClock {
    const [clock, setClock] = useState(readClock);
    useEffect(() => {
        if (!active) return undefined;
        const update = () => setClock(prev => {
            const next = readClock();
            // 時刻只影響「到期日過了收盤沒有」，沒過界就不重繪
            return next.date === prev.date && next.day === prev.day && (next.minutes >= DAY_SESSION_CLOSE) === (prev.minutes >= DAY_SESSION_CLOSE) ? prev : next;
        });
        update();
        const untilNew = ((8 * 60 + 30 - expiryClock().minutes + 1440) % 1440 || 1440) * 60_000;
        const id = setTimeout(update, Math.min(msUntilNextBoundary(), untilNew) + 1_000);
        return () => clearTimeout(id);
    }, [active, clock]);
    return clock;
}

type Loaded = { data: ChainContracts | null; loading: boolean; failed: boolean };

function useChainContracts(day: string, full: boolean, attempt: number): Loaded {
    const [state, setState] = useState<Loaded>({ data: null, loading: true, failed: false });
    useEffect(() => {
        let gone = false;
        setState(prev => ({ ...prev, loading: true }));
        loadChainContracts(full, day).then(
            data => { if (!gone) setState({ data, loading: false, failed: false }); },
            () => { if (!gone) setState(prev => ({ ...prev, loading: false, failed: true })); },
        );
        return () => { gone = true; };
    }, [day, full, attempt]);
    return state;
}

/** 台指期近月的商品資料（價平的基準用）；讀不到不擋畫面 */
function useFutureReady(): boolean {
    const [ready, setReady] = useState(false);
    useEffect(() => {
        let gone = false;
        const done = () => { if (!gone) setReady(true); };
        const timer = setTimeout(done, FUTURE_WAIT_MS);
        chainFeed.forgetOld();
        ensureContract('TXFR1', 'FUT').then(c => { chainFeed.setFuture(c); }).catch(() => undefined).then(done);
        return () => { gone = true; clearTimeout(timer); };
    }, []);
    return ready;
}

export function OptionsPage() {
    const active = useDocumentVisible();
    const clock = useChainClock(active);
    const [choice, setChoice] = useState(savedOptionExpiry);
    const [full, setFull] = useState(false);
    const [attempt, setAttempt] = useState(0);
    const { data, loading, failed } = useChainContracts(clock.day, full, attempt);
    const futureReady = useFutureReady();

    const expiries = useMemo(() => (data ? buildExpiries(data.rows, clock, { identified: data.identified }) : []), [data, clock]);
    const unlisted = useMemo(() => (data ? unverifiedContracts(data.rows, clock, { identified: data.identified }) : 0), [data, clock]);
    const listed = !!choice && expiries.some(e => e.key === choice);
    // 記住的是更遠的月份：讀全部的月份才找得到
    const far = !!data && !data.full && !listed && !!choice && choice.startsWith(`${MONTHLY_ROOT}:`) && choice.slice(MONTHLY_ROOT.length + 1) > clock.date;
    useEffect(() => { if (far) setFull(true); }, [far]);
    const waitingFar = far && !(full && failed);

    const key = resolveExpiry(expiries, choice);
    const expiry = expiries.find(e => e.key === key);
    const rows = useMemo(() => (data && key ? buildRows(contractsForExpiry(data.rows, key)) : []), [data, key]);
    const underlying = useMemo(() => (data ? chainUnderlying(data.rows, { identified: data.identified }) : undefined) ?? 'IX0001', [data]);
    // 第一次沒有記住的：記下目前這個，之後到期才說得出原本看的是哪一個
    useEffect(() => {
        if (!choice && key) { setChoice(key); saveOptionExpiry(key); }
    }, [choice, key]);

    const pick = (next: string) => {
        if (next === MORE) { setFull(true); return; }
        setChoice(next);
        saveOptionExpiry(next);
    };
    const reload = () => {
        if (data && data.failures.length === 0) resetChainContracts();
        setAttempt(n => n + 1);
    };

    const body = (): ReactNode => {
        if (waitingFar || (!data && loading) || (expiry && !futureReady)) return <div className={s.inset}><Skeleton label='選擇權合約讀取中…' rows={8} testId='chain-loading' /></div>;
        if (!data) {
            return <EmptyState icon={Layers} title='選擇權合約讀取失敗' description='請確認網路後重試。' action={{ label: '重試', onClick: reload, testId: 'chain-reload' }} testId='chain-load-error' />;
        }
        if (!expiry || rows.length === 0) {
            return (
                <EmptyState
                    icon={Layers}
                    title={data.failures.length > 0 ? '選擇權合約沒有讀完整' : '今天沒有台指選擇權合約'}
                    description={data.failures.length > 0 ? `沒有讀到：${data.failures.join('、')}。` : '伺服器沒有列出還沒到期的合約。開盤前可能還在更新，請稍後再試。'}
                    action={{ label: loading ? '讀取中…' : '重新讀取', onClick: reload, testId: 'chain-reload' }}
                    testId='chain-empty'
                />
            );
        }
        const year = expiries[0]!.date.slice(0, 4);
        const options = [...expiries.map(e => ({ value: e.key, label: expiryLabel(e, year) })), ...(data.full ? [] : [{ value: MORE, label: full && loading ? '更遠的月份讀取中…' : '更遠的月份…', disabled: full && loading }])];
        const switched = choice !== null && choice !== key;
        const problems = [
            ...(data.failures.length > 0 ? [`沒有讀到 ${data.failures.join('、')}，到期日可能不齊全。`] : []),
            ...(unlisted > 0 ? [`${unlisted} 個合約的資料不完整，沒有列出。`] : []),
            ...(failed ? [full && !data.full ? '更遠的月份沒有讀到。' : '合約更新失敗，先用之前讀到的。'] : []),
        ];
        return (
            <ChainTable
                key={key}
                expiry={expiry}
                rows={rows}
                underlying={underlying}
                active={active}
                toolbar={<PopUpButton className={s.picker} value={key} displayLabel={expiryName(expiry)} options={options} onChange={pick} ariaLabel='到期日' testId='chain-expiry' />}
                notes={(
                    <>
                        {full && loading && !data.full ? <p className={s.status} role='status' data-testid='chain-more'>更遠的月份讀取中…</p> : null}
                        {full && data.full && !loading ? <p className={s.status} role='status' data-testid='chain-more'>到期日選單已加入更遠的月份</p> : null}
                        {switched ? (
                            <InlineNote tone='info' role='status' testId='chain-switched' action={{ label: '知道了', onClick: () => pick(key) }}>
                                {`原本看的 ${choice.split(':')[1]!.slice(5).replace('-', '/')} ${far ? '還沒讀到，先看' : '到期日已經到期或沒有合約，改看'} ${expiryName(expiry)}。`}
                            </InlineNote>
                        ) : null}
                        {problems.length > 0 ? (
                            <InlineNote tone='warn' role='status' testId='chain-partial' action={{ label: '重試', onClick: reload, disabled: loading, testId: 'chain-partial-retry' }}>
                                {problems.join('')}
                            </InlineNote>
                        ) : null}
                    </>
                )}
            />
        );
    };
    return (
        <section className={s.page} data-testid='page-options'>
            <PageHeader title='台指選擇權' />
            {body()}
        </section>
    );
}
