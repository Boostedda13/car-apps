"""Reproduce recorded Store outcomes and require every current workspace regression to pass."""

import argparse
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET


SOURCE = Path(__file__).resolve().parents[2]
OVERLAYS_020 = "64f96579b78ff33193246c505fe33eb0fb351398"
RELEASE_0241 = "28ca82f378d1172c135edb1da1e1a697b1c889bf"
OVERLAYS_018 = "5243934fa4dcac675c54709ec995d3b445862ac5"
OVERLAYS_017 = "0e9d5cebb457d4db1c4703d09583e9207782e785"
APP_0237 = "68cef0b143a2be5b7f7e3e43c5e26106ae15e920"

RAPID_M = ("m-mode.cjs",
           "rapid direct M1 and M2 changes restore the last selection after delayed display feedback")
SEAT = ("seat-climate.cjs",
        "rapid taps preserve flat seat blocks, visible trim in the gaps and a glyph-only Off frame")
SEAT_ACK = ("overlay-strip-recovery.cjs",
            "seat LED frames survive rapid taps and delayed renderer acknowledgements over a late factory accent")
SEAT_TRIM = ("seat-trim-reference.cjs",
             "a supplied clean trim sample restores the spaced indicators and Off over a lingering factory line")
M_MODE = ("m-mode-worker.cjs",
          "saved M1 switches ROAD to SPORT after a notifier-only provider wakes across real IPC")
SIMULATE = ("shift-point-preview.cjs",
            "Simulate keeps rendering fresh Engine readings after the GPU refuses its first picture")
UPLOAD = ("renderd-image.cjs",
          "a shift picture uploads once in one image-sized buffer with premultiplied pixels")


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


def check(case, root, label, expected_failure=None):
    filename, title = case
    result = subprocess.run(
        ["node", "--test", "--test-reporter=junit", f"--test-name-pattern=^{re.escape(title)}$",
         f"tests/{filename}"], cwd=root, capture_output=True, text=True, timeout=45)
    try:
        tests = ET.fromstring(result.stdout).findall(".//testcase")
    except ET.ParseError:
        tests = []
    if len(tests) == 1 and tests[0].get("name") == title:
        failure = tests[0].find("failure")
        if expected_failure is not None:
            if (result.returncode == 1 and failure is not None
                    and failure.get("type") == "testCodeFailure"
                    and failure.get("message", "").splitlines()[:1] == [expected_failure]
                    and "AssertionError [ERR_ASSERTION]" in (failure.text or "")):
                print(f"{label} failed as expected: {failure.get('message').strip()}", flush=True)
                return True
        elif result.returncode == 0 and len(tests[0]) == 0:
            print(f"{label} passed: {title}", flush=True)
            return True
    expected = f"assertion '{expected_failure}'" if expected_failure is not None else "one passing test"
    print(f"{label}: expected {expected} for '{title}'.", file=sys.stderr)
    if len(tests) == 1 and tests[0].get("name") == title and tests[0].find("failure") is not None:
        print(tests[0].find("failure").get("message"), file=sys.stderr)
    else:
        print(result.stdout, file=sys.stderr)
    if result.stderr:
        print(result.stderr, file=sys.stderr)
    return False


def check_release(store, revision, label, cases, app_version=None):
    with tempfile.TemporaryDirectory(prefix="pp-regressions-") as tmp:
        root = Path(tmp)
        unpack(store, revision, app_version, root)
        for case, expected_failure in cases.items():
            if not check(case, root, label, expected_failure):
                raise SystemExit(1)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("store", type=Path, help="local PP-ID8-APPS checkout with release history")
    store = parser.parse_args().store.resolve()
    check_release(store, APP_0237, "Overlays 0.1.16", {
        RAPID_M: "after M1 is superseded by M2, the display must return to ROAD",
    })
    check_release(store, OVERLAYS_017, "Overlays 0.1.17", {
        M_MODE: "one fresh M1 must issue the saved mapping and release",
    })
    check_release(store, OVERLAYS_018, "Overlays 0.1.18", {
        SEAT: "level 4, composited pixel (24, 99)",
        SEAT_ACK: "the first visible Off frame must not flash a continuous 120 px red line",
        SEAT_TRIM: "driver level 1 must match the clean reference with the correct trim sample",
    })
    check_release(store, RELEASE_0241, "Overlays 0.1.19", {
        RAPID_M: None, M_MODE: None,
        SEAT: "the original flat red seat block must reach its left edge",
        SEAT_ACK: "the first visible Off frame must restore factory trim at seat pixel (0, 99)",
        SEAT_TRIM: "driver level 0 must match the clean reference with the correct trim sample",
    })
    check_release(store, OVERLAYS_020, "Overlays 0.1.20", {
        SEAT: None, SEAT_TRIM: None,
        SEAT_ACK: "the first visible Off frame must not flash a continuous 120 px red line",
    })
    check_release(store, APP_0237, "PP DATA 0.2.37", {
        SIMULATE: "fresh Engine telemetry must produce a FRAME after the shift picture is refused",
        UPLOAD: "a separate full-size premultiply or framing buffer doubles transient memory",
    }, app_version="0.2.37")
    check_release(store, RELEASE_0241, "PP DATA 0.2.41", {SIMULATE: None, UPLOAD: None}, app_version="0.2.41")

    # Run every candidate case, even when an open defect has already failed its gate.
    failed = []
    for case in (RAPID_M, M_MODE, SIMULATE, UPLOAD, SEAT, SEAT_TRIM, SEAT_ACK):
        if not check(case, SOURCE, "Workspace"):
            failed.append(case[1])
    if failed:
        raise SystemExit("Release blocked. Failing workspace tests:\n  " + "\n  ".join(failed))


if __name__ == "__main__":
    try:
        main()
    except (OSError, subprocess.SubprocessError) as error:
        sys.exit(str(error))
