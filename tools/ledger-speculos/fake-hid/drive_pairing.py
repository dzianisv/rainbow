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
    def __init__(self, out_dir: Path, deadline_s: int = 900):
        self.out = out_dir
        self.out.mkdir(parents=True, exist_ok=True)
        self.deadline = time.time() + deadline_s
        self.step_no = 0
        self._dump_diag_done = False
        # Stream logcat for the whole run so EVERY exit path (success or
        # any failure) leaves the device log in the artifacts.
        self._logcat_fh = open(self.out / "logcat.txt", "wb")
        self._logcat_proc = subprocess.Popen(
            ["adb", "logcat", "-v", "time"], stdout=self._logcat_fh
        )

    # ---------- device helpers ----------
    def dump(self) -> list[dict]:
        result = adb("shell", "uiautomator", "dump", "/sdcard/dump.xml", check=False)
        xml_text = adb("exec-out", "cat", "/sdcard/dump.xml", check=False)
        nodes = []
        try:
            root = ET.fromstring(xml_text)
        except ET.ParseError:
            # Diagnose once per run: in runs 53151900212-53158733971 the
            # app hierarchy NEVER appeared in dumps (only system dialogs
            # did) — surface WHY (idle-state errors are the classic cause
            # with always-animating RN screens) instead of guessing.
            if not self._dump_diag_done:
                self._dump_diag_done = True
                print(
                    f"[drive] dump parse failed: uiautomator said {result.strip()!r}; "
                    f"xml starts {xml_text[:200]!r}",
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

    # 1. Welcome -> "I already have one"
    node, nodes = driver.wait_for(
        ["I already have one"], timeout=300, screenshot_name="welcome"
    )
    if node is None:
        driver.save_dump("fail-welcome", nodes)
        print("::error::welcome screen / 'I already have one' not found")
        return 1
    driver.tap(node)
    time.sleep(3)

    # 2. Restore options -> the Ledger / hardware-wallet entry.
    node, nodes = driver.wait_for(
        ["pair a new ledger", "connect a hardware wallet", "hardware wallet", "ledger"],
        timeout=90,
        screenshot_name="restore-options",
    )
    if node is None:
        driver.save_dump("fail-restore-options", nodes)
        print("::error::Ledger entry not found on the restore/import screen")
        return 1
    driver.tap(node)
    time.sleep(3)

    # 3. Pair intro -> "Pair via USB cable" (Android-only button added by
    # the fork). Some builds reach the connection-type choice directly.
    node, nodes = driver.wait_for(
        ["pair via usb", "usb cable"],
        timeout=90,
        screenshot_name="pair-intro",
    )
    if node is None:
        # Maybe the flow went straight to the search sheet (already
        # listening). The fake reports a device immediately, so check for
        # the signing sheet before giving up.
        node, nodes = driver.wait_for(["finish importing"], timeout=30)
        if node is None:
            driver.save_dump("fail-pair-intro", nodes)
            print("::error::'Pair via USB cable' not found")
            return 1
    else:
        driver.tap(node)

    # 4. Signing sheet -> "Finish importing". The fake HID listen() fires
    # 'add' immediately, so the search sheet should hand over on its own.
    node, nodes = driver.wait_for(
        ["finish importing"], timeout=120, screenshot_name="signing-sheet"
    )
    if node is None:
        driver.save_dump("fail-signing-sheet", nodes)
        print("::error::'Finish importing' sheet never appeared")
        return 1
    driver.tap(node)

    # 5. Assert the import actually completed (production evidence).
    end = time.time() + 150
    ready_seen = False
    sheet_gone = False
    while time.time() < end and time.time() < driver.deadline:
        logs = driver.logcat()
        if "[ledger]: ledger is ready" in logs:
            ready_seen = True
        nodes = driver.dump()
        labels = [n["label"] for n in nodes]
        if not any("finish importing" in label.lower() for label in labels):
            sheet_gone = True
        if any("something went wrong" in label.lower() for label in labels):
            driver.screenshot("error-alert")
            driver.save_dump("fail-error-alert", nodes)
            print("::error::pairing error alert shown in UI")
            return 1
        if ready_seen and sheet_gone:
            break
        time.sleep(4)

    driver.screenshot("after-finish")
    final_nodes = driver.dump()
    driver.save_dump("final-ui", final_nodes)
    (driver.out / "logcat.txt").write_text(driver.logcat())

    logs = driver.logcat()
    if "FATAL EXCEPTION" in logs and f"Process: {PACKAGE}" in logs:
        print("::error::FATAL EXCEPTION for the app in logcat")
        return 1
    if not ready_seen:
        print("::error::'[ledger]: ledger is ready' not seen in logcat")
        return 1
    if not sheet_gone:
        print("::error::'Finish importing' sheet still visible after the check")
        return 1

    print("PASS: Ledger USB import completed against the fake HID transport")
    return 0


if __name__ == "__main__":
    sys.exit(main())
