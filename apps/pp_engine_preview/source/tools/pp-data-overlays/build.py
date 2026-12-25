#!/usr/bin/env python3
"""Build the standalone iDrive 8 companion and the matching PP DATA app."""

import argparse
import gzip
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
import runpy
import shutil
import tarfile


TOOL = Path(__file__).resolve().parent
ROOT = TOOL.parents[1]


def read_json(file):
    return json.loads(file.read_text(encoding="utf-8"))


def json_bytes(value):
    return (json.dumps(value, indent=2) + "\n").encode("utf-8")


def payload(file):
    if file.is_symlink() or not file.is_file():
        raise ValueError(f"Expected a regular file: {file}")
    return file.read_bytes()


def pack(file, entries):
    if any(name.lower().endswith((".tgz", ".tar.gz", ".tar", ".zip")) for name in entries):
        raise ValueError("Nested release archives are forbidden")
    with file.open("wb") as raw, gzip.GzipFile(filename="", fileobj=raw, mode="wb", mtime=0) as compressed:
        with tarfile.open(fileobj=compressed, mode="w", format=tarfile.USTAR_FORMAT) as archive:
            for name, (data, mode) in sorted(entries.items()):
                member = tarfile.TarInfo(name)
                member.mode = mode
                member.size = len(data)
                archive.addfile(member, BytesIO(data))
    return {"name": file.name, "url": file.name, "size": file.stat().st_size,
            "sha256": sha256(file.read_bytes()).hexdigest()}


def tool_payload(component):
    entries = {}
    manifest = {key: component[key] for key in
                ("id", "kind", "version", "title", "description", "mguHmi", "requires", "enable", "restart", "activate")}
    manifest["files"] = []
    for item in component["files"]:
        path = item["path"]
        data = payload(TOOL / item["from"])
        entries["files/" + path] = (data, int(item["mode"], 8))
        manifest["files"].append({"path": path, "mode": item["mode"], "sha256": sha256(data).hexdigest()})
    manifest["units"] = []
    for unit in component["units"]:
        name = unit["name"]
        entries["units/" + name] = (payload(TOOL / unit["from"]), 0o644)
        manifest["units"].append({"name": name})
    manifest["dropins"] = []
    for dropin in component["dropins"]:
        unit, name = dropin["unit"], dropin["name"]
        entries[f"dropins/{unit}.d/{name}"] = (payload(TOOL / dropin["from"]), 0o644)
        manifest["dropins"].append({"unit": unit, "name": name})
    entries["component.json"] = (json_bytes(manifest), 0o644)
    return entries


def app_payload(app):
    package = ROOT / app["tree"]
    metadata = read_json(package / "package.json")
    shrinkwrap = read_json(package / "npm-shrinkwrap.json")
    rhmi = read_json(package / "rhmiData/application.json")["application"]
    expected = (app["id"], app["version"])
    versions = ((metadata["name"], metadata["version"]), (shrinkwrap["name"], shrinkwrap["version"]),
                (rhmi["name"], rhmi["version"]))
    if any(version != expected for version in versions):
        raise ValueError("mgu-app, package, shrinkwrap and RHMI metadata must agree")
    entries = {"mgu-app.json": (payload(ROOT / "mgu-app.json"), 0o644)}
    for directory in (ROOT / "src", package):
        for file in directory.rglob("*"):
            # A developer's local validation catalog must only enter explicitly selected builds.
            if not file.is_dir() and file != package / "data/fault-catalog.pack":
                entries[file.relative_to(ROOT).as_posix()] = (payload(file), 0o644)
    if any("/node_modules/" in file or file.endswith("/javascript/app.js") for file in entries):
        raise ValueError("The PP DATA source package must leave the BMW SDK to the head unit")
    icon_name = rhmi["entryPoints"][0]["icon"]
    icon = payload(package / "rhmiData/variantGroups/Common/images" / icon_name)
    return entries, icon_name, icon, metadata["mguRequires"]


