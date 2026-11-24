import { prisma } from './prisma';

export interface TrailEntry {
  id: string;
  action: string;
  /** 'admin' | 'driver' | 'commuter' | 'system' */
  actorType: string;
  /** Display name: the admin's name, "System (automatic)", or the driver/commuter. */
  actorName: string;
  at: Date;
  note: string | null;
}

/** Names for a set of admin ids; ids no longer in the table map to nothing. */
export async function adminNames(ids: (string | null | undefined)[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids.filter((x): x is string => !!x))];
  if (unique.length === 0) return new Map();
  const rows = await prisma.admin.findMany({ where: { id: { in: unique } }, select: { id: true, fullName: true } });
  return new Map(rows.map((a) => [a.id, a.fullName]));
}

/** The append-only history of [actions] on one record, newest first — backs
 * the "who reviewed / uploaded this, and when" lines on detail panels. */
export async function getReviewTrail(targetType: string, targetId: string, actions: string[], take = 30): Promise<TrailEntry[]> {
  const rows = await prisma.auditLog.findMany({
    where: { targetType, targetId, action: { in: actions } },
    orderBy: { createdAt: 'desc' },
    take,
  });
  const names = await adminNames(rows.filter((r) => r.actorType === 'admin').map((r) => r.actorId));
  return rows.map((r) => {
    const details = (r.details ?? {}) as { note?: unknown };
    return {
      id: r.id,
      action: r.action,
      actorType: r.actorType,
      actorName:
        r.actorType === 'system'
          ? 'System (automatic)'
          : r.actorType === 'admin'
            ? (r.actorId ? names.get(r.actorId) : undefined) ?? 'Deleted admin'
            : r.actorType === 'driver'
              ? 'The driver (app)'
              : 'The commuter (app)',
      at: r.createdAt,
      note: typeof details.note === 'string' ? details.note : null,
    };
  });
}

export const COMMUTER_ID_ACTIONS = ['COMMUTER_ID_APPROVED', 'COMMUTER_ID_REJECTED', 'COMMUTER_ID_AUTO_APPROVED'];
export const DRIVER_LICENSE_ACTIONS = [
  'DRIVER_LICENSE_APPROVED',
  'DRIVER_LICENSE_REJECTED',
  'DRIVER_LICENSE_AUTO_APPROVED',
  'DRIVER_LICENSE_UPLOADED',
];
