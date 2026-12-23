import gzip
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import tarfile
import tempfile
import unittest
from unittest.mock import patch


SCRIPT = Path(__file__).resolve().parents[1] / "tools/dev/store-fault-catalog.py"
SPEC = importlib.util.spec_from_file_location("store_catalog", SCRIPT)
BUILD = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(BUILD)
PREFIX = "iteriodev_dtcscan@1.2.2/"


def archive_bytes(files):
    result = io.BytesIO()
    with gzip.GzipFile(filename="", fileobj=result, mode="wb", mtime=0) as compressed:
        with tarfile.open(fileobj=compressed, mode="w") as archive:
            for name, value in files:
                if isinstance(value, tarfile.TarInfo):
                    archive.addfile(value)
                    continue
                member = tarfile.TarInfo(name)
                member.size = len(value)
                member.mode = 0o644
                archive.addfile(member, io.BytesIO(value))
    return result.getvalue()


def table(mapping):
    return json.dumps(mapping).encode()


class StoreCatalogBuildTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        self.source = root / "pp_engine_preview@1.0.0.tgz"
        self.output = root / "output"
        self.output.mkdir()
        self.files = [
            ("mgu-app.json", b'{"tree":"package"}'),
            ("package/package.json", b'{"name":"pp_engine_preview","version":"1.0.0"}'),
            ("src/main.js", b"// PP DATA"),
        ]
        self.tables = [
            (PREFIX + "sgbd_index.json", table({"12 123456": "EngineA"})),
            (PREFIX + "unit_names.json", table({"EngineA": "Engine"})),
            (PREFIX + "dtc_texts.json", table({"12:112233": "Fixture correction"})),
            (PREFIX + "texts/EngineA.json", table({"112233": "Fixture engine code"})),
        ]
        self.source.write_bytes(archive_bytes(self.files))

    def build(self, reference):
        with patch.object(BUILD, "download_reference", return_value=reference):
            return BUILD.provision(self.source, self.output)

    def test_only_fault_data_enters_archive_and_output_is_reproducible(self):
        reference = archive_bytes(self.tables + [
            ("src/main.js", b"throw Error('other app');"),
            (PREFIX + "renderer/texts/EngineA.json", b"invalid"),
            (PREFIX + "texts/../../untrusted", b"unwanted"),
            (PREFIX + "texts/EngineA.json.bak", b"stale"),
        ])
        target = self.build(reference)
        self.assertEqual(list(self.output.iterdir()), [target])
        first = target.read_bytes()
        self.assertEqual(self.build(reference).read_bytes(), first)
        with tarfile.open(target) as archive:
            self.assertEqual(archive.getnames(), [name for name, _ in self.files] + [BUILD.CATALOG_PATH])
            for name, content in self.files:
                self.assertEqual(archive.extractfile(name).read(), content)
                self.assertEqual(archive.getmember(name).mode, 0o644)
            pack = archive.extractfile(BUILD.CATALOG_PATH).read()
        clean = self.output.parent / "tables"
        (clean / "texts").mkdir(parents=True)
        for name, content in self.tables:
            (clean / name.removeprefix(PREFIX)).write_bytes(content)
        self.assertEqual(pack, BUILD.PREPARE["catalog_bytes"](clean))

        self.source.write_bytes(first)
        with patch.object(BUILD.urllib.request, "urlopen", side_effect=AssertionError("Unexpected network access")):
            self.assertEqual(BUILD.provision(self.source, self.output).read_bytes(), first)

    def test_missing_data_duplicate_and_link_fail_atomically(self):
        target = self.build(archive_bytes(self.tables))
        previous = target.read_bytes()
        symlink = tarfile.TarInfo(PREFIX + "texts/EngineA.json")
        symlink.type = tarfile.SYMTYPE
        symlink.linkname = "sgbd_index.json"
        for label, files in [
            ("missing texts", self.tables[:-1]),
            ("missing corrections", [entry for entry in self.tables if "dtc_texts" not in entry[0]]),
            ("duplicate table", self.tables + [self.tables[-1]]),
            ("link", self.tables[:-1] + [(symlink.name, symlink)]),
        ]:
            with self.subTest(label), self.assertRaises(ValueError):
                self.build(archive_bytes(files))
            self.assertEqual(list(self.output.iterdir()), [target])
            self.assertEqual(target.read_bytes(), previous)

    def test_bad_private_pack_and_network_failure_leave_output_empty(self):
        for pack in (b"", b"MGUPACK1\x03\x00\x00\x00bad"):
            self.source.write_bytes(archive_bytes(self.files + [(BUILD.CATALOG_PATH, pack)]))
            with self.assertRaises((ValueError, BUILD.zlib.error)):
                BUILD.provision(self.source, self.output)
            self.assertEqual(list(self.output.iterdir()), [])
        self.source.write_bytes(archive_bytes(self.files))
        with patch.object(BUILD.urllib.request, "urlopen", side_effect=OSError("offline")), self.assertRaises(OSError):
            BUILD.provision(self.source, self.output)
        self.assertEqual(list(self.output.iterdir()), [])

    def test_pinned_download_rejects_wrong_size_or_digest(self):
        with patch.object(BUILD, "REFERENCE_SIZE", 3), patch.object(BUILD, "REFERENCE_SHA256", hashlib.sha256(b"abc").hexdigest()):
            for body in [b"a", b"abcd", b"abd"]:
                with self.subTest(body), patch.object(BUILD.urllib.request, "urlopen", return_value=io.BytesIO(body)), self.assertRaises(ValueError):
                    BUILD.download_reference()
            with patch.object(BUILD.urllib.request, "urlopen", return_value=io.BytesIO(b"abc")) as opened:
                self.assertEqual(BUILD.download_reference(), b"abc")
            opened.assert_called_once_with(BUILD.REFERENCE_URL, timeout=60)


if __name__ == "__main__":
    unittest.main()
