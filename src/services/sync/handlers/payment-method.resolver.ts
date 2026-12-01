import { prisma } from '../../../databases/prisma/client';

type WithPaymentMethod = Record<string, unknown> & { paymentMethodId?: unknown; tenantId?: unknown; branchId?: unknown };

interface TenantMethod {
    methodId: string;
    tenantId: string;
    branchId: string;
    name: string;
    category: string | null;
    parentMethodId: string | null;
}

const slug = (value: string) =>
    value
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');

/**
 * Terminals seed their payment methods locally with fixed ids ("cash",
 * "bank-transfer", "mobile-money", ...) while the server gives every
 * tenant its own ids. A sale or payment carrying a terminal id fails the
 * payment_methods foreign key on every sync cycle, or links to another
 * tenant's method when a row with that literal id happens to exist.
 *
 * Map each record's paymentMethodId to the tenant's own method: kept as is
 * when the tenant has that id, otherwise the method whose name matches the
 * id ("bank-transfer" → "Bank Transfer"), otherwise one whose category
 * matches it, preferring the record's branch and top-level methods.
 * Records with no match keep their id, so the database still reports them.
 */
export async function resolvePaymentMethodIds<T extends WithPaymentMethod>(records: T[]): Promise<T[]> {
    const tenantIds = [
        ...new Set(
            records
                .filter((r) => typeof r.paymentMethodId === 'string' && r.paymentMethodId !== '')
                .map((r) => r.tenantId)
                .filter((t): t is string => typeof t === 'string' && t !== '')
        ),
    ];
    if (tenantIds.length === 0) return records;

    let methods: TenantMethod[];
    try {
        methods = (await prisma.paymentMethod.findMany({
            where: { tenantId: { in: tenantIds }, deletedAt: null },
            select: { methodId: true, tenantId: true, branchId: true, name: true, category: true, parentMethodId: true },
        })) as TenantMethod[];
    } catch (error) {
        console.warn('[Sync] Payment method lookup failed; keeping terminal ids', error);
        return records;
    }

    const byTenant = new Map<string, TenantMethod[]>();
    for (const m of methods) {
        const list = byTenant.get(m.tenantId) ?? [];
        list.push(m);
        byTenant.set(m.tenantId, list);
    }

    const cache = new Map<string, string>();
    const resolve = (tenantId: string, branchId: unknown, methodId: string): string => {
        const key = `${tenantId}|${branchId}|${methodId}`;
        const cached = cache.get(key);
        if (cached) return cached;

        const own = byTenant.get(tenantId) ?? [];
        let resolved = methodId;
        if (!own.some((m) => m.methodId === methodId)) {
            const rank = (m: TenantMethod) => (m.branchId === branchId ? 0 : 2) + (m.parentMethodId ? 1 : 0);
            const best = (list: TenantMethod[]) => [...list].sort((a, b) => rank(a) - rank(b))[0];
            const target = slug(methodId);
            const match =
                best(own.filter((m) => slug(m.name) === target)) ??
                best(own.filter((m) => m.category === methodId));
            if (match) resolved = match.methodId;
        }

        cache.set(key, resolved);
        return resolved;
    };

    return records.map((record) => {
        const { paymentMethodId, tenantId } = record;
        if (typeof paymentMethodId !== 'string' || paymentMethodId === '' || typeof tenantId !== 'string') return record;
        const resolved = resolve(tenantId, record.branchId, paymentMethodId);
        return resolved === paymentMethodId ? record : { ...record, paymentMethodId: resolved };
    });
}
