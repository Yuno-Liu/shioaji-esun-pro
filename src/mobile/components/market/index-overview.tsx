// src/mobile/components/market/index-overview.tsx — 大盤：加權或櫃買的指數、漲跌家數、成交金額、拉抬與壓低指數最多的股票
//
// 兩個地方共用（延遲載入的 chunk）：
// - 市場頁「大盤」分段（IndexOverview）：上方切換加權｜櫃買。
// - 加權、櫃買的交易頁（IndexPanel，不顯示指數數值，標頭已有）：取代永遠是空的五檔。
// 資料（都是既有來源，日期與時間的規則見 index-overview-model.ts）：
// - 即時指數報價：lib/quote-ownership 訂 Quote（與自選頁指數列、交易頁標頭共用同一筆訂閱），用節流的 pacedFeed 讀。
// - 快照：自選頁指數列的 loadIndexSnapshots（每 10 分鐘最多 1 個請求）。
// - 成分股貢獻：lib/index-components 的兩條排行（拉抬、壓低各前 25 名，伺服器只提供這個數量）。只在畫面顯示、App 在前景時訂閱，
//   而且只訂目前顯示的指數；切換、離開、退到背景就退訂。第一次與換交易日時的整份查詢由 lib 管理（docs/adr/0001），本檔不輪詢。
// 收盤後 lib 不會再查（只有換交易日的即時資料才會觸發），所以盤中留下的成分股、前一天的成分股要說明原因與怎麼重新讀取。
// 失敗：整份查詢失敗後 60 秒內重新進入不自動再查（sector-retry.ts），畫面有［重試］；查詢額度用完時不重試，說明是什麼時候用完的；額度已經恢復也不會自動再查，同樣說明怎麼重新讀取。
// 點股票只開交易頁（把那一段畫面上的順序交給上一檔／下一檔），沒有下單入口。

