import { beforeEach, describe, expect, it, vi } from 'vitest';

const saved = vi.hoisted(() => new Map<string, string>());
vi.mock('react-native-mmkv', () => ({
  createMMKV: () => ({
    set: saved.set.bind(saved),
    getString: (key: string) => saved.get(key),
    remove: saved.delete.bind(saved),
  }),
}));

import {
  buildLedgerDiagnosticsExport,
  clearLedgerDiagnostics,
  getLedgerDiagnostics,
  LEDGER_DIAGNOSTICS_MAX_BYTES,
  LEDGER_DIAGNOSTICS_MAX_ENTRIES,
  logLedgerDiagnostic,
  serializeErrorForDiagnostics,
} from './ledgerDiagnostics';

describe('ledgerDiagnostics ring buffer', () => {
  beforeEach(() => {
    saved.clear();
    clearLedgerDiagnostics();
  });

  it('records entries in order with timestamps and details', () => {
    logLedgerDiagnostic('transport_open_start', 'kind=hid');
    logLedgerDiagnostic('check_error', 'code=disconnected');

    const entries = getLedgerDiagnostics();
    expect(entries).toHaveLength(2);
    expect(entries[0].event).toBe('transport_open_start');
    expect(entries[0].detail).toBe('kind=hid');
    expect(entries[1].event).toBe('check_error');
    expect(entries[1].ts).toBeGreaterThanOrEqual(entries[0].ts);
  });

  it('caps the buffer at the entry limit, dropping the oldest', () => {
    for (let i = 0; i < LEDGER_DIAGNOSTICS_MAX_ENTRIES + 50; i++) {
      logLedgerDiagnostic(`event_${i}`);
    }
    const entries = getLedgerDiagnostics();
    expect(entries).toHaveLength(LEDGER_DIAGNOSTICS_MAX_ENTRIES);
    expect(entries[0].event).toBe('event_50');
    expect(entries[entries.length - 1].event).toBe(`event_${LEDGER_DIAGNOSTICS_MAX_ENTRIES + 49}`);
  });

  it('caps the serialized buffer at the byte limit', () => {
    const bigDetail = 'x'.repeat(1000);
    for (let i = 0; i < LEDGER_DIAGNOSTICS_MAX_ENTRIES; i++) {
      logLedgerDiagnostic('big', bigDetail);
    }
    const entries = getLedgerDiagnostics();
    expect(entries.length).toBeLessThan(LEDGER_DIAGNOSTICS_MAX_ENTRIES);
    expect(entries.length).toBeGreaterThan(100);
    expect(JSON.stringify(entries).length).toBeLessThanOrEqual(LEDGER_DIAGNOSTICS_MAX_BYTES);
  });

  it('persists entries so they survive a module reload (app restart)', async () => {
    logLedgerDiagnostic('finish_press', 'deviceId=ledger-usb-hid');
    expect(saved.size).toBeGreaterThan(0);

    vi.resetModules();
    const fresh = await import('./ledgerDiagnostics');
    const entries = fresh.getLedgerDiagnostics();
    expect(entries).toHaveLength(1);
    expect(entries[0].event).toBe('finish_press');
  });

  it('serializes errors as name + message (with constructor when it differs)', () => {
    expect(serializeErrorForDiagnostics(new Error('boom'))).toBe('Error: boom');
    // A plain Error re-labelled with a custom name keeps both pieces of
    // information: the JS-visible name and the actual constructor.
    const named = new Error('gone');
    named.name = 'DisconnectedDevice';
    expect(serializeErrorForDiagnostics(named)).toBe('DisconnectedDevice (Error): gone');
    // A real subclass whose name matches its constructor collapses to one.
    class DisconnectedDevice extends Error {
      constructor(message: string) {
        super(message);
        this.name = 'DisconnectedDevice';
      }
    }
    expect(serializeErrorForDiagnostics(new DisconnectedDevice('gone'))).toBe('DisconnectedDevice: gone');
    expect(serializeErrorForDiagnostics('plain')).toBe('plain');
  });

  it('assembles the export payload with header and formatted entries', () => {
    logLedgerDiagnostic('check_timeout', 'code=disconnected durationMs=15012');
    const text = buildLedgerDiagnosticsExport(
      {
        appVersion: '2.0.53',
        buildNumber: '333',
        os: 'android',
        osVersion: '15',
        device: 'Google Pixel 9a',
        connectionType: 'usb',
        exportedAt: new Date('2027-01-01T00:00:00.000Z'),
      },
      getLedgerDiagnostics()
    );
    expect(text).toContain('Rainbow — Ledger pairing diagnostics');
    expect(text).toContain('App: 2.0.53 (build 333)');
    expect(text).toContain('OS: android 15');
    expect(text).toContain('Device: Google Pixel 9a');
    expect(text).toContain('Pairing connection type: usb');
    expect(text).toContain('check_timeout — code=disconnected durationMs=15012');
  });
});
