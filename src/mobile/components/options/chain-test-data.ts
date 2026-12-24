// src/mobile/components/options/chain-test-data.ts — 測試用的台指選擇權合約（2026-12-24 真實商品資料的一小段；只有測試匯入）
//
// 每列：履約價、買權代碼、買權參考價、賣權代碼、賣權參考價。其他欄位照真實資料還原。
// 週選沒有真實樣本：weeklyContracts 以月選的欄位改代碼與日期做出來，只用來測到期日的切換。

import type { ContractInfo } from '../../../lib/types/contract';

type StrikeRow = readonly [number, string, number, string, number];

/** TXO 202701（2027-01-20 到期）價平附近 61 檔 */
export const JAN: readonly StrikeRow[] = [
    [34400, 'TXO34400A7', 3570, 'TXO34400M7', 595],
    [34500, 'TXO34500A7', 3480, 'TXO34500M7', 620],
    [34600, 'TXO34600A7', 3410, 'TXO34600M7', 645],
    [34700, 'TXO34700A7', 3330, 'TXO34700M7', 670],
    [34800, 'TXO34800A7', 3260, 'TXO34800M7', 700],
    [34900, 'TXO34900A7', 3180, 'TXO34900M7', 715],
    [35000, 'TXO35000A7', 3100, 'TXO35000M7', 735],
    [35100, 'TXO35100A7', 3030, 'TXO35100M7', 765],
    [35200, 'TXO35200A7', 2950, 'TXO35200M7', 790],
    [35300, 'TXO35300A7', 2880, 'TXO35300M7', 815],
    [35400, 'TXO35400A7', 2800, 'TXO35400M7', 840],
    [35500, 'TXO35500A7', 2730, 'TXO35500M7', 875],
    [35600, 'TXO35600A7', 2660, 'TXO35600M7', 910],
    [35700, 'TXO35700A7', 2600, 'TXO35700M7', 935],
    [35800, 'TXO35800A7', 2530, 'TXO35800M7', 965],
    [35900, 'TXO35900A7', 2450, 'TXO35900M7', 990],
    [36000, 'TXO36000A7', 2360, 'TXO36000M7', 1030],
    [36100, 'TXO36100A7', 2320, 'TXO36100M7', 1050],
    [36200, 'TXO36200A7', 2260, 'TXO36200M7', 1090],
    [36300, 'TXO36300A7', 2200, 'TXO36300M7', 1140],
    [36400, 'TXO36400A7', 2140, 'TXO36400M7', 1180],
    [36500, 'TXO36500A7', 2060, 'TXO36500M7', 1200],
    [36600, 'TXO36600A7', 2000, 'TXO36600M7', 1220],
    [36700, 'TXO36700A7', 1940, 'TXO36700M7', 1280],
    [36800, 'TXO36800A7', 1880, 'TXO36800M7', 1320],
    [36900, 'TXO36900A7', 1820, 'TXO36900M7', 1360],
    [37000, 'TXO37000A7', 1750, 'TXO37000M7', 1420],
    [37100, 'TXO37100A7', 1710, 'TXO37100M7', 1460],
    [37200, 'TXO37200A7', 1660, 'TXO37200M7', 1490],
    [37300, 'TXO37300A7', 1590, 'TXO37300M7', 1530],
    [37400, 'TXO37400A7', 1540, 'TXO37400M7', 1570],
    [37500, 'TXO37500A7', 1480, 'TXO37500M7', 1640],
    [37600, 'TXO37600A7', 1430, 'TXO37600M7', 1670],
    [37700, 'TXO37700A7', 1360, 'TXO37700M7', 1730],
    [37800, 'TXO37800A7', 1320, 'TXO37800M7', 1770],
    [37900, 'TXO37900A7', 1270, 'TXO37900M7', 1830],
    [38000, 'TXO38000A7', 1220, 'TXO38000M7', 1850],
    [38100, 'TXO38100A7', 1170, 'TXO38100M7', 1920],
    [38200, 'TXO38200A7', 1140, 'TXO38200M7', 1990],
    [38300, 'TXO38300A7', 1100, 'TXO38300M7', 2050],
    [38400, 'TXO38400A7', 1060, 'TXO38400M7', 2090],
    [38500, 'TXO38500A7', 1020, 'TXO38500M7', 2140],
    [38600, 'TXO38600A7', 975, 'TXO38600M7', 2210],
    [38700, 'TXO38700A7', 935, 'TXO38700M7', 2270],
    [38800, 'TXO38800A7', 875, 'TXO38800M7', 2330],
    [38900, 'TXO38900A7', 860, 'TXO38900M7', 2390],
    [39000, 'TXO39000A7', 820, 'TXO39000M7', 2460],
    [39100, 'TXO39100A7', 790, 'TXO39100M7', 2520],
    [39200, 'TXO39200A7', 755, 'TXO39200M7', 2590],
    [39300, 'TXO39300A7', 725, 'TXO39300M7', 2660],
    [39400, 'TXO39400A7', 705, 'TXO39400M7', 2720],
    [39500, 'TXO39500A7', 650, 'TXO39500M7', 2790],
    [39600, 'TXO39600A7', 635, 'TXO39600M7', 2860],
    [39700, 'TXO39700A7', 600, 'TXO39700M7', 2940],
    [39800, 'TXO39800A7', 580, 'TXO39800M7', 3000],
    [39900, 'TXO39900A7', 550, 'TXO39900M7', 3080],
    [40000, 'TXO40000A7', 535, 'TXO40000M7', 3160],
    [40100, 'TXO40100A7', 500, 'TXO40100M7', 3230],
    [40200, 'TXO40200A7', 477, 'TXO40200M7', 3310],
    [40300, 'TXO40300A7', 455, 'TXO40300M7', 3390],
    [40400, 'TXO40400A7', 436, 'TXO40400M7', 3470],
];

