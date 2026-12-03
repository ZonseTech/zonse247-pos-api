/**
 * Read-only comparison of a terminal's SQLite backup with the server database.
 *
 *   npx tsx scripts/terminal-gap-report.ts --db=<backup.db[.gz]> --terminal=<terminal_id> [--report=<file.json>]
 *
 * Shows when the terminal was created (server and backup), the first and last
 * sale on each side, a per-day count/total comparison, and every sale that is
 * in the backup but missing on the server (and the reverse). Writes nothing
 * to either database.
 */
import 'dotenv/config';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';

type Row = Record<string, any>;

const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split('=').slice(1).join('=');
const dbArg = arg('db');
const terminalId = arg('terminal');
const reportPath = arg('report');

if (!dbArg || !terminalId) {
    console.error('Usage: npx tsx scripts/terminal-gap-report.ts --db=<backup.db[.gz]> --terminal=<terminal_id> [--report=<file.json>]');
    process.exit(1);
}

interface SqliteDb {
    prepare(sql: string): { all(...params: any[]): unknown[] };
    close(): void;
}

function openSqlite(file: string): SqliteDb {
    try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { DatabaseSync } = require('node:sqlite');
        return new DatabaseSync(file, { readOnly: true });
    } catch {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const BetterSqlite = require('better-sqlite3');
        return new BetterSqlite(file, { readonly: true, fileMustExist: true });
    }
}

function openBackup(file: string): { sqlite: SqliteDb; cleanup: () => void } {
    if (!fs.existsSync(file)) throw new Error(`Backup not found: ${file}`);
    if (!file.endsWith('.gz')) {
        const sqlite = openSqlite(file);
        return { sqlite, cleanup: () => sqlite.close() };
    }
    const tmp = path.join(os.tmpdir(), `gap-${process.pid}-${Date.now()}.db`);
    fs.writeFileSync(tmp, zlib.gunzipSync(fs.readFileSync(file)));
    const sqlite = openSqlite(tmp);
    return {
        sqlite,
        cleanup: () => {
            sqlite.close();
            fs.rmSync(tmp, { force: true });
        },
    };
}

function toDate(v: any): Date | null {
    if (v === null || v === undefined || v === '') return null;
    if (v instanceof Date) return v;
    if (typeof v === 'number' || /^\d{10,13}$/.test(String(v))) {
        const n = Number(v);
        return new Date(n < 1e12 ? n * 1000 : n);
    }
    const d = new Date(String(v).includes('T') || String(v).endsWith('Z') ? String(v) : `${String(v).replace(' ', 'T')}Z`);
    return isNaN(d.getTime()) ? null : d;
}

const iso = (v: any) => toDate(v)?.toISOString() ?? '—';
const day = (v: any) => toDate(v)?.toISOString().slice(0, 10) ?? 'unknown';
const money = (v: any) => Number(v ?? 0);

function hasTable(sqlite: SqliteDb, name: string): boolean {
    return sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").all(name).length > 0;
}

function saleSummary(s: Row) {
    return {
        saleId: String(s.sale_id),
        saleNumber: String(s.sale_number),
        saleDate: iso(s.sale_date ?? s.created_at),
        createdAt: iso(s.created_at),
        total: money(s.total_amount),
        status: String(s.status ?? ''),
        voided: s.is_voided === 1 || s.is_voided === true || s.is_voided === '1',
        deleted: !!s.deleted_at,
    };
}

function firstLast(rows: ReturnType<typeof saleSummary>[]) {
    if (rows.length === 0) return { first: '—', last: '—' };
    const dates = rows.map((r) => r.saleDate).filter((d) => d !== '—').sort();
    return { first: dates[0] ?? '—', last: dates[dates.length - 1] ?? '—' };
}

