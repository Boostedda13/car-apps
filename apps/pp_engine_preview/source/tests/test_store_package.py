import gzip
import hashlib
import json
from pathlib import Path
import runpy
import tarfile
import tempfile
import unittest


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
            app, companion = catalog["components"]
            self.assertEqual(catalog["schema"], 2)
            self.assertEqual((app["id"], app["version"]), (source["id"], source["version"]))
            self.assertEqual((companion["id"], companion["version"]), (tool_source["id"], tool_source["version"]))
            self.assertEqual(app["mguHmi"], ["ID8"])
            self.assertEqual(app["requires"][companion["id"]], companion["version"])
            for component in (app, companion):
                artifact = component["artifact"]
                data = (artifacts / artifact["name"]).read_bytes()
                self.assertEqual(len(data), artifact["size"])
                self.assertEqual(hashlib.sha256(data).hexdigest(), artifact["sha256"])

            listing = read_json(store / "mgu-repo.json")
            self.assertEqual(listing["apps"]["path"], "apps/*")
            tool, = listing["tools"]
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
                for module in ("fault-catalog.js", "fault-meanings.js", "fault-variant-meanings.js",
                               "fault-public-codes.json", "fault-public-codes.LICENSE", "fault-pack.js"):
                    self.assertIn(f"package/data/{module}", members)
                self.assertIn(b"MIT License", archive.extractfile("package/data/fault-public-codes.LICENSE").read())
                self.assertFalse(any("fault-texts" in name or "dtc_db" in name for name in members))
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
                packed_icon = "package/rhmiData/variantGroups/Common/images/" + app["icon"]
                self.assertEqual(archive.extractfile(packed_icon).read(), icon)
                for name in members:
                    self.assertTrue(name == "mgu-app.json" or name.startswith(("package/", "src/")), name)
                    self.assertFalse({"tests", "fixtures"}.intersection(Path(name).parts), name)
                    self.assertNotIn("/node_modules/", name)
                    self.assertFalse(name.endswith("/javascript/app.js"), name)

            with tarfile.open(artifacts / companion["artifact"]["name"], "r:gz") as archive:
                members = archive.getnames()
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
                self.assertFalse(any("/kit/fonts/" in name for name in members))
                self.assertFalse(any("/shift-artwork" in name for name in members))

            tool_dir = store / tool["path"]
            staged_tool = read_json(tool_dir / "component.json")
            self.assertEqual(staged_tool["version"], companion["version"])
            self.assertEqual(staged_tool["requires"], companion["requires"])
            self.assertEqual(staged_tool["dropins"], [{"unit": "mgu-render.service", "name": "pp-data-overlays.conf",
                                                      "from": "systemd/pp-data-overlays.conf"}])
            self.assertEqual((tool_dir / staged_tool["dropins"][0]["from"]).read_text().splitlines(), registration)
            for entry in tool_source["files"]:
                self.assertEqual((tool_dir / entry["path"]).read_bytes(), (TOOL / entry["from"]).read_bytes())
            for entry in staged_tool["files"] + staged_tool["units"] + staged_tool["dropins"]:
                self.assertGreater((tool_dir / entry["from"]).stat().st_size, 0)


if __name__ == "__main__":
    unittest.main()
