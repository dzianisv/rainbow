import { Platform } from 'react-native';

import AppEth from '@ledgerhq/hw-app-eth';
import type Transport from '@ledgerhq/hw-transport';
import TransportHID from '@ledgerhq/react-native-hid';
import TransportBLE from '@ledgerhq/react-native-hw-transport-ble';

import { getHdPath, WalletLibraryType } from '@/features/wallet/core/walletLibrary';
import * as i18n from '@/languages';
import { logger, RainbowError } from '@/logger';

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
    return TransportHID.create();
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
  ethApp
    .getAddress(path)
    .then(res => {
      logger.debug(`[ledger]: ledger is ready`, {});
      successCallback?.(deviceId);
    })
    .catch(e => {
      const errorType = ledgerErrorHandler(e);
      logger.warn('[ledger] - ledger is not ready', {
        errorType: errorType,
        error: e,
      });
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
