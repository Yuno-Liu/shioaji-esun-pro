// src/mobile/routes/market-page.tsx — 底部分頁「市場」（延遲載入）
//
// 分段（Segmented tabs）：
// - 產業流向（#/market；舊書籤 #/sector 由殼層正規化到這裡）：routes/sector-page.tsx，行為與請求不變，只在這個分段顯示時掛載。
// - 盤中異動（#/market/signals）：components/market/market-signals.tsx，另一個延遲載入的 chunk
//   （retryableLazy＋ModuleErrorBoundary；載入失敗只在分段內容區顯示［重試］）。
// - 大盤（#/market/overview）：components/market/index-overview.tsx，加權、櫃買的交易頁也用同一個元件；同樣是另一個延遲載入的 chunk。
// 切換分段只呼叫 navigate(replace)，不新增歷史紀錄；上次的分段記在 sessionStorage（底部「市場」分頁帶回該分段）。
// 大盤與盤中異動的 chunk 不在殼層的閒置預載清單（首屏 0 位元組）：市場頁掛載後閒置時預載一次（省流量／慢速網路時不預載）。
// 本頁沒有任何下單入口（§10 S1）。
// 產業流向與其他分段的根元素不同（產業流向的根在 SectorPage 內），切換時頁首會重新掛載：切換前焦點在分段上時，
// 掛載後把焦點移到新選取的分段（鍵盤、輔助技術不會掉到 body）。

import { Suspense, useEffect, useRef } from 'react';
import { loadIndexOverview } from '../components/market/load-index-overview';
import { ModuleErrorBoundary, ModuleLoadError, retryableLazy } from '../components/route-error-boundary';
import { MARKET_SEGMENT_KEY, navigate, type MarketSegment } from '../lib/hash-router';
import { constrainedNetwork, currentConnection, schedulePrefetchSequence } from '../lib/idle-prefetch';
import * as s from '../styles/sector.css';
import { PageHeader } from '../ui/page-header';
import { Segmented } from '../ui/segmented';
import { Skeleton } from '../ui/skeleton';
import { SectorPage } from './sector-page';

const MarketSignals = retryableLazy(() => import('../components/market/market-signals').then(m => m.MarketSignals), 'MarketSignals');
const IndexOverview = retryableLazy(() => loadIndexOverview().then(m => m.IndexOverview), 'IndexOverview');
const resetSegments = () => { MarketSignals.reset(); IndexOverview.reset(); };

/** 盤中異動的 chunk（失敗只吞掉：真正切到該分段時 lazy 會自己 import，仍失敗由 ModuleErrorBoundary 顯示［重試］） */
export const preloadMarketSignals = (): Promise<void> => MarketSignals.preload().catch(() => undefined);

/** 大盤的 chunk（失敗的處理同上） */
const preloadIndexOverview = (): Promise<void> => IndexOverview.preload().catch(() => undefined);

const SEGMENTS = [
    { value: 'flow', label: '產業流向', testId: 'market-seg-flow' },
    { value: 'overview', label: '大盤', testId: 'market-seg-overview' },
    { value: 'signals', label: '盤中異動', testId: 'market-seg-signals' },
] as const;

function rememberSegment(segment: MarketSegment): void {
    try {
        sessionStorage.setItem(MARKET_SEGMENT_KEY, segment);
    } catch {
        // 無痕模式或停用儲存：下次回到預設分段
    }
}

/** 切換分段時焦點在分段上：新頁首掛載後把焦點還給選取的分段 */
let focusSegmentAfterSwitch = false;

function MarketHeader({ segment }: { segment: MarketSegment }) {
    const wrapRef = useRef<HTMLDivElement | null>(null);
    useEffect(() => {
        if (!focusSegmentAfterSwitch) return;
        focusSegmentAfterSwitch = false;
        wrapRef.current?.querySelector<HTMLElement>(`[data-testid="market-seg-${segment}"]`)?.focus();
    }, [segment]);
    return (
        <>
            <PageHeader title='市場' />
            <div className={s.inset} ref={wrapRef}>
                <Segmented<MarketSegment>
                    items={SEGMENTS}
                    value={segment}
                    onChange={v => {
                        if (v === segment) return;
                        const active = typeof document === 'undefined' ? null : document.activeElement;
                        focusSegmentAfterSwitch = !!active && !!wrapRef.current?.contains(active);
                        navigate({ name: 'market', segment: v }, { replace: true });
                    }}
                    semantics='tabs'
                    ariaLabel='市場資訊'
                    testId='market-segment'
                />
            </div>
        </>
    );
}

export function MarketPage({ segment }: { segment: MarketSegment }) {
    useEffect(() => rememberSegment(segment), [segment]);
    useEffect(() => (constrainedNetwork(currentConnection()) ? undefined : schedulePrefetchSequence([preloadIndexOverview, preloadMarketSignals])), []);
    const header = <MarketHeader segment={segment} />;
    if (segment === 'flow') return <SectorPage header={header} />;
    return (
        <div className={s.page} data-testid='market-page'>
            {header}
            {/* key：一個分段載入失敗，切到另一個分段不沿用錯誤畫面 */}
            <ModuleErrorBoundary key={segment} onRetry={resetSegments} fallback={props => <ModuleLoadError {...props} testId={`market-${segment}-load-error`} />}>
                <Suspense fallback={<div className={s.inset}><Skeleton label={`${segment === 'overview' ? '大盤' : '盤中異動'}載入中…`} rows={6} testId={`market-${segment}-loading`} /></div>}>
                    {segment === 'overview' ? <IndexOverview /> : <MarketSignals />}
                </Suspense>
            </ModuleErrorBoundary>
        </div>
    );
}
