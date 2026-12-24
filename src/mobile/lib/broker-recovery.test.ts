// 失敗是不是券商連線造成的：連線錯誤直接算；逾時、伺服器錯誤問一次 /health，同時失敗的共用；參數、權限、流量不問。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ health: vi.fn() }));
vi.mock('../../lib/shioaji', () => ({ fetchHealth: m.health, fetchKbars: vi.fn() }));

import { EmptyAnswerError } from '../../lib/quote-quota';
import { UsHistoryUnavailable } from '../../lib/us/us-history';
import { failedByBroker, HEALTH_SHARE_MS, resetBrokerRecoveryForTest } from './broker-recovery';

beforeEach(() => {
    vi.useFakeTimers();
    m.health.mockReset().mockResolvedValue({ status: 'unhealthy', session_recovering: true });
    resetBrokerRecoveryForTest();
});
afterEach(() => { vi.useRealTimers(); });

describe('failedByBroker', () => {
    it('連線還沒接上的錯誤：直接算，不問伺服器', async () => {
        expect(await failedByBroker(new Error('500 SolClient: NotReady, SessionNotEstablished'))).toBe(true);
        expect(m.health).not.toHaveBeenCalled();
    });

    it.each([new Error('403 no permission'), new Error('429'), new EmptyAnswerError('used'), new EmptyAnswerError('unknown'), new UsHistoryUnavailable()])('%s：不算，也不問伺服器', async error => {
        expect(await failedByBroker(error)).toBe(false);
        expect(m.health).not.toHaveBeenCalled();
    });

    it('逾時、伺服器錯誤：看伺服器狀態；同時失敗的只問一次；連不上也算還沒恢復', async () => {
        expect(await Promise.all([failedByBroker(new Error('timeout')), failedByBroker(new Error('502 Bad Gateway'))])).toEqual([true, true]);
        expect(m.health).toHaveBeenCalledTimes(1);
        vi.advanceTimersByTime(HEALTH_SHARE_MS);
        m.health.mockResolvedValue({ status: 'healthy', session_recovering: false });
        expect(await failedByBroker(new Error('timeout'))).toBe(false);
        vi.advanceTimersByTime(HEALTH_SHARE_MS);
        m.health.mockRejectedValue(new Error('Failed to fetch'));
        expect(await failedByBroker(new Error('Failed to fetch'))).toBe(true);
        expect(m.health).toHaveBeenCalledTimes(3);
    });
});
