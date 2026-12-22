// src/mobile/components/chart-period-row.tsx — 圖表週期列（台股、美股交易頁與全螢幕共用）
//
// 走勢＋常用週期（上游 lib/chart-interval 的全域偏好，與桌面同一份；預設 1／5／15／60 分、日）。
// 6 個以內用等寬分段；更多（或 scroll）改成可橫向捲動的膠囊，並把選取的那一顆捲進可見範圍。

import { useEffect, useRef } from 'react';
import { useChartFavorites } from '../../lib/chart-interval';
import { periodRow, type ChartPeriod } from '../lib/chart-ranges';
import { Segmented } from '../ui/segmented';

/** 等寬分段放得下的個數（360 寬、字級大時每段仍放得下「120分」） */
const THUMB_MAX = 6;

export function ChartPeriodRow({ period, onChange, scroll = false }: { period: ChartPeriod; onChange: (p: ChartPeriod) => void; scroll?: boolean }) {
    const favorites = useChartFavorites();
    const items = periodRow(favorites, period).map(p => ({ value: p.key, label: p.label }));
    const scrolling = scroll || items.length > THUMB_MAX;
    const rootRef = useRef<HTMLDivElement | null>(null);
    useEffect(() => {
        const root = rootRef.current;
        if (!scrolling || typeof root?.querySelector !== 'function') return;
        const button = root.querySelector<HTMLElement>('[aria-pressed="true"]');
        const scroller = button?.parentElement;
        if (!button || !scroller) return;
        const b = button.getBoundingClientRect();
        const s = scroller.getBoundingClientRect();
        // 只動這一列的捲動位置；不用 scrollIntoView（會連頁面一起捲）
        if (b.left < s.left || b.right > s.right) scroller.scrollLeft += b.left - s.left - (s.width - b.width) / 2;
    }, [period, scrolling, items.length]);
    return (
        <div ref={rootRef}>
            <Segmented
                items={items}
                value={period}
                onChange={onChange}
                semantics='toggle'
                ariaLabel='圖表週期'
                size='compact'
                variant={scrolling ? 'scroll' : 'thumb'}
            />
        </div>
    );
}
