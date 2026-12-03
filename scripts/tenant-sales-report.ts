/**
 * Read-only sales check for one tenant over a date range.
 *
 *   npx tsx scripts/tenant-sales-report.ts --tenant=<tenant_id> [--from=2026-10-01] [--to=2026-11-30] [--report=<file.json>]
 *   npx tsx scripts/tenant-sales-report.ts --tenant=<tenant_id> --dump=<mysqldump.sql> ...
 *
 * Reads the database in DATABASE_URL, or a mysqldump file with --dump.
 * Dates are inclusive and compared in UTC on sale_date.
 *
 * Reports, per branch and terminal: sale counts and totals per day, voided /
 * refunded / deleted counts, duplicate sale numbers, and gaps in each
 * terminal's daily SALE-YYYYMMDD-NNNNN sequence (numbers the terminal must
 * have issued but the server does not have, i.e. likely unsynced sales).
 */
import 'dotenv/config';
import * as fs from 'fs';

type Row = Record<string, any>;

const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split('=').slice(1).join('=');
const tenantId = arg('tenant');
const from = arg('from') ?? '2026-10-01';
const to = arg('to') ?? '2026-11-30';
const dumpFile = arg('dump');
const reportPath = arg('report');

if (!tenantId) {
    console.error('Usage: npx tsx scripts/tenant-sales-report.ts --tenant=<tenant_id> [--from=YYYY-MM-DD] [--to=YYYY-MM-DD] [--dump=<file.sql>] [--report=<file.json>]');
    process.exit(1);
}

const SALE_COLUMNS = ['sale_id', 'tenant_id', 'branch_id', 'terminal_id', 'sale_number', 'sale_date', 'created_at', 'total_amount', 'status', 'is_voided', 'deleted_at', 'payment_method_id'];

function toDate(v: any): Date | null {
    if (v === null || v === undefined || v === '') return null;
    if (v instanceof Date) return v;
    const s = String(v);
    const d = new Date(s.includes('T') || s.endsWith('Z') ? s : `${s.replace(' ', 'T')}Z`);
    return isNaN(d.getTime()) ? null : d;
}
const iso = (v: any) => toDate(v)?.toISOString().replace('.000Z', 'Z') ?? '—';
const r2 = (n: number) => Math.round(n * 100) / 100;

// ── mysqldump reader ────────────────────────────────────────────────
function dumpReader(file: string) {
    const dump = fs.readFileSync(file, 'utf8');

    const columnsOf = (table: string): string[] => {
        const start = dump.indexOf(`CREATE TABLE \`${table}\` (`);
        if (start === -1) return [];
        const end = dump.indexOf(') ENGINE', start);
        return dump
            .slice(start, end)
            .split('\n')
            .map((l) => l.match(/^\s+`([^`]+)`/)?.[1])
            .filter((c): c is string => !!c);
    };

    const parseTuples = (text: string, i: number) => {
        const rows: (string | null)[][] = [];
        let row: (string | null)[] = [];
        let cur = '';
        let inStr = false;
        let quoted = false;
        let depth = 0;
        for (; i < text.length; i++) {
            const c = text[i];
            if (inStr) {
                if (c === '\\') {
                    const n = text[++i];
                    cur += n === 'n' ? '\n' : n === 'r' ? '\r' : n === 't' ? '\t' : n === '0' ? '\0' : n;
                } else if (c === "'") inStr = false;
                else cur += c;
                continue;
            }
            if (c === "'") {
                inStr = true;
                quoted = true;
                continue;
            }
            if (c === '(' && depth === 0) {
                depth = 1;
                row = [];
                cur = '';
                quoted = false;
                continue;
            }
            if (depth === 0) {
                if (c === ';') break;
                continue;
            }
            if (c === ',' || c === ')') {
                row.push(!quoted && cur.trim() === 'NULL' ? null : quoted ? cur : cur.trim());
                cur = '';
                quoted = false;
                if (c === ')') {
                    rows.push(row);
                    depth = 0;
                }
                continue;
            }
            cur += c;
        }
        return { rows, end: i };
    };

    return (table: string): Row[] => {
        const cols = columnsOf(table);
        const out: Row[] = [];
        const marker = `INSERT INTO \`${table}\` VALUES `;
        let pos = 0;
        while ((pos = dump.indexOf(marker, pos)) !== -1) {
            const { rows, end } = parseTuples(dump, pos + marker.length);
            for (const r of rows) out.push(Object.fromEntries(cols.map((c, k) => [c, r[k]])));
            pos = end;
        }
        return out;
    };
}

