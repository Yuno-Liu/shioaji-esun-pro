// src/cond/server/accounts.ts — fork：帳戶雜湊與遮罩。完整帳戶只留在記憶體。

// key 與瀏覽器共用同一個算法（client/account-key.ts），否則停損停利的互斥比對會失效。

import type { Account } from '../../lib/types/portfolio';
import { condAccountKey, condAccountMask, condBrokerOf } from '../client/account-key';
import type { AccountRef, AccountView, Env } from '../core/model';

export class AccountBook {
    private byKey = new Map<string, Account>();

    replace(accounts: Account[]): void {
        this.byKey = new Map(accounts
            .filter(a => (a.account_type === 'S' || a.account_type === 'F') && condBrokerOf(a.broker_id) === 'sinopac')
            .map(a => [condAccountKey(a), a]));
    }

    get(key: string): Account | undefined { return this.byKey.get(key); }
    get size(): number { return this.byKey.size; }

    views(env: Env | null): AccountView[] {
        return [...this.byKey].map(([key, a]) => ({
            account: { broker: 'sinopac' as const, kind: a.account_type as AccountRef['kind'], key, mask: condAccountMask(a) },
            env,
            // 模擬環境不要求簽署；第一批只有證券帳戶
            usable: a.account_type === 'S' && env === 'simulation',
        }));
    }

    /** 券商訊息會顯示給使用者並寫入狀態檔：去掉帳號、姓名與身分證字號 */
    scrub(text: string): string {
        let out = text;
        for (const a of this.byKey.values()) {
            for (const secret of [a.account_id, a.person_id, a.username]) if (secret) out = out.split(secret).join('***');
        }
        return out.replace(/\s+/g, ' ').trim().slice(0, 200);
    }
}
