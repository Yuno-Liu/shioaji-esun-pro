// 上一檔／下一檔的來源清單：快照、去重、上限、來源與自選補上的優先順序
import { beforeEach, describe, expect, it } from 'vitest';
import {
    deriveSymbolList,
    dropDerivedSymbolList,
    dropSourceSymbolList,
    inWatchOrder,
    moveSymbolList,
    noteWatchOrder,
    rememberSymbolList,
    resetSymbolListForTest,
    SYMBOL_LIST_MAX,
    symbolListFor,
} from './symbol-list';

const items = (...keys: string[]) => keys.map(key => ({ key }));
const keysOf = (code: string) => symbolListFor(code)?.entries.map(e => e.key);

beforeEach(resetSymbolListForTest);

describe('來源清單', () => {
    it('照傳入的順序抄一份；重複的只留第一次、不支援的商品鍵略過、美股保留市場', () => {
        const live = items('2330', 'US:AAPL', '2330', 'US:AMPX+', '2317');
        rememberSymbolList('盤中異動', live, '2317');
        live.reverse();
        expect(keysOf('2317')).toEqual(['2330', 'US:AAPL', '2317']);
    });

    it('只適用於目前走到的商品；從別處開的商品沒有清單', () => {
        rememberSymbolList('持倉', items('2330', '2317'), '2330');
        expect(symbolListFor('2317')).toBeNull();
        moveSymbolList('2330', '2317');
        expect(symbolListFor('2317')?.title).toBe('持倉');
        moveSymbolList('2317', '9999');
        expect(symbolListFor('2317')).not.toBeNull();
    });

    it('直接開啟來源清單剛好停住的那一檔：丟掉；開別檔不影響', () => {
        rememberSymbolList('盤中異動', items('2330', '2317'), '2330');
        dropSourceSymbolList('2317');
        expect(symbolListFor('2330')?.title).toBe('盤中異動');
        dropSourceSymbolList('2330');
        expect(symbolListFor('2330')).toBeNull();
    });

    it('自選補上的清單走到舊來源清單停住的那一檔：留在自選；同一份來源清單照走', () => {
        rememberSymbolList('盤中異動', items('2330', '2603'), '2330');
        deriveSymbolList('自選「主要」', items('2317', '2330'), '2317');
        moveSymbolList('2317', '2330');
        expect(symbolListFor('2330')?.title).toBe('自選「主要」');
        rememberSymbolList('盤中異動', items('2330', '2603'), '2330');
        moveSymbolList('2330', '2603');
        expect(symbolListFor('2603')?.title).toBe('盤中異動');
    });

    it('點的商品不在清單裡：不記，也清掉上一份', () => {
        rememberSymbolList('持倉', items('2330'), '2330');
        rememberSymbolList('排行', items('2317'), '2330');
        expect(symbolListFor('2330')).toBeNull();
    });

    it('超過上限時留目前商品前後的部分', () => {
        const many = Array.from({ length: 1000 }, (_, i) => ({ key: String(1000 + i) }));
        rememberSymbolList('股期近月', many, '1500');
        const keys = keysOf('1500')!;
        expect(keys).toHaveLength(SYMBOL_LIST_MAX);
        expect(keys).toContain('1499');
        expect(keys).toContain('1501');
        rememberSymbolList('股期近月', many, '1999');
        expect(keysOf('1999')).toHaveLength(SYMBOL_LIST_MAX);
        expect(keysOf('1999')!.at(-1)).toBe('1999');
    });

    it('自選補上的一份離開交易頁就丟掉；來源清單留著，返回原商品時仍可用', () => {
        rememberSymbolList('排行', items('2330', '2603'), '2330');
        deriveSymbolList('自選「主要」', items('2454', '2317'), '2317');
        expect(symbolListFor('2317')?.title).toBe('自選「主要」');
        expect(symbolListFor('2330')?.title).toBe('排行');
        dropDerivedSymbolList();
        expect(symbolListFor('2317')).toBeNull();
        expect(symbolListFor('2330')?.title).toBe('排行');
    });

    it('從股票的交易頁開它的權證再返回：仍照原本的清單，也能繼續走下去', () => {
        rememberSymbolList('持倉', items('2330', '2317', '2603'), '2330');
        rememberSymbolList('台積電 權證', items('030157', '054460'), '030157', '2330');
        expect(symbolListFor('030157')?.title).toBe('台積電 權證');
        moveSymbolList('030157', '054460');
        expect(symbolListFor('2330')?.title).toBe('持倉');
        // 再開一次別的，仍然記得持倉
        rememberSymbolList('台積電 股期', items('CDFA7', 'CDFB7'), 'CDFB7', '2330');
        expect(symbolListFor('CDFB7')?.title).toBe('台積電 股期');
        expect(symbolListFor('2330')?.title).toBe('持倉');
        moveSymbolList('2330', '2317');
        expect(symbolListFor('2317')?.title).toBe('持倉');
        expect(symbolListFor('CDFB7')).toBeNull();
    });

    it('原本的一份：從別的頁面點進來就丟掉；直接開啟那一檔也丟掉', () => {
        const start = () => {
            rememberSymbolList('持倉', items('2330', '2317'), '2330');
            rememberSymbolList('台積電 權證', items('030157'), '030157', '2330');
        };
        start();
        rememberSymbolList('排行', items('2603'), '2603');
        expect(symbolListFor('2330')).toBeNull();
        start();
        dropSourceSymbolList('2330');
        expect(symbolListFor('2330')).toBeNull();
        expect(symbolListFor('030157')?.title).toBe('台積電 權證');
    });

    it('自選順序沿用自選頁最近一次顯示的排序；別張清單照原順序，沒看過的接在最後', () => {
        noteWatchOrder('a', ['2317', '2330']);
        expect(inWatchOrder('a', items('2330', '2603', '2317')).map(e => e.key)).toEqual(['2317', '2330', '2603']);
        expect(inWatchOrder('b', items('2330', '2603', '2317')).map(e => e.key)).toEqual(['2330', '2603', '2317']);
    });
});