// ── Data loading ────────────────────────────────────────────────────
async function load(): Promise<{ tenant?: Row; branches: Row[]; terminals: Row[]; sales: Row[]; cleanup: () => Promise<void> }> {
    const fromTs = `${from} 00:00:00`;
    const toTs = `${to} 23:59:59.999`;

    if (dumpFile) {
        const rows = dumpReader(dumpFile);
        const inRange = (s: Row) => {
            const d = iso(s.sale_date ?? s.created_at).slice(0, 10);
            return d >= from && d <= to;
        };
        return {
            tenant: rows('tenants').find((t) => t.tenant_id === tenantId),
            branches: rows('branches').filter((b) => b.tenant_id === tenantId),
            terminals: rows('terminals').filter((t) => t.tenant_id === tenantId),
            sales: rows('sales').filter((s) => s.tenant_id === tenantId && inRange(s)),
            cleanup: async () => undefined,
        };
    }

    const { prisma } = await import('../src/databases/prisma/client');
    const q = (sql: string, ...params: any[]) => (prisma as any).$queryRawUnsafe(sql, ...params) as Promise<Row[]>;
    return {
        tenant: (await q('SELECT tenant_id, business_name, trading_name FROM tenants WHERE tenant_id = ?', tenantId))[0],
        branches: await q('SELECT branch_id, branch_name FROM branches WHERE tenant_id = ?', tenantId),
        terminals: await q(
            'SELECT terminal_id, branch_id, terminal_code, terminal_label, activation_status, created_at, last_sync_at FROM terminals WHERE tenant_id = ?',
            tenantId
        ),
        sales: await q(
            `SELECT ${SALE_COLUMNS.join(', ')} FROM sales WHERE tenant_id = ? AND sale_date BETWEEN ? AND ?`,
            tenantId, fromTs, toTs
        ),
        cleanup: async () => {
            await (prisma as any).$disconnect?.().catch(() => undefined);
        },
    };
}

// ── Analysis ────────────────────────────────────────────────────────
interface Sale {
    saleId: string;
    saleNumber: string;
    branchId: string;
    terminalId: string;
    saleDate: string;
    total: number;
    status: string;
    voided: boolean;
    deleted: boolean;
}

const SALE_NUMBER = /^SALE-(\d{8})-(\d+)(.*)$/;

