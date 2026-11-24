import { formatManilaDateTime } from '../lib/formatDate';

export interface ReviewTrailEntry {
  id: string;
  action: string;
  actorType: string;
  actorName: string;
  at: string;
  note: string | null;
}

const ACTION_LABELS: Record<string, string> = {
  COMMUTER_ID_APPROVED: 'ID approved',
  COMMUTER_ID_REJECTED: 'ID rejected',
  COMMUTER_ID_AUTO_APPROVED: 'ID approved automatically',
  DRIVER_LICENSE_APPROVED: 'License approved',
  DRIVER_LICENSE_REJECTED: 'License rejected',
  DRIVER_LICENSE_AUTO_APPROVED: 'License approved automatically',
  DRIVER_LICENSE_UPLOADED: 'License uploaded',
};

/** Permanent record of who reviewed (or uploaded) this ID / license, and
 * when. Read-only: the entries come from the append-only audit log, so there
 * is deliberately no way to edit or delete them from here. */
export function ReviewTrailNote({ title, entries }: { title: string; entries: ReviewTrailEntry[] }) {
  return (
    <div className="mt-3 rounded-lg border border-gray-200 bg-gray-50 p-3">
      <p className="mb-1.5 text-xs font-semibold text-gray-600">{title}</p>
      {entries.length === 0 ? (
        <p className="text-xs text-gray-400">No review recorded yet.</p>
      ) : (
        <ul className="space-y-1">
          {entries.map((e) => (
            <li key={e.id} className="text-xs text-gray-500">
              <span className="font-medium text-gray-700">{ACTION_LABELS[e.action] ?? e.action}</span> by{' '}
              <span className="font-medium text-gray-700">{e.actorName}</span> · {formatManilaDateTime(e.at)}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
