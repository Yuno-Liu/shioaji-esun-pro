// src/mobile/components/derivs/warrants-part.tsx — 「股期・權證」面板的權證
//
// - 打開這一頁才讀清單（一檔股票最多一千多檔）。篩選、排序都在手機上做，每次多顯示 PAGE 列。
// - 行情只查畫面上看得到的列（捲動停下才查），每檔最多 WARRANT_REFRESH_MS 查一次；和現貨合在同一個請求。
// - 篩選與順序用同一個股價算好後就固定，不跟著行情跳動，避免點錯列；按［重新篩選］或改條件才重算。列上的價內外 % 用最新的股價。
//   重新打開面板、或離開很久再回來時，等查到新的股價才算，不用之前留下的。
// - 買賣價差只用交易時間內查到的五檔；今天沒有成交的也有。
// - 依成交量排序要知道每一檔的量：一次查完符合的全部，最多 BATCH_MAX 檔，超過就請使用者縮小範圍。
// - 只列資料，不算隱含波動率、不推薦。

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ContractInfo } from '../../../lib/types/contract';
import { limitsCurrent } from '../../../lib/limit-state';
import {
    bidAskSpread, DEFAULT_WARRANT_FILTER, daysLeft, EXPIRY_OPTIONS, filterWarrants, MONEY_OPTIONS, moneyness, moneynessText, newestTradeDay,
    priceView, SORT_OPTIONS, sortWarrants, tradeOf, type Answer, type WarrantFilter, type WarrantSort,
} from '../../lib/deriv-prices';
import { taipeiDate } from '../../lib/futures-lists';
import { fmtInt, formatQuotePrice } from '../../lib/num-format';
import { BATCH_MAX, type FeedState } from '../../lib/snapshot-feed';
import { keepWarrantList, loadWarrants, peekWarrants, warrantContract, warrantMark, type Warrant, type WarrantList } from '../../lib/stock-derivs';
import { taipeiClock } from '../../lib/taipei-clock';
import * as controls from '../../styles/controls.css';
import * as s from '../../styles/derivs.css';
import * as ms from '../../styles/market-signals.css';
import { EmptyState } from '../../ui/empty-state';
import { InlineNote } from '../../ui/inline-note';
import { PopUpButton } from '../../ui/pop-up-button';
import { Segmented } from '../../ui/segmented';
import { Skeleton } from '../../ui/skeleton';
import { FALLBACK_VISIBLE_ROWS, useVisibilityTracker, type VisibilityTracker } from '../quote-row';
import { ChangeText, FeedStatus, LoadFailed, monthDay, openDeriv, PriceText, stockName, useFeed, useLoaded, type PartProps } from './deriv-parts';

export const WARRANT_REFRESH_MS = 15_000;
export const PAGE = 40;
/** 離開後回來：篩選用的股價比這個舊就重算，否則留著原本的順序與位置 */
export const BASIS_KEEP_MS = 10 * 60_000;
/** 捲動停下這麼久才查新出現的列 */
export const SETTLE_MS = 300;

/** 上次選的條件：看完一檔回來時沿用（只在這次開啟期間） */
let last: { filter: WarrantFilter; sort: WarrantSort } = { filter: DEFAULT_WARRANT_FILTER, sort: 'money' };
export function resetWarrantFilterForTest(): void {
    last = { filter: DEFAULT_WARRANT_FILTER, sort: 'money' };
}

/** 算價內外用的股價 */
interface Spot { price: number; text: string }

/** 最近一筆成交；還沒查到行情時 undefined；查了也沒有就用今天的參考價，都沒有時 null */
function spotOf(stock: ContractInfo, state: FeedState, today: string): Spot | null | undefined {
    const answer = state.answers.get(stock.code);
    if (!answer && !state.error) return undefined;
    const trade = answer?.snapshot ? tradeOf(stock, answer.snapshot, answer.asked) : null;
    if (trade) return { price: trade.price, text: `股價 ${formatQuotePrice(stock, trade.price)}（${[trade.day === today ? '' : monthDay(trade.day), trade.time ?? ''].filter(Boolean).join(' ') || '收盤'}）` };
    return stock.reference > 0 && limitsCurrent(stock, Date.now()) ? { price: stock.reference, text: `參考價 ${formatQuotePrice(stock, stock.reference)}（沒有可用的成交價）` } : null;
}

interface RowProps {
    warrant: Warrant;
    contract: ContractInfo;
    answer: Answer | undefined;
    spot: number | null;
    day: string | null;
    today: string;
    failed: boolean;
    tracker: VisibilityTracker | null;
    fallbackVisible: boolean;
    onVisible: (code: string, visible: boolean) => void;
    onOpen: (code: string) => void;
}

