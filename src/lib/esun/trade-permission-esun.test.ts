// 玉山 bridge 的 403 不是永豐金鑰權限問題（fork 掛勾：lib/trade-permission.ts isNoTradePermissionError）
import { describe, expect, it } from 'vitest';
import { isNoTradePermissionError } from '../trade-permission';
import { EsunBridgeError } from './http-driver';

describe('isNoTradePermissionError 與玉山 bridge', () => {
    it('bridge 的 403（跨來源防護）保留原訊息，不顯示「此金鑰沒有交易權限」', () => {
        expect(isNoTradePermissionError(new EsunBridgeError('來源不允許', 403))).toBe(false);
    });

    it('永豐 sidecar 轉來的 403 照上游判斷', () => {
        expect(isNoTradePermissionError(Object.assign(new Error('403 Forbidden'), { status: 403 }))).toBe(true);
    });
});
