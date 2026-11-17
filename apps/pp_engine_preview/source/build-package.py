from pathlib import Path
from tempfile import TemporaryDirectory
import argparse
import gzip
import json
import shutil
import sys
import tarfile

from PIL import Image, ImageDraw


ROOT = Path(__file__).resolve().parent
KIT = ROOT.parent / "reference-app-kit"
sys.dont_write_bytecode = True


def write_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def make_icon(path):
    image = Image.new("RGB", (140, 140), "#18242a")
    draw = ImageDraw.Draw(image)
    draw.arc((28, 28, 112, 112), 152, 388, fill="#6fdfcd", width=9)
    draw.line((70, 70, 98, 47), fill="#f3a775", width=7)
    draw.ellipse((64, 64, 76, 76), fill="#f3a775")
    image.save(path)


def stage_package(root, catalog, kit):
    sys.path.insert(0, str(kit / "kit/tools"))
    from build import build_ui, manifest_for, sid, u, unicode_resources

    app_id, version, title = (catalog[key] for key in ("id", "version", "title"))
    tree = root / "package"
    rhmi = tree / "rhmiData"
    spec = {
        "id": app_id,
        "title": title,
        "screens": [{
            "name": "ENGINE",
            "title": title,
            "items": [["scroll", "FIXTURE", "Simulated readings"]] + [
                ["text", f"METRIC_{index}", f"{label} · {value}"]
                for index, (label, value) in enumerate(catalog["readings"].items())
            ],
        }],
    }
    xml, ui, strings, _ = build_ui(spec, hmi="ID8")
    unicode_resources(ui, strings, prefix="SID_PP_STATIC8_")
    ui_dir = rhmi / "uiDescriptions/ID8"
    ui_dir.mkdir(parents=True)
    (ui_dir / "application.xml").write_text(xml, encoding="utf-8")
    write_json(ui_dir / "uiDescription.json", ui)
    for language in ("en_GB", "en_US"):
        write_json(rhmi / "variantGroups/Common/texts" / f"{language}.json", strings)

    image = rhmi / "variantGroups/Common/images" / f"{app_id}_icon.png"
    image.parent.mkdir(parents=True)
    make_icon(image)

    write_json(rhmi / "application.json", {
        "schemaVersion": "1.3.0",
        "application": {
            "uuid": u(app_id, "app"), "type": "OnlineApp", "name": app_id,
            "vendor": "custom", "version": version, "defaultLanguage": "en_GB",
            "uiDescriptions": [{
                "applicationFilePath": "./uiDescriptions/ID8/application.xml",
                "uiDescriptionFilePath": "./uiDescriptions/ID8/uiDescription.json",
                "hmi": ["ID8"],
            }],
            "stringBundleUuid": u(app_id, "strings"),
            "resourceBundleUuid": u(app_id, "resources"),
            "variantGroups": [{
                "stringsPath": "./variantGroups/Common/texts",
                "resourcesPath": "./variantGroups/Common/images",
                "hmi": ["ID8"], "brands": ["BMW"],
            }],
            "entryPoints": [{
                "name": app_id, "uuid": u(app_id, "entry"), "textId": sid(app_id, "TITLE"),
                "icon": image.name, "insertionStateId": 20974, "insertionFocusId": 2,
                "insertionMode": "INSERT_BELOW", "insertionOrder": 0, "insertionPriority": 0,
                "previewType": "NONE", "bookmarkable": True, "private": False,
                "appearance": "DEFAULT", "isGroupHeader": False, "insertionGroup": 0,
            }],
        },
    })
    write_json(tree / "package.json", {
        "name": app_id, "version": version, "description": catalog["description"],
        "main": "javascript/runner.js", "author": "custom", "private": False,
        "mguHmi": ["ID8"], "mguLocalOnly": True,
        "engines": {"node": ">=8.7.0"}, "dependencies": {"oap-sdk": "24.10.2"},
        "files": ["config", "javascript", "rhmiData", "manifest.json", "permissions.json",
                  "package.json", "npm-shrinkwrap.json", "LICENSE"],
        "oapAppSettings": {
            "maxDiskUsage": 10485760, "cpuLimit": 30, "memoryThresholdKB": 102400,
            "priority": "PRIO_LOW", "visibility": "FOREGROUND", "latencyClass": "FOREGROUND",
            "loggingId": "PPEN", "userLoginRequired": False, "backgroundPriority": 150,
            "someipManifest": "manifest.json",
        },
    })
    write_json(tree / "manifest.json", manifest_for({}))
    write_json(tree / "npm-shrinkwrap.json", {"name": app_id, "version": version, "lockfileVersion": 1})
    write_json(tree / "config/base.json", {"rhmiLoadingEnabled": True, "entryPointLoadingEnabled": True})
    shutil.copyfile(kit / "kit/platform/permissions.json", tree / "permissions.json")
    shutil.copyfile(kit / "LICENSE", tree / "LICENSE")
    (root / "src").mkdir()
    shutil.copyfile(ROOT / "main.js", root / "src/main.js")
    write_json(root / "mgu-app.json", {
        "schema": 1, "id": app_id, "version": version, "tree": "package",
        "modules": ["src/main.js"], "sdk": ["oap-sdk/src/core/OnlineApp.js"],
    })
    return image


def normalize(entry):
    entry.mtime = entry.uid = entry.gid = 0
    entry.uname = entry.gname = ""
    entry.mode = 0o755 if entry.isdir() else 0o644
    return entry


def build(output, kit):
    source = json.loads((ROOT / "engine.json").read_text(encoding="utf-8"))
    app_id, version = source["id"], source["version"]
    output.mkdir(parents=True, exist_ok=True)
    archive = output / f"{app_id}@{version}.tgz"
    with TemporaryDirectory(prefix="pp-engine-") as directory:
        stage = Path(directory)
        icon = stage_package(stage, source, kit)
        with archive.open("wb") as raw:
            with gzip.GzipFile(filename="", fileobj=raw, mode="wb", mtime=0) as compressed:
                with tarfile.open(fileobj=compressed, mode="w") as bundle:
                    for entry in sorted(stage.iterdir()):
                        bundle.add(entry, arcname=entry.name, filter=normalize)
        shutil.copyfile(icon, output / "icon.png")
    write_json(output / "app.json", {
        key: source[key] for key in ("id", "version", "title", "description")
    } | {"mguHmi": ["ID8"], "requires": {"mgu-deploy": "0.7.5"}})
    print(archive)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("output", type=Path)
    parser.add_argument("--kit", type=Path, default=KIT)
    args = parser.parse_args()
    build(args.output, args.kit.resolve())
