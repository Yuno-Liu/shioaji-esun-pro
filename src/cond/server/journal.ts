// src/cond/server/journal.ts — fork：只附加的事件日誌與 snapshot（docs/fork/conditional-orders.md §8.4）。
//
// 每行一筆 JournalRecord，另加 `more`：同一批還有幾筆在後面。一批在同一次寫入並 fsync 後才算落盤，
// 重啟時不完整的一批（最後一行沒有換行，或 more 沒有歸零）整批捨棄，因為它一定還沒有生效。
// 其他任何不一致（檢查碼、序號、版本）都不修復，回報 corrupt，由引擎進入安全模式。

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { SCHEMA_VERSION, type EngineState, type HistoryItem, type JournalBody, type JournalRecord } from '../core/model';

export const ROTATE_BYTES = 5 * 1024 * 1024;
const ARCHIVE_DAYS = 30;
const DAY_MS = 86_400_000;

export type CorruptReason = 'checksum' | 'sequence' | 'version' | 'snapshot';

export interface Snapshot {
    v: number;
    seq: number;
    at: number;
    engine: EngineState;
    history: HistoryItem[];
}

export interface LoadResult {
    snapshot: Snapshot | null;
    records: JournalRecord[];
    corrupt: CorruptReason | null;
    /** 捨棄了不完整的最後一批 */
    discardedTail: boolean;
}

type Line = JournalRecord & { more: number };

const checksum = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 16);

function encode(record: Omit<Line, 'crc'>): string {
    return `${JSON.stringify({ ...record, crc: checksum(JSON.stringify(record)) })}\n`;
}

function decode(text: string): Line | null {
    try {
        const { crc, ...rest } = JSON.parse(text) as Line;
        return typeof crc === 'string' && checksum(JSON.stringify(rest)) === crc ? { ...rest, crc } : null;
    } catch {
        return null;
    }
}

