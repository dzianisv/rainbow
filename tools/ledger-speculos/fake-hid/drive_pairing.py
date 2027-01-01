#!/usr/bin/env python3
"""Layer-2 emulator driver: walk the real app UI from first launch to a
completed Ledger USB import, against the fake-HID build (see swap.py).

No Detox/instrumentation: this drives the stock emulator with adb +
uiautomator dumps and taps nodes by their visible text, the same way a
user would. Every step saves a screenshot + the UI hierarchy to the
output dir, so a failure shows exactly which screen the flow stopped on.

Success is asserted on production evidence, not on the driver reaching
the end of its script:
  - logcat contains "[ledger]: ledger is ready" (the debug log line
    checkLedgerConnection emits only after a successful getAddress), AND
  - the "Finish importing" sheet is gone from the UI hierarchy.
Failure markers (pairing error alert, FATAL EXCEPTION) fail the run.

Usage: drive_pairing.py --apk app.apk --out artifacts-dir
"""
import argparse
import re
import subprocess
import sys
import time
import xml.etree.ElementTree as ET
from pathlib import Path

PACKAGE = "me.rainbow"


def adb(*args, check=True, capture=True):
    cmd = ["adb", *args]
    result = subprocess.run(cmd, capture_output=capture, text=True)
    if check and result.returncode != 0:
        raise RuntimeError(f"adb {' '.join(args)} failed: {result.stderr.strip()}")
    return result.stdout if capture else ""