/** TXO 202706（2027-06-16 到期）9 檔 */
export const JUN: readonly StrikeRow[] = [
    [37200, 'TXO37200F7', 4260, 'TXO37200R7', 3460],
    [37400, 'TXO37400F7', 4160, 'TXO37400R7', 3560],
    [37600, 'TXO37600F7', 4070, 'TXO37600R7', 3660],
    [37800, 'TXO37800F7', 3960, 'TXO37800R7', 3750],
    [38000, 'TXO38000F7', 3860, 'TXO38000R7', 3850],
    [38200, 'TXO38200F7', 3750, 'TXO38200R7', 3940],
    [38400, 'TXO38400F7', 3650, 'TXO38400R7', 4040],
    [38600, 'TXO38600F7', 3530, 'TXO38600R7', 4120],
    [38800, 'TXO38800F7', 3430, 'TXO38800R7', 4210],
];

const contract = (code: string, root: string, month: string, date: string, strike: number, right: 'C' | 'P', reference: number) => ({
    security_type: 'OPT', region: 'TW', exchange: 'TAIFEX', code, target_code: null, name: `臺指選擇權 ${month} ${right} ${strike}`, root,
    delivery_month: month, delivery_date: date, last_trading_date: date, strike_price: strike, option_right: right, expiry_weekday: root === 'TXU' ? 'Fri' : 'Wed',
    underlying_kind: 'I', underlying_code: 'IX0001', multiplier: 50, tick_rule: 'tw_txo_premium_band', spec_kind: 'index_opt', reference, limit_up: 0, limit_down: 0, update_date: '2026-12-24',
}) as unknown as ContractInfo;

const expand = (rows: readonly StrikeRow[], root: string, month: string, date: string, rename = (code: string) => code) => rows.flatMap(([k, c, cr, p, pr]) => [
    contract(rename(c), root, month, date, k, 'C', cr), contract(rename(p), root, month, date, k, 'P', pr),
]);

export const janContracts = () => expand(JAN, 'TXO', '202701', '2027-01-20');
export const junContracts = () => expand(JUN, 'TXO', '202706', '2027-06-16');
export const weeklyContracts = (root: string, date: string) => expand(JAN.slice(20, 41), root, date.slice(0, 7).replace('-', ''), date, code => code.replace('TXO', root));

/** options/roots 的真實回答裡台指選擇權的部分，加上兩個不是的 */
export const ROOTS = [
    { root: 'TEO', name: '電子選擇權' }, { root: 'TFO', name: '金融選擇權' }, { root: 'TX1', name: '臺指選擇權 週三W1' }, { root: 'TX5', name: '臺指選擇權 週三W5' },
    { root: 'TXO', name: '臺指選擇權' }, { root: 'TXU', name: '臺指選擇權 週五W1' }, { root: 'TXY', name: '臺指選擇權 週五W4' },
];
