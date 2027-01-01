import { Platform } from 'react-native';

import AppEth from '@ledgerhq/hw-app-eth';
import type Transport from '@ledgerhq/hw-transport';
import TransportHID from '@ledgerhq/react-native-hid';
import TransportBLE from '@ledgerhq/react-native-hw-transport-ble';

import { getHdPath, WalletLibraryType } from '@/features/wallet/core/walletLibrary';
import { time } from '@/framework/core/utils/time';
import * as i18n from '@/languages';
import { logger, RainbowError } from '@/logger';
import { withTimeout } from '@/utils/promise';

/**
 * Device id stored for wallets paired over USB (Android only).
 *
 * Android USB device ids are per-plug integers and are not stable across
 * reconnects, and TransportHID.create() always opens the Ledger that is
 * currently plugged in — so USB wallets are persisted under this sentinel
 * id instead of a hardware id. BLE wallets keep their BLE device id.
 */
export const LEDGER_USB_DEVICE_ID = 'ledger-usb-hid';

export const isLedgerUsbDeviceId = (deviceId: string) => deviceId === LEDGER_USB_DEVICE_ID;

/**
 * The currently open USB (HID) transport, if any.
 *
 * Unlike the BLE transport — whose open() is cached and managed by the BLE
 * layer — every TransportHID.create() opens a brand-new native device that
 * exclusively claims the USB interface, and the native module keeps closed
 * devices in its registry. Without single ownership, a retry or reconnect
 * stacks a second claim on top of the leaked first device. So at most one
 * HID transport is ever open: opening a new one closes the previous one
 * first, and a transport whose exchange failed is closed by
 * checkLedgerConnection (see below).
 */
let currentHidTransport: Transport | undefined;

const closeHidTransport = async (transport: Transport): Promise<void> => {
  if (currentHidTransport === transport) {
    currentHidTransport = undefined;
  }
  try {
    await transport.close();
  } catch {
    // Best effort: the device may already be unplugged.
  }
};

/**
 * Closes a transport previously returned by openLedgerTransport when it is
 * the tracked USB transport. BLE transports are managed (and cached) by the
 * BLE layer and are left alone.
 */
export const closeLedgerTransport = async (transport: Transport | undefined): Promise<void> => {
  if (transport && transport === currentHidTransport) {
    await closeHidTransport(transport);
  }
};

/**
 * Opens a transport for a stored device id: the wired HID transport for
 * USB-paired wallets (Android only), the BLE transport otherwise.
 *
 * For USB, the native HID module requests the Android USB permission
 * (system dialog) as part of opening the device; a denial surfaces as a
 * DisconnectedDevice error and is mapped by ledgerErrorHandler.
 */
export const openLedgerTransport = async (deviceId: string): Promise<Transport> => {
  if (isLedgerUsbDeviceId(deviceId)) {
    if (Platform.OS !== 'android') {
      throw new RainbowError('[ledger]: USB Ledger connections are only supported on Android');
    }
    if (currentHidTransport) {
      await closeHidTransport(currentHidTransport);
    }
    currentHidTransport = await TransportHID.create();
    return currentHidTransport;
  }
  return TransportBLE.open(deviceId);
};

/**
 * Common Ledger Error Codes
 */
export enum LEDGER_ERROR_CODES {
  OFF_OR_LOCKED = 'off_or_locked',
  NO_ETH_APP = 'no_eth_app',
  UNKNOWN = 'unknown',
  DISCONNECTED = 'disconnected',
}

/**
 * Parses ledger errors based on common issues
 */
export const ledgerErrorHandler = (error: Error) => {
  if (error.message.includes('0x6511')) {
    return LEDGER_ERROR_CODES.NO_ETH_APP;
  }
  if (error.name.includes('BleError') || error.message.includes('0x6b0c') || error.message.includes('busy')) {
    return LEDGER_ERROR_CODES.OFF_OR_LOCKED;
  }
  if (error.name.includes('Disconnected')) {
    logger.error(new RainbowError(`[ledger]: Disconnected Error`), {
      name: error.name,
      message: error.message,
    });
    return LEDGER_ERROR_CODES.DISCONNECTED;
  }

  logger.error(new RainbowError(`[ledger]: Unknown Error`), {
    name: error.name,
    message: error.message,
  });

  return LEDGER_ERROR_CODES.UNKNOWN;
};

export const getEthApp = async (deviceId: string) => {
  const transport = await openLedgerTransport(deviceId);
  const eth = new AppEth(transport);
  return eth;
};

const LEDGER_CONNECTION_TIMEOUT_MESSAGE = '[ledger]: Ledger connection check timed out';
const LEDGER_CONNECTION_CHECK_TIMEOUT_MS = time.seconds(15);

export const checkLedgerConnection = async ({
  transport,
  deviceId,
  successCallback,
  errorCallback,
}: {
  transport: Transport;
  deviceId: string;
  successCallback?: (deviceId: string) => void;
  errorCallback?: (errorType: LEDGER_ERROR_CODES) => void;
}) => {
  const ethApp = new AppEth(transport);
  const path = getHdPath({ type: WalletLibraryType.ledger, index: 1 });
  // The HID transport's exchange has no deadline at the JS layer, so a
  // device that never answers (e.g. the APDU went to the wrong USB
  // interface) leaves this promise — and the caller's UI — pending forever.
  // Race the check against a timeout so that failure surfaces through the
  // error callback, as a disconnect, instead of silently hanging.
  withTimeout(ethApp.getAddress(path), LEDGER_CONNECTION_CHECK_TIMEOUT_MS, LEDGER_CONNECTION_TIMEOUT_MESSAGE)
    .then(() => {
      logger.debug(`[ledger]: ledger is ready`, {});
      successCallback?.(deviceId);
    })
    .catch(async e => {
      const errorType = e?.message === LEDGER_CONNECTION_TIMEOUT_MESSAGE ? LEDGER_ERROR_CODES.DISCONNECTED : ledgerErrorHandler(e);
      logger.warn('[ledger] - ledger is not ready', {
        errorType: errorType,
        error: e,
      });
      if (errorType === LEDGER_ERROR_CODES.DISCONNECTED) {
        // A failed or timed-out exchange leaves the native USB device in
        // an unknown state (its read loop cannot recover), so drop the
        // transport and let the next open start from a clean claim.
        // Device-status errors (NO_ETH_APP / OFF_OR_LOCKED) mean the
        // device answered and the transport is healthy, so it is kept
        // for the next poll. No-op for BLE transports.
        await closeLedgerTransport(transport);
      }
      errorCallback?.(errorType);
    });
};

export const getLedgerErrorText = (errorCode: LEDGER_ERROR_CODES) => {
  switch (errorCode) {
    case LEDGER_ERROR_CODES.OFF_OR_LOCKED:
      return i18n.t(i18n.l.hardware_wallets.errors.off_or_locked);
    case LEDGER_ERROR_CODES.NO_ETH_APP:
      return i18n.t(i18n.l.hardware_wallets.errors.no_eth_app);
    default:
      return i18n.t(i18n.l.hardware_wallets.errors.unknown);
  }
};
