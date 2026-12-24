// src/mobile/lib/realized-stats.ts — 已實現損益的勝率、平均賺賠、每日與每檔合計（純函式）
//
// - 只用已經查到的明細列，不多發請求。一列是券商的一筆損益，不等於使用者的一次買賣。
// - 金額用淨損益：證券列券商已扣費稅；期貨、選擇權列扣掉手續費與期交稅（lib/realized-cost），缺費稅的列沒有淨額，不計入並回報筆數。
// - 勝率＝賺的筆數 ÷ 計入的筆數（打平也算在分母，同桌面 pnl-panel）。
// - 有帳戶查不到明細，或明細加總和券商合計對不上時 partial＝true，畫面要說明統計不完整。

import { futuresCost } from '../../lib/realized-cost';
import { canonicalBrokerCode } from '../../lib/realized-name';
import type { PnlMarket, RealizedPnlResult, RealizedPnlRow } from './account-pnl';

export interface DayPnl {
    /** YYYY-MM-DD */
    date: string;
    pnl: number;
    count: number;
}

export interface SymbolPnl {
    key: string;
    code: string;
    market: PnlMarket;
    pnl: number;
    count: number;
    wins: number;
    /** 第一筆在 result.rows 的位置（取名稱用） */
    rowIndex: number;
}

export interface RealizedStats {
    counted: number;
    /** 沒有淨額而未計入的筆數 */
    excluded: number;
    wins: number;
    losses: number;
    /** 沒有計入任何一筆時為 null */
    winRate: number | null;
    avgWin: number | null;
    /** 負數 */
    avgLoss: number | null;
    /** 由舊到新；只有有損益的日期 */
    days: DayPnl[];
    /** 日期無法辨識、沒有列入每日的筆數 */
    undated: number;
    /** 依 |損益| 由大到小 */
    symbols: SymbolPnl[];
    partial: boolean;
}

/** 一列的淨損益；缺費稅或不是數字時為 null */
export function rowNet(row: RealizedPnlRow): number | null {
    if (row.market === 'F') return futuresCost(row)?.net ?? null;
    return Number.isFinite(row.pnl) ? row.pnl : null;
}

/** 券商日期（20260724、2026-07-24、2026/07/24）→ YYYY-MM-DD；無法辨識為 null */
export function rowDay(raw: unknown): string | null {
    const m = /^(\d{4})[-/]?(\d{2})[-/]?(\d{2})/.exec(String(raw ?? '').trim());
    return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

export function realizedStats(result: Pick<RealizedPnlResult, 'rows' | 'markets'>): RealizedStats {
    const days = new Map<string, DayPnl>();
    const symbols = new Map<string, SymbolPnl>();
    let counted = 0;
    let excluded = 0;
    let undated = 0;
    let wins = 0;
    let losses = 0;
    let won = 0;
    let lost = 0;
    result.rows.forEach((row, rowIndex) => {
        const net = rowNet(row);
        if (net === null) {
            excluded += 1;
            return;
        }
        counted += 1;
        if (net > 0) { wins += 1; won += net; }
        if (net < 0) { losses += 1; lost += net; }
        const date = rowDay(row.date);
        if (date === null) undated += 1;
        else {
            const day = days.get(date) ?? { date, pnl: 0, count: 0 };
            days.set(date, { date, pnl: day.pnl + net, count: day.count + 1 });
        }
        const code = canonicalBrokerCode(String(row.code ?? '')) || String(row.code ?? '');
        const key = `${row.market}:${code}`;
        const s = symbols.get(key) ?? { key, code, market: row.market, pnl: 0, count: 0, wins: 0, rowIndex };
        symbols.set(key, { ...s, pnl: s.pnl + net, count: s.count + 1, wins: s.wins + (net > 0 ? 1 : 0) });
    });
    const partial = result.markets.some(m => {
        if (m.total === null) return true;
        const listed = result.rows.reduce((sum, r) => (r.market === m.market && r.accountKey === m.accountKey && Number.isFinite(r.pnl) ? sum + r.pnl : sum), 0);
        return Math.abs(listed - m.total) >= 1;
    });
    return {
        counted,
        excluded,
        wins,
        losses,
        winRate: counted > 0 ? (wins / counted) * 100 : null,
        avgWin: wins > 0 ? won / wins : null,
        avgLoss: losses > 0 ? lost / losses : null,
        days: [...days.values()].sort((a, b) => (a.date < b.date ? -1 : 1)),
        undated,
        symbols: [...symbols.values()].sort((a, b) => Math.abs(b.pnl) - Math.abs(a.pnl)),
        partial,
    };
}
