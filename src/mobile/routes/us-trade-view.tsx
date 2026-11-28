// src/mobile/routes/us-trade-view.tsx — 美股交易頁（唯讀看盤；第 1 期骨架）
//
// 延遲載入（routes/load-us-trade-view.ts）：只有 #/trade/US:CODE 才載入這個 chunk，台股交易頁與首屏不受影響。
// 手機規格 S1：美股只看盤、不下單——本頁沒有買進／賣出、持倉摘要、未成交連結、當沖資訊列、籌碼面板、公司分頁、整股／零股切換、
// 五檔點價與圖表選價；底部固定一行「美股僅供看盤（手機版不提供美股下單）」（us-trade-notice）。
//
// 版面：標頭「AAPL 名稱」（切換商品鍵，同台股）、交易所、☆（加入／移除自選，由交易頁以 star 傳入，用連動鍵）；
//   主價列：一般盤價（usRowView：主價取一般盤，不取 tick.close）＋漲跌／漲跌幅，或「昨收」「參考價」；
//   第二行：延長時段（盤前／盤後／夜盤 價 漲跌幅；盤後結束轉灰）、暫停交易、延遲／過時徽章。
//   快照用上游 useUsSnapshot（fetchUsSnapshotShared：15 秒共用，美東時段界線換時段時重抓），即時行情 useQuote('US:CODE')。
// 插槽：chart、panel（第 2、3 期填入 K 線與明細），本期各顯示一行說明。
// 路由不改寫（US:AAPL 不會變成 AAPL）；合約載入後記入最近查看（US:AAPL）。合約載入失敗：「找不到商品或載入失敗」＋重試。

import { ChevronDown } from 'lucide-react';
import { useEffect, useState, type ReactNode, type Ref } from 'react';
import { useQuote } from '../../hooks/use-stream';
import { useUsMarketClock } from '../../hooks/use-us-market-clock';
import { useUsSnapshot } from '../../hooks/use-us-snapshot';
import { ensureContract, useContract } from '../../lib/contracts-cache';
import type { ContractInfo } from '../../lib/types/contract';
import { getUsTickMeta } from '../../lib/us/us-quotes';
import { fmtPct } from '../../lib/utils/format';
import { US_FRESHNESS_LABEL, US_SUSPENDED_LABEL, usExtText } from '../components/us-row-meta';
import { setCurrentCode } from '../lib/mobile-store';
import { displayCode } from '../lib/product-key';
import { recordRecentCode } from '../lib/recent-codes';
import { usRowView } from '../lib/us-row-view';
import * as styles from '../styles/trade.css';
import * as wl from '../styles/watchlist.css';
import { focusRing, pressable } from '../styles/primitives.css';
import { InlineNote } from '../ui/inline-note';
import { ShellSlot } from '../ui/shell-slots';

/** 底部固定說明（手機規格 S1） */
export const US_TRADE_NOTICE = '美股僅供看盤（手機版不提供美股下單）';
/** 第 1 期插槽的說明 */
export const US_CHART_PENDING = 'K 線將於後續版本提供';
export const US_PANEL_PENDING = '明細將於後續版本提供';

export interface UsTradeViewProps {
    /** 美股商品鍵（US:AAPL） */
    code: string;
    onOpenSwitch?: () => void;
    switchOpen?: boolean;
    switchRef?: Ref<HTMLButtonElement>;
    /** 標頭 ☆（交易頁傳入；以連動鍵加入／移除自選） */
    star?: (contract: ContractInfo | undefined) => ReactNode;
    /** 第 2、3 期的 K 線與明細插槽 */
    chart?: ReactNode;
    panel?: ReactNode;
}

