import { useCallback, useEffect, useRef } from 'react';
import { Platform } from 'react-native';

import { type Subscription } from '@ledgerhq/hw-transport';
import TransportHID from '@ledgerhq/react-native-hid';

import { logger, RainbowError } from '@/logger';

import { LEDGER_ERROR_CODES, ledgerErrorHandler, LEDGER_USB_DEVICE_ID } from '../utils/ledger';
import { logLedgerDiagnostic, serializeErrorForDiagnostics } from '../utils/ledgerDiagnostics';

/**
 * React hook for finding a Ledger connected over USB (Android only).
 *
 * Mirrors useLedgerImport's interface: the first device reported by the HID
 * transport succeeds with the sentinel USB device id. Listening does not open
 * the device, so the Android USB permission dialog appears later, when the
 * transport is first opened (see openLedgerTransport in utils/ledger).
 */
export function useLedgerUsbImport({
  enabled = true,
  errorCallback,
  successCallback,
}: {
  enabled?: boolean;
  successCallback?: (deviceId: string) => void;
  errorCallback?: (errorType: LEDGER_ERROR_CODES) => void;
}) {
  const listener = useRef<Subscription | undefined>(undefined);

  const handleCleanUp = useCallback(() => {
    listener?.current?.unsubscribe();
    listener.current = undefined;
  }, []);

  const handlePairError = useCallback(
    (error: Error) => {
      logger.error(new RainbowError('[useLedgerUsbImport]: Pairing Error'), {
        error,
      });
      errorCallback?.(ledgerErrorHandler(error));
    },
    [errorCallback]
  );

  const handlePairSuccess = useCallback(() => {
    logger.debug('[useLedgerUsbImport]: Pairing Success', {});
    logLedgerDiagnostic('hid_device_found', `deviceId=${LEDGER_USB_DEVICE_ID}`);
    successCallback?.(LEDGER_USB_DEVICE_ID);
    handleCleanUp();
  }, [handleCleanUp, successCallback]);

  useEffect(() => {
    if (!enabled || Platform.OS !== 'android') return;

    logger.debug('[useLedgerUsbImport]: init device polling', {});
    logLedgerDiagnostic('hid_listen_start');

    try {
      listener.current = TransportHID.listen({
        complete: () => {
          logger.debug('[useLedgerUsbImport]: TransportHID.listen complete', {});
          logLedgerDiagnostic('hid_listen_complete');
        },
        error: (error: Error) => {
          logger.error(new RainbowError('[useLedgerUsbImport]: Error Pairing'), { errorMessage: error.message });
          logLedgerDiagnostic('hid_listen_error', `error=${serializeErrorForDiagnostics(error)}`);
          handlePairError(error);
        },
        next: (e: { type: string }) => {
          logger.debug('[useLedgerUsbImport]: TransportHID.listen next', { type: e.type });
          if (e.type === 'add') {
            handlePairSuccess();
          }
        },
      });
    } catch (e) {
      logger.error(new RainbowError('[useLedgerUsbImport]: Error Pairing'), { errorMessage: (e as Error).message });
      logLedgerDiagnostic('hid_listen_error', `error=${serializeErrorForDiagnostics(e)}`);
      handlePairError(e as Error);
    }

    return () => {
      handleCleanUp();
    };
  }, [enabled, handleCleanUp, handlePairError, handlePairSuccess]);
}
