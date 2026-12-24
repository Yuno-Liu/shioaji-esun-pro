// 真實快照的節錄（2026-12-25 約 01:55 查詢；只留用得到的欄位）：2330 與它的全部股期、幾檔 3005 權證
import type { Snapshot } from '../../../lib/types/market';

/** 查詢時間 */
export const SNAP_ASKED = Date.parse('2026-12-25T01:55:00+08:00');

export const SNAPS_2330 = [
    {"datetime":"2026-12-24T14:30:00","code":"2330","close":2120.0,"change_price":55.0,"total_volume":13537,"buy_price":2115.0,"sell_price":2120.0},
    {"datetime":"2026-12-25T01:53:42.351000","code":"CDFA7","close":2133.0,"change_price":2.0,"total_volume":791,"buy_price":2132.0,"sell_price":2133.0},
    {"datetime":"2026-12-24T23:40:53.166000","code":"CDFB7","close":2154.0,"change_price":16.0,"total_volume":100,"buy_price":2138.0,"sell_price":2144.0},
    {"datetime":"2026-12-25T00:36:50.885000","code":"CDFC7","close":2163.0,"change_price":17.0,"total_volume":5,"buy_price":2138.0,"sell_price":2175.0},
    {"datetime":"2026-12-24T10:32:58.901000","code":"CDFF7","close":2172.0,"change_price":60.0,"total_volume":10,"buy_price":0.0,"sell_price":2205.0},
    {"datetime":"2026-12-22T18:14:13.149000","code":"CDFI7","close":2195.0,"change_price":-16.0,"total_volume":1,"buy_price":2000.0,"sell_price":0.0},
    {"datetime":"2026-12-25T01:54:17.464000","code":"QFFA7","close":2132.0,"change_price":1.0,"total_volume":3535,"buy_price":2132.0,"sell_price":2133.0},
    {"datetime":"2026-12-25T01:54:17.464000","code":"QFFB7","close":2140.0,"change_price":2.0,"total_volume":174,"buy_price":2140.0,"sell_price":2143.0},
    {"datetime":"2026-12-25T01:42:44.930000","code":"QFFC7","close":2151.0,"change_price":5.0,"total_volume":39,"buy_price":2142.0,"sell_price":2170.0},
    {"datetime":"2026-12-25T01:12:50.209000","code":"QFFF7","close":2184.0,"change_price":15.0,"total_volume":2,"buy_price":2113.0,"sell_price":2199.0},
    {"datetime":"2026-12-24T22:08:27.480000","code":"QFFI7","close":2206.0,"change_price":12.0,"total_volume":1,"buy_price":2164.0,"sell_price":2229.0},
] as unknown as Snapshot[];

export const SNAPS_WARRANTS = [
    {"datetime":"2026-12-24T12:25:31.431555","code":"033990","close":0.88,"change_price":-0.05,"total_volume":76,"buy_price":0.27,"sell_price":0.0},
    {"datetime":"2026-12-24T13:24:22.022798","code":"034087","close":0.88,"change_price":-0.03,"total_volume":66,"buy_price":0.91,"sell_price":0.92},
    {"datetime":"2026-11-23T09:07:14.656152","code":"04027T","close":0.79,"change_price":-0.04,"total_volume":1,"buy_price":0.17,"sell_price":0.18},
    {"datetime":"2026-12-25T08:30:00","code":"048517","close":0.0,"change_price":0.0,"total_volume":0,"buy_price":0.0,"sell_price":0.0},
    {"datetime":"2026-12-24T11:54:46.683162","code":"074171","close":0.33,"change_price":0.02,"total_volume":50,"buy_price":0.3,"sell_price":0.4},
    {"datetime":"2026-12-23T10:02:38.081855","code":"085250","close":0.63,"change_price":-0.05,"total_volume":104,"buy_price":0.66,"sell_price":0.67},
] as unknown as Snapshot[];
