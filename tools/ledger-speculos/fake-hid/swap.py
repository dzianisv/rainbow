#!/usr/bin/env python3
"""Layer-2 build-time swap: point the app's two react-native-hid import
sites at FakeHidTransport for ONE workflow checkout.

Run ONLY by .github/workflows/android-fake-hid-flow.yml, in its own
throwaway checkout, after yarn install. Never run this in a release
checkout and never commit its output: the release workflows do not call
it, and the files it creates/modifies are build-workflow-local.

Fails loudly (exit 1) if an anchor line is not found verbatim, so an
upstream refactor breaks this test job instead of silently testing the
real HID module.
"""
import shutil
import sys
from pathlib import Path

ROOT = Path.cwd()
FAKE_SRC = ROOT / "tools/ledger-speculos/fake-hid/FakeHidTransport.ts"
FAKE_DST = ROOT / "src/features/hardware-wallet/utils/FakeHidTransport.ts"

ANCHOR = "import TransportHID from '@ledgerhq/react-native-hid';"
SITES = {
    "src/features/hardware-wallet/utils/ledger.ts": (
        "import TransportHID from './FakeHidTransport';"
    ),
    "src/features/hardware-wallet/hooks/useLedgerUsbImport.ts": (
        "import TransportHID from '../utils/FakeHidTransport';"
    ),
}


def main() -> int:
    if not FAKE_SRC.exists():
        print(f"::error::fake transport source missing: {FAKE_SRC}")
        return 1
    shutil.copyfile(FAKE_SRC, FAKE_DST)
    print(f"copied fake transport -> {FAKE_DST.relative_to(ROOT)}")

    for rel, replacement in SITES.items():
        path = ROOT / rel
        text = path.read_text()
        if ANCHOR not in text:
            print(f"::error::anchor not found in {rel}: {ANCHOR!r}")
            return 1
        path.write_text(text.replace(ANCHOR, replacement, 1))
        print(f"swapped HID import in {rel}")

    return 0


if __name__ == "__main__":
    sys.exit(main())
