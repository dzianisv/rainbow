// Production-logic tests for the fork's Ledger connection check, driven by
// APDU bytes recorded from a REAL Ethereum app running in Speculos
// (see speculos.integration.mjs in this directory, which generates
// fixtures/getAddress.fixture.json; .github/workflows/ledger-speculos-tests.yml
// runs that harness first, then this suite).
//
// These tests import the app's real checkLedgerConnection from
// src/features/hardware-wallet/utils/ledger.ts and hand it a fake Transport
// whose exchange() replays the recorded Speculos response (or never answers,
// or answers with a device status word). Everything above exchange() —
// hw-app-eth's APDU construction and response parsing, the fork's 15 s
// withTimeout race, the timeout -> DISCONNECTED mapping, ledgerErrorHandler's
// status mapping — is production code executing unmodified.
//
// Gated on LEDGER_USB_TESTS=1 (and on the fixture existing) so the regular
// `yarn test` run is unaffected. The blackhole test takes ~15 s by design:
// it proves the .9 regression (a device that never answers hangs the import
// forever) now fails as DISCONNECTED inside the timeout bound.

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import Transport from '@ledgerhq/hw-transport';
import { describe, expect, it, vi } from 'vitest';

import { checkLedgerConnection, LEDGER_ERROR_CODES } from '@/features/hardware-wallet/utils/ledger';

// ledger.ts imports the two React Native transports at module level. Neither
// is used here (checkLedgerConnection receives its transport as an argument),
// so replace them with inert stubs to keep this suite in plain Node.
vi.mock('@ledgerhq/react-native-hid', () => ({
  default: { create: vi.fn(), listen: vi.fn(() => ({ unsubscribe: vi.fn() })) },
}));
vi.mock('@ledgerhq/react-native-hw-transport-ble', () => ({
  default: { open: vi.fn(), listen: vi.fn(() => ({ unsubscribe: vi.fn() })) },
}));

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE_PATH = join(HERE, 'fixtures', 'getAddress.fixture.json');
const ENABLED = process.env.LEDGER_USB_TESTS === '1' && existsSync(FIXTURE_PATH);

type Fixture = {
  path: string;
  address: string;
  exchanges: { request: string; response: string }[];
};

const fixture: Fixture | null = ENABLED
  ? (JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as Fixture)
  : null;

class FakeTransport extends Transport {
  readonly requests: string[] = [];
  constructor(private readonly handler: (apdu: Buffer) => Promise<Buffer>) {
    super();
  }
  async exchange(apdu: Buffer): Promise<Buffer> {
    this.requests.push(apdu.toString('hex'));
    return this.handler(apdu);
  }
}

function runCheck(transport: Transport): Promise<{ ok: boolean; errorType?: LEDGER_ERROR_CODES }> {
  return new Promise(resolve => {
    checkLedgerConnection({
      transport,
      deviceId: 'ledger-usb-hid',
      successCallback: () => resolve({ ok: true }),
      errorCallback: errorType => resolve({ ok: false, errorType }),
    });
  });
}

describe.skipIf(!ENABLED)('checkLedgerConnection against Speculos-recorded APDUs', () => {
  it('succeeds when the device answers getAddress with the recorded response', async () => {
    const recorded = fixture!.exchanges[0];
    const transport = new FakeTransport(async () => Buffer.from(recorded.response, 'hex'));

    const result = await runCheck(transport);

    expect(result).toEqual({ ok: true });
    // The APDU the production code builds must be byte-identical to the one
    // the Speculos harness recorded against the real app.
    expect(transport.requests).toEqual([recorded.request]);
  }, 30_000);

  it('maps a device status word (ETH app not open, 0x6511) to NO_ETH_APP', async () => {
    const transport = new FakeTransport(async () => Buffer.from('6511', 'hex'));

    const result = await runCheck(transport);

    expect(result).toEqual({ ok: false, errorType: LEDGER_ERROR_CODES.NO_ETH_APP });
  }, 30_000);

  it('fails as DISCONNECTED within the timeout bound when the device never answers (.9 regression)', async () => {
    // A transport whose exchange never settles: exactly the native HID hang
    // that froze "Finish importing" in release .9.
    const transport = new FakeTransport(() => new Promise<Buffer>(() => {}));

    const startedAt = Date.now();
    const result = await runCheck(transport);
    const elapsedMs = Date.now() - startedAt;

    expect(result).toEqual({ ok: false, errorType: LEDGER_ERROR_CODES.DISCONNECTED });
    // The production timeout is 15 s: it must not fire early (that would mean
    // some other error path triggered) and must not hang past the bound.
    expect(elapsedMs).toBeGreaterThanOrEqual(14_000);
    expect(elapsedMs).toBeLessThan(25_000);
  }, 40_000);
});
