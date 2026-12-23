import json
from pathlib import Path
import random
import runpy
import struct
import tempfile
import unittest
import zlib


PREPARE = runpy.run_path(str(Path(__file__).resolve().parents[1] / "tools/dev/prepare-fault-catalog.py"))


class FaultCatalogPreparationTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        (self.root / "texts").mkdir()
        self.identities = {"0a:000001": "test-Unit", "0B 000002": "test-Unit"}
        self.json("sgbd_index.json", self.identities)
        self.json("unit_names.json", {"test-Unit": "Test unit"})
        self.json("texts/test-Unit.json", {"ab0101": "Shared definition", "FF0022": "Second definition"})
        self.json("dtc_texts.json", {"0a:ab0101": "Module-specific correction"})

    def json(self, name, data):
        (self.root / name).write_text(json.dumps(data), encoding="utf-8")

    def read_sections(self, pack):
        self.assertEqual(pack[:8], b"MGUPACK1")
        self.assertLessEqual(len(pack), 16 * 1024 * 1024)
        length, = struct.unpack("<I", pack[8:12])
        start = 12 + length

        def inflate(part):
            self.assertLessEqual(len(part), 48 * 1024)
            raw = zlib.decompress(part, -15)
            self.assertLessEqual(len(raw), 320 * 1024)
            return json.loads(raw)

        index = inflate(pack[12:start])
        sections = {name: inflate(pack[start + pos:start + pos + size])
                    for name, (pos, size) in index["files"].items()}
        return index["split"], sections

    def test_one_shared_variant_and_separate_address_corrections(self):
        # Irrelevant files in the input (even similarly named programs) are never opened.
        (self.root / "main.js").write_text("throw new Error('not data');")
        pack = PREPARE["catalog_bytes"](self.root)
        split, sections = self.read_sections(pack)
        self.assertEqual(split, {})
        self.assertEqual(sections, {
            "pp_catalog.json": {"schema": 1, "precedence": "addressOverridesFirst"},
            "sgbd_index.json": {"0A 000001": "test-Unit", "0B 000002": "test-Unit"},
            "unit_names.json": {"test-Unit": "Test unit"},
            "dtc_texts.json": {"0A:AB0101": "Module-specific correction"},
            "texts/test-Unit.json": {"AB0101": "Shared definition", "FF0022": "Second definition"},
            "tables/unidentified/0A.json": {"AB0101": "Shared definition", "FF0022": "Second definition"},
            "tables/unidentified/0B.json": {"AB0101": "Shared definition", "FF0022": "Second definition"},
        })
        self.json("sgbd_index.json", dict(reversed(list(self.identities.items()))))
        self.assertEqual(PREPARE["catalog_bytes"](self.root), pack)
        (self.root / "dtc_texts.json").unlink()
        _, sections = self.read_sections(PREPARE["catalog_bytes"](self.root))
        self.assertNotIn("dtc_texts.json", sections)

    def test_missing_identity_requires_agreement_from_every_variant_at_that_address(self):
        identities = {"0A 000001": "A", "0A 000002": "B", "0A 000003": "B", "0B 000001": "C",
                      "0C 000004": "A", "0C 000005": "C"}
        self.json("sgbd_index.json", identities)
        self.json("unit_names.json", {"A": "First variant", "B": "Second variant", "C": "Third variant"})
        (self.root / "texts/test-Unit.json").unlink()
        self.json("texts/A.json", {"000001": "Shared meaning", "000002": "Only in A",
                                   "000003": "One meaning", "000004": "Reserved 1", "000005": "N/A",
                                   "000006": "Unknown fault", "000007": "No description available",
                                   "000008": "unbekannter Fehlerort", "000009": "Reserve_Vorhalt",
                                   "00000A": "Reserve2-CAN-Bus - real communication fault",
                                   "00000B": "Reserved from IHKA25"})
        self.json("texts/B.json", {"000001": "Shared meaning", "000003": "Other meaning", "000004": "Reserved 1",
                                   "000005": "N/A", "000006": "Unknown fault", "000007": "No description available",
                                   "000008": "unbekannter Fehlerort", "000009": "Reserve_Vorhalt",
                                   "00000A": "Reserve2-CAN-Bus - real communication fault",
                                   "00000B": "Reserved from IHKA25"})
        self.json("texts/C.json", {"000001": "Different ECU", "000002": "Not A"})
        _, sections = self.read_sections(PREPARE["catalog_bytes"](self.root))
        self.assertEqual(sections["tables/unidentified/0A.json"], {
            "000001": "Shared meaning", "00000A": "Reserve2-CAN-Bus - real communication fault",
            "00000B": "Reserved from IHKA25"})
        self.assertEqual(sections["tables/unidentified/0B.json"], {"000001": "Different ECU", "000002": "Not A"})
        self.assertNotIn("tables/unidentified/0C.json", sections)
        self.assertEqual(sections["texts/A.json"]["000003"], "One meaning")
        self.assertEqual(sections["texts/B.json"]["000003"], "Other meaning")

    def test_prefix_sharding_for_raw_and_compressed_size_limits(self):
        # Mostly repeated text first exceeds the inflated limit. Independently,
        # the incompressible overrides exceed the compressed limit while well below 320 KiB.
        variant = {f"{prefix}{n:04X}": "Synthetic row " * 12
                   for prefix in ("AB", "CD") for n in range(1200)}
        random_bytes = random.Random(2026)
        overrides = {f"{address}:{n:06X}": f"{random_bytes.getrandbits(512):0128x}"
                     for address in ("0A", "0B") for n in range(450)}
        self.json("texts/test-Unit.json", variant)
        self.json("dtc_texts.json", overrides)
        split, sections = self.read_sections(PREPARE["catalog_bytes"](self.root))
        self.assertEqual(split, {"dtc_texts.json": True, "texts/test-Unit.json": True,
                                 "tables/unidentified/0A.json": True, "tables/unidentified/0B.json": True})
        for name, table in (("texts/test-Unit.json", variant), ("dtc_texts.json", overrides)):
            self.assertNotIn(name, sections)
            for key, value in table.items():
                self.assertEqual(sections[name + "#" + key[:2]][key], value)

    def test_invalid_input_never_replaces_existing_pack(self):
        destination = self.root / "saved/catalog.pack"
        PREPARE["write_pack"](self.root, destination)
        previous = destination.read_bytes()
        original = self.root / "texts/test-Unit.json"
        cases = (
            ("empty catalog", "sgbd_index.json", "{}"),
            ("missing table", "texts/test-Unit.json", None),
            ("unsupported value", "texts/test-Unit.json", '{"AB0101":{"text":"hi"}}'),
            ("invalid DTC", "texts/test-Unit.json", '{"0101":"wrong width"}'),
            ("collision", "texts/test-Unit.json", '{"AA0001":"first","aa0001":"second"}'),
            ("duplicate", "dtc_texts.json", '{"00:123456":"first","00:123456":"second"}'),
            ("unmapped table", "texts/unmapped.json", '{"AA0001":"extra"}'),
            ("traversal", "sgbd_index.json", '{"AA 123456":"../test-Unit"}'),
            ("oversized prefix", "texts/test-Unit.json", json.dumps({"AA0001": "x" * (320 * 1024)})),
        )
        for case, name, text in cases:
            with self.subTest(case):
                file = self.root / name
                before = file.read_bytes() if file.exists() else None
                if text is None:
                    file.unlink()
                else:
                    file.write_text(text)
                with self.assertRaises(ValueError):
                    PREPARE["write_pack"](self.root, destination)
                self.assertEqual(destination.read_bytes(), previous)
                if before is None:
                    file.unlink()
                else:
                    file.write_bytes(before)
        original.unlink()
        original.symlink_to(destination)
        with self.assertRaises(ValueError):
            PREPARE["write_pack"](self.root, destination)
        self.assertEqual(destination.read_bytes(), previous)


if __name__ == "__main__":
    unittest.main()
