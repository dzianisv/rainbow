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
import TransportHID from '@ledgerhq/react-native-hid';
import { Platform } from 'react-native';
import { describe, expect, it, vi } from 'vitest';

import { checkLedgerConnection, LEDGER_ERROR_CODES } from '@/features/hardware-wallet/utils/ledger';
import { clearLedgerDiagnostics, getLedgerDiagnostics } from '@/features/hardware-wallet/utils/ledgerDiagnostics';
import { identifyWalletType, LEDGER_USB_DEVICE_ID } from '@/features/wallet/core/walletDerivation';
import { EthereumWalletType } from '@/helpers/walletTypes';
import { deriveAccountFromWalletInput } from '@/utils/wallet';

// ledger.ts imports the two React Native transports at module level. Neither
// is used here (checkLedgerConnection receives its transport as an argument),
// so replace them with inert stubs to keep this suite in plain Node.
vi.mock('@ledgerhq/react-native-hid', () => ({
  default: { create: vi.fn(), listen: vi.fn(() => ({ unsubscribe: vi.fn() })) },
}));
vi.mock('@ledgerhq/react-native-hw-transport-ble', () => ({
  default: { open: vi.fn(), listen: vi.fn(() => ({ unsubscribe: vi.fn() })) },
}));

// The diagnostics/Sentry reporting path (ledgerDiagnostics + ledgerSentry,
// pulled in by ledger.ts) reads device info, the fork DSN env value and
// MMKV. Mock all three: the Sentry mock CAPTURES events instead of sending
// them, and the DSN is a syntactically valid but non-routable example so
// the reporting gate (isLedgerSentryConfigured) is open for the test.
const mockCaptureException = vi.hoisted(() => vi.fn());
vi.mock('@sentry/react-native', () => ({
  // Full factory mock (importOriginal breaks: the real module's RN
  // promise-polyfill chain does not resolve under vitest's ESM mocking
  // pipeline). The surface below is every member the import graph uses;
  // only captureException is asserted — it records instead of sending.
  captureException: mockCaptureException,
  captureMessage: vi.fn(),
  addBreadcrumb: vi.fn(),
  init: vi.fn(),
  setUser: vi.fn(),
  wrap: (component: unknown) => component,
  ErrorBoundary: (props: { children?: unknown }) => props.children ?? null,
}));
// Every key any module in the import graph reads from react-native-dotenv
// must exist on the mock (vitest throws on a missing export); in the real
// Node test env they are all undefined, so they are undefined here too —
// except SENTRY_ENDPOINT, which gets a valid-format example DSN.
vi.mock('react-native-dotenv', () => ({
  SENTRY_ENDPOINT: 'https://public@example.ingest.sentry.io/1',
  ADDYS_API_KEY: undefined,
  ADDYS_BASE_URL: undefined,
  APPSFLYER_DEV_KEY: undefined,
  ARC_GRAPHQL_API_KEY: undefined,
  BIVO_ENV: undefined,
  BIVO_VAULT_ID: undefined,
  CASH_PLATFORM_API_KEY: undefined,
  CASH_PLATFORM_BASE_URL: undefined,
  CLOUDINARY_CLOUD_NAME: undefined,
  ENABLE_DEV_MODE: undefined,
  ETHERSCAN_API_KEY: undefined,
  IMGIX_DOMAIN: undefined,
  IMGIX_TOKEN: undefined,
  IS_TESTING: undefined,
  LOG_DEBUG: undefined,
  LOG_LEVEL: undefined,
  METADATA_BASE_URL: undefined,
  METADATA_GRAPHQL_API_KEY: undefined,
  NOTIFICATIONS_API_KEY: undefined,
  PINATA_API_KEY: undefined,
  PINATA_API_SECRET: undefined,
  PINATA_API_URL: undefined,
  PINATA_GATEWAY_URL: undefined,
  PLATFORM_API_KEY: undefined,
  PLATFORM_BASE_URL: undefined,
  POSTHOG_API_KEY: undefined,
  POSTHOG_HOST: undefined,
  RAINBOW_MASTER_KEY: undefined,
  RPC_PROXY_API_KEY_PROD: undefined,
  RPC_PROXY_BASE_URL_PROD: undefined,
  SECURE_WALLET_HASH_KEY: undefined,
  SILENCE_EMOJI_WARNINGS: undefined,
  TOKEN_SEARCH_URL: undefined,
  WC_PROJECT_ID: undefined,
}));
vi.mock('react-native-device-info', () => {
  // Both access styles exist in the graph: default import, namespace
  // import, and a few named imports — provide the methods at top level
  // (named exports) and under `default`.
  const info = {
    getVersion: () => '2.0.53',
    getBuildNumber: () => '333',
    getSystemVersion: () => '15',
    getBrand: () => 'Google',
    getModel: () => 'Pixel 9a',
    getManufacturerSync: () => 'Google',
    getUniqueId: async () => 'test-device',
    getDeviceId: () => 'tokay',
    hasNotch: () => false,
    isEmulator: async () => false,
  };
  return {
    ...info,
    default: info,
    isPinOrFingerprintSet: async () => false,
    useIsEmulator: () => ({ isEmulator: false }),
  };
});
const diagnosticsStore = vi.hoisted(() => new Map<string, string>());
vi.mock('react-native-mmkv', () => ({
  createMMKV: () => ({
    set: (key: string, value: string) => diagnosticsStore.set(key, value),
    getString: (key: string) => diagnosticsStore.get(key),
    remove: (key: string) => diagnosticsStore.delete(key),
  }),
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

  it('classifies the USB sentinel device id as a hardware (bluetooth-type) wallet seed', () => {
    // Regression test for the bug the Layer-2 fake-HID flow caught in run
    // 53194869497: 'ledger-usb-hid' is 14 chars, so isValidBluetoothDeviceId
    // (Android: 17-char MAC format) rejected it, identifyWalletType fell
    // through to mnemonic derivation, and the import silently created a
    // SOFTWARE wallet from the public sentinel string — address
    // 0x047c25479771fe5c9f7f8c5e5a58f1619fa5e58a, regenerable by anyone —
    // instead of the Ledger's account.
    expect(identifyWalletType(LEDGER_USB_DEVICE_ID)).toBe(EthereumWalletType.bluetooth);
  });

  it('derives the USB wallet address from the device, not from the sentinel string', async () => {
    // The node test setup mocks Platform.OS as 'ios'; USB Ledger
    // connections are Android-only by design (openLedgerTransport throws
    // otherwise), so present as Android for this test.
    (Platform as { OS: string }).OS = 'android';
    const recorded = fixture!.exchanges[0];
    const transport = new FakeTransport(async () => Buffer.from(recorded.response, 'hex'));
    (TransportHID.create as ReturnType<typeof vi.fn>).mockResolvedValue(transport);

    const derived = await deriveAccountFromWalletInput(LEDGER_USB_DEVICE_ID);

    expect(derived.type).toBe(EthereumWalletType.bluetooth);
    // The address comes from the device's getAddress answer (the recorded
    // Speculos response), at the index-0 Ledger path m/44'/60'/0'/0/0.
    expect(derived.address).toBe(fixture!.address);
    expect(transport.requests).toEqual(['e002000015058000002c8000003c800000000000000000000000']);
    // The sentinel-as-mnemonic software-wallet address must never appear.
    expect(derived.address).not.toBe('0x047c25479771fe5c9f7f8c5e5a58f1619fa5e58a');
  }, 30_000);

  // NOTE: this test intentionally runs BEFORE the blackhole-timeout test
  // below: both produce a hid:disconnected Sentry fingerprint, and the
  // reporter throttles repeats of a fingerprint for 5 minutes. This test
  // asserts the capture; the blackhole test asserts only the outcome code.
  it('auto-reports a forced DISCONNECTED failure to Sentry with the diagnostics buffer attached', async () => {
    clearLedgerDiagnostics();
    const callsBefore = mockCaptureException.mock.calls.length;
    const disconnected = new Error('device gone');
    disconnected.name = 'DisconnectedDevice';
    const transport = new FakeTransport(async () => {
      throw disconnected;
    });

    const result = await runCheck(transport);

    expect(result).toEqual({ ok: false, errorType: LEDGER_ERROR_CODES.DISCONNECTED });

    // The failure landed in the ring buffer with its outcome code.
    const entries = getLedgerDiagnostics();
    const checkError = entries.find(e => e.event === 'check_error');
    expect(checkError?.detail).toContain('code=disconnected');

    // And exactly one Sentry event was captured for it, carrying the
    // tags/context and the ring-buffer entries as extra data. The mock
    // replaces the real SDK — nothing is sent anywhere from tests.
    expect(mockCaptureException.mock.calls.length).toBe(callsBefore + 1);
    const [exception, captureContext] = mockCaptureException.mock.calls[callsBefore] as [
      Error,
      {
        tags: Record<string, string>;
        contexts: { ledger_pairing: Record<string, string> };
        extra: { ledgerDiagnostics: string };
      },
    ];
    expect(exception).toBe(disconnected);
    expect(captureContext.tags.ledger_transport).toBe('hid');
    expect(captureContext.tags.ledger_outcome).toBe('disconnected');
    expect(captureContext.contexts.ledger_pairing.outcomeCode).toBe('disconnected');
    expect(captureContext.extra.ledgerDiagnostics).toContain('check_error');
    expect(captureContext.extra.ledgerDiagnostics).toContain('code=disconnected');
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