def stage_repo(out, app_component, tool, release):
    """Stage files for the personal Store's existing main-branch source."""
    app_id = app_component["id"]
    app = out / "apps" / app_id
    if any(p.name != app_component["artifact"]["name"] for p in app.glob("*.tgz")):
        raise ValueError("Old app archive in Store staging. Use a fresh output directory.")
    app.mkdir(parents=True, exist_ok=True)
    metadata = {key: app_component[key] for key in
                ("id", "version", "title", "description", "mguHmi", "requires")}
    metadata["needs"] = app_component["mguNeeds"]
    (app / "app.json").write_bytes(json_bytes(metadata))
    filename = app_component["artifact"]["name"]
    shutil.copyfile(release / filename, app / filename)
    shutil.copyfile(release / app_component["icon"], app / "icon.png")

    tool_path = "native/" + tool["id"]
    tool_root = out / tool_path
    tool_root.mkdir(parents=True, exist_ok=True)
    manifest = dict(tool)
    manifest["files"] = []
    for entry in tool["files"]:
        relative = entry["path"]
        destination = tool_root / relative
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_bytes(payload(TOOL / entry["from"]))
        manifest["files"].append(dict(entry, **{"from": relative}))
    for key in ("units", "dropins"):
        for entry in tool[key]:
            destination = tool_root / entry["from"]
            destination.parent.mkdir(parents=True, exist_ok=True)
            destination.write_bytes(payload(TOOL / entry["from"]))
    (tool_root / "component.json").write_bytes(json_bytes(manifest))
    (tool_root / "README.md").write_bytes(payload(TOOL / "README.md"))

    scripts = out / "tools"
    scripts.mkdir(parents=True, exist_ok=True)
    for filename in ("store-fault-catalog.py", "prepare-fault-catalog.py"):
        shutil.copyfile(ROOT / "tools/dev" / filename, scripts / filename)
    repo = {
        "schema": 1,
        "apps": {
            "path": "apps/*",
            "build": {
                "python": "tools/store-fault-catalog.py",
                "args": ["{dir}/{id}@{version}.tgz"],
                "shared": ["tools/prepare-fault-catalog.py"],
                "network": [app_id],
            },
            "uninstallable": True,
        },
        "tools": [{"id": tool["id"], "path": tool_path}],
    }
    (out / "mgu-repo.json").write_bytes(json_bytes(repo))


def build(out, repo_out=None, fault_catalog=None):
    app = read_json(ROOT / "mgu-app.json")
    tool = read_json(TOOL / "component.json")
    app_entries, icon_name, icon, app_requires = app_payload(app)
    if fault_catalog is not None:
        converter = runpy.run_path(str(ROOT / "tools/dev/prepare-fault-catalog.py"))
        app_entries["package/data/fault-catalog.pack"] = (converter["catalog_bytes"](fault_catalog), 0o644)
    tool_entries = tool_payload(tool)
    out.mkdir(parents=True, exist_ok=True)
    app_archive = pack(out / f'{app["id"]}@{app["version"]}.tgz', app_entries)
    tool_archive = pack(out / f'{tool["id"]}@{tool["version"]}.tgz', tool_entries)
    (out / icon_name).write_bytes(icon)
    app_component = {
        "id": app["id"], "kind": "app", "version": app["version"], "title": "PP DATA",
        "description": "Live engine readings, fault diagnostics, and climate-bar shortcuts for iDrive 8. Open Engine to offer the PP DATA cluster widget after a normal head-unit start.",
        "build": "unit", "requires": app_requires, "mguNeeds": ["renderer"], "mguHmi": app["mguHmi"],
        "uninstallable": True, "icon": icon_name, "iconSha256": sha256(icon).hexdigest(),
        "artifact": app_archive,
    }
    tool_component = {key: tool[key] for key in ("id", "kind", "version", "title", "description",
                                                 "optional", "uninstallable", "mguHmi", "requires")}
    tool_component["artifact"] = tool_archive
    (out / "catalog.json").write_bytes(json_bytes({"schema": 2, "components": [app_component, tool_component]}))
    (out / "README.md").write_bytes(payload(TOOL / "README.md"))
    if repo_out is not None:
        stage_repo(repo_out, app_component, tool, out)
    for artifact in (app_archive, tool_archive):
        print(f'{artifact["sha256"]}  {artifact["name"]}')


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True, help="Directory for the two artifacts and the Store catalog")
    parser.add_argument("--repo-out", type=Path, help="Separate directory for a branch-source release tree")
    parser.add_argument("--fault-catalog", type=Path,
                        help="Include ECU definitions from a data-only catalog directory in the PP DATA app")
    args = parser.parse_args()
    build(args.out, args.repo_out, args.fault_catalog)
