// src/mobile/components/order-row-quote.tsx — 委託列的「現價 582・差 4 檔」（未成交的列才有）
//
// - 只有看得見的列訂閱，而且只訂成交（hooks/use-live-prices 的 tickOnly）；離開畫面就退訂。整頁共用一個可見列追蹤器。
// - 只有這一行跟著行情重繪，每秒最多約兩次；委託列與整頁不重繪。
// - 訂閱中斷過、上一個時段的價不顯示，等新的到達前是「現價 —」（位置先留著，列高不變）。
// - 盤中零股看零股行情；盤後零股、定盤、鉅額、興櫃沒有可以比較的即時成交，整行不顯示。
import { memo, useEffect, useRef, useState } from 'react';
import { contractMarket } from '../../lib/contract-market';
import { useContract } from '../../lib/contracts-cache';
import { useTickBandsVersion } from '../../lib/tick-bands';
import type { ContractInfo } from '../../lib/types/contract';
import type { Trade } from '../../lib/types/order';
import { useLivePrices } from '../hooks/use-live-prices';
import { requestContractName } from '../lib/contract-names';
import { formatToTick } from '../lib/num-format';
import { orderGapText } from '../lib/order-gap';
import * as styles from '../styles/orders.css';
import { currentOrderPrice } from './order-action-sheet';
import type { VisibilityTracker } from './quote-row';

const NO_PRICE = '現價 —';

/** 這筆委託有沒有可以比較的即時成交價 */
export function hasRowQuote(trade: Trade): boolean {
    const { security_type, exchange, region } = trade.contract;
    const market = region === 'US' ? null : contractMarket(security_type);
    const lot = trade.order.order_lot || 'Common';
    return market === 'F' || (market === 'S' && (lot === 'Common' || (lot === 'IntradayOdd' && exchange !== 'OES')));
}

function LiveText({ trade, contract }: { trade: Trade; contract: ContractInfo }) {
    useTickBandsVersion(); // 期權的級距表讀到後重算檔數
    const { last } = useLivePrices(contract, { oddLot: trade.order.order_lot === 'IntradayOdd', tickOnly: true });
    if (last === null) return <>{NO_PRICE}</>;
    const price = (trade.order.price_type ?? 'LMT') === 'LMT' ? currentOrderPrice(trade) : 0;
    const gap = price > 0 ? orderGapText(contract, trade.order.action, price, last) : null;
    return <>現價 {formatToTick(contract, last)}{gap ? `・${gap}` : ''}</>;
}

function VisibleQuote({ trade }: { trade: Trade }) {
    const { code, security_type } = trade.contract;
    const contract = useContract(code);
    const missing = !contract;
    // 合約和名稱共用同一個查詢佇列：同一代碼只查一次、同時最多兩個
    useEffect(() => (missing ? requestContractName(code, security_type) : undefined), [missing, code, security_type]);
    return contract ? <LiveText trade={trade} contract={contract} /> : <>{NO_PRICE}</>;
}

export interface OrderRowQuoteProps {
    trade: Trade;
    tracker: VisibilityTracker | null;
    /** 瀏覽器沒有 IntersectionObserver 時，這一列要不要訂閱（只有前幾列） */
    fallbackVisible: boolean;
}

export const OrderRowQuote = memo(function OrderRowQuote({ trade, tracker, fallbackVisible }: OrderRowQuoteProps) {
    const ref = useRef<HTMLSpanElement | null>(null);
    const [seen, setSeen] = useState(false);
    useEffect(() => (tracker?.supported && ref.current ? tracker.observe(ref.current, setSeen) : undefined), [tracker]);
    const visible = tracker !== null && (tracker.supported ? seen : fallbackVisible);
    return (
        <span className={styles.line} ref={ref}>
            <span className={styles.sub} data-testid='order-live'>{visible ? <VisibleQuote trade={trade} /> : NO_PRICE}</span>
        </span>
    );
});
