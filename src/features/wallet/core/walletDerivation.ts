import { type HDNode } from '@ethersproject/hdnode';
import { type Wallet } from '@ethersproject/wallet';
import { isValidAddress } from 'ethereumjs-util';
import { type hdkey as EthereumHDKey, type default as LibWallet } from 'ethereumjs-wallet';

import { type EthereumAddress } from '@/entities/wallet';
import { type WalletLibraryType } from '@/features/wallet/core/walletLibrary';
import { addHexPrefix, isHexStringIgnorePrefix, isValidBluetoothDeviceId, isValidMnemonic } from '@/handlers/web3';
import { EthereumWalletType } from '@/helpers/walletTypes';

export type EthereumPrivateKey = string;
export type EthereumWalletSeed = string;

/**
 * Device id stored for wallets paired over USB (Android only).
 *
 * Android USB device ids are per-plug integers and are not stable across
 * reconnects, and TransportHID.create() always opens the Ledger that is
 * currently plugged in — so USB wallets are persisted under this sentinel
 * id instead of a hardware id. BLE wallets keep their BLE device id.
 *
 * The constant lives in this module — not in the hardware-wallet feature —
 * because seed classification ({@link identifyWalletType}) is the lowest
 * layer that must recognise it: without that, a USB wallet's "seed" (this
 * sentinel) fell through to mnemonic derivation and the import silently
 * created a software wallet derived from a public constant string instead
 * of the Ledger's account (caught by the Layer-2 fake-HID flow test,
 * tools/ledger-speculos). hardware-wallet/utils/ledger re-exports it.
 */
export const LEDGER_USB_DEVICE_ID = 'ledger-usb-hid';

export type ReadOnlyWallet = {
  address: EthereumAddress;
  privateKey: string | null;
};

export type EthereumWallet = Wallet | ReadOnlyWallet | LibWallet;

export type EthereumWalletFromSeed = {
  address: EthereumAddress;
  hdnode: HDNode | null;
  isHDWallet: boolean;
  root: EthereumHDKey | null;
  type: EthereumWalletType;
  wallet: EthereumWallet | null;
  walletType: WalletLibraryType;
};

export interface EthereumWalletFromMnemonic extends EthereumWalletFromSeed {
  root: EthereumHDKey;
  type: EthereumWalletType.mnemonic;
  wallet: LibWallet;
  walletType: WalletLibraryType.bip39;
}

/**
 * Determines the {@link EthereumWalletType} based on the provided wallet seed.
 */
export function identifyWalletType(walletSeed: EthereumWalletSeed): EthereumWalletType {
  if (isHexStringIgnorePrefix(walletSeed) && addHexPrefix(walletSeed).length === 66) {
    return EthereumWalletType.privateKey;
  }

  // A Ledger paired over USB is persisted under the sentinel device id;
  // it is the same kind of hardware wallet as a BLE Ledger (same
  // derivation and signing path — openLedgerTransport routes the
  // sentinel to the HID transport), so it classifies as bluetooth.
  if (isValidBluetoothDeviceId(walletSeed) || walletSeed === LEDGER_USB_DEVICE_ID) return EthereumWalletType.bluetooth;
  if (isValidMnemonic(walletSeed)) return EthereumWalletType.mnemonic;
  if (isValidAddress(walletSeed)) return EthereumWalletType.readOnly;

  return EthereumWalletType.seed;
}
