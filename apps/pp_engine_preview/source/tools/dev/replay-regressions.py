"""Run current regression fixtures against the affected Store release, its fix and this checkout."""

import argparse
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET


SOURCE = Path(__file__).resolve().parents[2]
RELEASE_0241 = "28ca82f378d1172c135edb1da1e1a697b1c889bf"
OVERLAYS_018 = "5243934fa4dcac675c54709ec995d3b445862ac5"
OVERLAYS_017 = "0e9d5cebb457d4db1c4703d09583e9207782e785"
APP_0237 = "68cef0b143a2be5b7f7e3e43c5e26106ae15e920"

RAPID_M = ("m-mode.cjs",
           "rapid direct M1 and M2 changes restore the last selection after delayed display feedback",
           "after M1 is superseded by M2, the display must return to ROAD")
SEAT = ("seat-climate.cjs",
        "both seats show only the LED blocks and glyph through rapid taps and a lingering factory accent",
        "full heat must show a red LED face inside the former black band")
SEAT_ACK = ("overlay-strip-recovery.cjs",
            "seat LED frames survive rapid taps and delayed renderer acknowledgements over a late factory accent",
            "the first visible Off frame must hide a late factory red line under four unlit blocks")
M_MODE = ("m-mode-worker.cjs",
          "saved M1 switches ROAD to SPORT after a notifier-only provider wakes across real IPC",
          "one fresh M1 must issue the saved mapping and release")
SIMULATE = ("shift-point-preview.cjs",
            "Simulate keeps rendering fresh Engine readings after the GPU refuses its first picture",
            "fresh Engine telemetry must produce a FRAME after the shift picture is refused")
UPLOAD = ("renderd-image.cjs",
          "a shift picture uploads once in one image-sized buffer with premultiplied pixels",
          "a separate full-size premultiply or framing buffer doubles transient memory")


def unpack(store, revision, app_version, target):
    if app_version:
        path = f"apps/pp_engine_preview/pp_engine_preview@{app_version}.tgz"
        git_args = ["show", f"{revision}:{path}"]
    else:
        git_args = ["archive", f"{revision}:native/pp-data-overlays"]
    with tempfile.TemporaryFile() as archive:
        subprocess.run(["git", "-C", store, *git_args], stdout=archive, check=True)
        archive.seek(0)
        subprocess.run(["tar", "-xz" if app_version else "-x", "-f", "-", "-C", target],
                       stdin=archive, check=True)
    # Relative imports in the current fixtures must resolve to the extracted runtime.
    shutil.copytree(SOURCE / "tests", target / "tests")


def check(case, root, label, expect_failure=False):
    filename, title, symptom = case
    result = subprocess.run(
        ["node", "--test", "--test-reporter=junit", f"--test-name-pattern=^{re.escape(title)}$",
         f"tests/{filename}"], cwd=root, capture_output=True, text=True, timeout=45)
    try:
        tests = ET.fromstring(result.stdout).findall(".//testcase")
    except ET.ParseError:
        tests = []
    if len(tests) == 1 and tests[0].get("name") == title:
        failure = tests[0].find("failure")
        if expect_failure:
            if (result.returncode == 1 and failure is not None
                    and failure.get("type") == "testCodeFailure"
                    and failure.get("message", "").splitlines()[:1] == [symptom]
                    and "AssertionError [ERR_ASSERTION]" in (failure.text or "")):
                print(f"{label} failed as expected: {failure.get('message').strip()}", flush=True)
                return
        elif result.returncode == 0 and len(tests[0]) == 0:
            print(f"{label} passed: {title}", flush=True)
            return
    expected = f"the assertion '{symptom}'" if expect_failure else "one passing test"
    raise SystemExit(f"{label}: expected {expected} for '{title}'.\n{result.stdout}{result.stderr}")


def check_release(store, revision, label, cases, app_version=None, expect_failure=False):
    with tempfile.TemporaryDirectory(prefix="pp-regressions-") as tmp:
        root = Path(tmp)
        unpack(store, revision, app_version, root)
        for case in cases:
            check(case, root, label, expect_failure)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("store", type=Path, help="local PP-ID8-APPS checkout with release history")
    store = parser.parse_args().store.resolve()
    check_release(store, APP_0237, "Overlays 0.1.16", [RAPID_M], expect_failure=True)
    check_release(store, OVERLAYS_017, "Overlays 0.1.17", [M_MODE], expect_failure=True)
    check_release(store, OVERLAYS_018, "Overlays 0.1.18", [SEAT, SEAT_ACK], expect_failure=True)
    check_release(store, RELEASE_0241, "Overlays 0.1.19", [RAPID_M, SEAT, SEAT_ACK, M_MODE])
    check_release(store, APP_0237, "PP DATA 0.2.37", [SIMULATE, UPLOAD], app_version="0.2.37", expect_failure=True)
    check_release(store, RELEASE_0241, "PP DATA 0.2.41", [SIMULATE, UPLOAD], app_version="0.2.41")
    for case in [RAPID_M, SEAT, SEAT_ACK, M_MODE, SIMULATE, UPLOAD]:
        check(case, SOURCE, "Workspace")


if __name__ == "__main__":
    try:
        main()
    except (OSError, subprocess.SubprocessError) as error:
        sys.exit(str(error))
