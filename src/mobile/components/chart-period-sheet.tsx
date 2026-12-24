// src/mobile/components/chart-period-sheet.tsx — 圖表「週期」面板：週期列要列哪些、自訂分鐘、N 分 K 起算點、僅日盤、對數價格座標
//
// - 延遲載入（load-chart-period-sheet.ts）；由 TradeChart 工具列的「週期」開啟，台股與美股圖表共用。
// - 週期與起算點存在上游 lib/chart-interval 的全域偏好（與桌面同一份）；對數座標、僅日盤是手機自己的（lib/chart-log-scale、chart-day-only）。
// - 走勢固定在週期列最前面；K 線週期至少留一個、最多 CHART_FAVORITES_MAX 個。
// - 只改圖表顯示，不涉及下單。

import { useEffect, useId, useState } from 'react';
import {
    CHART_FAVORITES_MAX,
    CHART_INTERVALS,
    CHART_INTERVAL_MAX_MINUTES,
    customMinutesInterval,
    DEFAULT_CHART_BUCKET_ANCHOR,
    DEFAULT_CHART_FAVORITES,
    isPresetInterval,
    setChartBucketAnchor,
    setChartFavorites,
    useChartBucketAnchor,
    useChartFavorites,
    type ChartInterval,
} from '../../lib/chart-interval';
import { setChartDayOnly, useChartDayOnly } from '../lib/chart-day-only';
import { setChartLogScale, useChartLogScale } from '../lib/chart-log-scale';
import { addFavorite, periodDef, type ChartPeriod } from '../lib/chart-ranges';
import * as styles from '../styles/chart.css';
import { Chip } from '../ui/chip';
import { BottomSheet } from './bottom-sheet';

export interface ChartPeriodSheetProps {
    open: boolean;
    onClose: () => void;
    /** 加入自訂週期後直接切換過去 */
    onPeriodChange?: (p: ChartPeriod) => void;
    /** 這個商品的日盤時間；沒有夜盤的商品不給，不顯示「僅日盤」 */
    dayHours?: string | null;
}

export const CUSTOM_MINUTES_ERROR = `請輸入 1–${CHART_INTERVAL_MAX_MINUTES} 的整數`;

const label = (id: ChartInterval) => periodDef(id).label;