async function main() {
    const { prisma } = await import('../src/databases/prisma/client');
    const { sqlite, cleanup } = openBackup(dbArg!);

    try {
        const cols = 'sale_id, sale_number, sale_date, created_at, total_amount, status, is_voided, deleted_at';

        const serverTerminal = ((await (prisma as any).$queryRawUnsafe(
            'SELECT terminal_id, terminal_code, terminal_label, tenant_id, branch_id, activation_status, created_at, last_sync_at FROM terminals WHERE terminal_id = ?',
            terminalId
        )) as Row[])[0];

        const backupTerminal = hasTable(sqlite, 'terminals')
            ? (sqlite.prepare('SELECT * FROM terminals WHERE terminal_id = ? LIMIT 1').all(terminalId)[0] as Row | undefined)
            : undefined;

        const backupAllSales = (sqlite.prepare('SELECT COUNT(*) AS n FROM sales').all()[0] as Row).n;
        const backupSales = (sqlite.prepare(`SELECT ${cols} FROM sales WHERE terminal_id = ?`).all(terminalId) as Row[]).map(saleSummary);
        const serverSales = ((await (prisma as any).$queryRawUnsafe(
            `SELECT ${cols} FROM sales WHERE terminal_id = ?`,
            terminalId
        )) as Row[]).map(saleSummary);

        const serverById = new Map(serverSales.map((s) => [s.saleId, s]));
        const backupById = new Map(backupSales.map((s) => [s.saleId, s]));
        const missingOnServer = backupSales.filter((s) => !serverById.has(s.saleId)).sort((a, b) => a.saleDate.localeCompare(b.saleDate));
        const notInBackup = serverSales.filter((s) => !backupById.has(s.saleId)).sort((a, b) => a.saleDate.localeCompare(b.saleDate));
        const statusDiffers = backupSales
            .filter((s) => serverById.has(s.saleId))
            .map((s) => ({ backup: s, server: serverById.get(s.saleId)! }))
            .filter(({ backup, server }) => backup.status !== server.status || backup.voided !== server.voided || backup.deleted !== server.deleted || backup.total !== server.total);

        const days = new Map<string, { backupCount: number; backupTotal: number; serverCount: number; serverTotal: number }>();
        const bucket = (d: string) => {
            if (!days.has(d)) days.set(d, { backupCount: 0, backupTotal: 0, serverCount: 0, serverTotal: 0 });
            return days.get(d)!;
        };
        for (const s of backupSales) {
            const b = bucket(day(s.saleDate));
            b.backupCount++;
            b.backupTotal += s.total;
        }
        for (const s of serverSales) {
            const b = bucket(day(s.saleDate));
            b.serverCount++;
            b.serverTotal += s.total;
        }
        const perDay = [...days.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([date, v]) => ({
            date,
            ...v,
            backupTotal: Math.round(v.backupTotal * 100) / 100,
            serverTotal: Math.round(v.serverTotal * 100) / 100,
            countGap: v.backupCount - v.serverCount,
            totalGap: Math.round((v.backupTotal - v.serverTotal) * 100) / 100,
        }));

        const backupRange = firstLast(backupSales);
        const serverRange = firstLast(serverSales);
        const sum = (rows: { total: number }[]) => Math.round(rows.reduce((t, r) => t + r.total, 0) * 100) / 100;

        console.log('\nTERMINAL');
        console.log(`  Id               : ${terminalId}`);
        console.log(`  Code / label     : ${serverTerminal?.terminal_code ?? '—'} / ${serverTerminal?.terminal_label ?? '—'}`);
        console.log(`  Status           : ${serverTerminal?.activation_status ?? 'NOT ON SERVER'}`);
        console.log(`  Created (server) : ${iso(serverTerminal?.created_at)}`);
        console.log(`  Created (backup) : ${iso(backupTerminal?.created_at)}`);
        console.log(`  Last sync (srv)  : ${iso(serverTerminal?.last_sync_at)}`);

        console.log('\nSALES');
        console.log(`  Backup  : ${backupSales.length} for this terminal (${backupAllSales} in the backup overall), total ${sum(backupSales)}`);
        console.log(`            first ${backupRange.first}  last ${backupRange.last}`);
        console.log(`  Server  : ${serverSales.length}, total ${sum(serverSales)}`);
        console.log(`            first ${serverRange.first}  last ${serverRange.last}`);
        console.log(`  Missing on server : ${missingOnServer.length} (total ${sum(missingOnServer)})`);
        console.log(`  On server only    : ${notInBackup.length} (total ${sum(notInBackup)})`);
        console.log(`  Status/total differs: ${statusDiffers.length}`);

        console.log('\nPER DAY (UTC)   backup        server        gap');
        for (const d of perDay) {
            const flag = d.countGap !== 0 || d.totalGap !== 0 ? '  ◀' : '';
            console.log(
                `  ${d.date}  ${String(d.backupCount).padStart(4)} ${String(d.backupTotal).padStart(10)}  ${String(d.serverCount).padStart(4)} ${String(d.serverTotal).padStart(10)}  ${String(d.countGap).padStart(4)} ${String(d.totalGap).padStart(10)}${flag}`
            );
        }

        if (missingOnServer.length) {
            console.log('\nMISSING ON SERVER');
            for (const s of missingOnServer) console.log(`  ${s.saleDate}  ${s.saleNumber.padEnd(22)} ${String(s.total).padStart(10)}  ${s.status}${s.voided ? ' VOIDED' : ''}  ${s.saleId}`);
        }
        if (notInBackup.length) {
            console.log('\nON SERVER, NOT IN BACKUP');
            for (const s of notInBackup) console.log(`  ${s.saleDate}  ${s.saleNumber.padEnd(22)} ${String(s.total).padStart(10)}  ${s.status}${s.voided ? ' VOIDED' : ''}  ${s.saleId}`);
        }
        if (statusDiffers.length) {
            console.log('\nSTATUS / TOTAL DIFFERS (backup → server)');
            for (const { backup: b, server: s } of statusDiffers) {
                console.log(`  ${b.saleNumber.padEnd(22)} ${b.status}/${b.total}${b.voided ? '/VOID' : ''} → ${s.status}/${s.total}${s.voided ? '/VOID' : ''}`);
            }
        }

        if (reportPath) {
            fs.writeFileSync(
                reportPath,
                JSON.stringify(
                    {
                        terminalId,
                        backup: dbArg,
                        terminal: { server: serverTerminal ?? null, backupCreatedAt: iso(backupTerminal?.created_at) },
                        sales: { backup: backupSales.length, server: serverSales.length, backupRange, serverRange },
                        perDay,
                        missingOnServer,
                        notInBackup,
                        statusDiffers,
                    },
                    (_k, v) => (typeof v === 'bigint' ? Number(v) : v),
                    2
                )
            );
            console.log(`\nReport written to ${reportPath}`);
        }
    } finally {
        cleanup();
        await (prisma as any).$disconnect?.().catch(() => undefined);
    }
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
