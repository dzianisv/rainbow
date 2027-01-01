/**
 * FakeHidTransport — TEST-ONLY drop-in replacement for
 * `@ledgerhq/react-native-hid`, used exclusively by the Layer-2 workflow
 * (.github/workflows/android-fake-hid-flow.yml), which copies this file
 * into src/ and rewrites the two HID import sites in its own checkout
 * (see swap.py in this directory). This file is NEVER part of a release
 * build: it lives under tools/, outside the app's module graph, and the
 * release workflows never run the swap.
 *
 * It emulates a Nano S Plus running the Ethereum app, seeded with the
 * public BIP39 test mnemonic (abandon x11 + about — valueless, test
 * only), at the APDU level:
 *
 *   - listen()  reports one device as "added" immediately, like a Ledger
 *               that is already plugged in.
 *   - create()  returns a transport whose exchange() answers:
 *       INS 0x02 getAddress           — derives the key for the requested
 *                                       BIP44 path from the test seed and
 *                                       returns the exact response layout
 *                                       hw-app-eth parses (verified byte-
 *                                       compatible against the Speculos
 *                                       fixture in ../fixtures/).
 *       INS 0x06 getAppConfiguration  — static response, version "1.24.0"
 *                                       (matches the pinned app-ethereum),
 *                                       arbitrary-data (blind signing) on.
 *       anything else                 — status 0x6d00 (INS not supported),
 *                                       so unimplemented device calls fail
 *                                       loudly instead of faking success.
 *
 * Signing APDUs are deliberately NOT emulated here: signing is covered
 * against real app firmware by the Speculos layer (Layer 1a). This fake
 * exists to drive the pairing/import UI flow end to end on an emulator.
 */

import Transport from '@ledgerhq/hw-transport';
import { ethers } from 'ethers';

const TEST_SEED =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

const STATUS_OK = Buffer.from([0x90, 0x00]);
const STATUS_INS_NOT_SUPPORTED = Buffer.from([0x6d, 0x00]);
const STATUS_CLA_NOT_SUPPORTED = Buffer.from([0x6e, 0x00]);

type Observer = {
  next: (event: { type: string; descriptor: string }) => void;
  error?: (error: Error) => void;
  complete?: () => void;
};

function parsePath(data: Buffer): string {
  const componentCount = data[0];
  const components: string[] = [];
  for (let i = 0; i < componentCount; i += 1) {
    const raw = data.readUInt32BE(1 + i * 4);
    const hardened = raw >= 0x80000000;
    components.push(`${hardened ? raw - 0x80000000 : raw}${hardened ? "'" : ''}`);
  }
  return `m/${components.join('/')}`;
}

function getAddressResponse(data: Buffer, includeChainCode: boolean): Buffer {
  const path = parsePath(data);
  const node = ethers.utils.HDNode.fromMnemonic(TEST_SEED).derivePath(path);
  const publicKey = Buffer.from(
    ethers.utils.computePublicKey(node.publicKey, false).slice(2),
    'hex',
  );
  const addressAscii = Buffer.from(
    ethers.utils.computeAddress(node.publicKey).slice(2),
    'ascii',
  );
  const parts = [
    Buffer.from([publicKey.length]),
    publicKey,
    Buffer.from([addressAscii.length]),
    addressAscii,
  ];
  if (includeChainCode) {
    parts.push(Buffer.from(node.chainCode.slice(2), 'hex'));
  }
  return Buffer.concat([...parts, STATUS_OK]);
}

export default class FakeHidTransport extends Transport {
  static isSupported = (): Promise<boolean> => Promise.resolve(true);

  static list = (): Promise<string[]> => Promise.resolve(['fake-hid']);

  static listen(observer: Observer): { unsubscribe: () => void } {
    const timer = setTimeout(() => {
      observer.next({ type: 'add', descriptor: 'fake-hid' });
    }, 0);
    return {
      unsubscribe: () => clearTimeout(timer),
    };
  }

  static open(): Promise<FakeHidTransport> {
    return Promise.resolve(new FakeHidTransport());
  }

  static create(): Promise<FakeHidTransport> {
    return Promise.resolve(new FakeHidTransport());
  }

  async exchange(apdu: Buffer): Promise<Buffer> {
    const cla = apdu[0];
    const ins = apdu[1];
    const p2 = apdu[3];
    const data = apdu.subarray(5, 5 + apdu[4]);

    if (cla !== 0xe0) return STATUS_CLA_NOT_SUPPORTED;

    switch (ins) {
      case 0x02: // getAddress (P2 bit 0 = chaincode requested)
        return getAddressResponse(data, (p2 & 0x01) === 0x01);
      case 0x06: // getAppConfiguration: flags=0x01 (arbitrary data on), version 1.24.0
        return Buffer.concat([Buffer.from([0x01, 1, 24, 0]), STATUS_OK]);
      default:
        return STATUS_INS_NOT_SUPPORTED;
    }
  }

  async close(): Promise<void> {
    // Nothing to release: there is no USB device behind this transport.
  }
}