export function ChartPeriodSheet({ open, onClose, onPeriodChange, dayHours = null }: ChartPeriodSheetProps) {
    const favorites = useChartFavorites();
    const anchor = useChartBucketAnchor();
    const logScale = useChartLogScale();
    const dayOnly = useChartDayOnly();
    const inputId = useId();
    const [draft, setDraft] = useState('');
    const [error, setError] = useState('');
    useEffect(() => {
        if (open) return;
        setDraft('');
        setError('');
    }, [open]);

    const full = favorites.length >= CHART_FAVORITES_MAX;
    const customs = favorites.filter(f => !isPresetInterval(f));
    const remove = (id: ChartInterval) => setChartFavorites(favorites.filter(f => f !== id));
    const addCustom = () => {
        const id = customMinutesInterval(draft);
        if (!id) {
            setError(CUSTOM_MINUTES_ERROR);
            return;
        }
        if (full && !favorites.includes(id)) return;
        setChartFavorites(addFavorite(favorites, id));
        setDraft('');
        setError('');
        onPeriodChange?.(id);
    };
    const session = anchor === 'session';
    const toggle = (name: string, desc: string, on: boolean, onClick: () => void, testId: string) => (
        <div className={styles.defRow}>
            <span className={styles.defText}>
                <span className={styles.defName}>{name}</span>
                <span className={styles.defDesc}>{desc}</span>
            </span>
            <button type='button' className={styles.smallButton} aria-pressed={on} aria-label={name} onClick={onClick} data-testid={testId}>
                {on ? '已開啟' : '已關閉'}
            </button>
        </div>
    );

    return (
        <BottomSheet open={open} onClose={onClose} title='圖表週期' testId='chart-period-sheet'>
            <section className={styles.section} aria-label='週期列'>
                <h3 className={styles.sectionHead}>
                    <span>週期列</span>
                    <span className={styles.sectionCount}>{`${favorites.length}／${CHART_FAVORITES_MAX}`}</span>
                </h3>
                <p className={styles.emptyActive}>點選要顯示的 K 線週期；走勢固定在最前面。</p>
                <div className={styles.periodChips} role='group' aria-label='顯示的週期'>
                    {CHART_INTERVALS.map(id => {
                        const on = favorites.includes(id);
                        const last = on && favorites.length === 1;
                        return (
                            <Chip
                                key={id}
                                label={label(id)}
                                className={styles.periodChip}
                                selected={on}
                                disabled={last || (!on && full)}
                                disabledReason={last ? '至少留一個' : '已達上限'}
                                onClick={() => (on ? remove(id) : setChartFavorites(addFavorite(favorites, id)))}
                                testId={`chart-period-${id}`}
                            />
                        );
                    })}
                </div>
                {customs.map(id => (
                    <div key={id} className={styles.defRow} data-testid='chart-period-custom'>
                        <span className={styles.defText}><span className={styles.defName}>{label(id)}</span></span>
                        <button
                            type='button'
                            className={styles.dangerButton}
                            onClick={() => remove(id)}
                            disabled={favorites.length === 1}
                            aria-label={`移除 ${label(id)}${favorites.length === 1 ? '（至少留一個）' : ''}`}
                            data-testid={`chart-period-remove-${id}`}
                        >
                            移除
                        </button>
                    </div>
                ))}
            </section>
            <div className={styles.paramRow}>
                <label htmlFor={inputId} className={styles.paramLabel}>自訂分鐘</label>
                <div className={styles.periodInputRow}>
                    <input
                        id={inputId}
                        className={styles.paramInput}
                        type='text'
                        inputMode='numeric'
                        enterKeyHint='done'
                        autoComplete='off'
                        value={draft}
                        onChange={e => { setDraft(e.target.value); setError(''); }}
                        onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent?.isComposing) addCustom(); }}
                        aria-invalid={error ? true : undefined}
                        aria-describedby={`${inputId}-hint`}
                        data-testid='chart-period-input'
                    />
                    <button type='button' className={styles.smallButton} onClick={addCustom} disabled={full} data-testid='chart-period-add'>加入</button>
                </div>
                <span id={`${inputId}-hint`} className={styles.paramHint} role={error ? 'alert' : undefined} data-testid='chart-period-hint'>
                    {error || (full ? `最多 ${CHART_FAVORITES_MAX} 個，先移除不用的週期` : `範圍 1–${CHART_INTERVAL_MAX_MINUTES} 分；加入後切換到這個週期`)}
                </span>
            </div>
            <section className={styles.section} aria-label='K 線顯示'>
                {toggle(
                    'N 分 K 從開盤起算',
                    '股票 09:00、期貨日盤 08:45、夜盤 15:00 起每 N 分一根；關閉時照整點切。匯率、黃金、原油期貨一律照整點',
                    session,
                    () => setChartBucketAnchor(session ? 'clock' : 'session'),
                    'chart-bucket-anchor',
                )}
                {dayHours && toggle(
                    '僅日盤',
                    `K 線只畫日盤 ${dayHours}，指標也只用日盤計算；走勢不套用。上方的價格照常更新`,
                    dayOnly,
                    () => setChartDayOnly(!dayOnly),
                    'chart-day-only',
                )}
                {toggle(
                    '對數價格座標',
                    '同樣的漲跌幅畫成同樣的高度；走勢與副圖不套用',
                    logScale,
                    () => setChartLogScale(!logScale),
                    'chart-log-scale',
                )}
            </section>
            <div className={styles.footer}>
                <button
                    type='button'
                    className={styles.smallButton}
                    onClick={() => {
                        setChartFavorites(DEFAULT_CHART_FAVORITES);
                        setChartBucketAnchor(DEFAULT_CHART_BUCKET_ANCHOR);
                        setChartLogScale(false);
                        if (dayHours) setChartDayOnly(false);
                    }}
                    data-testid='chart-period-reset'
                >
                    恢復預設
                </button>
            </div>
        </BottomSheet>
    );
}