import { Landmark } from 'lucide-react';
import { useEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { getIcBootstrapStatus, getIcState, getIcSubError, projectionKey, retainIndexComponents, subscribeIcStore } from '../../../lib/index-components';
import { recalledIndexClose } from '../../../lib/index-close-quote';
import { retainContractQuotes } from '../../../lib/quote-ownership';
import type { IcIndexCode } from '../../../lib/sector-flow-ic';
import { ensureStream } from '../../../lib/stream';
import type { ContractBase } from '../../../lib/types/contract';
import type { IcRankingEntry } from '../../../lib/types/market';
import { fmtPct, fmtPrice, fmtSigned } from '../../../lib/utils/format';
import { pacedFeed, sameTrade } from '../../hooks/use-paced-quote';
import { instrumentText, useVisibleRowName } from '../../lib/contract-names';
import { navigate } from '../../lib/hash-router';
import { fmtInt } from '../../lib/num-format';
import { rememberSymbolList } from '../../lib/symbol-list';
import * as s from '../../styles/index-overview.css';
import * as ms from '../../styles/market-signals.css';
import { RatioBar } from '../../ui/bars';
import { EmptyState } from '../../ui/empty-state';
import { GroupedSection, ValueRow } from '../../ui/grouped';
import { InlineNote } from '../../ui/inline-note';
import { Segmented } from '../../ui/segmented';
import { OptionsEntry } from '../options/options-entry';
import { FALLBACK_VISIBLE_ROWS, useVisibilityTracker, type VisibilityTracker } from '../quote-row';
import { icQuotaAt, icQueriedAt, sectorCooldownEnd, watchSectorBootstrapErrors } from '../sector/sector-retry';
import { useDocumentVisible } from '../trade-info/use-document-visible';
import { loadIndexSnapshots, useIndexSnapshot, WATCH_INDICES } from '../watch-index-strip';
import {
    breadthView, contributionView, DRAG, figuresOf, fmtPoints, isBehind, isQuiet, isSettled, isUnclosed, LIFT, monthDay, newestDay, onDay, quotaRenewed, taipeiNow,
    type BreadthView, type ContributionView, type IndexFigures,
} from './index-overview-model';
import { signalName } from './signal-model';

type IndexItem = (typeof WATCH_INDICES)[number];

const LIFT_KEY = projectionKey(LIFT);
const DRAG_KEY = projectionKey(DRAG);
/** 指數報價最快多久重繪一次 */
const REPAINT_MS = 500;
/** 多久檢查一次資料是不是太久沒更新、換日了 */
const CLOCK_MS = 15_000;
/** 收盤後成分股停在舊資料時的說明：lib 沒有重新查詢的方法，重新開啟 App 才會查 */
const RELOAD_HINT = '下次開盤前成分股不會自動更新；把 App 完全關閉再開啟（用瀏覽器就重新整理），才會重新讀取。';

/** 前景時訂閱這個指數的報價並讀快照；回傳目前的報價（節流） */
function useIndexQuote(contract: ContractBase, active: boolean) {
    useEffect(() => {
        if (!active) return undefined;
        ensureStream();
        loadIndexSnapshots();
        return retainContractQuotes(contract);
    }, [contract, active]);
    const feed = useMemo(() => pacedFeed(contract.code, false, sameTrade, REPAINT_MS), [contract]);
    return useSyncExternalStore(feed.subscribe, feed.get, () => undefined)?.index;
}

/** 前景時訂閱這個指數的兩條貢獻排行；回傳狀態與重試 */
function useContributions(contract: ContractBase, active: boolean) {
    const code = contract.code as IcIndexCode;
    const retryRef = useRef<() => void>(() => undefined);
    useEffect(() => {
        if (!active) return undefined;
        watchSectorBootstrapErrors();
        const releases: (() => void)[] = [];
        let timer: ReturnType<typeof setTimeout> | undefined;
        const hold = () => {
            clearTimeout(timer);
            timer = undefined;
            for (const p of [LIFT, DRAG]) releases.push(retainIndexComponents(contract, p));
        };
        const until = sectorCooldownEnd(Date.now(), [code]);
        if (until === null) hold();
        else timer = setTimeout(hold, until - Date.now());
        // 重試＝再持有一份，到離開時一起放掉（先放掉舊的會把剛訂好的也退訂，同 sector-retry.ts）
        retryRef.current = hold;
        return () => {
            clearTimeout(timer);
            retryRef.current = () => undefined;
            releases.forEach(release => release());
        };
    }, [contract, code, active]);
    const lift = useSyncExternalStore(subscribeIcStore, () => getIcState(code, LIFT_KEY));
    const drag = useSyncExternalStore(subscribeIcStore, () => getIcState(code, DRAG_KEY));
    const subFailed = useSyncExternalStore(subscribeIcStore, () => (getIcSubError(code, LIFT_KEY) ?? getIcSubError(code, DRAG_KEY)) !== undefined);
    const bootstrap = useSyncExternalStore(subscribeIcStore, () => getIcBootstrapStatus(code).status);
    return { lift, drag, subFailed, bootstrap, retry: () => retryRef.current() };
}

const toneOf = (v: number | null): 'up' | 'down' | 'flat' => (v === null || v === 0 ? 'flat' : v > 0 ? 'up' : 'down');
/** 元 → 億；沒有資料時「—」 */
const yi = (v: number | null) => (v === null ? '—' : `${fmtInt(Math.round(v / 1e8))} 億`);
const countText = (v: number | null) => (v === null ? '—' : fmtInt(v));

function Figures({ label, figures, showValue, day }: { label: string; figures: IndexFigures | null; showValue: boolean; day: string }) {
    const tone = toneOf(figures?.change ?? null);
    const arrow = tone === 'up' ? '▲' : tone === 'down' ? '▼' : '';
    const at = figures ? `${monthDay(day)} ${figures.time}` : `${monthDay(day)} 還沒有資料`;
    // 預估全日只在還沒收盤時有意義
    const estimate = figures && figures.time < '13:30:00' ? figures.estimate : null;
    return (
        <GroupedSection header={`${showValue ? `${label}指數` : '成交金額'}（${at}）`} testId='overview-figures'>
            {showValue ? (
                <div className={s.hero}>
                    <span className={s.value} data-testid='overview-value'>{figures ? fmtPrice(figures.value, 2) : '—'}</span>
                    {figures && figures.change !== null ? (
                        <span className={s.change[tone]} data-testid='overview-change'>
                            <span>{arrow}{fmtSigned(figures.change, 2)}</span>
                            <span>{fmtPct(figures.pct ?? undefined)}</span>
                        </span>
                    ) : null}
                </div>
            ) : null}
            <ValueRow label='成交金額' value={yi(figures?.amount ?? null)} testId='overview-amount' />
            {estimate !== null ? <ValueRow label='預估全日' value={yi(estimate)} testId='overview-estimate' /> : null}
        </GroupedSection>
    );
}

function Breadth({ breadth, day, settled }: { breadth: BreadthView | null; day: string; settled: boolean }) {
    if (!breadth) {
        return (
            <GroupedSection header='漲跌家數' testId='overview-breadth'>
                <p className={s.empty} role='status'>{settled ? `沒有收到 ${monthDay(day)} 的收盤家數：要在 13:33 收盤時開著 App 才會留下。下次開盤後會再顯示。` : `${monthDay(day)} 還沒有漲跌家數。開盤後收到即時資料才會顯示。`}</p>
            </GroupedSection>
        );
    }
    const pct = (n: number) => (n / breadth.total) * 100;
    const cells: [string, number | null, 'up' | 'down' | 'flat', string][] = [
        ['漲停', breadth.limitUp, 'up', 'limit-up'],
        ['上漲', breadth.up, 'up', 'up'],
        ['平盤', breadth.flat, 'flat', 'flat'],
        ['下跌', breadth.down, 'down', 'down'],
        ['跌停', breadth.limitDown, 'down', 'limit-down'],
    ];
    return (
        <GroupedSection header={`漲跌家數（${monthDay(day)} ${breadth.time}）`} testId='overview-breadth'>
            <div className={s.breadth}>
                <RatioBar left={pct(breadth.up)} right={pct(breadth.down)} leftTone='up' rightTone='down' testId='overview-ratio' />
                <div className={s.shares}>
                    <span>{`上漲 ${pct(breadth.up).toFixed(1)}%`}</span>
                    <span>{`平盤 ${pct(breadth.flat).toFixed(1)}%`}</span>
                    <span>{`下跌 ${pct(breadth.down).toFixed(1)}%`}</span>
                </div>
                <dl className={s.counts}>
                    {cells.map(([name, n, tone, id]) => (
                        <div key={id} className={s.count}>
                            <dt className={s.countLabel}>{name}</dt>
                            <dd className={s.countValue[tone]} data-testid={`overview-${id}`}>{countText(n)}</dd>
                        </div>
                    ))}
                </dl>
            </div>
        </GroupedSection>
    );
}

function StockRow({ entry, index, exchange, tracker, onOpen }: { entry: IcRankingEntry; index: number; exchange: 'TSE' | 'OTC'; tracker: VisibilityTracker | null; onOpen: (code: string) => void }) {
    const { code } = entry;
    const ref = useRef<HTMLButtonElement | null>(null);
    const name = useVisibleRowName(ref, tracker, index < FALLBACK_VISIBLE_ROWS, code, signalName(code, exchange), 'STK');
    const points = `${fmtPoints(entry.value)} 點`;
    const change = Number.isFinite(entry.pct_chg) ? fmtPct(entry.pct_chg) : '—';
    return (
        <button
            ref={ref}
            type='button'
            className={ms.row}
            aria-label={`${instrumentText(code, name)}，影響指數 ${points}，漲跌幅 ${change}，開啟交易頁`}
            onClick={() => onOpen(code)}
            data-testid='overview-stock'
            data-code={code}
        >
            <span className={ms.rowTop}>
                <span className={ms.rowTitle}>
                    <span className={ms.rowName}>{name ?? code}</span>
                    {name ? <span className={ms.rowCode}>{code}</span> : null}
                </span>
                <span className={s.points[toneOf(entry.value)]}>{points}</span>
            </span>
            <span className={ms.rowMeta}>
                <span>漲跌幅</span>
                <span className={ms.change[toneOf(entry.pct_chg)]}>{change}</span>
            </span>
        </button>
    );
}

export function IndexPanel({ index, showValue }: { index: IndexItem; showValue: boolean }) {
    const { contract, label } = index;
    const code = contract.code;
    const active = useDocumentVisible();
    const quote = useIndexQuote(contract, active);
    const snapshot = useIndexSnapshot(code);
    const ic = useContributions(contract, active);
    const tracker = useVisibilityTracker();
    const [, tick] = useReducer((n: number) => n + 1, 0);
    useEffect(() => {
        if (!active) return undefined;
        tick();
        const timer = setInterval(tick, CLOCK_MS);
        return () => clearInterval(timer);
    }, [active]);
    const now = Date.now();
    const today = taipeiNow(now).day;

    const allFigures = figuresOf(quote, snapshot);
    const queriedMs = icQueriedAt(code as IcIndexCode);
    const allLift = contributionView(ic.lift, queriedMs);
    const allDrag = contributionView(ic.drag, queriedMs);
    // 指數快照沒讀到時，用成分股的那一天找存下的收盤家數
    const allBreadth = breadthView([quote, recalledIndexClose(code, newestDay([allFigures, allLift, allDrag]) ?? undefined)]);
    // 只顯示同一個交易日：其他天的部分當作還沒有資料
    const day = newestDay([allFigures, allBreadth, allLift, allDrag]);
    const figures = onDay(allFigures, day);
    const breadth = onDay(allBreadth, day);
    const lift = onDay(allLift, day);
    const drag = onDay(allDrag, day);

    // 拉抬、壓低時間不同時以較舊的為準
    const stocks = lift && drag ? (drag.time < lift.time ? drag : lift) : lift ?? drag;

    // 額度用完可能是前幾天的事（App 一直開著）：額度已經恢復，但 lib 沒有再查。之後收到即時的成分股就不用再說
    const quotaMs = icQuotaAt(code as IcIndexCode) ?? now;
    const quotaAt = taipeiNow(quotaMs);
    const quotaOld = ic.bootstrap === 'quota' && quotaRenewed(quotaMs, now);
    // 查過了、這一天也不會再有新資料：等不到，要重新開啟 App
    const reloadHint = (ic.bootstrap === 'ready' || quotaOld) && isSettled(day ?? today, now) ? RELOAD_HINT : '';
    const waitLive = '成分股要等盤中收到即時資料才會更新。';
    const quotaText = quotaOld
        ? `${monthDay(quotaAt.day)} ${quotaAt.time.slice(0, 5)} 查詢成分股時額度用完了，之後沒有再查詢。${!reloadHint ? waitLive : day === null ? reloadHint : ''}`
        : `${quotaAt.day === today ? '今天' : `${monthDay(quotaAt.day)} `}的查詢額度用完了，${waitLive}`;

    const waiting = ic.bootstrap === 'idle' || ic.bootstrap === 'pending';
    const failed = ic.subFailed || ic.bootstrap === 'error';
    const errorNote: ReactNode = failed ? (
        <InlineNote tone='warn' role='status' testId='overview-error' action={{ label: '重試', onClick: ic.retry, testId: 'overview-retry' }}>
            {ic.subFailed ? '成分股的即時更新沒有訂閱成功，下面的股票不會更新。' : '成分股資料讀取失敗。'}
        </InlineNote>
    ) : ic.bootstrap === 'quota' && !(quotaOld && stocks && !isUnclosed(stocks, 'stocks', now)) ? (
        <InlineNote tone='info' role='status' testId='overview-quota'>{quotaText}</InlineNote>
    ) : null;

    if (day === null) {
        return (
            <div className={s.stack} data-testid='index-overview' data-index={code}>
                <EmptyState
                    icon={Landmark}
                    title={waiting && !failed ? `${label}資料讀取中…` : `還沒有${label}的資料`}
                    description='指數、漲跌家數與成分股在交易日 09:00 開盤後開始更新。收到資料前不顯示數字。'
                    testId='overview-empty'
                />
                {errorNote ? <div className={ms.inset}>{errorNote}</div> : null}
            </div>
        );
    }

    const parts = [
        { name: showValue ? '指數' : '成交金額', at: figures, source: 'quote' as const },
        { name: '漲跌家數', at: breadth, source: 'quote' as const },
        { name: '成分股', at: stocks, source: 'stocks' as const },
    ].flatMap(p => (p.at ? [{ ...p, at: p.at }] : []));
    const quiet = parts.filter(p => isQuiet(p.at, now));
    const unclosed = parts.filter(p => isUnclosed(p.at, p.source, now));
    const behind = parts.filter(p => !quiet.includes(p) && !unclosed.includes(p) && isBehind(p.at, p.source, figures));
    const listed = (list: typeof parts) => list.map(p => `${p.name} ${p.at.time}`).join('、');
    const storedDay = newestDay([allLift, allDrag]);
    const olderStored = storedDay !== null && storedDay < day ? `手機裡只有 ${monthDay(storedDay)} 的，不放在一起顯示。` : '';
    const missing = (what: string) => (reloadHint
        ? `沒有收到 ${monthDay(day)} 的${what}。${olderStored}${reloadHint}`
        : `${monthDay(day)} 還沒有${what}。${olderStored}`);
    const sections: { id: string; title: string; none: string; view: ContributionView | null }[] = [
        { id: 'lift', title: `拉抬${label}最多`, none: `目前沒有拉抬${label}的股票。`, view: lift },
        { id: 'drag', title: `壓低${label}最多`, none: `目前沒有壓低${label}的股票。`, view: drag },
    ];
    const exchange = contract.exchange === 'OTC' ? 'OTC' : 'TSE';
    /** 開交易頁：這一段目前的順序交給上一檔／下一檔 */
    const open = (title: string, rows: ContributionView['rows'], target: string) => {
        rememberSymbolList(title, rows.map(r => ({ key: r.code, name: signalName(r.code, exchange) ?? undefined })), target);
        navigate({ name: 'trade', code: target });
    };
    const noRows = !lift?.rows.length && !drag?.rows.length;
    return (
        <div className={s.stack} data-testid='index-overview' data-index={code}>
            {day !== today || quiet.length > 0 || unclosed.length > 0 || behind.length > 0 || errorNote ? (
                <div className={ms.inset}>
                    {day !== today ? (
                        <InlineNote tone='info' role='status' testId='overview-old-day'>
                            {`今天（${monthDay(today)}）還沒有新資料，下面是 ${monthDay(day)} 的。`}
                        </InlineNote>
                    ) : null}
                    {quiet.length > 0 ? (
                        <InlineNote tone='warn' role='status' testId='overview-quiet'>
                            {`有資料超過 1 分鐘沒有更新，不是現在的數字（最舊 ${quiet.reduce((min, p) => (p.at.time < min ? p.at.time : min), quiet[0]!.at.time)}）。各段標題寫的是資料時間。`}
                        </InlineNote>
                    ) : null}
                    {unclosed.length > 0 ? (
                        <InlineNote tone='warn' role='status' testId='overview-unclosed'>
                            {`${monthDay(day)} 已經收盤，但這些還是收盤前的資料，不是收盤結果：${listed(unclosed)}。${unclosed.some(p => p.source === 'stocks') ? reloadHint : ''}`}
                        </InlineNote>
                    ) : null}
                    {behind.length > 0 ? (
                        <InlineNote tone='info' role='status' testId='overview-behind'>
                            {`這些資料比指數（${figures!.time}）早：${listed(behind)}。`}
                        </InlineNote>
                    ) : null}
                    {errorNote}
                </div>
            ) : null}
            <Figures label={label} figures={figures} showValue={showValue} day={day} />
            <Breadth breadth={breadth} day={day} settled={isSettled(day, now)} />
            {noRows ? (
                <GroupedSection header='影響指數最多的股票' testId='overview-no-stocks'>
                    <p className={s.empty} role='status'>
                        {!lift && !drag && waiting && !failed ? '成分股資料讀取中…' : missing('成分股資料')}
                    </p>
                </GroupedSection>
            ) : sections.map(({ id, title, none, view }) => (
                <GroupedSection
                    key={id}
                    header={`${title}（${view ? `${monthDay(day)} ${view.closed ? '收盤' : view.time}${view.simtrade ? '，試撮' : ''}` : '還沒有資料'}）`}
                    footer={id === 'drag' ? '點數是這檔股票讓指數漲跌了多少。點一下開啟交易頁。' : undefined}
                    testId={`overview-${id}`}
                >
                    {view?.rows.length
                        ? view.rows.map((entry, i) => (
                            <StockRow key={entry.code} entry={entry} index={i} exchange={exchange} tracker={tracker} onOpen={target => open(title, view.rows, target)} />
                        ))
                        : <p className={s.empty} role='status'>{view ? none : missing('這部分資料')}</p>}
                </GroupedSection>
            ))}
        </div>
    );
}

const INDEX_ITEMS = WATCH_INDICES.map(i => ({ value: i.contract.code, label: i.label, testId: `overview-index-${i.contract.code}` }));

/** 上次看的指數：從股票的交易頁返回時不跳回加權 */
let lastCode = INDEX_ITEMS[0]!.value;

/** 市場頁「大盤」分段 */
export function IndexOverview() {
    const [code, setCode] = useState(lastCode);
    const index = WATCH_INDICES.find(i => i.contract.code === code)!;
    const pick = (next: string) => {
        lastCode = next;
        setCode(next);
    };
    return (
        <>
            <div className={ms.inset}>
                <Segmented<string> items={INDEX_ITEMS} value={code} onChange={pick} semantics='toggle' ariaLabel='指數' testId='overview-index' />
            </div>
            {/* 加權才有：台指選擇權 */}
            <OptionsEntry contract={index.contract} />
            <IndexPanel key={code} index={index} showValue />
        </>
    );
}