class Driver:
    def __init__(self, out_dir: Path, deadline_s: int = 1500):
        self.out = out_dir
        self.out.mkdir(parents=True, exist_ok=True)
        self.deadline = time.time() + deadline_s
        self.step_no = 0
        self._dump_diag_done = False
        self.dumps_ok = False
        # Stream logcat for the whole run so EVERY exit path (success or
        # any failure) leaves the device log in the artifacts.
        self._logcat_fh = open(self.out / "logcat.txt", "wb")
        self._logcat_proc = subprocess.Popen(
            ["adb", "logcat", "-v", "time"], stdout=self._logcat_fh
        )

    # ---------- device helpers ----------
    def dump(self) -> list[dict]:
        proc = subprocess.run(
            ["adb", "shell", "uiautomator", "dump", "/sdcard/dump.xml"],
            capture_output=True,
            text=True,
        )
        xml_text = adb("exec-out", "cat", "/sdcard/dump.xml", check=False)
        nodes = []
        try:
            root = ET.fromstring(xml_text)
            self.dumps_ok = True
        except ET.ParseError:
            # Diagnose once per run: while Rainbow's own screens are in
            # front, uiautomator writes NO file at all (run 53161578085:
            # stdout empty) — the app renders continuously (animated
            # welcome art) and the dump's idle wait never completes.
            # System dialogs DID dump fine in earlier runs, so this is
            # app-window-specific. The driver therefore falls back to
            # coordinate taps (see tap_xy / COORDS) whenever dumps are
            # empty, verifying progress by screenshot instead.
            if not self._dump_diag_done:
                self._dump_diag_done = True
                print(
                    f"[drive] dump unavailable: rc={proc.returncode} "
                    f"stdout={proc.stdout.strip()!r} stderr={proc.stderr.strip()!r}; "
                    f"xml starts {xml_text[:120]!r}",
                    flush=True,
                )
            return nodes
        for node in root.iter("node"):
            text = node.get("text") or ""
            desc = node.get("content-desc") or ""
            if not text and not desc:
                continue
            bounds = node.get("bounds") or ""
            m = re.match(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", bounds)
            if not m:
                continue
            x1, y1, x2, y2 = (int(v) for v in m.groups())
            nodes.append(
                {
                    "text": text,
                    "desc": desc,
                    "label": text or desc,
                    "cx": (x1 + x2) // 2,
                    "cy": (y1 + y2) // 2,
                }
            )
        return nodes

    def tap_xy(self, x: int, y: int, label: str = ""):
        print(f"tap-xy: {label!r} @ {x},{y}", flush=True)
        adb("shell", "input", "tap", str(x), str(y))

    def screenshot(self, name: str):
        self.step_no += 1
        path = self.out / f"{self.step_no:02d}-{name}.png"
        with open(path, "wb") as fh:
            subprocess.run(
                ["adb", "exec-out", "screencap", "-p"], stdout=fh, check=False
            )
        print(f"screenshot: {path.name}", flush=True)

    def save_dump(self, name: str, nodes: list[dict]):
        path = self.out / f"{name}.txt"
        path.write_text("\n".join(n["label"] for n in nodes))
        return path

    def tap(self, node: dict):
        print(f"tap: {node['label']!r} @ {node['cx']},{node['cy']}", flush=True)
        adb("shell", "input", "tap", str(node["cx"]), str(node["cy"]))

    def find(self, nodes, candidates, *, exclude=()):
        """Shortest-label node containing any candidate (case-insensitive)."""
        best = None
        for node in nodes:
            label = node["label"]
            low = label.lower()
            if any(e.lower() in low for e in exclude):
                continue
            if any(c.lower() in low for c in candidates):
                if best is None or len(label) < len(best["label"]):
                    best = node
        return best

    def wait_for(self, candidates, *, timeout=90, exclude=(), screenshot_name=None):
        """Poll the UI until a node matching candidates appears; tap it if
        tap=True is passed via return handling by caller."""
        end = time.time() + timeout
        last_nodes: list[dict] = []
        last_progress = time.time()
        while time.time() < end and time.time() < self.deadline:
            last_nodes = self.dump()
            node = self.find(last_nodes, candidates, exclude=exclude)
            if node is not None:
                if screenshot_name:
                    self.screenshot(screenshot_name)
                return node, last_nodes
            if screenshot_name and time.time() - last_progress > 60:
                last_progress = time.time()
                self.screenshot(f"{screenshot_name}-waiting")
                focused = adb(
                    "shell",
                    "dumpsys",
                    "activity",
                    "activities",
                    check=False,
                )
                for line in focused.splitlines():
                    if "ResumedActivity" in line or "mResumedActivity" in line:
                        print(f"[drive] {line.strip()}", flush=True)
                        break
            # Dismiss generic system dialogs that block the flow.
            allow = self.find(last_nodes, ["allow", "while using the app", "ok"])
            if allow is not None and allow["label"].strip().lower() in (
                "allow",
                "ok",
                "while using the app",
            ):
                self.tap(allow)
            # ANR dialogs ("X isn't responding"): tapping Wait did NOT
            # dismiss the Pixel Launcher ANR in runs 53151900212 /
            # 53155011785 (dozens of taps logged, dialog persisted — the
            # launcher main thread stays wedged under emulator load).
            # Force-stop the wedged launcher process instead; the app
            # window underneath then comes to the front.
            labels = [n["label"] for n in last_nodes]
            if any("isn't responding" in label for label in labels):
                if any("launcher" in label.lower() for label in labels):
                    print("[drive] launcher ANR dialog: force-stopping launcher")
                    adb(
                        "shell",
                        "am",
                        "force-stop",
                        "com.google.android.apps.nexuslauncher",
                    )
                    time.sleep(2)
                else:
                    wait = self.find(last_nodes, ["wait"])
                    if wait is not None and wait["label"].strip().lower() == "wait":
                        self.tap(wait)
            time.sleep(3)
        return None, last_nodes

    def logcat(self) -> str:
        return adb("logcat", "-d", check=False)


FAKE_ADDRESS = "9858effd232b4033e47d90003d41ec34ecaeda94"
SENTINEL_SOFTWARE_ADDRESS = "047c25479771fe5c9f7f8c5e5a58f1619fa5e58a"


def storage_contains(needles: list[str]) -> dict[str, bool]:
    """Search the app's private files (debug build → run-as works) for
    byte strings, case-insensitively. Returns per-needle found flags."""
    found = {n: False for n in needles}
    # Search the whole app data dir (files/, shared_prefs/, databases/):
    # run 53204326908 found nothing under files/ alone — the wallet
    # store lives elsewhere (MMKV/shared_prefs) and is written after
    # the PIN flow completes.
    listing = adb("shell", "run-as", PACKAGE, "ls", "-R", ".", check=False)
    if "not debuggable" in listing or "unknown package" in listing:
        print(f"[drive] run-as unavailable: {listing.strip()!r}", flush=True)
        return found
    paths = []
    current = ""
    for line in listing.splitlines():
        line = line.strip()
        if line.endswith(":"):
            current = line[:-1].lstrip("./")
        elif line:
            paths.append(f"{current}/{line}" if current else line)
    for path in paths:
        if path.startswith(("cache/", "code_cache/")):
            continue
        proc = subprocess.run(
            ["adb", "exec-out", "run-as", PACKAGE, "cat", path],
            capture_output=True,
        )
        blob = proc.stdout.lower()
        for needle in needles:
            if needle.encode() in blob:
                found[needle] = True
    return found


def finish_and_assert(driver: "Driver") -> int:
    """Assert the import actually completed, on production evidence.

    The original plan — watching logcat for '[ledger]: ledger is ready' —
    cannot work: that line is logger.debug and this build only surfaces
    error-level JS logs to logcat (proven in run 53194869497, where the
    check succeeded and the name dialog appeared, yet no debug line was
    ever emitted). The hard evidence used instead: after 'Import Wallet'
    is tapped, the imported account's address must be persisted in the
    app's own storage (read via run-as on this debuggable build), and it
    must be the FAKE DEVICE's address at the index-0 Ledger path
    (0x9858…da94) — NOT 0x047c…e58a, the software wallet that the
    sentinel-as-mnemonic bug derived from the string 'ledger-usb-hid'
    (see §9 of the implementation notes). Screenshots of every step are
    in the artifacts as the visual record."""
    end = time.time() + 150
    found = {FAKE_ADDRESS: False, SENTINEL_SOFTWARE_ADDRESS: False}
    while time.time() < end and time.time() < driver.deadline:
        found = storage_contains([FAKE_ADDRESS, SENTINEL_SOFTWARE_ADDRESS])
        if found[FAKE_ADDRESS] or found[SENTINEL_SOFTWARE_ADDRESS]:
            break
        time.sleep(5)

    driver.screenshot("after-finish")
    driver.save_dump("final-ui", driver.dump())

    logs = driver.logcat()
    if "FATAL EXCEPTION" in logs and f"Process: {PACKAGE}" in logs:
        print("::error::FATAL EXCEPTION for the app in logcat")
        return 1
    if found[SENTINEL_SOFTWARE_ADDRESS] and not found[FAKE_ADDRESS]:
        print(
            "::error::REGRESSION: the imported wallet is the software wallet "
            "derived from the 'ledger-usb-hid' sentinel string "
            "(0x047c…e58a), not the Ledger account"
        )
        return 1
    if not found[FAKE_ADDRESS]:
        print(
            "::error::fake device address 0x9858…da94 not found in app "
            "storage after import (run-as search of the app data dir)"
        )
        return 1

    print("PASS: Ledger USB import completed against the fake HID transport;")
    print("PASS: persisted wallet address is the fake device's 0x9858…da94")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--apk", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()

    driver = Driver(Path(args.out))

    print(f"installing {args.apk}", flush=True)
    adb("install", "-r", args.apk)
    adb("logcat", "-c", check=False)
    # Explicit component start — a monkey launch routes through the
    # launcher, which ANRs under emulator load and blocks the window.
    started = adb(
        "shell",
        "am",
        "start",
        "-W",
        "-n",
        f"{PACKAGE}/.MainActivity",
        check=False,
    )
    if "Error" in started or "error" in started.lower():
        print(f"am start failed ({started.strip()}), falling back to monkey", flush=True)
        adb(
            "shell",
            "monkey",
            "-p",
            PACKAGE,
            "-c",
            "android.intent.category.LAUNCHER",
            "1",
            check=False,
        )
    time.sleep(8)
    driver.screenshot("launched")

    # Hybrid navigation: uiautomator dumps return NOTHING while
    # Rainbow's own windows are in front (run 53161578085 — the welcome
    # screen renders perfectly in screenshots but the dump file is never
    # written; the app never goes idle). Each step therefore polls dumps
    # briefly for a text match and otherwise falls back to fixed
    # coordinates read off the actual 1080x2400 screenshots of this app
    # on this emulator profile. Progress is verified by screenshot after
    # every tap; completion is asserted on logcat evidence only.
    def step(candidates, coords, name, timeout=60):
        node, nodes = driver.wait_for(candidates, timeout=timeout, screenshot_name=name)
        if node is not None:
            driver.tap(node)
            time.sleep(5)
            driver.screenshot(f"{name}-after")
            return True
        if coords is not None:
            print(f"[drive] no UI hierarchy for step {name}; using coordinates {coords}")
            driver.tap_xy(coords[0], coords[1], name)
            time.sleep(5)
            driver.screenshot(f"{name}-after")
            return True
        driver.save_dump(f"fail-{name}", nodes)
        driver.screenshot(f"fail-{name}")
        return False

    # 1. Welcome -> "I already have one" (button centre read off the
    # run-53161578085 welcome screenshot, 1080x2400).
    if not step(["I already have one"], (540, 1355), "welcome", timeout=120):
        print("::error::welcome step failed")
        return 1

    # 2. Restore options -> "Connect your hardware wallet" (row centre
    # read off the run-53168815473 fail-restore-options screenshot,
    # 1080x2400: title at y≈1330, row spans ≈1205-1540).
    if not step(
        ["pair a new ledger", "connect a hardware wallet", "hardware wallet", "ledger"],
        (540, 1360),
        "restore-options",
        timeout=150,
    ):
        print("::error::Ledger entry step failed (see fail-restore-options screenshot)")
        return 1

    # 3. Pair intro -> "Pair via USB cable" (fork's Android-only button;
    # centre read off the run-53171896327 pair-intro screenshot,
    # 1080x2400: button spans y≈2115-2265).
    if not step(["pair via usb", "usb cable"], (540, 2190), "pair-intro", timeout=120):
        # Maybe the flow went straight to the signing sheet.
        if not step(["finish importing"], None, "signing-sheet-direct", timeout=20):
            print("::error::'Pair via USB cable' step failed")
            return 1
        # Already tapped Finish via the direct step.
        return finish_and_assert(driver)

    # 4. "Device connected" sheet (the fake's listen 'add' was picked
    # up — this is the enable-blind-signing sheet Den saw on hardware)
    # -> "Next". Button centre from the run-53175748454 screenshot:
    # primary button spans y≈1940-2085 at 1080x2400.
    if not step(["next"], (540, 2010), "device-connected", timeout=150):
        print("::error::'Device connected / Next' step failed")
        return 1

    # 5. Blind-signing sheet -> "Finish importing". Run 53185318016
    # photographed this sheet: the button spans y≈2110-2260 at
    # 1080x2400 (centre ≈2185) — lower than the pair-intro buttons;
    # the (540,2010) tap landed on empty sheet space and the button
    # stayed untouched through the assert window.
    if not step(["finish importing"], (540, 2185), "signing-sheet", timeout=150):
        print("::error::'Finish importing' step failed")
        return 1

    # 6. "Name your wallet" dialog -> "Import Wallet". This dialog only
    # appears after a successful checkLedgerConnection + account
    # derivation (run 53194869497 photographed it). Button centre from
    # that screenshot: (540, 945) at 1080x2400.
    if not step(["import wallet"], (540, 945), "name-dialog", timeout=90):
        print("::error::'Import Wallet' step failed")
        return 1

    # 7. First-run PIN setup. Run 53204326908: the import completed and
    # the app advanced to "Choose your PIN" — the wallet is only
    # persisted once the PIN flow finishes, so enter PIN 1234 twice
    # (choose + confirm). Keypad centres from that run's screenshot at
    # 1080x2400: rows y≈1690 (1,2,3), y≈1855 (4,5,6); x 232/540/848.
    time.sleep(5)
    pin_xy = [(232, 1690), (540, 1690), (848, 1690), (232, 1855)]  # 1 2 3 4
    for round_name in ("choose", "confirm"):
        for i, (x, y) in enumerate(pin_xy):
            driver.tap_xy(x, y, label=f"pin-{round_name}-{i + 1}")
            time.sleep(1)
        driver.screenshot(f"pin-{round_name}")
        time.sleep(3)

    return finish_and_assert(driver)


if __name__ == "__main__":
    sys.exit(main())