const WarrantRow = memo(function WarrantRow({ warrant: w, contract, answer, spot, day, today, failed, tracker, fallbackVisible, onVisible, onOpen }: RowProps) {
    const ref = useRef<HTMLButtonElement | null>(null);
    const { code } = w;
    useEffect(() => {
        if (!tracker) return undefined;
        const el = ref.current;
        if (!tracker.supported || !el) {
            if (fallbackVisible) onVisible(code, true);
            return () => onVisible(code, false);
        }
        const stop = tracker.observe(el, visible => onVisible(code, visible));
        return () => {
            stop();
            onVisible(code, false);
        };
    }, [tracker, fallbackVisible, code, onVisible]);
    const view = priceView(contract, answer, day);
    const trade = view.kind === 'trade' ? view.trade : null;
    const spread = bidAskSpread(contract, answer, day);
    const mark = warrantMark(w);
    const left = daysLeft(w.expiry, today);
    return (
        <li>
            <button ref={ref} type='button' className={ms.row} onClick={() => onOpen(code)} data-testid='deriv-warrant' data-code={code}>
                <span className={ms.rowTop}>
                    <span className={s.title}>
                        <span className={s.name}>{w.name}</span>
                        {mark && <span className={ms.simBadge} data-testid='deriv-mark'>{mark.label}</span>}
                        <span className={ms.rowCode}>{code}</span>
                    </span>
                    <PriceText contract={contract} view={view} day={day} today={today} failed={failed} />
                </span>
                <span className={ms.rowMeta}>
                    <span className={ms.metaLeft}>
                        <span className={s.item}>履約 {w.strike.toLocaleString('en-US')}</span>
                        {spot !== null && <span className={s.item} data-testid='deriv-money'>{moneynessText(moneyness(w, spot))}</span>}
                        <span className={s.item}>{left > 0 ? `剩 ${left} 天` : '今天到期'}</span>
                        <span className={s.item}>比例 {w.ratio}</span>
                        {mark && <span className={s.item}>{mark.price}</span>}
                    </span>
                </span>
                {(trade || spread !== null) && (
                    <span className={ms.rowMeta}>
                        <span className={ms.metaLeft}>
                            {trade && <span className={s.item}>量 {fmtInt(trade.volume)} 張</span>}
                            {spread !== null && <span className={s.item} data-testid='deriv-spread'>{spread === 'no-bid' ? '沒有委買' : spread === 'no-ask' ? '沒有委賣' : `買賣價差 ${spread.toFixed(1)}%`}</span>}
                            {trade?.time && <span className={s.item}>{trade.time}</span>}
                        </span>
                        <ChangeText contract={contract} trade={trade} />
                    </span>
                )}
            </button>
        </li>
    );
});

const ordered = <T extends string>(options: readonly { value: T; label: string }[], prefix: string) => options.map(o => ({ value: o.value, label: `${prefix}${o.label}` }));
const EXPIRY_ITEMS = ordered(EXPIRY_OPTIONS, '到期 ');
const MONEY_ITEMS = ordered(MONEY_OPTIONS, '價內外 ');
const SORT_ITEMS = ordered(SORT_OPTIONS, '排序：');

