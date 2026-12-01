/**
 * Terminals seed payment methods with fixed ids ("cash", "bank-transfer",
 * "mobile-money"); the server gives each tenant its own ids. Sales pushed
 * with a terminal id must be stored against the tenant's matching method.
 */
import { prisma } from '../databases/prisma/client';
import { resolvePaymentMethodIds } from '../services/sync/handlers/payment-method.resolver';

jest.mock('../databases/prisma/client', () => {
    const mockPrisma: Record<string, any> = {};
    return { __esModule: true, default: mockPrisma, prisma: mockPrisma };
});

const TENANT = 'tenant_1';
const BRANCH = 'branch_1';
const OTHER_BRANCH = 'branch_2';

const methods = [
    { methodId: 'm-cash', tenantId: TENANT, branchId: BRANCH, name: 'Cash', category: 'cash', parentMethodId: null },
    { methodId: 'm-bank', tenantId: TENANT, branchId: BRANCH, name: 'Bank', category: 'bank', parentMethodId: null },
    { methodId: 'm-pos', tenantId: TENANT, branchId: BRANCH, name: 'POS', category: 'bank', parentMethodId: 'm-bank' },
    { methodId: 'm-transfer', tenantId: TENANT, branchId: BRANCH, name: 'Bank Transfer', category: 'bank', parentMethodId: 'm-bank' },
    { methodId: 'm-momo', tenantId: TENANT, branchId: BRANCH, name: 'Mobile Money', category: 'mobile-money', parentMethodId: null },
    { methodId: 'm-cash-2', tenantId: TENANT, branchId: OTHER_BRANCH, name: 'Cash', category: 'cash', parentMethodId: null },
    { methodId: 'mobile-money', tenantId: 'other_tenant', branchId: 'x', name: 'Mobile Money', category: 'mobile-money', parentMethodId: null },
];

const record = (paymentMethodId: unknown, branchId = BRANCH, tenantId: unknown = TENANT) => ({
    id: 'sale_1',
    tenantId,
    branchId,
    paymentMethodId,
});

beforeEach(() => {
    (prisma as any).paymentMethod = {
        findMany: jest.fn(async ({ where }: any) => methods.filter((m) => where.tenantId.in.includes(m.tenantId))),
    };
});

describe('sync: terminal payment method ids', () => {
    it.each([
        ['cash', 'm-cash'],
        ['bank-transfer', 'm-transfer'],
        ['mobile-money', 'm-momo'],
    ])('maps the terminal id "%s" to the tenant method', async (terminalId, expected) => {
        const [out] = await resolvePaymentMethodIds([record(terminalId)]);
        expect(out.paymentMethodId).toBe(expected);
    });

    it('does not link to another tenant\'s method that has the literal id', async () => {
        const [out] = await resolvePaymentMethodIds([record('mobile-money')]);
        expect(out.paymentMethodId).not.toBe('mobile-money');
    });

    it('prefers the method of the record\'s branch', async () => {
        const [out] = await resolvePaymentMethodIds([record('cash', OTHER_BRANCH)]);
        expect(out.paymentMethodId).toBe('m-cash-2');
    });

    it('keeps an id the tenant already has', async () => {
        const [out] = await resolvePaymentMethodIds([record('m-pos')]);
        expect(out.paymentMethodId).toBe('m-pos');
    });

    it('falls back to the category, preferring a top-level method', async () => {
        const [out] = await resolvePaymentMethodIds([record('bank')]);
        expect(out.paymentMethodId).toBe('m-bank');
    });

    it('keeps an id it cannot match so the database still reports it', async () => {
        const [out] = await resolvePaymentMethodIds([record('cheque')]);
        expect(out.paymentMethodId).toBe('cheque');
    });

    it('keeps the terminal ids when the lookup fails', async () => {
        (prisma as any).paymentMethod.findMany.mockRejectedValueOnce(new Error('db down'));
        const input = [record('cash')];
        expect(await resolvePaymentMethodIds(input)).toEqual(input);
    });

    it('skips the lookup when no record has a payment method', async () => {
        const input = [record(null), record(undefined)];
        expect(await resolvePaymentMethodIds(input)).toEqual(input);
        expect((prisma as any).paymentMethod.findMany).not.toHaveBeenCalled();
    });
});
