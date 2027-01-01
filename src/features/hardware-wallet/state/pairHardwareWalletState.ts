import { atom } from 'recoil';

export const ledgerImportDeviceIdAtom = atom({
  default: '',
  key: 'ledgerImportDeviceId',
});

export type LedgerConnectionType = 'ble' | 'usb';

export const ledgerConnectionTypeAtom = atom<LedgerConnectionType>({
  default: 'ble',
  key: 'ledgerConnectionType',
});
