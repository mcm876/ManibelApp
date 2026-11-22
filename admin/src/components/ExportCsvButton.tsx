import { useMemo, useState } from 'react';
import { apiClient, ApiError } from '../lib/apiClient';
import { manilaDateRangeForCustom } from '../lib/formatDate';
import { formatPhone } from '../lib/formatPhone';
import {
  addTitleBlock,
  addSectionHeader,
  addTable,
  addNote,
  downloadCsv,
  formatManilaDate,
  type CsvRows,
} from '../lib/csvExport';

interface DriverExportRow {
  driverId: string;
  fullName: string;
  mobileNumber: string;
  plateNumber: string;
  route: string | null;
  licenseVerified: boolean;
  dateOfBirth: string | null;
  isActive: boolean;
  createdAt: string;
  totalTrips: number;
  completedTrips: number;
}

interface CommuterExportRow {
  commuterId: string;
  fullName: string;
  mobileNumber: string;
  dateOfBirth: string | null;
  phoneVerified: boolean;
  verificationStatus: string | null;
  isActive: boolean;
  createdAt: string;
  totalTrips: number;
}

interface DriverExportSummary {
  totalDrivers: number;
  activeDrivers: number;
  inactiveDrivers: number;
}

interface CommuterExportSummary {
  totalCommuters: number;
  activeCommuters: number;
  inactiveCommuters: number;
  phoneVerified: number;
  pendingVerification: number;
  approvedVerification: number;
  rejectedVerification: number;
}

/** "August 14, 2026" — pinned to Asia/Manila like every other date on this site. */
function formatLongDate(date: Date): string {
  return date.toLocaleDateString('en-PH', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'Asia/Manila' });
}

/** "2026-08-14" — for filenames, timezone-naive (local calendar date). */
function isoDate(date: Date): string {
  const year = date.getFullYear().toString().padStart(4, '0');
  const month = (date.getMonth() + 1).toString().padStart(2, '0');
  const day = date.getDate().toString().padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function sumBy<T>(items: T[], get: (item: T) => number): number {
  return items.reduce((total, item) => total + get(item), 0);
}

/** "0917 123 4567" - the admin-facing 09171234567 with spaces added, so a
 * spreadsheet keeps it as text instead of reading the whole thing as a
 * number and dropping the leading 0. */
function formatPhoneForCsv(mobileNumber: string): string {
  const local = formatPhone(mobileNumber);
  return /^\d{11}$/.test(local) ? `${local.slice(0, 4)} ${local.slice(4, 7)} ${local.slice(7)}` : local;
}

/** "PENDING" -> "Pending". */
function capitalize(s: string): string {
  return s.charAt(0) + s.slice(1).toLowerCase();
}

function DownloadIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
      <path d="M12 3v13M7 11l5 5 5-5" />
      <path d="M4 19.5h16" />
    </svg>
  );
}

export type ExportKind = 'drivers' | 'commuters';

/** CSV export of the full driver or commuter list, with an optional
 * "joined between" date filter. Sits in the header of the Drivers /
 * Commuters tabs. */
