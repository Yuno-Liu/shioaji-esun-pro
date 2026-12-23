// src/cond/client/account-key.ts — fork：帳戶的雜湊 key（AccountRef.key）。
//
// 瀏覽器與伺服器必須用同一個算法，否則停損停利的互斥比對會失效。伺服器可以直接匯入這個檔案（沒有任何相依），
// 或自行計算：
//
//   輸入字串（UTF-8）＝ 'cond-account:v1|' + broker + '|' + kind + '|' + broker_id + '|' + account_id
//     broker      'esun'（玉山代號，見 condBrokerOf）或 'sinopac'
//     kind        account_type：'S' 或 'F'
//     broker_id   去頭尾空白、轉大寫（玉山模擬帳戶保留 -SIM 後綴）
//     account_id  去頭尾空白，保留開頭的 0
//   key ＝ SHA-256 十六進位小寫的前 32 個字元
//   mask ＝ account_id（去空白後）的末 3 碼
//
// Node 等價寫法：createHash('sha256').update(input, 'utf8').digest('hex').slice(0, 32)
// 例：{ account_type: 'S', broker_id: '9A95', account_id: '0012345' } 見 account-key.test.ts 的固定值。
//
// 用途是「不在請求、狀態檔與日誌留下完整帳號」，不是防破解：帳號只有幾位數字，拿到 key 的人仍可能逐一試出。
// 自己實作 SHA-256：exit-guard 在觸價單指令的同步路徑上需要它，crypto.subtle 是非同步，而且 HTTP 網站上沒有。

import type { Broker } from '../core/model';

export interface CondAccount {
    account_type: string;
    broker_id: string;
    account_id: string;
}

const K = /* @__PURE__ */ (() => {
    // 前 64 個質數立方根的小數部分（FIPS 180-4）
    const out: number[] = [];
    for (let n = 2; out.length < 64; n += 1) {
        let prime = true;
        for (let d = 2; d * d <= n; d += 1) if (n % d === 0) { prime = false; break; }
        if (prime) out.push(((Math.cbrt(n) % 1) * 0x100000000) >>> 0);
    }
    return out;
})();

const rotr = (x: number, n: number): number => (x >>> n) | (x << (32 - n));

/** 同步 SHA-256（十六進位小寫） */
export function sha256Hex(text: string): string {
    const input = new TextEncoder().encode(text);
    const length = Math.ceil((input.length + 9) / 64) * 64;
    const bytes = new Uint8Array(length);
    bytes.set(input);
    bytes[input.length] = 0x80;
    const view = new DataView(bytes.buffer);
    view.setUint32(length - 8, Math.floor(input.length / 0x20000000));
    view.setUint32(length - 4, (input.length * 8) >>> 0);
    const h = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
    const w = new Array<number>(64).fill(0);
    for (let at = 0; at < length; at += 64) {
        for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(at + i * 4);
        for (let i = 16; i < 64; i += 1) {
            const a = w[i - 15]!;
            const b = w[i - 2]!;
            w[i] = (w[i - 16]! + (rotr(a, 7) ^ rotr(a, 18) ^ (a >>> 3)) + w[i - 7]! + (rotr(b, 17) ^ rotr(b, 19) ^ (b >>> 10))) >>> 0;
        }
        let [a, b, c, d, e, f, g, x] = h as [number, number, number, number, number, number, number, number];
        for (let i = 0; i < 64; i += 1) {
            const t1 = (x + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i]! + w[i]!) >>> 0;
            const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
            x = g; g = f; f = e; e = (d + t1) >>> 0;
            d = c; c = b; b = a; a = (t1 + t2) >>> 0;
        }
        [a, b, c, d, e, f, g, x].forEach((v, i) => { h[i] = (h[i]! + v) >>> 0; });
    }
    return h.map(v => v.toString(16).padStart(8, '0')).join('');
}

// 與 src/lib/esun/order-mapping.ts 的 isEsunBroker 相同（測試逐一比對）；不匯入它，伺服器才能直接用這個檔案
const ESUN_PATTERN = /^884[0-9A-Z](-SIM)?$/;
const ESUN_NAMES: ReadonlySet<string> = new Set(['ESUN', 'E.SUN', 'ESUNSEC', '玉山', '玉山證券']);

export function condBrokerOf(brokerId: string): Broker {
    const id = brokerId.trim().toUpperCase();
    return ESUN_PATTERN.test(id) || ESUN_NAMES.has(id) ? 'esun' : 'sinopac';
}

/** 雜湊前的輸入字串 */
export function accountKeyInput(a: CondAccount): string {
    return ['cond-account:v1', condBrokerOf(a.broker_id), a.account_type, a.broker_id.trim().toUpperCase(), a.account_id.trim()].join('|');
}

const cache = new Map<string, string>();

export function condAccountKey(a: CondAccount): string {
    const input = accountKeyInput(a);
    let key = cache.get(input);
    if (key === undefined) {
        key = sha256Hex(input).slice(0, 32);
        cache.set(input, key);
    }
    return key;
}

export function condAccountMask(a: Pick<CondAccount, 'account_id'>): string {
    return a.account_id.trim().slice(-3);
}
