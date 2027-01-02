import React from 'react';

import { useRecoilValue, useSetRecoilState } from 'recoil';

import { Box, Inset, Stack, Text } from '@/design-system';
import * as i18n from '@/languages';
import { useNavigation } from '@/navigation/Navigation';
import Routes from '@/navigation/routesNames';

import { ActionButton } from '../components/ActionButton';
import { CancelButton } from '../components/CancelButton';
import { Layout } from '../components/Layout';
import { useLedgerImport } from '../hooks/useLedgerImport';
import { useLedgerUsbImport } from '../hooks/useLedgerUsbImport';
import { ledgerConnectionTypeAtom, ledgerImportDeviceIdAtom } from '../state/pairHardwareWalletState';
import { TRANSLATIONS } from './constants';

// Each search hook lives in its own wrapper component so that ONLY the
// active connection type's hook is ever mounted. Mounting both hooks and
// gating them with `enabled` left the BLE observer/listener alive after a
// switch to USB (the tab navigator keeps visited screens mounted), and the
// leaked BLE polling crashed the app inside react-native-ble-plx during USB
// pairing. Conditional mounting unmounts the inactive hook, which runs its
// effect cleanup and tears the transport down.
const BleDeviceSearch = ({ onDeviceFound }: { onDeviceFound: (deviceId: string) => void }) => {
  useLedgerImport({ enabled: true, successCallback: onDeviceFound });
  return null;
};

const UsbDeviceSearch = ({ onDeviceFound }: { onDeviceFound: (deviceId: string) => void }) => {
  useLedgerUsbImport({ enabled: true, successCallback: onDeviceFound });
  return null;
};

export const PairHardwareWalletSearchSheet = () => {
  const { navigate, goBack } = useNavigation();
  const setDeviceId = useSetRecoilState(ledgerImportDeviceIdAtom);
  const connectionType = useRecoilValue(ledgerConnectionTypeAtom);
  const [isConnected, setIsConnected] = React.useState(false);

  const onDeviceFound = React.useCallback(
    (deviceId: string) => {
      setDeviceId(deviceId);
      setIsConnected(true);
    },
    [setDeviceId]
  );

  return (
    <Layout>
      {connectionType === 'usb' ? <UsbDeviceSearch onDeviceFound={onDeviceFound} /> : <BleDeviceSearch onDeviceFound={onDeviceFound} />}
      <Inset horizontal="36px">
        <Stack alignHorizontal="center" space="20px">
          <Text align="center" color="label" weight="bold" size="26pt">
            {isConnected ? i18n.t(TRANSLATIONS.device_connected) : i18n.t(TRANSLATIONS.looking_for_devices)}
          </Text>
          <Text align="center" color="labelTertiary" weight="semibold" size="15pt / 135%">
            {isConnected
              ? i18n.t(TRANSLATIONS.almost_done)
              : i18n.t(connectionType === 'usb' ? TRANSLATIONS.make_sure_usb_connected : TRANSLATIONS.make_sure_bluetooth_enabled)}
          </Text>
        </Stack>
      </Inset>
      <Box width="full">
        <Stack space="16px">
          {isConnected && (
            <ActionButton label={i18n.t(i18n.l.button.next)} onPress={() => navigate(Routes.PAIR_HARDWARE_WALLET_SIGNING_SHEET)} />
          )}
          <CancelButton onPress={goBack} />
        </Stack>
      </Box>
    </Layout>
  );
};
