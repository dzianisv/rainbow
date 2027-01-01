import { Platform } from 'react-native';

import * as Sentry from '@sentry/react-native';
import DeviceInfo from 'react-native-device-info';
import { SENTRY_ENDPOINT } from 'react-native-dotenv';

import { formatLedgerDiagnosticEntry, getLedgerDiagnostics, logLedgerDiagnostic, serializeErrorForDiagnostics } from './ledgerDiagnostics';

/**
 * Automatic Sentry reporting for Ledger pairing failures.
 *
 * The fork build takes its Sentry DSN from the SENTRY_ENDPOINT env value,
 * which the fork's CI writes from the fork-owned GitHub secret
 * (SENTRY_DSN_FORK → a project in Den's own Sentry org). Upstream's DSN is
 * never present in fork builds: .env.example carries no SENTRY_ENDPOINT,
 * so without the CI secret the value is empty, the SDK stays inert, this
 * module no-ops, and the Share-diagnostics export
 * (shareLedgerDiagnostics.ts) is the fallback reporting path.
 *
 * On a pairing failure this sends ONE event per failure fingerprint
 * (transport × outcome code), throttled — the tx-time poller can fail
 * every few seconds and must not flood the project; Sentry groups by the
 * same fingerprint server-side. The event carries the diagnostics ring
 * buffer (most recent entries) as extra data plus tags/context for
 * transport type, outcome code, app build and device. Successes are never
 * reported; they exist only as ring-buffer entries inside a later
 * failure's payload.
 */

const MAX_REPORTED_ENTRIES = 100;
const REPORT_THROTTLE_MS = 5 * 60 * 1000;
const MAX_REPORTS_PER_SESSION = 20;

const lastReportAtByFingerprint = new Map<string, number>();
let reportsSentThisSession = 0;

export const isLedgerSentryConfigured = (): boolean => typeof SENTRY_ENDPOINT === 'string' && SENTRY_ENDPOINT.length > 0;

export type LedgerPairingFailureReport = {
  /** Outcome code (LEDGER_ERROR_CODES value, or 'transport_open_error'). */
  code: string;
  error: unknown;
  deviceId: string;
  transportKind: 'hid' | 'ble';
};

export function reportLedgerPairingFailure({ code, error, deviceId, transportKind }: LedgerPairingFailureReport): void {
  const fingerprint = `${transportKind}:${code}`;
  logLedgerDiagnostic('sentry_report_attempt', `code=${code} transport=${transportKind}`);

  if (!isLedgerSentryConfigured()) {
    logLedgerDiagnostic('sentry_report_skipped', 'reason=dsn_not_configured');
    return;
  }
  const now = Date.now();
  const lastReportAt = lastReportAtByFingerprint.get(fingerprint) ?? 0;
  if (now - lastReportAt < REPORT_THROTTLE_MS || reportsSentThisSession >= MAX_REPORTS_PER_SESSION) {
    logLedgerDiagnostic('sentry_report_skipped', `reason=throttled fingerprint=${fingerprint}`);
    return;
  }
  lastReportAtByFingerprint.set(fingerprint, now);
  reportsSentThisSession += 1;

  try {
    const entries = getLedgerDiagnostics();
    const recentEntries = entries.slice(-MAX_REPORTED_ENTRIES);
    const exception = error instanceof Error ? error : new Error(serializeErrorForDiagnostics(error));
    Sentry.captureException(exception, {
      fingerprint: ['ledger-pairing', transportKind, code],
      tags: {
        feature: 'ledger-pairing',
        ledger_outcome: code,
        ledger_transport: transportKind,
      },
      contexts: {
        ledger_pairing: {
          deviceId,
          transport: transportKind,
          outcomeCode: code,
          appVersion: DeviceInfo.getVersion(),
          buildNumber: DeviceInfo.getBuildNumber(),
          os: Platform.OS,
          osVersion: DeviceInfo.getSystemVersion(),
          deviceModel: `${DeviceInfo.getBrand()} ${DeviceInfo.getModel()}`.trim(),
        },
      },
      extra: {
        ledgerDiagnostics: recentEntries.map(formatLedgerDiagnosticEntry).join('\n'),
        ledgerDiagnosticsTotalEntries: entries.length,
      },
    });
    logLedgerDiagnostic('sentry_report_sent', `code=${code} transport=${transportKind} entries=${recentEntries.length}`);
  } catch (e) {
    logLedgerDiagnostic('sentry_report_failed', `error=${serializeErrorForDiagnostics(e)}`);
  }
}
