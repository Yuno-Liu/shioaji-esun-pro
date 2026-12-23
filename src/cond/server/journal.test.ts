// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { JournalBody } from '../core/model';
import { createFakeCore } from '../testing/fake-core';
import { EpochLock } from './epoch';
import { Journal } from './journal';

const pause = (on: boolean): JournalBody => ({ t: 'pauseAll', on, reason: 'userPaused' });
const engine = createFakeCore().initial().engine;

describe('journal', () => {
    let dir: string;
    const file = () => path.join(dir, 'journal.jsonl');
    const open: Journal[] = [];
    const load = () => {
        const journal = new Journal(dir);
        open.push(journal);
        return { journal, ...journal.load() };
    };
    const write = (...batches: JournalBody[][]) => {
        const { journal } = load();
        for (const b of batches) journal.append(1, 1_000, b);
        journal.close();
    };
    beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cond-journal-')); });
    afterEach(() => {
        for (const j of open.splice(0)) j.close();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('依序重播，序號連續', () => {
        write([pause(true)], [pause(false), pause(true)]);
        const { records, corrupt, journal } = load();
        expect(corrupt).toBeNull();
        expect(records.map(r => r.seq)).toEqual([1, 2, 3]);
        expect(records[2]!.body).toEqual(pause(true));
        expect(journal.append(2, 2_000, [pause(false)])[0]!.seq).toBe(4);
    });

    it('最後一行不完整：捨棄並可繼續寫入', () => {
        write([pause(true)], [pause(false)]);
        fs.truncateSync(file(), fs.statSync(file()).size - 5);
        const first = load();
        expect(first.discardedTail).toBe(true);
        expect(first.records.map(r => r.seq)).toEqual([1]);
        first.journal.append(1, 1, [pause(false)]);
        first.journal.close();
        expect(load()).toMatchObject({ corrupt: null, discardedTail: false, records: [{ seq: 1 }, { seq: 2 }] });
    });

    it('一批只寫了前半：整批捨棄，不會只套用一部分', () => {
        write([pause(true)], [pause(false), pause(true), pause(false)]);
        const lines = fs.readFileSync(file(), 'utf8').split('\n');
        fs.writeFileSync(file(), `${lines.slice(0, 3).join('\n')}\n`);
        expect(load()).toMatchObject({ corrupt: null, discardedTail: true, records: [{ seq: 1 }] });
    });

    it.each<[string, (lines: string[]) => string[], string]>([
        ['中段內容被改', l => [l[0]!, l[1]!.replace('false', 'true'), l[2]!], 'checksum'],
        ['中段少一行', l => [l[0]!, l[2]!], 'sequence'],
        ['完整的最後一行損毀', l => [l[0]!, l[1]!, `${l[2]!.slice(0, -4)}xx"}`], 'checksum'],
        ['開頭不見', l => l.slice(1), 'sequence'],
    ])('%s：回報損毀，不修改檔案', (_name, change, reason) => {
        write([pause(true)], [pause(false)], [pause(true)]);
        const text = `${change(fs.readFileSync(file(), 'utf8').trimEnd().split('\n')).join('\n')}\n`;
        fs.writeFileSync(file(), text);
        const { corrupt, journal } = load();
        expect(corrupt).toBe(reason);
        expect(fs.readFileSync(file(), 'utf8')).toBe(text);
        expect(() => journal.append(1, 1, [pause(true)])).toThrow();
    });

    it('版本較新：不嘗試轉換', () => {
        const { journal } = load();
        journal.rotate(engine, [], 1);
        journal.close();
        const snapshot = JSON.parse(fs.readFileSync(path.join(dir, 'snapshot.json'), 'utf8')) as object;
        fs.writeFileSync(path.join(dir, 'snapshot.json'), JSON.stringify({ ...snapshot, v: 2 }));
        expect(load().corrupt).toBe('version');
    });

    it('輪替後從 snapshot 接續，舊日誌移到 archive', () => {
        const { journal } = load();
        journal.append(1, 1, [pause(true)]);
        journal.rotate({ ...engine, pausedAll: { on: true, reason: 'userPaused', at: 1 } }, [], 2);
        journal.append(1, 3, [pause(false)]);
        journal.close();
        const next = load();
        expect(next.snapshot).toMatchObject({ seq: 1, engine: { seq: 1, pausedAll: { on: true } } });
        expect(next.records.map(r => r.seq)).toEqual([2]);
        expect(fs.readdirSync(path.join(dir, 'archive'))).toHaveLength(1);
    });

    it('輪替在 snapshot 之後、移走日誌之前當掉：已涵蓋的紀錄不重複套用', () => {
        write([pause(true)], [pause(false)]);
        const before = fs.readFileSync(file());
        const { journal } = load();
        journal.rotate(engine, [], 2);
        journal.close();
        fs.writeFileSync(file(), before);
        const next = load();
        expect(next).toMatchObject({ corrupt: null, records: [] });
        expect(next.journal.append(1, 1, [pause(true)])[0]!.seq).toBe(3);
    });

    it('snapshot 損毀：回報損毀', () => {
        const { journal } = load();
        journal.append(1, 1, [pause(true)]);
        journal.rotate(engine, [], 2);
        journal.close();
        fs.writeFileSync(path.join(dir, 'snapshot.json'), '{');
        expect(load().corrupt).toBe('snapshot');
    });

    it.skipIf(process.platform === 'win32')('檔案權限 0600', () => {
        const { journal } = load();
        journal.append(1, 1, [pause(true)]);
        journal.rotate(engine, [], 2);
        for (const name of ['journal.jsonl', 'snapshot.json']) expect(fs.statSync(path.join(dir, name)).mode & 0o777).toBe(0o600);
    });

    it('世代鎖：較新的實例取得後，舊的不再持有', () => {
        const a = EpochLock.acquire(dir);
        expect(a.held()).toBe(true);
        const b = EpochLock.acquire(dir);
        expect([a.epoch, b.epoch]).toEqual([1, 2]);
        expect([a.held(), b.held()]).toEqual([false, true]);
        for (let i = 0; i < 20; i++) EpochLock.acquire(dir);
        expect(fs.readdirSync(path.join(dir, 'epoch'))).toHaveLength(10);
        expect(b.held()).toBe(false);
    });
});
