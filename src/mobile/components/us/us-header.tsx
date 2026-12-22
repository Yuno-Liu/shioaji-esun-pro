// src/mobile/components/us/us-header.tsx — 美股交易頁的報價摘要列（唯讀；美股交易頁 chunk）
//
// 由第 1 期 us-trade-view.tsx 內的摘要抽出擴充：
// - 大字：一般盤價（usRowView：主價取一般盤 main.price，不取 tick.close）；旁邊是漲跌與漲跌幅，或「昨收」「參考價」標示；
//   什麼都沒有時「—」。
// - 第二行：延長時段（盤前／盤後／夜盤 價 漲跌幅；盤後結束轉灰），徽章「快照」（主價來自快照、尚未收到即時成交）、
//   「暫停交易」、「行情延遲／行情過時」，以及「美東 HH:MM:SS」。
// - 統計格：開、高、低、量（股）、參（參考價）（lib/us-header-view.ts；盤前沒有開高低時「—」，同一個交易日才用快照補）。
// - 快照：useMobileUsSnapshot（帶狀態；美東時段界線與回前景 resumeSeq 改變時強制重抓，晚到的舊快照不蓋掉新的）。
// - 即時行情：useQuote('US:CODE')，合約就緒後才訂閱（合約載入前不訂閱，也避免它自己下載整份美股清單）。
// - 指數（US:IND:COMP）：報價在 quote.index；沒有延長時段、沒有成交量（統計格不列「量」）。
// 沒有任何下單入口（手機規格 S1）。

import type { ReactNode } from 'react';
import { useQuote } from '../../../hooks/use-stream';
import { useUsMarketClock } from '../../../hooks/use-us-market-clock';
import { isUsIndexKey } from '../../../lib/contract-key';
import type { ContractInfo } from '../../../lib/types/contract';
import { fmtPct } from '../../../lib/utils/format';
import { useMobileUsSnapshot } from '../../hooks/use-mobile-us-snapshot';
import { useResumeGate } from '../../hooks/use-resume-gate';
import { fmtCompactInt } from '../../lib/num-format';
import { displayCode } from '../../lib/product-key';
import { usHeaderStats, usIndexHeaderStats } from '../../lib/us-header-view';
import { usIndexRowView, usRowView } from '../../lib/us-row-view';
import * as styles from '../../styles/trade.css';
import * as wl from '../../styles/watchlist.css';
import { US_SUSPENDED_LABEL, usExtText } from '../us-row-meta';

/** 主價來自快照（尚未收到即時成交）的徽章 */
export const US_SNAPSHOT_BADGE = '快照';

type Tone = 'up' | 'down' | 'flat';
const toneOf = (v: number | undefined, ref: number | undefined): Tone => (v === undefined || ref === undefined || v === ref ? 'flat' : v > ref ? 'up' : 'down');

export function UsQuoteHeader({ code, contract }: { code: string; contract: ContractInfo | undefined }) {
    // 合約就緒才訂閱：useQuote 的 effect 只依 code 重跑，合約較晚出現（重試成功、自選清單放進快取）時
    // 由 null → code 觸發訂閱；也避免它在合約載入前自己呼叫 ensureContract（會下載整份美股清單）
    const quote = useQuote(contract ? code : null, { narrow: true });
    // 合約載入前不抓；載入後以合約的代碼與交易所抓；回前景（resumeSeq 改變）強制重抓
    const resumeSeq = useResumeGate().resumeSeq;
    const snap = useMobileUsSnapshot(contract ?? { code: displayCode(code), exchange: null }, !!contract, resumeSeq);
    const clock = useUsMarketClock();
    const tick = quote?.tick;
    const isIndex = isUsIndexKey(code);
    const v = isIndex ? usIndexRowView(contract ?? {}, quote?.index, snap.row ?? undefined) : usRowView(contract ?? {}, tick, snap.row ?? undefined, clock);
    const stats = isIndex ? usIndexHeaderStats(contract ?? {}, quote?.index, snap.row, v) : usHeaderStats(contract ?? {}, tick, snap.row, v);
    const fmt = v.fmt!;
    const arrow = v.dir === 'up' ? '▲' : v.dir === 'down' ? '▼' : '';
    const change = v.changeNote ?? (v.chg !== undefined ? `${arrow}${fmt(Math.abs(v.chg))}${v.pct !== undefined ? ` (${fmtPct(v.pct)})` : ''}` : null);
    const extDir = v.ext?.chg === undefined || v.ext.chg === 0 ? 'flat' : v.ext.chg > 0 ? 'up' : 'down';
    const snapshotOnly = v.source === 'snapshot';
    const suspended = contract?.trading_suspended === true;
    const ref = stats.reference;
    const cells: { key: string; label: string; title: string; text: string; tone: Tone }[] = [
        { key: 'open', label: '開', title: '一般盤開盤', text: stats.open !== undefined ? fmt(stats.open) : '—', tone: toneOf(stats.open, ref) },
        { key: 'high', label: '高', title: '一般盤最高', text: stats.high !== undefined ? fmt(stats.high) : '—', tone: toneOf(stats.high, ref) },
        { key: 'low', label: '低', title: '一般盤最低', text: stats.low !== undefined ? fmt(stats.low) : '—', tone: toneOf(stats.low, ref) },
        ...(isIndex ? [] : [{ key: 'volume', label: '量', title: '成交量（股）', text: stats.volume !== undefined ? `${fmtCompactInt(stats.volume)}股` : '—', tone: 'flat' as Tone }]),
        {
            key: 'reference',
            label: '參',
            title: stats.referenceDate ? `參考價（${stats.referenceDate} 收盤）` : '參考價',
            text: ref !== undefined ? fmt(ref) : '—',
            tone: 'flat',
        },
    ];
    const badges: ReactNode[] = [];
    if (snapshotOnly) badges.push(<span key='snap' className={styles.badge} data-testid='us-trade-snapshot'>{US_SNAPSHOT_BADGE}</span>);
    if (suspended) badges.push(<span key='susp' className={styles.badge} data-testid='us-trade-suspended'>{US_SUSPENDED_LABEL}</span>);
    return (
        <>
            <div className={styles.priceRow} data-testid='trade-price'>
                <span className={`${styles.lastPrice} ${styles.dirText[v.dir]}`} data-testid='us-trade-last'>{v.close !== undefined ? fmt(v.close) : '—'}</span>
                {change && (
                    <span className={`${styles.change} ${styles.dirText[v.changeNote ? 'flat' : v.dir]}`} data-testid='us-trade-change'>{change}</span>
                )}
            </div>
            {(v.ext || badges.length > 0 || stats.time) && (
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
                    {badges}
                    {stats.time && <span className={styles.subtle} data-testid='us-trade-time'>{`美東 ${stats.time}`}</span>}
                </div>
            )}
            {/* 指數點數較長（21,500.12）：固定兩欄才不截斷 */}
            <dl className={styles.statsGrid} style={isIndex ? { gridTemplateColumns: 'repeat(2, minmax(0, 1fr))' } : undefined} data-testid='us-trade-stats' data-source={stats.source}>
                {cells.map(c => (
                    <div key={c.key} className={styles.statCell} data-testid={`us-trade-stat-${c.key}`}>
                        <dt className={styles.statLabel} title={c.title}>{c.label}</dt>
                        <dd className={`${styles.statValue} ${styles.dirText[c.tone]}`}>{c.text}</dd>
                    </div>
                ))}
            </dl>
        </>
    );
}
