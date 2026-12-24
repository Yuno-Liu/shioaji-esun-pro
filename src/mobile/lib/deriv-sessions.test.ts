// 「股期・權證」面板的交易時段（lib/deriv-sessions.ts）：哪些股票期貨有夜盤、收盤時間、週末與最後交易日
import { describe, expect, it } from 'vitest';
import type { ContractInfo } from '../../lib/types/contract';
import { beforeOpen, hasNight, inNight, inSession, lastSession, previousWeekday, tradesAtNight } from './deriv-sessions';
import { futuresHours, futuresKind, NIGHT_CLOSE } from './futures-hours';

const at = (t: string) => Date.parse(`${t}+08:00`);
const fut = (root: string, over: Partial<ContractInfo> = {}) => ({ code: `${root}A7`, root, security_type: 'FUT', underlying_kind: 'S', underlying_code: '2330', ...over }) as unknown as ContractInfo;
const stock = { code: '2330', security_type: 'STK' } as unknown as ContractInfo;

describe('股票與 ETF 期貨的夜盤', () => {
    it('只有聯電、台積電、小型台積電、元大台灣50、小型元大台灣50、元大美債20年有', () => {
        expect(['CCF', 'CDF', 'QFF', 'NYF', 'SRF', 'RZF'].filter(r => !hasNight(fut(r)))).toEqual([]);
        expect(['DHF', 'CEF', 'OAF', 'OBF', 'RXF', 'UJF', 'CD1'].filter(r => hasNight(fut(r)))).toEqual([]);
        expect(hasNight(stock)).toBe(false);
        // 沒有 root 時看代碼
        expect(hasNight({ code: 'QFFB7', security_type: 'FUT' } as unknown as ContractInfo)).toBe(true);
    });

    it('tradesAtNight：指數、匯率期貨與指數選擇權有夜盤；股票的選擇權、現貨沒有；看不出標的時當成有', () => {
        expect([fut('CDF'), fut('TXF', { underlying_kind: 'I' }), fut('RHF', { underlying_kind: 'E' }), fut('TXO', { security_type: 'OPT', underlying_kind: 'I' }), fut('DHF', { underlying_kind: undefined })].map(tradesAtNight))
            .toEqual([true, true, true, true, true]);
        expect([fut('DHF'), fut('CDO', { security_type: 'OPT' }), stock].map(tradesAtNight)).toEqual([false, false, false]);
    });

    it('時間表與上游相同', () => {
        expect(futuresHours(fut('CDF'))).toEqual({ dayOpen: 525, dayClose: 825, nightOpen: 1045 });
        expect(futuresHours(fut('RZF'))).toEqual({ dayOpen: 525, dayClose: 975, nightOpen: 1045 });
        expect([futuresKind(fut('CDF')), futuresKind(fut('DHF')), futuresKind(fut('OAF')), NIGHT_CLOSE]).toEqual(['FUT_LATE', 'FUT', 'FUT_LONG', 300]);
    });

    it.each([
        ['CDF', '12-24T13:44', true], ['CDF', '12-24T13:45', false], ['CDF', '12-24T17:24', false], ['CDF', '12-24T17:25', true],
        ['CDF', '12-25T04:59', true], ['CDF', '12-25T05:00', false], ['CDF', '12-26T04:59', true], ['CDF', '12-26T18:00', false], ['CDF', '12-28T02:00', false],
        ['DHF', '12-24T20:00', false], ['RZF', '12-24T16:14', true], ['RZF', '12-24T16:15', false], ['RZF', '12-24T17:25', true], ['OAF', '12-24T16:14', true], ['OAF', '12-24T18:00', false],
    ])('%s 在 %s 交易中：%s', (root, t, open) => {
        expect(inSession(fut(root), at(`2026-${t}:00`))).toBe(open);
    });

    it('過了午夜仍是前一天的夜盤；星期六清晨是星期五的；股票的時段不變', () => {
        expect(lastSession(fut('CDF'), at('2026-12-25T01:00:00'))).toMatchObject({ day: '2026-12-24', night: true });
        expect(lastSession(fut('CDF'), at('2026-12-28T08:00:00'))).toMatchObject({ day: '2026-12-25', night: true });
        expect(inNight(fut('CDF'), at('2026-12-26T06:00:00'))).toBe(false);
        expect(lastSession(stock, at('2026-12-25T01:00:00'))).toMatchObject({ day: '2026-12-24', night: false, end: at('2026-12-24T13:30:00') });
        expect(previousWeekday('2026-12-28')).toBe('2026-12-25');
    });

    it('最後交易日到 13:30、當天沒有夜盤；開盤前半小時可能是試撮', () => {
        const c = fut('CDF', { last_trading_date: '2027-01-20' });
        expect(inSession(c, at('2027-01-20T13:31:00'))).toBe(false);
        expect(inSession(c, at('2027-01-20T18:00:00'))).toBe(false);
        expect(inSession(c, at('2027-01-19T18:00:00'))).toBe(true);
        expect(beforeOpen(fut('CDF'), at('2026-12-24T17:10:00'))).toBe(true);
        expect(beforeOpen(fut('DHF'), at('2026-12-24T17:10:00'))).toBe(false);
    });
});