/** 目錄項目也要落盤；Windows 不能開啟目錄，只在開發時使用 */
function syncDir(dir: string): void {
    if (process.platform === 'win32') return;
    const fd = fs.openSync(dir, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function writeAll(fd: number, data: Buffer): void {
    for (let offset = 0; offset < data.length;) offset += fs.writeSync(fd, data, offset);
}

export class Journal {
    private fd: number | null = null;
    private bytes = 0;
    private lastSeq = 0;
    private readonly file: string;
    private readonly snapshotFile: string;
    private readonly archive: string;

    constructor(private readonly dir: string) {
        this.file = path.join(dir, 'journal.jsonl');
        this.snapshotFile = path.join(dir, 'snapshot.json');
        this.archive = path.join(dir, 'archive');
    }

    get seq(): number { return this.lastSeq; }
    get size(): number { return this.bytes; }

    /** 讀出全部內容。corrupt 時 records 只含損毀點之前的部分，且檔案原封不動 */
    load(): LoadResult {
        fs.mkdirSync(this.archive, { recursive: true, mode: 0o700 });
        const result: LoadResult = { snapshot: null, records: [], corrupt: null, discardedTail: false };
        if (fs.existsSync(this.snapshotFile)) {
            const snapshot = this.readSnapshot();
            if (typeof snapshot === 'string') return { ...result, corrupt: snapshot };
            result.snapshot = snapshot;
            this.lastSeq = snapshot.seq;
        }
        const raw = fs.existsSync(this.file) ? fs.readFileSync(this.file) : Buffer.alloc(0);
        const base = this.lastSeq;
        /** 已確認完整的批次結尾 */
        let committed = 0;
        let batch: JournalRecord[] = [];
        let previous: number | null = null;
        let expectMore = 0;
        for (let start = 0; start < raw.length;) {
            const end = raw.indexOf(10, start);
            if (end < 0) break;
            const line = decode(raw.toString('utf8', start, end));
            if (!line) { result.corrupt = 'checksum'; break; }
            if (line.v !== SCHEMA_VERSION) { result.corrupt = 'version'; break; }
            const expected: number | null = previous === null ? null : previous + 1;
            // 輪替中斷時日誌可能包含 snapshot 已涵蓋的舊紀錄，但不可跳號
            if ((expected === null ? line.seq > base + 1 : line.seq !== expected) || (batch.length > 0 && line.more !== expectMore - 1)) {
                result.corrupt = 'sequence';
                break;
            }
            previous = line.seq;
            expectMore = line.more;
            const { more, ...record } = line;
            batch.push(record);
            start = end + 1;
            if (more === 0) {
                for (const r of batch) if (r.seq > base) { result.records.push(r); this.lastSeq = r.seq; }
                batch = [];
                committed = start;
            }
        }
        if (result.corrupt) return result;
        if (committed < raw.length) {
            result.discardedTail = true;
            fs.truncateSync(this.file, committed);
        }
        this.open();
        return result;
    }

    private readSnapshot(): Snapshot | CorruptReason {
        try {
            const { crc, ...rest } = JSON.parse(fs.readFileSync(this.snapshotFile, 'utf8')) as Snapshot & { crc: string };
            if (rest.v !== SCHEMA_VERSION) return 'version';
            return checksum(JSON.stringify(rest)) === crc ? rest : 'snapshot';
        } catch {
            return 'snapshot';
        }
    }

    private open(): void {
        this.fd = fs.openSync(this.file, 'a', 0o600);
        if (process.platform !== 'win32') fs.fchmodSync(this.fd, 0o600);
        this.bytes = fs.fstatSync(this.fd).size;
        syncDir(this.dir);
    }

    /** 同步寫入並 fsync；丟出例外時呼叫端不可採用這批狀態，並且要停止寫入 */
    append(epoch: number, at: number, bodies: readonly JournalBody[]): JournalRecord[] {
        if (this.fd === null) throw new Error('journal 尚未開啟');
        if (!bodies.length) return [];
        const records: JournalRecord[] = [];
        let text = '';
        bodies.forEach((body, i) => {
            const line = { v: SCHEMA_VERSION, seq: this.lastSeq + 1 + i, epoch, at, body, more: bodies.length - 1 - i } as const;
            const encoded = encode(line);
            text += encoded;
            // 重播時拿到的就是這個物件：經過 JSON 之後再交給核心，避免 undefined 等差異
            const { more: _more, ...record } = JSON.parse(encoded) as Line;
            records.push(record);
        });
        const data = Buffer.from(text, 'utf8');
        writeAll(this.fd, data);
        fs.fsyncSync(this.fd);
        this.bytes += data.length;
        this.lastSeq += bodies.length;
        return records;
    }

    /** 先讓 snapshot 落盤再輪替；中途當掉時，舊日誌裡已涵蓋的紀錄會在載入時略過 */
    rotate(engine: EngineState, history: HistoryItem[], at: number): void {
        if (this.fd === null) throw new Error('journal 尚未開啟');
        const seq = this.lastSeq;
        const body = JSON.parse(JSON.stringify({ v: SCHEMA_VERSION, seq, at, engine: { ...engine, seq }, history })) as Snapshot;
        const tmp = `${this.snapshotFile}.tmp`;
        const fd = fs.openSync(tmp, 'w', 0o600);
        try {
            writeAll(fd, Buffer.from(JSON.stringify({ ...body, crc: checksum(JSON.stringify(body)) }), 'utf8'));
            fs.fsyncSync(fd);
        } finally {
            fs.closeSync(fd);
        }
        fs.renameSync(tmp, this.snapshotFile);
        syncDir(this.dir);
        fs.closeSync(this.fd);
        this.fd = null;
        fs.renameSync(this.file, path.join(this.archive, `journal-${String(seq).padStart(12, '0')}.jsonl`));
        this.open();
    }

    /** 清掉過期的封存檔。封存檔不影響目前的紀錄：刪不掉的留到下次，回傳是否全部成功 */
    prune(now: number): boolean {
        let ok = true;
        try {
            for (const name of fs.readdirSync(this.archive)) {
                const file = path.join(this.archive, name);
                try {
                    if (now - fs.statSync(file).mtimeMs > ARCHIVE_DAYS * DAY_MS) fs.rmSync(file, { force: true });
                } catch { ok = false; }
            }
        } catch { ok = false; }
        return ok;
    }

    close(): void {
        if (this.fd !== null) fs.closeSync(this.fd);
        this.fd = null;
    }
}
