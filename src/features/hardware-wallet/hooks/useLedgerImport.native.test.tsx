// Regression test for the .12 hardware-retest crash (Sentry RAINBOW-FORK-2):
// PairHardwareWalletSearchSheet mounted useLedgerImport unconditionally and
// the hook's effect had an empty dependency array, so BLE observe/listen
// started on mount and was never torn down when the user switched the
// pairing sheet to USB. The leaked BLE polling kept hitting
// react-native-ble-plx, whose Android onError path rejected promises with a
// null code and crashed the whole app during USB pairing.
//
// These tests pin the fixed behaviour:
//   - enabled:false  -> TransportBLE.observeState/listen are NEVER called.
//   - enabled:true   -> BLE search starts (control: the wiring works).
//   - enabled flip true -> false -> the BLE subscription is unsubscribed
//     (effect cleanup runs on disable, not only on unmount).
//
// TransportBLE is factory-mocked (same style as the Sentry mock in
// tools/ledger-speculos/ledgerConnection.test.ts): the mock records calls
// instead of touching Bluetooth. Runs in the repo's native vitest project
// and is wired into the Layer 1b step of ledger-speculos-tests.yml.

import React, { act } from 'react';

import { type ReactNativeType } from 'react-native/types_generated/Libraries/Renderer/shims/ReactNativeTypes.d';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useLedgerImport } from './useLedgerImport';

const bleSpies = vi.hoisted(() => ({
  observeState: vi.fn(),
  listen: vi.fn(),
  observerUnsubscribe: vi.fn(),
  listenerUnsubscribe: vi.fn(),
}));

vi.mock('@ledgerhq/react-native-hw-transport-ble', () => ({
  default: {
    observeState: bleSpies.observeState,
    listen: bleSpies.listen,
    open: vi.fn(),
  },
}));
vi.mock('@ledgerhq/react-native-hid', () => ({
  default: { create: vi.fn(), listen: vi.fn(() => ({ unsubscribe: vi.fn() })) },
}));

// Bluetooth permission gate: always granted, so an enabled hook proceeds
// straight to TransportBLE.observeState.
vi.mock('@/framework/ui/utils/bluetoothPermissions', () => ({
  checkAndRequestAndroidBluetooth: vi.fn(async () => true),
  showBluetoothPermissionsAlert: vi.fn(async () => {}),
  showBluetoothPoweredOffAlert: vi.fn(async () => {}),
}));

// The hook's error path pulls in ledger.ts -> ledgerDiagnostics ->
// ledgerSentry. Mock the same surface the Layer 1b suite mocks so nothing
// in that graph touches a real device, store or network.
vi.mock('@sentry/react-native', () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
  addBreadcrumb: vi.fn(),
  init: vi.fn(),
  setUser: vi.fn(),
  wrap: (component: unknown) => component,
  ErrorBoundary: (props: { children?: unknown }) => props.children ?? null,
}));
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

const renderer = await vi.importActual<ReactNativeType>('react-native/Libraries/Renderer/implementations/ReactNativeRenderer-dev');
const ROOT_TAG = 977;

// Stable callback identity across renders: the hook's effect depends on
// searchAndPair, which is rebuilt only when the callbacks change — a fresh
// arrow per render would re-run the effect and invalidate the flip test.
const stableSuccessCallback = (_deviceId: string) => {};
let probeEnabled = false;

function Probe() {
  useLedgerImport({ enabled: probeEnabled, successCallback: stableSuccessCallback });
  return null;
}

async function renderProbe() {
  await act(async () => {
    renderer.render(<Probe />, ROOT_TAG, undefined, undefined);
  });
}

beforeEach(() => {
  bleSpies.observeState.mockReset().mockImplementation(() => ({ unsubscribe: bleSpies.observerUnsubscribe }));
  bleSpies.listen.mockReset().mockImplementation(() => ({ unsubscribe: bleSpies.listenerUnsubscribe }));
  bleSpies.observerUnsubscribe.mockReset();
  bleSpies.listenerUnsubscribe.mockReset();
  probeEnabled = false;
});

afterEach(() => {
  act(() => {
    renderer.unmountComponentAtNode(ROOT_TAG);
  });
});

describe('useLedgerImport BLE lifecycle', () => {
  it('never touches TransportBLE when disabled (USB pairing path)', async () => {
    probeEnabled = false;
    await renderProbe();
    // Flush pending microtasks/effects: a wrongly-started search would have
    // called observeState by now (the permission mock resolves immediately).
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 50));
    });

    expect(bleSpies.observeState).not.toHaveBeenCalled();
    expect(bleSpies.listen).not.toHaveBeenCalled();
  });

  it('starts BLE search when enabled (control)', async () => {
    probeEnabled = true;
    await renderProbe();

    await vi.waitFor(() => expect(bleSpies.observeState).toHaveBeenCalledTimes(1));
  });

  it('unsubscribes the BLE observer when disabled after being enabled', async () => {
    probeEnabled = true;
    await renderProbe();
    await vi.waitFor(() => expect(bleSpies.observeState).toHaveBeenCalledTimes(1));
    expect(bleSpies.observerUnsubscribe).not.toHaveBeenCalled();

    probeEnabled = false;
    await renderProbe();

    await vi.waitFor(() => expect(bleSpies.observerUnsubscribe).toHaveBeenCalledTimes(1));
    // And the disabled effect must not start a fresh search.
    expect(bleSpies.observeState).toHaveBeenCalledTimes(1);
  });
});