async function main() {
    const { tenant, branches, terminals, sales: raw, cleanup } = await load();
    try {
        const branchName = new Map(branches.map((b) => [String(b.branch_id), String(b.branch_name ?? b.branch_id)]));
        const terminalName = new Map(
            terminals.map((t) => [String(t.terminal_id), `${t.terminal_code ?? '?'} ${t.terminal_label ?? ''}`.trim()])
        );

        const sales: Sale[] = raw.map((s) => ({
            saleId: String(s.sale_id),
            saleNumber: String(s.sale_number),
            branchId: String(s.branch_id),
            terminalId: s.terminal_id ? String(s.terminal_id) : 'NO-TERMINAL',
            saleDate: iso(s.sale_date ?? s.created_at),
            total: Number(s.total_amount ?? 0),
            status: String(s.status ?? ''),
            voided: [1, '1', true].includes(s.is_voided),
            deleted: !!s.deleted_at,
        }));

        const sum = (a: Sale[]) => r2(a.reduce((t, s) => t + s.total, 0));
        const counted = (a: Sale[]) => a.filter((s) => !s.voided && !s.deleted && s.status !== 'REFUNDED');
        const group = <K>(a: Sale[], key: (s: Sale) => K) => {
            const m = new Map<K, Sale[]>();
            for (const s of a) (m.get(key(s)) ?? m.set(key(s), []).get(key(s))!).push(s);
            return m;
        };

        const L: string[] = [];
        L.push(`TENANT ${tenantId}  ${tenant?.business_name ?? tenant?.trading_name ?? ''}`);
        L.push(`Period ${from} → ${to} (UTC, sale_date)   source: ${dumpFile ? `dump ${dumpFile}` : 'live database'}`);
        L.push('');
        L.push(`All sales: ${sales.length}   value ${sum(sales)}   net of voided/refunded/deleted: ${counted(sales).length} / ${sum(counted(sales))}`);
        L.push(
            `  voided ${sales.filter((s) => s.voided).length}   refunded ${sales.filter((s) => s.status === 'REFUNDED').length}   deleted ${sales.filter((s) => s.deleted).length}   renumbered (suffix) ${sales.filter((s) => SALE_NUMBER.exec(s.saleNumber)?.[3]).length}`
        );

        // Per terminal
        L.push('');
        L.push('PER TERMINAL                                   sales        value   first sale            last sale             last sync');
        const byTerminal = group(sales, (s) => s.terminalId);
        const terminalIds = new Set([...byTerminal.keys(), ...terminals.map((t) => String(t.terminal_id))]);
        const terminalRows = [...terminalIds].map((id) => {
            const list = byTerminal.get(id) ?? [];
            const dates = list.map((s) => s.saleDate).sort();
            const t = terminals.find((x) => String(x.terminal_id) === id);
            return { id, name: terminalName.get(id) ?? id, branch: branchName.get(String(t?.branch_id ?? list[0]?.branchId)) ?? '—', list, first: dates[0] ?? '—', last: dates.at(-1) ?? '—', lastSync: iso(t?.last_sync_at), status: t?.activation_status };
        }).sort((a, b) => a.branch.localeCompare(b.branch) || a.name.localeCompare(b.name));
        for (const t of terminalRows) {
            L.push(
                `  ${`${t.branch} / ${t.name}`.slice(0, 44).padEnd(44)} ${String(t.list.length).padStart(6)} ${String(sum(t.list)).padStart(12)}   ${t.first.padEnd(21)} ${t.last.padEnd(21)} ${t.lastSync}${t.status && t.status !== 'ACTIVATED' ? `  [${t.status}]` : ''}`
            );
        }

        // Per day
        L.push('');
        L.push('PER DAY (UTC)       sales        value   ' + terminalRows.filter((t) => t.list.length).map((t) => t.name.split(' ')[0].padStart(7)).join(' '));
        const byDay = group(sales, (s) => s.saleDate.slice(0, 10));
        const activeTerminals = terminalRows.filter((t) => t.list.length);
        for (const [d, list] of [...byDay].sort(([a], [b]) => a.localeCompare(b))) {
            const perT = group(list, (s) => s.terminalId);
            L.push(
                `  ${d}   ${String(list.length).padStart(6)} ${String(sum(list)).padStart(12)}   ${activeTerminals.map((t) => String(perT.get(t.id)?.length ?? '·').padStart(7)).join(' ')}`
            );
        }

        // Duplicates
        const dupKey = group(sales, (s) => `${s.branchId}|${s.saleNumber}`);
        const duplicates = [...dupKey.values()].filter((a) => a.length > 1);

        // Sequence gaps per terminal per sale-number date
        const gaps: { terminal: string; branch: string; date: string; highest: number; missing: number[] }[] = [];
        for (const t of terminalRows) {
            const perDate = new Map<string, Set<number>>();
            for (const s of t.list) {
                const m = SALE_NUMBER.exec(s.saleNumber);
                if (!m) continue;
                (perDate.get(m[1]) ?? perDate.set(m[1], new Set()).get(m[1])!).add(Number(m[2]));
            }
            for (const [date, seqs] of [...perDate].sort(([a], [b]) => a.localeCompare(b))) {
                const highest = Math.max(...seqs);
                const missing: number[] = [];
                for (let n = 1; n <= highest; n++) if (!seqs.has(n)) missing.push(n);
                if (missing.length) gaps.push({ terminal: t.name, branch: t.branch, date: `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6)}`, highest, missing });
            }
        }

        L.push('');
        L.push(`SALE-NUMBER GAPS (numbers a terminal issued that the server does not have): ${gaps.reduce((n, g) => n + g.missing.length, 0)}`);
        for (const g of gaps) {
            L.push(`  ${g.date}  ${`${g.branch} / ${g.terminal}`.slice(0, 40).padEnd(40)} up to #${g.highest}, missing ${g.missing.map((n) => String(n).padStart(5, '0')).join(', ')}`);
        }
        L.push('  (the last sale of a day cannot show as a gap — compare with the terminal backup for those)');

        if (duplicates.length) {
            L.push('');
            L.push(`DUPLICATE SALE NUMBERS IN A BRANCH: ${duplicates.length}`);
            for (const d of duplicates) L.push(`  ${d[0].saleNumber}: ${d.map((s) => `${terminalName.get(s.terminalId) ?? s.terminalId} ${s.saleId}`).join(' | ')}`);
        }

        const quiet = terminalRows.filter((t) => t.list.length === 0 && t.status === 'ACTIVATED');
        if (quiet.length) {
            L.push('');
            L.push(`ACTIVATED TERMINALS WITH NO SALES IN PERIOD: ${quiet.map((t) => `${t.branch} / ${t.name} (last sync ${t.lastSync})`).join('; ')}`);
        }

        console.log(L.join('\n'));

        if (reportPath) {
            fs.writeFileSync(
                reportPath,
                JSON.stringify(
                    { tenantId, from, to, totals: { sales: sales.length, value: sum(sales) }, terminals: terminalRows.map(({ list, ...t }) => ({ ...t, sales: list.length, value: sum(list) })), gaps, duplicates, sales },
                    (_k, v) => (typeof v === 'bigint' ? Number(v) : v),
                    2
                )
            );
            console.log(`\nReport written to ${reportPath}`);
        }
    } finally {
        await cleanup();
    }
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
