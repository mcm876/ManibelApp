import { Prisma } from '@prisma/client';
import { prisma } from './prisma';

/** Passengers served per trip: app boardings (riders per boarding, excluding
 * cancelled) and the driver's manual +1/-1 counts. */
export async function passengerStats(tripIds: string[]) {
  if (tripIds.length === 0) return new Map<string, { appServed: number; manualServed: number }>();
  const [app, manual] = await Promise.all([
    prisma.$queryRaw<{ tripId: string; served: bigint }[]>`
      SELECT "tripId", COALESCE(SUM(COALESCE("riders", 1)), 0) AS served
      FROM "TripBoarding" WHERE "tripId" IN (${Prisma.join(tripIds)}) AND "status" <> 'CANCELLED' GROUP BY "tripId"`,
    prisma.$queryRaw<{ tripId: string; served: bigint }[]>`
      SELECT "tripId",
             COALESCE(SUM(CASE WHEN "delta" = 1 AND "undoOfId" IS NULL THEN 1
                               WHEN "delta" = -1 AND "undoOfId" IS NOT NULL THEN -1 ELSE 0 END), 0) AS served
      FROM "ManualPassengerAdjustment" WHERE "tripId" IN (${Prisma.join(tripIds)}) GROUP BY "tripId"`,
  ]);
  const out = new Map<string, { appServed: number; manualServed: number }>();
  for (const id of tripIds) out.set(id, { appServed: 0, manualServed: 0 });
  for (const r of app) out.get(r.tripId)!.appServed = Number(r.served);
  for (const r of manual) out.get(r.tripId)!.manualServed = Number(r.served);
  return out;
}
