import { Platform } from 'react-native';

import DeviceInfo from 'react-native-device-info';
import RNFS from 'react-native-fs';
import RNShare from 'react-native-share';

import { logger, RainbowError } from '@/logger';

import { buildLedgerDiagnosticsExport, getLedgerDiagnostics, logLedgerDiagnostic } from './ledgerDiagnostics';

/**
 * One-tap export of the Ledger pairing diagnostics log: assembles the
 * plain-text payload (build/OS/device header + buffered JS-side pairing
 * events), writes it to a .txt file in the app documents directory and
 * opens the system share sheet — the same RNFS + react-native-share
 * pattern as the debug feature's state dump
 * (src/features/debug/utils/createAndShareStateDumpFile.ts), so a failed
 * pairing on a real phone can be sent to support with no adb or computer.
 */
export async function shareLedgerDiagnostics(connectionType: string): Promise<void> {
  logLedgerDiagnostic('diagnostics_exported', `connectionType=${connectionType}`);
  const text = buildLedgerDiagnosticsExport(
    {
      appVersion: DeviceInfo.getVersion(),
      buildNumber: DeviceInfo.getBuildNumber(),
      os: Platform.OS,
      osVersion: DeviceInfo.getSystemVersion(),
      device: `${DeviceInfo.getBrand()} ${DeviceInfo.getModel()}`.trim(),
      connectionType,
      exportedAt: new Date(),
    },
    getLedgerDiagnostics()
  );

  const filePath = `${RNFS.DocumentDirectoryPath}/ledger-diagnostics-${Date.now()}.txt`;
  try {
    await RNFS.writeFile(filePath, text, 'utf8');
    await RNShare.open({
      url: `file://${filePath}`,
      type: 'text/plain',
      subject: 'Rainbow Ledger pairing diagnostics',
      failOnCancel: false,
    });
    await RNFS.unlink(filePath).catch(() => undefined);
  } catch (error) {
    logger.error(new RainbowError('[shareLedgerDiagnostics]: Failed to share Ledger diagnostics'), {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
