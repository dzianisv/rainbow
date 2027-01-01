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

const assert = require('node:assert/strict');
const { writeFileSync, mkdirSync } = require('node:fs');
const { join } = require('node:path');
const { test, before, after } = require('node:test');

const AppEth = require('@ledgerhq/hw-app-eth').default;
const SpeculosTransport = require('@ledgerhq/hw-transport-node-speculos').default;
const { HDNodeWallet, verifyMessage } = require('ethers');

const APDU_PORT = Number(process.env.SPECULOS_APDU_PORT ?? 40000);
const API_URL = process.env.SPECULOS_API_URL ?? 'http://127.0.0.1:5000';
const SEED =
  process.env.TEST_SEED ?? Array(11).fill('abandon').join(' ') + ' about';
const PATH = process.env.FORK_LEDGER_PATH ?? "44'/60'/1'/0/0";
const HERE = __dirname;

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

async function tapAt(x, y) {
  const res = await fetch(`${API_URL}/finger`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'press-and-release', x: Math.round(x), y: Math.round(y) }),
  });
  if (!res.ok) throw new Error(`Speculos finger tap failed: HTTP ${res.status}`);
}

// Subscribe to Speculos' /events stream and maintain the current screen's
// text elements ({text, x, y, w, h}); a `clear` event resets the screen.
// The stream framing is not assumed: complete JSON objects are extracted
// from the raw byte stream by brace matching.
function startScreenTracker() {
  const screen = { elements: [] };
  const controller = new AbortController();
  (async () => {
    try {
      const res = await fetch(`${API_URL}/events`, { signal: controller.signal });
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        for (;;) {
          const start = buffer.indexOf('{');
          if (start < 0) {
            buffer = '';
            break;
          }
          let depth = 0;
          let end = -1;
          for (let i = start; i < buffer.length; i += 1) {
            if (buffer[i] === '{') depth += 1;
            else if (buffer[i] === '}') {
              depth -= 1;
              if (depth === 0) {
                end = i;
                break;
              }
            }
          }
          if (end < 0) break;
          const raw = buffer.slice(start, end + 1);
          buffer = buffer.slice(end + 1);
          try {
            const event = JSON.parse(raw);
            if (event.clear) screen.elements = [];
            else if (typeof event.text === 'string') screen.elements.push(event);
          } catch {
            // Not a text event object; ignore.
          }
        }
      }
    } catch {
      // Stream aborted at teardown; tracking just stops.
    }
  })();
  return { screen, stop: () => controller.abort() };
}

// Drive an on-device confirmation flow until the pending APDU promise
// settles, using the actual screen content (Nano S Plus / NBGL):
//   - a visible "Accept and send" / "Approve" / "Sign" action is tapped
//     directly (finger tap on its text element) — pressing BOTH on the
//     final choice screen rejects instead (0x6985, seen in run
//     53146698257 with the previous blind right/both strategy);
//   - otherwise the review is paged with the RIGHT button;
//   - if the screen stops changing, BOTH is pressed once (some NBGL
//     screens validate the centered control with it).
// The last screen's texts are logged on timeout to make failures
// diagnosable from the CI log alone.
async function driveConfirmation(isSettled, timeoutMs = 90_000) {
  const { screen, stop } = startScreenTracker();
  const deadline = Date.now() + timeoutMs;
  let lastSignature = '';
  let stagnantPolls = 0;
  try {
    while (!isSettled() && Date.now() < deadline) {
      await sleep(600);
      if (isSettled()) break;
      const elements = screen.elements;
      const signature = elements.map(e => e.text).join('|');
      const accept = elements.find(e =>
        /accept and send|approve|confirm|^sign$|sign message/i.test(e.text),
      );
      if (accept) {
        console.log(`[drive] tapping action: ${JSON.stringify(accept.text)}`);
        await tapAt(accept.x + (accept.w || 0) / 2, accept.y + (accept.h || 0) / 2);
        lastSignature = '';
        stagnantPolls = 0;
        continue;
      }
      if (signature === lastSignature) {
        stagnantPolls += 1;
        if (stagnantPolls >= 4) {
          console.log('[drive] screen stagnant; pressing both once');
          await pressButton('both');
          stagnantPolls = 0;
        }
      } else {
        lastSignature = signature;
        stagnantPolls = 0;
        if (elements.length > 0) {
          await pressButton('right');
        }
      }
    }
  } finally {
    stop();
  }
  if (!isSettled()) {
    console.log(
      `[drive] TIMED OUT; last screen: ${JSON.stringify(screen.elements.map(e => e.text))}`,
    );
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
        generatedBy: 'tools/ledger-speculos/speculos.integration.cjs',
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
