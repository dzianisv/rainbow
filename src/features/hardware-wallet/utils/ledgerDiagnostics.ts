import { createMMKV, type MMKV } from 'react-native-mmkv';

/**
 * In-app diagnostics log for the hardware-wallet (Ledger pairing) feature.
 *
 * Why this exists: when a pairing attempt fails on a real phone there is no
 * adb/logcat available to the person holding the device, so the JS-visible
 * pairing events are recorded here and can be exported with one tap via the
 * system share sheet (see shareLedgerDiagnostics.ts). The native HID module
 * additionally logs raw APDU hex to logcat (tag SHIDDevice, setDebug(true)
 * upstream) — that stream is NOT captured here and still requires adb; this
 * log is the JS side only: transport opens/closes, listen outcomes, USB
 * permission outcomes as they surface to JS, and every connection-check
 * attempt with its outcome code and duration.
 *
 * Entries never contain secrets: this code only ever sees device ids,
 * derivation paths (public), and error names/messages — no mnemonics or
 * private material pass through the pairing flow.
 *
 * The buffer is a ring: at most LEDGER_DIAGNOSTICS_MAX_ENTRIES entries and
 * at most LEDGER_DIAGNOSTICS_MAX_BYTES of serialized JSON, oldest dropped
 * first. It is persisted to MMKV so it survives an app restart (a crashed
 * or killed app still leaves its last pairing attempt readable/exportable).
 */

export type LedgerDiagnosticEntry = {
  /** Epoch milliseconds. */
  ts: number;
  event: string;
  detail?: string;
};

export const LEDGER_DIAGNOSTICS_MAX_ENTRIES = 500;
export const LEDGER_DIAGNOSTICS_MAX_BYTES = 256 * 1024;

const STORAGE_ID = 'ledger-diagnostics';
const STORAGE_KEY = 'entries-v1';
const MAX_DETAIL_LENGTH = 1000;

let storage: MMKV | null | undefined;
let entries: LedgerDiagnosticEntry[] | undefined;

const getStorage = (): MMKV | undefined => {
  if (storage === undefined) {
    try {
      storage = createMMKV({ id: STORAGE_ID });
    } catch {
      // Storage unavailable (e.g. a non-device test environment): the log
      // degrades to in-memory only rather than ever breaking pairing.
      storage = null;
    }
  }
  return storage ?? undefined;
};

const loadEntries = (): LedgerDiagnosticEntry[] => {
  if (entries) return entries;
  entries = [];
  try {
    const raw = getStorage()?.getString(STORAGE_KEY);
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        entries = parsed.filter(
          (e): e is LedgerDiagnosticEntry =>
            typeof e === 'object' && e !== null && typeof (e as LedgerDiagnosticEntry).ts === 'number' && typeof (e as LedgerDiagnosticEntry).event === 'string'
        );
      }
    }
  } catch {
    entries = [];
  }
  return entries;
};

const persist = (): void => {
  try {
    getStorage()?.set(STORAGE_KEY, JSON.stringify(entries ?? []));
  } catch {
    // Best effort only — diagnostics must never break the pairing flow.
  }
};

const trimToCaps = (list: LedgerDiagnosticEntry[]): void => {
  while (list.length > LEDGER_DIAGNOSTICS_MAX_ENTRIES) list.shift();
  // Enforce the byte cap on the serialized form. Entries are small; the
  // JSON.stringify cost per append is negligible at this size.
  while (list.length > 0 && JSON.stringify(list).length > LEDGER_DIAGNOSTICS_MAX_BYTES) list.shift();
};

/** Compact one-line rendering of an error as it surfaced to JS. */
export const serializeErrorForDiagnostics = (error: unknown): string => {
  if (error instanceof Error) {
    const ctor = error.constructor?.name;
    const name = ctor && ctor !== error.name ? `${error.name} (${ctor})` : error.name;
    return `${name}: ${error.message}`;
  }
  return String(error);
};

export const logLedgerDiagnostic = (event: string, detail?: string): void => {
  try {
    const list = loadEntries();
    list.push({
      ts: Date.now(),
      event,
      ...(detail !== undefined ? { detail: detail.slice(0, MAX_DETAIL_LENGTH) } : {}),
    });
    trimToCaps(list);
    persist();
  } catch {
    // Never throw into the pairing flow.
  }
};

export const getLedgerDiagnostics = (): readonly LedgerDiagnosticEntry[] => loadEntries();

export const clearLedgerDiagnostics = (): void => {
  entries = [];
  try {
    getStorage()?.remove(STORAGE_KEY);
  } catch {
    // Best effort.
  }
};

export const formatLedgerDiagnosticEntry = (entry: LedgerDiagnosticEntry): string =>
  `${new Date(entry.ts).toISOString()} ${entry.event}${entry.detail !== undefined ? ` — ${entry.detail}` : ''}`;

export type LedgerDiagnosticsExportHeader = {
  appVersion: string;
  buildNumber: string;
  os: string;
  osVersion: string;
  device: string;
  /** Current pairing connection type ('ble' | 'usb' | anything the atom holds). */
  connectionType: string;
  exportedAt: Date;
};

/**
 * Assembles the plain-text export: human-readable header (build, OS,
 * device, current pairing state) followed by the buffered log, oldest
 * first. Pure — all platform values are passed in by the share helper.
 */
export const buildLedgerDiagnosticsExport = (header: LedgerDiagnosticsExportHeader, log: readonly LedgerDiagnosticEntry[]): string => {
  const lines = [
    'Rainbow — Ledger pairing diagnostics',
    `Exported: ${header.exportedAt.toISOString()}`,
    `App: ${header.appVersion} (build ${header.buildNumber})`,
    `OS: ${header.os} ${header.osVersion}`,
    `Device: ${header.device}`,
    `Pairing connection type: ${header.connectionType}`,
    `Log entries: ${log.length} (ring buffer, max ${LEDGER_DIAGNOSTICS_MAX_ENTRIES} entries / ${LEDGER_DIAGNOSTICS_MAX_BYTES} bytes; JS-side events only — native APDU hex is logcat-only, tag SHIDDevice)`,
    '',
    ...(log.length > 0 ? log.map(formatLedgerDiagnosticEntry) : ['(no pairing events recorded)']),
    '',
  ];
  return lines.join('\n');
};
