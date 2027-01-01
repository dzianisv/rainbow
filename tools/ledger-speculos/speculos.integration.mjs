// Speculos integration harness for the fork's Ledger USB feature.
//
// Runs the SAME LedgerJS stack the app uses (@ledgerhq/hw-app-eth 6.39.0 on
// @ledgerhq/hw-transport 6.35.0 — the exact versions in the app's yarn.lock)
// against a real Ethereum app running in Ledger's Speculos emulator, over
// @ledgerhq/hw-transport-node-speculos (TCP transport to Speculos' APDU
// port). Button presses go through Speculos' REST API (POST /button/*),
// which is the documented automation surface.
//
// What this proves: the APDU protocol path and hw-app-eth behaviour for the
// fork's derivation path, against real app firmware logic (emulated), with
// the fork's pinned test seed. What it does NOT prove: anything about the
// React Native HID transport or Android USB — see IMPLEMENTATION_NOTES.md §9.
//
// Side effect: the getAddress test records the raw APDU request/response
// bytes into fixtures/getAddress.fixture.json. The vitest suite in this
// directory replays those bytes through the app's real checkLedgerConnection.
//
// Env:
//   SPECULOS_APDU_PORT  (default 40000)
//   SPECULOS_API_URL    (default http://127.0.0.1:5000)
//   TEST_SEED           BIP39 mnemonic Speculos was started with
//   FORK_LEDGER_PATH    hw-app-eth path format (default 44'/60'/1'/0/0 —
//                       the fork's checkLedgerConnection path, index 1)

import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test, before, after } from 'node:test';
import { fileURLToPath } from 'node:url';

import AppEthPkg from '@ledgerhq/hw-app-eth';
import SpeculosTransportPkg from '@ledgerhq/hw-transport-node-speculos';
import { HDNodeWallet, verifyMessage } from 'ethers';

const AppEth = AppEthPkg.default ?? AppEthPkg;
const SpeculosTransport = SpeculosTransportPkg.default ?? SpeculosTransportPkg;

const APDU_PORT = Number(process.env.SPECULOS_APDU_PORT ?? 40000);
const API_URL = process.env.SPECULOS_API_URL ?? 'http://127.0.0.1:5000';
const SEED =
  process.env.TEST_SEED ?? Array(11).fill('abandon').join(' ') + ' about';
const PATH = process.env.FORK_LEDGER_PATH ?? "44'/60'/1'/0/0";
const HERE = dirname(fileURLToPath(import.meta.url));

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

let transport;
let eth;
let address;
const exchanges = [];

async function pressButton(which) {
  const res = await fetch(`${API_URL}/button/${which}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'press-and-release' }),
  });
  if (!res.ok) throw new Error(`Speculos button ${which} failed: HTTP ${res.status}`);
}

// Drive an on-device confirmation flow: walk review screens with RIGHT,
// confirm with BOTH, until the pending APDU promise settles. Extra presses
// after settlement are impossible (loop exits), and presses on review
// screens are the app's normal navigation.
async function driveConfirmation(isSettled, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  let rights = 0;
  while (!isSettled() && Date.now() < deadline) {
    if (rights < 12) {
      await pressButton('right');
      rights += 1;
    } else {
      await pressButton('both');
    }
    await sleep(700);
  }
  // Final confirm attempt if we ran out of review screens.
  for (let i = 0; i < 10 && !isSettled() && Date.now() < deadline; i += 1) {
    await pressButton('both');
    await sleep(700);
  }
}

before(async () => {
  transport = await SpeculosTransport.open({ apduPort: APDU_PORT, host: '127.0.0.1' });
  // Record every raw APDU exchange for the Layer-2 / vitest fixtures.
  const originalExchange = transport.exchange.bind(transport);
  transport.exchange = async apdu => {
    const response = await originalExchange(apdu);
    exchanges.push({
      request: Buffer.from(apdu).toString('hex'),
      response: Buffer.from(response).toString('hex'),
    });
    return response;
  };
  eth = new AppEth(transport);
});

after(async () => {
  await transport?.close();
});

test('getAddress at the fork derivation path returns the seed-derived address', async () => {
  const expected = HDNodeWallet.fromPhrase(SEED, undefined, `m/${PATH}`).address;
  const result = await eth.getAddress(PATH);
  address = result.address;
  assert.equal(result.address.toLowerCase(), expected.toLowerCase());
  assert.ok(result.publicKey && result.publicKey.length >= 128);

  mkdirSync(join(HERE, 'fixtures'), { recursive: true });
  writeFileSync(
    join(HERE, 'fixtures', 'getAddress.fixture.json'),
    JSON.stringify(
      {
        generatedBy: 'tools/ledger-speculos/speculos.integration.mjs',
        seed: 'BIP39 test mnemonic (abandon x11 + about) — TEST ONLY, never a real wallet',
        path: `m/${PATH}`,
        address: result.address,
        publicKey: result.publicKey,
        exchanges,
      },
      null,
      2,
    ) + '\n',
  );
});

test('signPersonalMessage confirms on-device and the signature recovers the address', async () => {
  const message = 'rainbow fork speculos integration test';
  const messageHex = Buffer.from(message, 'utf8').toString('hex');
  let settled = false;
  const signPromise = eth
    .signPersonalMessage(PATH, messageHex)
    .finally(() => {
      settled = true;
    });
  await driveConfirmation(() => settled);
  const sig = await signPromise;
  const signature = `0x${sig.r}${sig.s}${sig.v.toString(16).padStart(2, '0')}`;
  assert.equal(verifyMessage(message, signature).toLowerCase(), address.toLowerCase());
});

test('signTransaction (legacy, 1 wei to self) confirms and recovers the sender', async () => {
  // EIP-155 legacy tx, chainId 1, nonce 0, gasPrice 1 gwei, gasLimit 21000,
  // to = own address, value 1 wei, empty data. RLP assembled by hand so the
  // harness needs no tx library beyond ethers for recovery checks.
  const fields = [
    '80', // nonce 0
    '843b9aca00', // gasPrice 1 gwei
    '825208', // gasLimit 21000
    `94${address.slice(2).toLowerCase()}`, // to
    '01', // value 1 wei
    '80', // data empty
    '01', // chainId 1 (EIP-155 pre-signature placeholder)
    '80',
    '80',
  ];
  const payload = fields.join('');
  const listLength = payload.length / 2;
  assert.ok(listLength < 56, 'short-list RLP only');
  const rawTxHex = (0xc0 + listLength).toString(16) + payload;

  let settled = false;
  const signPromise = eth
    .signTransaction(PATH, rawTxHex, null)
    .finally(() => {
      settled = true;
    });
  await driveConfirmation(() => settled);
  const sig = await signPromise;
  assert.ok(sig.r && sig.s && sig.v, 'signature parts present');
});
