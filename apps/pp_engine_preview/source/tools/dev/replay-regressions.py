"""Run app, overlay, widget and diagnostic regressions against source and freshly built packages."""

import argparse
from collections import Counter
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
import xml.etree.ElementTree as ET


SOURCE = Path(__file__).resolve().parents[2]
SUITES = {
    "pp-data-widgets": (
        "performance-widget.cjs", "cluster-widget.cjs", "widget-worker.cjs", "widget-settings.cjs",
    ),
    "pp-data-overlays": (
        "seat-led-strip.cjs", "seat-climate.cjs", "seat-fourth-tap.cjs", "seat-draw-commands.cjs",
        "seat-alpha.cjs", "seat-composition.cjs", "seat-iterio-ownership.cjs",
        "overlay-strip-recovery.cjs", "overlays-service-start.cjs", "seat-climate-worker.cjs",
        "m-mode.cjs", "m-mode-worker.cjs", "m-mode-transport.cjs", "overlay-worker-lifecycle.cjs",
        "queued-settings-recovery.cjs", "shift-lights-worker.cjs", "shift-lights.cjs", "companion-recovery.cjs",
    ),
    "pp_engine_preview": (
        "overlays-connection.cjs", "shift-point-preview.cjs", "renderd-image.cjs", "fault-descriptions.cjs",
        "fault-installed-catalog.cjs", "fault-screen.cjs", "fault-public-codes.cjs", "fault-bulletin-labels.cjs",
        "fault-captions.cjs", "fault-field-codes.cjs", "fault-live-scan.cjs", "fault-module-scroll.cjs", "fault-code-scroll.cjs",
        "hmi-visibility.cjs", "display-unit-toggle.cjs", "settings-recovery-client.cjs",
        "settings-recovery.cjs", "settings-toggle-appearance.cjs", "shift-encouragement.cjs",
        "shift-simulation.cjs", "simulate-telemetry.cjs", "tab-controls.cjs",
        "mhd-feedback.cjs", "mhd-startup.cjs", "widget-forward.cjs", "app-reads.cjs",
    ),
}


WIDGET_PAIR = ("widget-live.cjs",)
PAIRED = ("overlays-settings.cjs", "overlays.cjs", "shortcut-icons.cjs")
# These test the developer tools themselves, which are absent from production.
DEVELOPER = ("fault-audit.cjs", "seat-frame-checker.cjs", "widget-read-test.cjs")


def check(root, filenames, label):
    result = subprocess.run(
        ["node", "--test", "--test-reporter=junit", *[f"tests/{name}" for name in filenames]],
        cwd=root, capture_output=True, text=True, timeout=240)
    try:
        cases = ET.fromstring(result.stdout).findall(".//testcase")
    except ET.ParseError:
        cases = []
    executed = Counter((Path(case.get("file", "")).name, case.get("name")) for case in cases
                       if Path(case.get("name", "")).name not in filenames)
    missing = set(filenames) - {file for file, name in executed}
    unsuccessful = any(case.find(tag) is not None
                       for case in cases for tag in ("failure", "error", "skipped"))
    if missing or result.returncode or unsuccessful:
        print(result.stdout, result.stderr, file=sys.stderr)
        raise SystemExit(f"{label} failed or skipped tests. Missing suites: {sorted(missing)}")
    print(f"{label}: {sum(executed.values())} passed across {len(filenames)} suites", flush=True)
    return executed


def main():
    argparse.ArgumentParser(description=__doc__).parse_args()
    assigned = Counter(PAIRED + WIDGET_PAIR + DEVELOPER + sum(SUITES.values(), ()))
    files = sorted(file.name for file in (SOURCE / "tests").glob("*.cjs"))
    if assigned != Counter(files):
        raise SystemExit(f"Update release test assignments. Missing: {Counter(files) - assigned}, "
                         f"duplicate or obsolete: {assigned - Counter(files)}")
    python_tests = unittest.defaultTestLoader.discover(str(SOURCE / "tests"), pattern="test_*.py")
    result = unittest.TextTestRunner().run(python_tests)
    if not result.testsRun or not result.wasSuccessful() or result.skipped or result.expectedFailures:
        raise SystemExit("Python release checks did not pass in full")
    source_cases = check(SOURCE, files, "Source")
    packaged = Counter()
    with tempfile.TemporaryDirectory(prefix="pp-current-regressions-") as directory:
        tmp = Path(directory)
        artifacts = tmp / "artifacts"
        subprocess.run([sys.executable, "-B", str(SOURCE / "tools/pp-data-overlays/build.py"),
                        "--out", str(artifacts)], check=True)
        catalog = json.loads((artifacts / "catalog.json").read_text())
        components = {item["id"]: item for item in catalog["components"]}
        for component, suites in SUITES.items():
            package = components[component]
            archive = artifacts / package["artifact"]["name"]
            target = tmp / component
            target.mkdir()
            subprocess.run(["tar", "-xzf", str(archive), "-C", str(target)], check=True)
            root = target / "files" if package["kind"] == "tool" else target
            shutil.copytree(SOURCE / "tests", root / "tests")
            packaged.update(check(root, suites, archive.name))
        # Pair only cross-component cases after isolated dependency checks.
        # Cross-service IPC and diagnostic handoff use only published payloads.
        widget_root = tmp / "pp-data-widgets"
        reader = artifacts / components["pp-data-diagnostics"]["artifact"]["name"]
        diagnostic_root = tmp / "pp-data-diagnostics"
        diagnostic_root.mkdir()
        subprocess.run(["tar", "-xzf", str(reader), "-C", str(diagnostic_root), "files/"], check=True)
        # Exercise the actual socket and app bridge before merging any test fixtures.
        subprocess.run(["node", str(SOURCE / "tools/dev/verify-widget-package.cjs"), str(tmp)], check=True)
        subprocess.run(["tar", "-xzf", str(reader), "-C", str(widget_root), "files/"], check=True)
        client = Path("files/tools/pp-data-overlays/widget-client.js")
        shutil.copyfile(tmp / "pp-data-overlays" / client, widget_root / client)
        packaged.update(check(widget_root / "files", WIDGET_PAIR, "Packaged widget, client and reader"))
        paired = tmp / "paired"
        paired.mkdir()
        (paired / "tools").symlink_to(tmp / "pp-data-overlays/files/tools", target_is_directory=True)
        (paired / "package").symlink_to(tmp / "pp_engine_preview/package", target_is_directory=True)
        shutil.copytree(SOURCE / "tests", paired / "tests")
        packaged.update(check(paired, PAIRED, "Packaged app and companion"))
    expected = Counter({case: count for case, count in source_cases.items() if case[0] not in DEVELOPER})
    if packaged != expected:
        raise SystemExit(f"Packaged test mismatch. Missing: {expected - packaged}, extra: {packaged - expected}")


if __name__ == "__main__":
    try:
        main()
    except (OSError, subprocess.SubprocessError) as error:
        sys.exit(str(error))
