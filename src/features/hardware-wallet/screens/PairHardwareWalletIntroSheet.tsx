import React from 'react';
import { Platform } from 'react-native';

import { useRecoilValue, useSetRecoilState } from 'recoil';

import { ButtonPressAnimation } from '@/components/animations/ButtonPressAnimation';
import { Box, Inset, Stack, Text } from '@/design-system';
import * as i18n from '@/languages';
import { useNavigation } from '@/navigation/Navigation';
import Routes from '@/navigation/routesNames';
import { openInBrowser } from '@/utils/openInBrowser';

import { ActionButton } from '../components/ActionButton';
import { Layout } from '../components/Layout';
import { ledgerConnectionTypeAtom, type LedgerConnectionType } from '../state/pairHardwareWalletState';
import { shareLedgerDiagnostics } from '../utils/shareLedgerDiagnostics';
import { TRANSLATIONS } from './constants';

export const PairHardwareWalletIntroSheet = () => {
  const { navigate } = useNavigation();
  const setConnectionType = useSetRecoilState(ledgerConnectionTypeAtom);
  const connectionType = useRecoilValue(ledgerConnectionTypeAtom);

  const handlePairPress = (connectionType: LedgerConnectionType) => {
    setConnectionType(connectionType);
    navigate(Routes.PAIR_HARDWARE_WALLET_SEARCH_SHEET);
  };

  return (
    <Layout>
      <Inset horizontal="36px">
        <Stack alignHorizontal="center" space="20px">
          <Text align="center" color="label" weight="bold" size="26pt">
            {i18n.t(TRANSLATIONS.pair_your_nano)}
          </Text>
          <Stack space="10px">
            <Text align="center" color="labelTertiary" weight="semibold" size="15pt / 135%">
              {i18n.t(TRANSLATIONS.connect_your_ledger)}
            </Text>
            <ButtonPressAnimation onPress={() => openInBrowser('https://www.ledger.com')} scaleTo={0.9}>
              <Text align="center" color="blue" weight="semibold" size="15pt / 135%">
                {i18n.t(TRANSLATIONS.learn_more_about_ledger)}
              </Text>
            </ButtonPressAnimation>
          </Stack>
        </Stack>
      </Inset>
      <Box width="full">
        <Stack space="12px">
          <ActionButton onPress={() => handlePairPress('ble')} label={i18n.t(TRANSLATIONS.pair_a_new_ledger)} />
          {Platform.OS === 'android' && (
            <ActionButton onPress={() => handlePairPress('usb')} label={i18n.t(TRANSLATIONS.pair_via_usb)} />
          )}
          <ButtonPressAnimation onPress={() => shareLedgerDiagnostics(connectionType)} scaleTo={0.9}>
            <Text align="center" color="labelTertiary" weight="semibold" size="15pt">
              {i18n.t(TRANSLATIONS.share_diagnostics)}
            </Text>
          </ButtonPressAnimation>
        </Stack>
      </Box>
    </Layout>
  );
};
