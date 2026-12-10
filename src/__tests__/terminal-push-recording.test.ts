import prisma from '../databases/prisma/client';
import { recordTerminalPush, resetPushRecordThrottle } from '../services/sync/terminal-sync-state.service';

jest.mock('../databases/prisma/client', () => {
    const mockPrisma: Record<string, any> = { terminalSyncState: { upsert: jest.fn() } };
    return { __esModule: true, default: mockPrisma, prisma: mockPrisma };
});

const upsert = (prisma as any).terminalSyncState.upsert as jest.Mock;
const T0 = new Date('2026-12-07T10:00:00.000Z');
const at = (seconds: number) => new Date(T0.getTime() + seconds * 1000);

beforeEach(() => {
    upsert.mockReset().mockResolvedValue({});
    resetPushRecordThrottle();
});

describe('sync: recording when a terminal pushes', () => {
    it('stores the push time for the terminal', async () => {
        await recordTerminalPush('till-1', 'tenant-1', 'branch-1', T0);

        expect(upsert).toHaveBeenCalledWith(expect.objectContaining({
            where: { unique_terminal_sync: { tenantId: 'tenant-1', branchId: 'branch-1', terminalId: 'till-1' } },
            update: { lastPushedAt: T0 },
        }));
    });

    it('writes at most once a minute per terminal', async () => {
        await recordTerminalPush('till-1', 'tenant-1', 'branch-1', T0);
        await recordTerminalPush('till-1', 'tenant-1', 'branch-1', at(30));
        await recordTerminalPush('till-1', 'tenant-1', 'branch-1', at(59));
        expect(upsert).toHaveBeenCalledTimes(1);

        await recordTerminalPush('till-1', 'tenant-1', 'branch-1', at(60));
        expect(upsert).toHaveBeenCalledTimes(2);
        expect(upsert.mock.calls[1][0].update).toEqual({ lastPushedAt: at(60) });
    });

    it('tracks each terminal separately', async () => {
        await recordTerminalPush('till-1', 'tenant-1', 'branch-1', T0);
        await recordTerminalPush('till-2', 'tenant-1', 'branch-1', T0);

        expect(upsert).toHaveBeenCalledTimes(2);
    });

    it.each([
        [undefined, 'tenant-1', 'branch-1'],
        ['till-1', undefined, 'branch-1'],
        ['till-1', 'tenant-1', undefined],
    ])('skips the write when an id is missing (%s, %s, %s)', async (terminalId, tenantId, branchId) => {
        await recordTerminalPush(terminalId, tenantId, branchId, T0);

        expect(upsert).not.toHaveBeenCalled();
    });

    it('does not throw when the database write fails', async () => {
        upsert.mockRejectedValue(new Error('db down'));

        await expect(recordTerminalPush('till-1', 'tenant-1', 'branch-1', T0)).resolves.toBeUndefined();
    });
});