function UsQuoteHeader({ code, contract }: { code: string; contract: ContractInfo | undefined }) {
    const quote = useQuote(code, { narrow: true });
    // 合約載入前不抓（enabled false）；載入後以合約的代碼與交易所抓
    const snap = useUsSnapshot(contract ?? { code: displayCode(code), exchange: null }, !!contract);
    const clock = useUsMarketClock();
    const v = usRowView(contract ?? {}, quote?.tick, snap ?? undefined, clock);
    const fmt = v.fmt!;
    const freshness = getUsTickMeta(code)?.freshness;
    const fresh = freshness ? US_FRESHNESS_LABEL[freshness] : undefined;
    const arrow = v.dir === 'up' ? '▲' : v.dir === 'down' ? '▼' : '';
    const change = v.changeNote ?? (v.chg !== undefined ? `${arrow}${fmt(Math.abs(v.chg))}${v.pct !== undefined ? ` (${fmtPct(v.pct)})` : ''}` : null);
    const extDir = v.ext?.chg === undefined || v.ext.chg === 0 ? 'flat' : v.ext.chg > 0 ? 'up' : 'down';
    return (
        <>
            <div className={styles.priceRow} data-testid='trade-price'>
                <span className={`${styles.lastPrice} ${styles.dirText[v.dir]}`} data-testid='us-trade-last'>{v.close !== undefined ? fmt(v.close) : '—'}</span>
                {change && (
                    <span className={`${styles.change} ${styles.dirText[v.changeNote ? 'flat' : v.dir]}`} data-testid='us-trade-change'>{change}</span>
                )}
            </div>
            {(v.ext || contract?.trading_suspended || fresh) && (
                <div className={styles.infoRow} data-testid='us-trade-ext-row'>
                    {v.ext && (
                        <span
                            className={`${wl.usExt} ${v.ext.closed ? wl.usExtClosed : styles.dirText[extDir]}`}
                            data-testid='us-trade-ext'
                            data-us-ext={v.ext.closed ? 'closed' : v.ext.session}
                        >
                            {usExtText(v.ext)}{v.ext.closed ? '（已收盤）' : ''}
                        </span>
                    )}
                    {contract?.trading_suspended && <span className={styles.badge} data-testid='us-trade-suspended'>{US_SUSPENDED_LABEL}</span>}
                    {fresh && <span className={styles.badge} data-testid='us-trade-fresh'>{`行情${fresh}`}</span>}
                </div>
            )}
        </>
    );
}

export function UsTradeView({ code, onOpenSwitch, switchOpen = false, switchRef, star, chart, panel }: UsTradeViewProps) {
    const contract = useContract(code);
    const [loadError, setLoadError] = useState(false);
    const [retry, setRetry] = useState(0);
    useEffect(() => {
        let active = true;
        setLoadError(false);
        ensureContract(code).catch(() => { if (active) setLoadError(true); });
        return () => { active = false; };
    }, [code, retry]);

    // 目前商品與最近查看都記連動鍵（US:AAPL）；路由不改寫
    const loaded = !!contract;
    const name = contract?.name ?? '';
    useEffect(() => {
        if (!loaded) return;
        setCurrentCode(code);
        recordRecentCode({ code, name, securityType: 'STK' });
    }, [loaded, code, name]);

    const shown = displayCode(code);
    const title = `${shown}${name ? ` ${name}` : ''}`;
    return (
        <section className={styles.page} data-testid='page-trade' data-region='US'>
            <header className={styles.header}>
                <div className={styles.headTop}>
                    <div className={styles.headMain}>
                        <div className={styles.titleRow}>
                            <h1 className={styles.title}>
                                {onOpenSwitch
                                    ? (
                                        <button
                                            ref={switchRef}
                                            type='button'
                                            className={`${styles.titleButton} ${pressable} ${focusRing}`}
                                            onClick={() => onOpenSwitch()}
                                            aria-haspopup='dialog'
                                            aria-expanded={switchOpen}
                                            aria-label={`切換商品，目前 ${title}`}
                                            data-testid='trade-switch'
                                        >
                                            {title}
                                            <ChevronDown className={styles.titleIcon} aria-hidden='true' focusable='false' />
                                        </button>
                                    )
                                    : title}
                            </h1>
                            {contract?.exchange && <span className={styles.subtle} data-testid='us-trade-exchange'>{contract.exchange}</span>}
                            <span className={styles.badge}>美股</span>
                        </div>
                        <UsQuoteHeader code={code} contract={contract} />
                    </div>
                    {star?.(contract)}
                </div>
            </header>

            <div data-testid='us-trade-chart-slot'>
                {!contract
                    ? (
                        <div className={styles.chartWrap}>
                            <div className={styles.chartOverlay}>
                                {loadError
                                    ? (
                                        <>
                                            <span>找不到商品或載入失敗：{shown}</span>
                                            <button type='button' className={`${styles.toggle} ${styles.chartOverlayAction}`} onClick={() => setRetry(n => n + 1)} data-testid='us-trade-retry'>重試</button>
                                        </>
                                    )
                                    : <span>載入商品資訊…</span>}
                            </div>
                        </div>
                    )
                    : chart ?? <InlineNote tone='info'>{US_CHART_PENDING}</InlineNote>}
            </div>
            <div data-testid='us-trade-panel-slot'>
                {contract && (panel ?? <InlineNote tone='info'>{US_PANEL_PENDING}</InlineNote>)}
            </div>

            <ShellSlot slot='bottom'>
                <div className={styles.tradeBar}>
                    <InlineNote tone='info' role='note' testId='us-trade-notice'>{US_TRADE_NOTICE}</InlineNote>
                </div>
            </ShellSlot>
        </section>
    );
}
