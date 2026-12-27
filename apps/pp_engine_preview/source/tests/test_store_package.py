import gzip
import hashlib
import json
from pathlib import Path
import posixpath
import re
import runpy
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest
import xml.etree.ElementTree as ET


ROOT = Path(__file__).resolve().parents[1]
TOOL = ROOT / "tools/pp-data-overlays"


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


class StorePackageTest(unittest.TestCase):
    def test_store_build_stages_matching_runtime_packages(self):
        build = runpy.run_path(str(TOOL / "build.py"))["build"]
        source = read_json(ROOT / "mgu-app.json")
        tool_source = read_json(TOOL / "component.json")
        with tempfile.TemporaryDirectory(prefix="pp-data-store-test-") as directory:
            artifacts = Path(directory) / "artifacts"
            store = Path(directory) / "store"
            build(artifacts, repo_out=store)

            catalog = read_json(artifacts / "catalog.json")
            app, companion, diagnostics, widget_tool = catalog["components"]
            self.assertEqual(catalog["schema"], 2)
            self.assertEqual((app["id"], app["version"]), (source["id"], source["version"]))
            self.assertEqual((companion["id"], companion["version"]), (tool_source["id"], tool_source["version"]))
            self.assertEqual(app["mguHmi"], ["ID8"])
            self.assertEqual(app["requires"][companion["id"]], companion["version"])
            self.assertEqual(companion["requires"]["cluster-render"], "0.11.0")
            for component in (app, companion, diagnostics, widget_tool):
                artifact = component["artifact"]
                data = (artifacts / artifact["name"]).read_bytes()
                self.assertEqual(len(data), artifact["size"])
                self.assertEqual(hashlib.sha256(data).hexdigest(), artifact["sha256"])

            listing = read_json(store / "mgu-repo.json")
            self.assertEqual(listing["apps"]["path"], "apps/*")
            recipe = listing["apps"]["build"]
            self.assertEqual(recipe["args"], ["{dir}/{id}@{version}.tgz"])
            self.assertEqual(recipe["network"], [app["id"]])
            self.assertEqual(recipe["shared"], ["tools/prepare-fault-catalog.py"])
            self.assertEqual(recipe["python"], "tools/store-fault-catalog.py")
            for script in [recipe["python"], *recipe["shared"]]:
                self.assertEqual((store / script).read_bytes(), (ROOT / "tools/dev" / Path(script).name).read_bytes())
            tool, reader, widget_entry = listing["tools"]
            # Paired IPC tests intentionally combine archives. Validate local
            # imports in isolation first so a sibling cannot mask missing files.
            for entry in listing["tools"]:
                directory = store / entry["path"]
                files = read_json(directory / "component.json")["files"]
                paths = {item["path"] for item in files}
                self.assertEqual(len(paths), len(files))
                for module in paths:
                    if not module.endswith(".js"):
                        continue
                    text = (directory / module).read_text(encoding="utf-8")
                    for name in re.findall(r"""require\(['"](\.[^'"]+)['"]\)""", text):
                        dep = posixpath.normpath(posixpath.join(posixpath.dirname(module), name))
                        self.assertTrue(dep in paths or dep + ".js" in paths, (entry["id"], module, dep))
            self.assertEqual(reader["id"], "pp-data-diagnostics")
            self.assertEqual(widget_entry["id"], "pp-data-widgets")
            self.assertEqual(widget_tool["id"], widget_entry["id"])
            self.assertEqual(widget_tool["requires"]["cluster-render"], companion["requires"]["cluster-render"])
            for parent in [app, companion]:
                self.assertEqual(parent["requires"][widget_entry["id"]], widget_tool["version"])
            for parent in [app, companion, widget_tool]:
                self.assertEqual(parent["requires"][reader["id"]], diagnostics["version"])
            root = store / reader["path"]
            with tarfile.open(artifacts / diagnostics["artifact"]["name"], "r:gz") as archive:
                spec = read_json(root / "component.json")
                self.assertEqual(spec["version"], diagnostics["version"])
                self.assertFalse(spec.get("units"))
                self.assertIn("files/tools/pp-data-overlays/diagnostic-reader.js", archive.getnames())
                for entry in spec["files"]:
                    self.assertEqual(archive.extractfile("files/" + entry["path"]).read(), (root / entry["from"]).read_bytes())
            self.assertEqual(tool["id"], companion["id"])
            app_dir = store / "apps" / app["id"]
            staged_app = read_json(app_dir / "app.json")
            self.assertEqual(staged_app["version"], app["version"])
            self.assertEqual(staged_app["requires"], app["requires"])
            app_archive = app_dir / app["artifact"]["name"]
            self.assertEqual(app_archive.read_bytes(), (artifacts / app_archive.name).read_bytes())
            self.assertEqual(app["icon"], "PP.png")
            icon = (artifacts / app["icon"]).read_bytes()
            self.assertEqual(hashlib.sha256(icon).hexdigest(), app["iconSha256"])
            self.assertEqual((app_dir / "icon.png").read_bytes(), icon)
            with tarfile.open(app_archive, "r:gz") as archive:
                members = archive.getnames()
                self.assertIn("mgu-app.json", members)
                self.assertIn("src/main.js", members)
                self.assertIn("package/renderer/tab-controls.js", members)
                self.assertIn("package/data/shift-settings.js", members)
                self.assertIn("package/renderer/shift-light-settings.js", members)
                self.assertIn("package/data/settings-recovery-client.js", members)
                self.assertIn("package/data/settings-store.js", members)
                self.assertIn("package/data/shift-encouragement.js", members)
                self.assertIn("package/renderer/shift-artwork.js", members)
                for asset in ("performance-widget.js", "wordmark.js", "wordmark.gz", "widget-icons.gz"):
                    self.assertNotIn("package/renderer/" + asset, members)
                for module in ("fault-catalog.js", "fault-meanings.js", "fault-variant-meanings.js",
                               "fault-public-codes.json", "fault-public-codes.LICENSE", "fault-bulletin-labels.json",
                               "fault-pack.js", "fault-unit-names.js"):
                    self.assertIn(f"package/data/{module}", members)
                self.assertIn(b"MIT License", archive.extractfile("package/data/fault-public-codes.LICENSE").read())
                self.assertFalse(any("fault-texts" in name or "dtc_db" in name for name in members))
                self.assertNotIn("package/data/fault-catalog.pack", members)
                frames = {f"package/renderer/shift-artwork/{i}.rgba.gz" for i in range(1, 9)}
                self.assertEqual({name for name in members if name.startswith("package/renderer/shift-artwork/")}, frames)
                frame_hashes = set()
                for name in frames:
                    pixels = gzip.decompress(archive.extractfile(name).read())
                    self.assertEqual(len(pixels), 384 * 384 * 4, name)
                    frame_hashes.add(hashlib.sha256(pixels).digest())
                self.assertEqual(len(frame_hashes), len(frames), "Each step has its own artwork")
                self.assertIn("package/renderer/kit/fonts/label.json", members)
                rhmi = json.load(archive.extractfile("package/rhmiData/application.json"))["application"]
                self.assertEqual(rhmi["entryPoints"][0]["icon"], app["icon"])
                id8 = "package/rhmiData/uiDescriptions/ID8/"
                components = json.load(archive.extractfile(id8 + "uiDescription.json"))["containers"]["1"]["components"]
                slots = {int(key): button["name"] for key, button in components.items()
                         if button["name"].startswith("CONTROL_")}
                # Keep the native state bounded even when hundreds of modules respond.
                self.assertEqual(slots, {100 + i: f"CONTROL_{i}" for i in range(64)})
                xml = ET.parse(archive.extractfile(id8 + "application.xml"))
                native_ids = [node.attrib["id"] for node in xml.iter()
                              if node.tag in ("layoutGroup", "component", "container")]
                self.assertEqual(len(native_ids), len(set(native_ids)))
                native = {int(node.attrib["id"]): node for node in xml.findall(".//component")}
                for key in slots:
                    self.assertEqual(native[key].attrib["type"], "button")
                    self.assertEqual({prop.attrib["id"]: prop.attrib["value"] for prop in native[key].findall("property")},
                                     {"2": "0", "3": "3"})
                packed_icon = "package/rhmiData/variantGroups/Common/images/" + app["icon"]
                self.assertEqual(archive.extractfile(packed_icon).read(), icon)
                for name in members:
                    self.assertTrue(name == "mgu-app.json" or name.startswith(("package/", "src/")), name)
                    self.assertFalse({"tests", "fixtures"}.intersection(Path(name).parts), name)
                    self.assertNotIn("/node_modules/", name)
                    self.assertFalse(name.endswith("/javascript/app.js"), name)

            with tarfile.open(artifacts / companion["artifact"]["name"], "r:gz") as archive:
                members = archive.getnames()
                packed_tool = json.load(archive.extractfile("component.json"))
                self.assertEqual(packed_tool["requires"], companion["requires"])
                self.assertEqual(packed_tool["activate"], ["node", "tools/pp-data-overlays/activate.js"])
                self.assertEqual(archive.extractfile("files/tools/pp-data-overlays/activate.js").read(), (TOOL / "activate.js").read_bytes())
                widgets = [
                    ("ppdata", "PP DATA", 43204328, "0x4d4755505044",
                     "8bba7b5cf29f5b864fae4f32a38609f11e7a7d3cfd59080a814b0474a937fd36"),
                    ("ppfuel", "PP FUEL", 43204329, "0x4d4755505046",
                     "7b2cbebfddd13f2ef8c374c506edf39249b63a67f47ebe624b1d8ec169830d0d"),
                    ("ppboost", "PP BOOST", 43204330, "0x4d4755505042",
                     "2e71afba4277260d38fe0a51d4b7277e12bf83165cc62b85b6d3fc79a39074ac"),
                    ("ppheat", "PP HEAT", 43204331, "0x4d4755505048",
                     "094a607d29c45592e15ccc7d64a844ab842b58fc0638b528370ae760d1e142a9"),
                    ("ppknock", "PP KNOCK", 43204332, "0x4d475550504b",
                     "e0a446a586fd278d710bc5cc3ea290a4b2b81065b6a14acbc20940c8126a3788"),
                    ("pppull", "PP PULL", 43204333, "0x4d4755505050",
                     "c83cc0af59486209c67ab4fda671ea1018fe30d635ce9f37f6e2ae62b62b8a25"),
                ]
                for target, title, content, scene, digest in widgets:
                    widget_path = f"cluster-render.d/{target}.conf"
                    widget_file = archive.getmember("files/" + widget_path)
                    widget = archive.extractfile(widget_file).read()
                    # The renderer reports only loaded paths, so changed registrations need new filenames.
                    self.assertEqual(hashlib.sha256(widget).hexdigest(), digest,
                                     "Version the widget filename and activation check when registration changes")
                    self.assertEqual(widget_file.mode, 0o644)
                    self.assertEqual(widget_file.uid, 0)
                    self.assertIn({"path": widget_path, "mode": "0644", "sha256": digest}, packed_tool["files"])
                    lines = widget.decode().splitlines()
                    self.assertIn(f"id8_targets += {target}", lines)
                    self.assertIn(f"id8_scene_ids_allowed += {scene}", lines)
                    self.assertIn(f"id8_{target}_scene_id = {scene}", lines)
                    self.assertIn(f"id8_{target}_content = {content}", lines)
                    self.assertIn(f"id8_{target}_description = {title}", lines)
                    self.assertIn(f"id8_{target}_focus = 0", lines)
                    self.assertFalse(any(line.startswith(f"id8_{target}_layouts") for line in lines))
                self.assertNotIn("cluster-render.service", packed_tool["restart"])
                for name in members:
                    self.assertFalse({"tests", "fixtures"}.intersection(Path(name).parts), name)
                self.assertIn("files/tools/pp-data-overlays/strip.js", members)
                # The vehicle workers inherit this service's identity. BMW's root SOME/IP
                # policy expects both UID and primary GID 0.
                unit = archive.extractfile("units/pp-data-overlays.service").read().decode().splitlines()
                self.assertIn("User=root", unit)
                self.assertTrue(all(line == "Group=root" for line in unit if line.startswith("Group=")))
                self.assertEqual(archive.extractfile("files/tools/pp-data-overlays/iterio-seats.js").read(),
                                 (TOOL / "iterio-seats.js").read_bytes())
                self.assertFalse(any("/seat-trim-" in name for name in members))
                # Installed units may still have a saved background. No runtime module should load it.
                for name in members:
                    if name.startswith("files/") and name.endswith(".js"):
                        self.assertNotIn(b"seat-background.bin", archive.extractfile(name).read(), name)
                dropin = "dropins/mgu-render.service.d/pp-data-overlays.conf"
                self.assertEqual([name for name in members if name.startswith("dropins/mgu-render.service.d/")], [dropin])
                registration = archive.extractfile(dropin).read().decode().splitlines()
                command, = (line for line in registration if line.startswith("ExecStart=/"))
                self.assertLess(registration.index("ExecStart="), registration.index(command))
                assignment, = (arg for arg in command.split() if arg.startswith("overlay_apps="))
                self.assertEqual(set(assignment.split("=", 1)[1].split(",")), {"iteriodev-overlays", "pp-data-overlays"})
                self.assertIn("files/tools/pp-data-overlays/climate-worker.js", members)
                self.assertIn("files/tools/pp-data-overlays/navigation-worker.js", members)
                self.assertIn("files/tools/pp-data-overlays/settings-recovery.js", members)
                self.assertIn("files/tools/pp-data-overlays/m-mode.js", members)
                self.assertIn("files/tools/pp-data-overlays/m-mode-transport.js", members)
                self.assertIn("files/tools/pp-data-overlays/m-mode-worker.js", members)
                self.assertIn("files/package/data/shift-settings.js", members)
                self.assertIn("files/tools/pp-data-overlays/shift-lights.js", members)
                self.assertIn("files/tools/pp-data-overlays/shift-renderer.js", members)
                self.assertIn("files/tools/pp-data-overlays/shift-worker.js", members)
                self.assertEqual(archive.extractfile("files/" + packed_icon).read(), icon)
                for font in ("label.json", "num.json", "value.json", "NOTICE"):
                    self.assertIn("files/package/renderer/kit/fonts/" + font, members)
                self.assertIn("files/tools/pp-data-overlays/widget-client.js", members)
                self.assertFalse(any("/shift-artwork/" in name or name.endswith(("/performance-widget.js", "/widget-icons.gz", "/widget.js"))
                                     for name in members))

            widget_root = store / widget_entry["path"]
            with tarfile.open(artifacts / widget_tool["artifact"]["name"], "r:gz") as archive:
                members = archive.getnames()
                spec = read_json(widget_root / "component.json")
                packed_widget = json.load(archive.extractfile("component.json"))
                for field in ("id", "version", "requires"):
                    self.assertEqual(spec[field], widget_tool[field])
                    self.assertEqual(spec[field], packed_widget[field])
                unit = "pp-data-widgets.service"
                self.assertEqual(packed_widget["restart"], [unit])
                self.assertEqual(packed_widget["enable"], [{"unit": unit, "target": "multi-user.target"}])
                self.assertEqual(packed_widget["units"], [{"name": unit}])
                service = archive.extractfile("units/" + unit).read()
                self.assertEqual(service, (widget_root / "systemd" / unit).read_bytes())
                for setting in ("User=root", "RuntimeDirectory=pp-data-widgets", "RuntimeDirectoryMode=0700",
                                "UMask=0077", "Restart=on-failure", "RequiresMountsFor=/var/opt",
                                "ExecStart=/usr/bin/node /var/opt/pp-data-widgets/current/tools/pp-data-overlays/widget-service.js"):
                    self.assertIn(setting, service.decode().splitlines())
                self.assertNotIn("activate", packed_widget)
                self.assertFalse(any("cluster-render.d/" in name or "/strip.js" in name or "/widget-client.js" in name
                                     or "/widget-intake.js" in name for name in members))
                self.assertEqual({name for name in members if "/shift-artwork/" in name},
                                 {f"files/package/renderer/shift-artwork/{i}.rgba.gz" for i in range(1, 9)})
                for asset in ("performance-widget.js", "wordmark.js", "wordmark.gz", "widget-icons.gz"):
                    self.assertIn("files/package/renderer/" + asset, members)
                worker = archive.extractfile("files/tools/pp-data-overlays/widget-layer.js").read()
                self.assertIn(b"new ClusterRender('pp-data-widgets')", worker)
                for module in ("widget-service", "widget", "widget-worker", "widget-layer", "native-invoke",
                               "navigation-worker", "settings-recovery", "widget-settings"):
                    self.assertIn(f"files/tools/pp-data-overlays/{module}.js", members)
                for entry in spec["files"]:
                    self.assertEqual(archive.extractfile("files/" + entry["path"]).read(), (widget_root / entry["from"]).read_bytes())

            tool_dir = store / tool["path"]
            staged_tool = read_json(tool_dir / "component.json")
            self.assertEqual(staged_tool["activate"], packed_tool["activate"])
            self.assertEqual(staged_tool["version"], companion["version"])
            self.assertEqual(staged_tool["requires"], companion["requires"])
            self.assertEqual(staged_tool["dropins"], [{"unit": "mgu-render.service", "name": "pp-data-overlays.conf",
                                                      "from": "systemd/pp-data-overlays.conf"}])
            self.assertEqual((tool_dir / staged_tool["dropins"][0]["from"]).read_text().splitlines(), registration)
            for entry in tool_source["files"]:
                self.assertEqual((tool_dir / entry["path"]).read_bytes(), (TOOL / entry["from"]).read_bytes())
            for entry in staged_tool["files"] + staged_tool["units"] + staged_tool["dropins"]:
                self.assertGreater((tool_dir / entry["from"]).stat().st_size, 0)

    def test_no_old_or_nested_releases(self):
        builder = runpy.run_path(str(TOOL / "build.py"))
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            with self.assertRaisesRegex(ValueError, "Nested release"):
                builder["pack"](root / "new.tgz", {"package/old.tgz": (b"", 0o644)})
            app = root / "apps/pp_engine_preview"
            app.mkdir(parents=True)
            (app / "old.tgz").touch()
            with self.assertRaisesRegex(ValueError, "Old app archive"):
                builder["stage_repo"](root, {"id":"pp_engine_preview", "artifact":{"name":"new.tgz"}}, {}, root)

    def test_explicit_catalog_build_only_adds_data_to_pp_app(self):
        pack_name = "package/data/fault-catalog.pack"
        prepare = runpy.run_path(str(ROOT / "tools/dev/prepare-fault-catalog.py"))["catalog_bytes"]

        with tempfile.TemporaryDirectory(prefix="pp-data-catalog-store-test-") as directory:
            root = Path(directory)
            tables, artifacts, store = root / "tables", root / "artifacts", root / "store"
            (tables / "texts").mkdir(parents=True)
            for name, records in {
                "sgbd_index.json": {"0A 120001": "Example"},
                "unit_names.json": {"Example": "Synthetic test unit"},
                "dtc_texts.json": {"0A:AA0001": "Synthetic correction"},
                "texts/Example.json": {"AA0001": "Synthetic definition"},
            }.items():
                (tables / name).write_text(json.dumps(records), encoding="utf-8")
            (tables / "package.json").write_text('{"name":"test-scanner","main":"scanner.js"}')
            (tables / "scanner.js").write_text("throw new Error('scanner code must never run');")

            # A private pack left in a checkout must never leak into an ordinary build.
            shadow = root / "checkout"
            for folder in ("src", "package", "tools/pp-data-overlays", "tools/dev"):
                shutil.copytree(ROOT / folder, shadow / folder)
            shutil.copy2(ROOT / "mgu-app.json", shadow)
            (shadow / pack_name).write_bytes(b"stale private catalog")
            build_command = [sys.executable, str(shadow / "tools/pp-data-overlays/build.py"), "--out", str(artifacts)]
            subprocess.run(build_command, check=True, capture_output=True, text=True)
            app, companion, diagnostics, widget_tool = read_json(artifacts / "catalog.json")["components"]
            archive_path = artifacts / app["artifact"]["name"]
            with tarfile.open(archive_path, "r:gz") as archive:
                baseline = {member.name: hashlib.sha256(archive.extractfile(member).read()).digest()
                            for member in archive.getmembers()}
                self.assertNotIn(pack_name, baseline)

            subprocess.run(build_command + ["--repo-out", str(store), "--fault-catalog", str(tables)],
                           check=True, capture_output=True, text=True)
            bundled_app, bundled_tool, bundled_reader, bundled_widgets = read_json(artifacts / "catalog.json")["components"]
            self.assertEqual(bundled_tool, companion)
            self.assertEqual(bundled_reader, diagnostics)
            self.assertEqual(bundled_widgets, widget_tool)
            self.assertEqual(bundled_app["id"], app["id"])
            self.assertEqual(bundled_app["requires"], app["requires"])
            staged = store / "apps" / app["id"] / bundled_app["artifact"]["name"]
            self.assertEqual(staged.read_bytes(), archive_path.read_bytes())
            self.assertEqual(hashlib.sha256(staged.read_bytes()).hexdigest(), bundled_app["artifact"]["sha256"])
            with tarfile.open(staged, "r:gz") as archive:
                self.assertEqual(archive.getmember(pack_name).mode, 0o644)
                self.assertEqual(archive.extractfile(pack_name).read(), prepare(tables))
                remaining = {member.name: hashlib.sha256(archive.extractfile(member).read()).digest()
                             for member in archive.getmembers() if member.name != pack_name}
                self.assertEqual(remaining, baseline)


if __name__ == "__main__":
    unittest.main()
