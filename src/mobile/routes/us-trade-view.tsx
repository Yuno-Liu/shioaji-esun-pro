// src/mobile/routes/us-trade-view.tsx — 美股交易頁（唯讀看盤；第 1 期骨架）
//
// 延遲載入（routes/load-us-trade-view.ts）：只有 #/trade/US:CODE 才載入這個 chunk，台股交易頁與首屏不受影響。
// 手機規格 S1：美股只看盤、不下單——本頁沒有買進／賣出、持倉摘要、未成交連結、當沖資訊列、籌碼面板、公司分頁、整股／零股切換、
// 五檔點價與圖表選價；底部固定一行「美股僅供看盤（手機版不提供美股下單）」（us-trade-notice）。
//
// 版面：標頭「AAPL 名稱」（切換商品鍵，同台股）、交易所、☆（加入／移除自選，由交易頁以 star 傳入，用連動鍵）；
//   主價列：一般盤價（usRowView：主價取一般盤，不取 tick.close）＋漲跌／漲跌幅，或「昨收」「參考價」；
//   第二行：延長時段（盤前／盤後／夜盤 價 漲跌幅；盤後結束轉灰）、暫停交易、延遲／過時徽章。
//   快照用 useMobileUsSnapshot（fetchUsSnapshotShared：15 秒共用；美東時段界線與回前景 resumeSeq 改變時強制重抓）；
//   即時行情 useQuote('US:CODE')，合約就緒後才訂閱。
// 插槽：chart、panel（呼叫端傳入時改用傳入的內容）。
// 第 2 期：報價摘要列抽到 components/us/us-header.tsx（統計格、徽章、美東時間；快照改用帶狀態的 useMobileUsSnapshot）；
//   chart 插槽預設為 components/us/us-chart.tsx（沿用 TradeChart，經 lib/chart-market.ts 轉接美股；週期、一般盤｜含盤前盤後）。
// 第 3 期：panel 插槽預設為 components/us/us-panel.tsx（「最佳一檔｜明細」與行情狀態說明）。
// 合約：快取沒有時只查這一檔的商品資訊（loadUsInfo），不下載整份美股清單（設計 §3：清單只在搜尋輸入英文字母時載入）。
// 美股指數（US:IND:COMP）：同一頁，標「美股指數」；只有報價與圖表，沒有「最佳一檔｜明細」（指數沒有委買賣與逐筆）。
//   合約用 ensureContract（指數清單只有 34 檔，不必像個股另外避開）。
// 路由不改寫（US:AAPL 不會變成 AAPL）；合約載入後記入最近查看（US:AAPL）。合約載入失敗：「找不到商品或載入失敗」＋重試。

import { ChevronDown } from 'lucide-react';
import { useEffect, useState, type ReactNode, type Ref } from 'react';
import { isUsIndexKey } from '../../lib/contract-key';
import { ensureContract, getCachedContract, primeContract, useContract } from '../../lib/contracts-cache';
import type { ContractInfo } from '../../lib/types/contract';
import { getUsContractRecord, loadUsInfo, toUsContractInfo } from '../../lib/us/us-contracts';
import { FullscreenPlaceholder } from '../components/symbol-nav';
import { UsChart } from '../components/us/us-chart';
import { UsQuoteHeader } from '../components/us/us-header';
import { setCurrentCode } from '../lib/mobile-store';
import { displayCode } from '../lib/product-key';
import { recordRecentCode } from '../lib/recent-codes';
import * as styles from '../styles/trade.css';
import { focusRing, pressable } from '../styles/primitives.css';
import { InlineNote } from '../ui/inline-note';
import { ShellSlot } from '../ui/shell-slots';
import { UsPanel } from '../components/us/us-panel';

/** 底部固定說明（手機規格 S1） */
export const US_TRADE_NOTICE = '美股僅供看盤（手機版不提供美股下單）';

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

/**
 * 合約不在快取時只查這一檔的商品資訊（loadUsInfo，今天查過用快取）組出合約並放進快取。
 * 不用 ensureContract：上游 resolveUsContract 會先 ensureUsContracts() 下載整份美股清單（約 1.15 MB、沒有逾時）。
 * 商品資訊失敗時，若清單已在別處載入（getUsContractRecord 只讀已就緒的清單、不發請求）就以清單的交易所墊底，同上游。
 */
async function loadUsContract(code: string): Promise<ContractInfo> {
    if (isUsIndexKey(code)) return ensureContract(code);
    const c = displayCode(code);
    const record = getUsContractRecord(c);
    let info: Awaited<ReturnType<typeof loadUsInfo>> | undefined;
    try {
        info = await loadUsInfo(c);
    } catch (error) {
        if (!record) throw error;
    }
    const contract = toUsContractInfo(c, info, record);
    if (!contract.exchange) throw new Error(`查不到美股 ${c} 的交易所`);
    primeContract(contract);
    return contract;
}

export function UsTradeView({ code, onOpenSwitch, switchOpen = false, switchRef, star, chart, panel }: UsTradeViewProps) {
    const contract = useContract(code);
    const [loadError, setLoadError] = useState(false);
    const [retry, setRetry] = useState(0);
    useEffect(() => {
        setLoadError(false);
        if (getCachedContract(code)) return;
        let active = true;
        loadUsContract(code).catch(() => { if (active) setLoadError(true); });
        return () => { active = false; };
    }, [code, retry]);

    // 目前商品與最近查看都記連動鍵（US:AAPL）；路由不改寫
    const loaded = !!contract;
    const isIndex = isUsIndexKey(code);
    const name = contract?.name ?? '';
    useEffect(() => {
        if (!loaded) return;
        setCurrentCode(code);
        recordRecentCode({ code, name, securityType: isIndex ? 'IND' : 'STK' });
    }, [loaded, code, name, isIndex]);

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
                            <span className={styles.badge}>{isIndex ? '美股指數' : '美股'}</span>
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
                            <FullscreenPlaceholder title={shown}>
                                <span>{loadError ? '找不到商品或載入失敗' : '載入商品資訊…'}</span>
                            </FullscreenPlaceholder>
                        </div>
                    )
                    : chart ?? <UsChart code={code} contract={contract} />}
            </div>
            <div data-testid='us-trade-panel-slot'>
                {contract && (panel ?? (isIndex ? null : <UsPanel quoteKey={code} contract={contract} />))}
            </div>

            <ShellSlot slot='bottom'>
                <div className={styles.tradeBar}>
                    <InlineNote tone='info' role='note' testId='us-trade-notice'>{US_TRADE_NOTICE}</InlineNote>
                </div>
            </ShellSlot>
        </section>
    );
}
