# Ledger USB automated tests (fork)

Hardware-free tests for the fork's Ledger USB (HID) pairing feature, built
after release .9 shipped a "Finish importing" hang that only Den's phone
could find. Full architecture and coverage honesty table:
`~/workspace/rainbow-ledger-usb-notes/IMPLEMENTATION_NOTES.md` §9 (and the
summary in the release notes of the workflow that runs this).

## Layers

- **Layer 1a — Speculos integration** (`speculos.integration.cjs`): a
  standalone Node harness (own `package.json`, run with `node --test`) that
  drives a real Ethereum app (LedgerHQ/app-ethereum, pinned release) inside
  Ledger's Speculos emulator, using the app's exact LedgerJS versions.
  Covers getAddress at the fork path `m/44'/60'/1'/0/0`, personal-message
  signing and legacy-tx signing with on-device confirmation driven through
  Speculos' REST button API. Records the raw getAddress APDU exchange into
  `fixtures/getAddress.fixture.json`.
- **Layer 1b — production-logic replay** (`ledgerConnection.test.ts`): a
  vitest suite (gated on `LEDGER_USB_TESTS=1` + the fixture existing) that
  hands the app's real `checkLedgerConnection` a fake transport replaying
  the recorded bytes: success path, `0x6511` → `NO_ETH_APP`, and a
  never-answering transport that must fail as `DISCONNECTED` inside the
  15 s production timeout (the .9 regression).
- **Layer 2 — fake-HID Android flow**: see `fake-hid/` in this directory
  and §9 of the notes.

## Run

CI: `.github/workflows/ledger-speculos-tests.yml` (workflow_dispatch, or
push/PR touching `src/features/hardware-wallet/**` or this directory).

Locally (needs Docker for Speculos and a built Ethereum app ELF — the
workflow script is the reference procedure):

```sh
cd tools/ledger-speculos && npm ci && npm test   # Layer 1a, Speculos on :40000/:5000
LEDGER_USB_TESTS=1 yarn test tools/ledger-speculos/ledgerConnection.test.ts   # Layer 1b, from repo root
```

Test seed: BIP39's canonical test mnemonic (`abandon` ×11 + `about`).
Public, valueless, test-only.
