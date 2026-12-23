"""Run current app and companion regressions against source and freshly built packages."""

import argparse
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET


SOURCE = Path(__file__).resolve().parents[2]
SUITES = {
    "pp-data-overlays": (
        "seat-led-strip.cjs", "seat-climate.cjs", "seat-fourth-tap.cjs", "seat-draw-commands.cjs",
        "seat-alpha.cjs", "seat-composition.cjs", "seat-iterio-ownership.cjs",
        "overlay-strip-recovery.cjs", "overlays-service-start.cjs", "seat-climate-worker.cjs",
        "m-mode.cjs", "m-mode-worker.cjs",
    ),
    "pp_engine_preview": (
        "overlays-connection.cjs", "shift-point-preview.cjs", "renderd-image.cjs", "fault-descriptions.cjs",
        "fault-installed-catalog.cjs", "fault-screen.cjs", "fault-public-codes.cjs", "fault-bulletin-labels.cjs",
        "fault-captions.cjs", "fault-field-codes.cjs", "fault-live-scan.cjs", "fault-module-scroll.cjs", "fault-code-scroll.cjs",
        "hmi-visibility.cjs",
        "mhd-feedback.cjs", "mhd-startup.cjs",
    ),
}


def check(root, filename, label):
    result = subprocess.run(
        ["node", "--test", "--test-reporter=junit", f"tests/{filename}"],
        cwd=root, capture_output=True, text=True, timeout=90)
    try:
        cases = ET.fromstring(result.stdout).findall(".//testcase")
    except ET.ParseError:
        cases = []
    executed = [case for case in cases if Path(case.get("name", "")).name != filename]
    unsuccessful = any(case.find(tag) is not None
                       for case in cases for tag in ("failure", "error", "skipped"))
    if executed and result.returncode == 0 and not unsuccessful:
        print(f"{label} {filename}: {len(executed)} passed", flush=True)
        return True
    print(f"{label} {filename} did not pass in full.", file=sys.stderr)
    print(result.stdout, result.stderr, file=sys.stderr)
    return False


def main():
    argparse.ArgumentParser(description=__doc__).parse_args()
    failed = []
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
            root = target / "files" if component == "pp-data-overlays" else target
            shutil.copytree(SOURCE / "tests", root / "tests")
            for runtime, label in ((SOURCE, "Source"), (root, archive.name)):
                for filename in suites:
                    if not check(runtime, filename, label):
                        failed.append(f"{label} {filename}")
        # The settings UI test exercises the app with its separately shipped companion's icon/settings APIs.
        # Keep both isolated test roots above intact, so a missing standalone dependency still fails.
        paired = tmp / "paired"
        paired.mkdir()
        (paired / "tools").symlink_to(tmp / "pp-data-overlays/files/tools", target_is_directory=True)
        (paired / "package").symlink_to(tmp / "pp_engine_preview/package", target_is_directory=True)
        shutil.copytree(SOURCE / "tests", paired / "tests")
        for runtime, label in ((SOURCE, "Source"), (paired, "Packaged app and companion")):
            if not check(runtime, "overlays-settings.cjs", label):
                failed.append(f"{label} overlays-settings.cjs")
    if failed:
        raise SystemExit("Release blocked by " + ", ".join(failed))


if __name__ == "__main__":
    try:
        main()
    except (OSError, subprocess.SubprocessError) as error:
        sys.exit(str(error))