function WarrantRows({ contract: stock, feed, list }: PartProps & { list: WarrantList }) {
    const state = useFeed(feed);
    const today = taipeiDate();
    const [filter, setFilter] = useState(last.filter);
    const [sort, setSort] = useState(last.sort);
    const [limit, setLimit] = useState(PAGE);
    const spotNow = spotOf(stock, state, today);
    // 篩選與順序用的股價：查到就固定，之後改條件或按［重新篩選］才換（undefined＝等股價）
    const [basis, setBasis] = useState<Spot | null | undefined>(undefined);
    /** 那個股價是什麼時候查的；null＝查詢失敗，暫時用參考價 */
    const basisAsked = useRef<number | null>(null);
    const takeSpot = () => {
        const current = feed.getState();
        const next = spotOf(stock, current, today);
        if (next === undefined) return;
        basisAsked.current = current.answers.get(stock.code)?.asked ?? null;
        setBasis(next);
    };
    const ready = basis !== undefined;
    const spot = basis?.price ?? null;

    const matched = useMemo(() => (ready ? filterWarrants(list.rows, filter, spot, today) : []), [ready, list, filter, spot, today]);
    const contracts = useMemo(() => new Map(matched.map(w => [w.code, warrantContract(w, list.stock)])), [matched, list]);

    // 成交量排序：條件或按鈕換了就整批查一次
    const [round, setRound] = useState(0);
    const tooMany = sort === 'volume' && matched.length > BATCH_MAX;
    const wantsVolume = sort === 'volume' && ready && !tooMany;
    const [volumes, setVolumes] = useState<{ of: object; map: ReadonlyMap<string, number> | null; at: number } | null>(null);
    useEffect(() => {
        if (!wantsVolume) return undefined;
        let alive = true;
        setVolumes(null);
        void feed.loadAll([...contracts.values()]).then(ok => {
            if (!alive) return;
            // 和畫面同一個交易日（含現貨）：昨天的量不拿來排
            const items = [stock, ...contracts.values()].map(contract => ({ contract, answer: feed.getState().answers.get(contract.code) }));
            const day = newestTradeDay(items);
            const map = new Map(items.flatMap(({ contract, answer }) => {
                const view = priceView(contract, answer, day);
                return view.kind === 'trade' ? [[contract.code, view.trade.volume] as const] : [];
            }));
            setVolumes({ of: contracts, map: ok ? map : null, at: feed.getState().askedAt ?? Date.now() });
        });
        return () => {
            alive = false;
            feed.cancelBulk();
        };
    }, [wantsVolume, stock, contracts, feed, round]);
    const volume = volumes?.of === contracts ? volumes : null;
    // 成交量沒有查到都是因為更新停了：恢復（按重試、回到前景、流量恢復）之後再查一次
    const noVolume = wantsVolume && volume !== null && volume.map === null;
    const failed = state.error !== null;
    useEffect(() => { if (noVolume && !failed) setRound(n => n + 1); }, [noVolume, failed]);
    const byVolume = wantsVolume && !!volume?.map;
    const sorted = useMemo(
        () => sortWarrants(matched, sort === 'volume' && !byVolume ? 'money' : sort, spot, volume?.map ?? new Map()),
        [matched, sort, byVolume, spot, volume],
    );
    const shown = sorted.slice(0, limit);

    // 看得到的列＋現貨
    const tracker = useVisibilityTracker();
    const visible = useRef(new Set<string>());
    const settle = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    const latest = useRef(contracts);
    latest.current = contracts;
    const plan = useCallback(() => {
        feed.want([stock, ...[...visible.current].flatMap(c => latest.current.get(c) ?? [])], WARRANT_REFRESH_MS);
    }, [feed, stock]);
    const onVisible = useCallback((code: string, on: boolean) => {
        if (on) visible.current.add(code);
        else if (!visible.current.delete(code)) return;
        clearTimeout(settle.current);
        settle.current = setTimeout(plan, SETTLE_MS);
    }, [plan]);
    useEffect(() => {
        plan();
        return () => {
            clearTimeout(settle.current);
            feed.want([], WARRANT_REFRESH_MS);
        };
    }, [plan, feed]);
    // 要排在上面的 plan 之後：上次打開時留下的舊價，由 feed.want 先拿掉，不會拿來當篩選的股價
    useEffect(() => {
        const answered = feed.getState().answers.has(stock.code);
        if (basis === undefined || (answered && basisAsked.current === null)) takeSpot();
        else if (!answered && !state.error && basisAsked.current !== null && Date.now() - basisAsked.current > BASIS_KEEP_MS) setBasis(undefined);
    }, [basis, state, feed, stock, today]); // eslint-disable-line react-hooks/exhaustive-deps

    const change = (next: Partial<WarrantFilter>, nextSort = sort) => {
        const f = { ...filter, ...next };
        last = { filter: f, sort: nextSort };
        setFilter(f);
        setSort(nextSort);
        setLimit(PAGE);
        takeSpot();
    };
    const refresh = () => {
        setLimit(PAGE);
        takeSpot();
        feed.retry();
        // 剛才沒查到的由上面的 effect 重查，不重複送
        if (!noVolume) setRound(n => n + 1);
    };
    const title = `${stockName(stock)} 權證`;
    const sortedRef = useRef(sorted);
    sortedRef.current = sorted;
    const open = useCallback((code: string) => {
        // 交易頁（含之後的上一檔／下一檔）要從這份清單查名稱與標的
        keepWarrantList(list);
        openDeriv(title, sortedRef.current.map(w => ({ key: w.code, name: w.name })), code, list.stock);
    }, [title, list]);

    const day = newestTradeDay([{ contract: stock, answer: state.answers.get(stock.code) }, ...shown.map(w => ({ contract: contracts.get(w.code)!, answer: state.answers.get(w.code) }))]);
    const waitingVolume = wantsVolume && !volume && !failed;
    return (
        <div className={s.stack} data-testid='deriv-warrants'>
            <Segmented
                items={[{ value: 'C', label: '認購' }, { value: 'P', label: '認售' }]}
                value={filter.put ? 'P' : 'C'}
                onChange={v => change({ put: v === 'P' })}
                semantics='toggle'
                ariaLabel='認購或認售'
                size='compact'
                testId='deriv-right'
            />
            <div className={s.filters}>
                <PopUpButton className={s.filter} value={filter.expiry} options={EXPIRY_ITEMS} onChange={expiry => change({ expiry })} ariaLabel='到期' testId='deriv-expiry' />
                <PopUpButton className={s.filter} value={filter.money} options={MONEY_ITEMS} onChange={money => change({ money })} ariaLabel='價內外' testId='deriv-moneyness' />
                <PopUpButton className={s.filterWide} value={sort} options={SORT_ITEMS} onChange={next => change({}, next)} ariaLabel='排序' testId='deriv-sort' />
            </div>
            <FeedStatus feed={feed} state={state} contract={stock} seconds={WARRANT_REFRESH_MS / 1000} day={day} today={today} />
            {ready && (
                <div className={s.summary}>
                    <p className={s.line} role='status' data-testid='deriv-count'>
                        {`符合 ${fmtInt(matched.length)} 檔（共 ${fmtInt(list.rows.length)} 檔）。`}
                        {basis ? `以${basis.text}計算。` : '沒有股價，不能依價內外篩選，也算不出價內外。'}
                        {byVolume ? `成交量是 ${taipeiClock(volume!.at)} 查的。` : ''}
                    </p>
                    <button type='button' className={controls.button.neutral} onClick={refresh} data-testid='deriv-refresh'>重新篩選</button>
                </div>
            )}
            {tooMany && (
                <InlineNote tone='info' role='status' testId='deriv-too-many'>{`依成交量排序一次最多查 ${BATCH_MAX} 檔，目前符合 ${fmtInt(matched.length)} 檔。請縮小到期或價內外的範圍；現在依價內外排列。`}</InlineNote>
            )}
            {noVolume && <InlineNote tone='warn' role='status' testId='deriv-no-volume'>成交量沒有查到，現在依價內外排列。</InlineNote>}
            {!ready || waitingVolume
                ? <Skeleton label={ready ? '成交量查詢中…' : '股價查詢中…'} rows={6} testId='deriv-warrants-waiting' />
                : matched.length === 0
                    ? <EmptyState title='沒有符合條件的權證' description='可以放寬到期或價內外的範圍。' testId='deriv-warrants-none' />
                    : (
                        <ul className={s.list}>
                            {shown.map((w, i) => (
                                <WarrantRow
                                    key={w.code}
                                    warrant={w}
                                    contract={contracts.get(w.code)!}
                                    answer={state.answers.get(w.code)}
                                    spot={spotNow?.price ?? spot}
                                    day={day}
                                    today={today}
                                    failed={failed}
                                    tracker={tracker}
                                    fallbackVisible={i < FALLBACK_VISIBLE_ROWS}
                                    onVisible={onVisible}
                                    onOpen={open}
                                />
                            ))}
                        </ul>
                    )}
            {ready && !waitingVolume && sorted.length > shown.length && (
                <button type='button' className={controls.button.neutral} onClick={() => setLimit(n => n + PAGE)} data-testid='deriv-more'>
                    {`顯示更多（還有 ${fmtInt(sorted.length - shown.length)} 檔）`}
                </button>
            )}
            <p className={s.line}>
                價內外以股價為分母。買賣價差＝（賣一 − 買一）÷ 賣一，只在交易時間顯示：收盤後剩下的掛單不能代表平常的價差。剩餘天數算到到期日，最後交易日通常早兩個交易日。
                {shown.some(w => /[牛熊]/.test(warrantMark(w)?.label ?? '')) ? '牛證、熊證碰到限制價就會提前到期。' : ''}
            </p>
        </div>
    );
}

export function WarrantsPart(props: PartProps) {
    const { code } = props.contract;
    const { data, error, retry } = useLoaded(() => peekWarrants(code), () => loadWarrants(code));
    if (error) return <LoadFailed error={error} retry={retry} testId='deriv-warrants-error' />;
    if (!data) return <Skeleton label='權證讀取中…' rows={6} testId='deriv-warrants-loading' />;
    if (data.rows.length === 0) return <EmptyState title='這檔沒有權證' testId='deriv-warrants-empty' />;
    return <WarrantRows {...props} list={data} />;
}