export function ExportCsvButton({ kind: fixedKind }: { kind: ExportKind }) {
  const [exportingKind, setExportingKind] = useState<ExportKind | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);

  // Optional "joined" date filter; empty = full roster.
  const [exportFrom, setExportFrom] = useState('');
  const [exportTo, setExportTo] = useState('');

  const exportDateRange = useMemo(() => {
    if (!exportFrom && !exportTo) return null;
    return manilaDateRangeForCustom(exportFrom || exportTo, exportTo || exportFrom);
  }, [exportFrom, exportTo]);

  /** Label used both in each export's CSV header row and its filename. */
  const exportRangeLabel = exportFrom || exportTo
    ? exportFrom && exportTo && exportFrom !== exportTo
      ? `${exportFrom} to ${exportTo}`
      : exportFrom || exportTo
    : null;

  async function handleDatasetExport(kind: ExportKind) {
    if (exportingKind) return;
    setExportError(null);
    setExportingKind(kind);
    const today = new Date();
    const generatedLine = `Generated: ${formatLongDate(today)}`;
    const dateParams = exportDateRange ? `dateFrom=${exportDateRange.from}&dateTo=${exportDateRange.to}` : '';
    const fileSuffix = exportRangeLabel ? exportRangeLabel.replace(' to ', '_to_') : isoDate(today);

    /** The "export capped" notice, if the backend truncated the rows. */
    function addTruncationNote(rows: CsvRows, shownCount: number, noun: string) {
      addNote(rows, `Export capped — showing the ${shownCount} most recent ${noun}.`);
    }

    try {
      switch (kind) {
        case 'drivers': {
          const res = await apiClient.get<{ rows: DriverExportRow[]; summary: DriverExportSummary; truncated: boolean }>(
            `/api/admin/export/drivers${dateParams ? `?${dateParams}` : ''}`,
          );
          const rows: CsvRows = [];
          addTitleBlock(rows, 'MANIBELAPP DRIVER REPORT', [
            ...(exportRangeLabel ? [`Joined: ${exportRangeLabel}`] : []),
            generatedLine,
          ]);
          addSectionHeader(rows, 'Summary');
          addTable(
            rows,
            [
              { header: 'Metric', type: 'text' },
              { header: 'Value', type: 'number' },
            ],
            [
              ['Total Drivers', res.summary.totalDrivers],
              ['Active Drivers', res.summary.activeDrivers],
              ['Inactive Drivers', res.summary.inactiveDrivers],
            ],
          );
          addSectionHeader(rows, 'Drivers');
          addTable(
            rows,
            [
              { header: 'Driver Name', type: 'text' },
              { header: 'Driver ID', type: 'text' },
              { header: 'Phone Number', type: 'text' },
              { header: 'Plate Number', type: 'text' },
              { header: 'Route', type: 'text' },
              { header: 'Verification Status', type: 'text' },
              { header: 'Account Status', type: 'text' },
              { header: 'Date Registered', type: 'text' },
              { header: 'Total Trips', type: 'number' },
              { header: 'Completed Trips', type: 'number' },
            ],
            res.rows.map((r) => [
              r.fullName,
              r.driverId,
              formatPhoneForCsv(r.mobileNumber),
              r.plateNumber,
              r.route,
              r.licenseVerified ? 'Verified' : 'Pending',
              r.isActive ? 'Active' : 'Inactive',
              formatManilaDate(r.createdAt),
              r.totalTrips,
              r.completedTrips,
            ]),
            ['TOTAL', '', '', '', '', '', '', '', sumBy(res.rows, (r) => r.totalTrips), sumBy(res.rows, (r) => r.completedTrips)],
          );
          if (res.truncated) addTruncationNote(rows, res.rows.length, 'recently joined drivers');
          downloadCsv(rows, `drivers-${fileSuffix}.csv`);
          break;
        }
        case 'commuters': {
          const res = await apiClient.get<{ rows: CommuterExportRow[]; summary: CommuterExportSummary; truncated: boolean }>(
            `/api/admin/export/commuters${dateParams ? `?${dateParams}` : ''}`,
          );
          const rows: CsvRows = [];
          addTitleBlock(rows, 'MANIBELAPP COMMUTER REPORT', [
            ...(exportRangeLabel ? [`Joined: ${exportRangeLabel}`] : []),
            generatedLine,
          ]);
          addSectionHeader(rows, 'Summary');
          addTable(
            rows,
            [
              { header: 'Metric', type: 'text' },
              { header: 'Value', type: 'number' },
            ],
            [
              ['Total Commuters', res.summary.totalCommuters],
              ['Active Commuters', res.summary.activeCommuters],
              ['Inactive Commuters', res.summary.inactiveCommuters],
              ['Phone Verified', res.summary.phoneVerified],
              ['Pending ID Verification', res.summary.pendingVerification],
              ['Approved ID Verification', res.summary.approvedVerification],
              ['Rejected ID Verification', res.summary.rejectedVerification],
            ],
          );
          addSectionHeader(rows, 'Commuters');
          addTable(
            rows,
            [
              { header: 'Commuter Name', type: 'text' },
              { header: 'Commuter ID', type: 'text' },
              { header: 'Phone Number', type: 'text' },
              { header: 'Verification Status', type: 'text' },
              { header: 'ID Verification Status', type: 'text' },
              { header: 'Account Status', type: 'text' },
              { header: 'Date Registered', type: 'text' },
              { header: 'Total Trips', type: 'number' },
            ],
            res.rows.map((r) => [
              r.fullName,
              r.commuterId,
              formatPhoneForCsv(r.mobileNumber),
              r.phoneVerified ? 'Verified' : 'Not Verified',
              r.verificationStatus ? capitalize(r.verificationStatus) : 'Not Submitted',
              r.isActive ? 'Active' : 'Inactive',
              formatManilaDate(r.createdAt),
              r.totalTrips,
            ]),
            ['TOTAL', '', '', '', '', '', '', sumBy(res.rows, (r) => r.totalTrips)],
          );
          if (res.truncated) addTruncationNote(rows, res.rows.length, 'recently joined commuters');
          downloadCsv(rows, `commuters-${fileSuffix}.csv`);
          break;
        }
      }
    } catch (err) {
      setExportError(err instanceof ApiError ? err.message : `Could not export ${kind}.`);
    } finally {
      setExportingKind(null);
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      <input
        type="date"
        aria-label="Joined from"
        value={exportFrom}
        onChange={(e) => setExportFrom(e.target.value)}
        max={exportTo || undefined}
        className="rounded-lg border border-border-subtle px-2 py-2 text-xs text-gray-600 focus:border-brand-blue focus:outline-none"
      />
      <span className="text-xs text-gray-400">to</span>
      <input
        type="date"
        aria-label="Joined to"
        value={exportTo}
        onChange={(e) => setExportTo(e.target.value)}
        min={exportFrom || undefined}
        className="rounded-lg border border-border-subtle px-2 py-2 text-xs text-gray-600 focus:border-brand-blue focus:outline-none"
      />
      {(exportFrom || exportTo) && (
        <button
          onClick={() => {
            setExportFrom('');
            setExportTo('');
          }}
          className="text-xs font-semibold text-gray-400 hover:text-brand-blue"
        >
          Clear
        </button>
      )}
      <button
        onClick={() => handleDatasetExport(fixedKind)}
        disabled={exportingKind !== null}
        title={exportRangeLabel ? `Joined ${exportRangeLabel}` : 'Full list'}
        className="flex items-center gap-2 rounded-lg border border-border-subtle bg-surface-card px-3.5 py-2.5 text-sm font-medium text-gray-700 transition hover:border-brand-blue hover:text-brand-blue disabled:cursor-not-allowed disabled:opacity-50"
      >
        <DownloadIcon />
        {exportingKind ? 'Exporting...' : 'Export CSV'}
      </button>
      {exportError && <p className="w-full text-sm font-medium text-brand-red">{exportError}</p>}
    </div>
  );
}
