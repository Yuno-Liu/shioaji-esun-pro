// 帳戶 key：與 Node 的 SHA-256 相同、固定值不可改（伺服器照同一算法）、不含帳號、玉山判斷與 lib 一致
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { isEsunBroker } from '../../lib/esun/order-mapping';
import { accountKeyInput, condAccountKey, condAccountMask, condBrokerOf, sha256Hex } from './account-key';

const node = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

describe('sha256Hex', () => {
    it('與 node:crypto 相同（各種長度、中文、區塊邊界）', () => {
        for (const n of [0, 1, 3, 54, 55, 56, 57, 63, 64, 65, 119, 120, 128, 1000]) expect(sha256Hex('a'.repeat(n))).toBe(node('a'.repeat(n)));
        for (const s of ['玉山證券|0012345', 'éß𠮷', 'cond-account:v1|sinopac|S|9A95|0012345']) expect(sha256Hex(s)).toBe(node(s));
    });
});

describe('condAccountKey', () => {
    const a = { account_type: 'S', broker_id: '9A95', account_id: '0012345' };

    it('輸入格式與固定值', () => {
        expect(accountKeyInput(a)).toBe('cond-account:v1|sinopac|S|9A95|0012345');
        expect(condAccountKey(a)).toBe(node('cond-account:v1|sinopac|S|9A95|0012345').slice(0, 32));
        expect(condAccountKey(a)).toBe('dcc7f0b8f30f205afa8f53726841b62d');
        expect(accountKeyInput({ account_type: 'S', broker_id: ' 8840-sim ', account_id: ' 123 ' })).toBe('cond-account:v1|esun|S|8840-SIM|123');
    });

    it('不含帳號；帳戶、類別、券商、開頭的 0 不同就不同', () => {
        expect(condAccountKey(a)).not.toContain('12345');
        const keys = [a, { ...a, account_type: 'F' }, { ...a, broker_id: '9A96' }, { ...a, account_id: '12345' }].map(condAccountKey);
        expect(new Set(keys).size).toBe(4);
        expect(condAccountMask(a)).toBe('345');
    });

    it('玉山代號的判斷與 lib/esun 相同', () => {
        for (const id of ['8840', '884A', '8840-SIM', '8840-sim', 'esun', 'E.SUN', '玉山', '玉山證券', 'ESUNSEC', '9A95', '9600', '88400', '', 'F002000']) {
            expect([id, condBrokerOf(id) === 'esun']).toEqual([id, isEsunBroker(id)]);
        }
    });
});
