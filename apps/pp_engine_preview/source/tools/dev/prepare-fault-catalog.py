#!/usr/bin/env python3
"""Build PP DATA's offline MGUPACK1 catalog from a locally supplied set of JSON tables."""

import argparse
import json
import os
from pathlib import Path
import re
import struct
import tempfile
import zlib

# The deployed Node reader must be able to inflate each section independently.
MAX_JSON = 320 * 1024
MAX_PART = 48 * 1024
MAX_FILE = 16 * 1024 * 1024
VARIANT = re.compile(r"[A-Za-z0-9_-]{1,64}")
IDENTITY = re.compile(r"[A-Fa-f0-9]{2}[ :][A-Fa-f0-9]{6}")
ADDRESS_CODE = re.compile(r"[A-Fa-f0-9]{2}:[A-Fa-f0-9]{6}")
CODE = re.compile(r"[A-Fa-f0-9]{6}")
PLACEHOLDER = re.compile(r"(?:no description\b.*|description unavailable\b.*|no (?:text|meaning|definition)|"
                         r"not available|n/?a|unknown(?: (?:fault(?: location)?|error|code))?|unbekannter Fehlerort|"
                         r"error|unused|reserve(?:d)?(?:\s+[0-9]+)?|reserve\s*-\s*reserve|reserve_vorhalt|reserve DTC|"
                         r"undefined|[-. /]+)[. ]*", re.IGNORECASE)


def read_table(path, key_pattern, allow_empty=False):
    if path.is_symlink() or not path.is_file():
        raise ValueError(f"Missing or invalid data file: {path}")

    def unique_keys(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError(f"Duplicate key {key!r} in {path}")
            result[key] = value
        return result

    try:
        table = json.loads(path.read_text(encoding="utf-8-sig"), object_pairs_hook=unique_keys)
    except (UnicodeError, json.JSONDecodeError) as error:
        raise ValueError(f"Invalid JSON in {path}: {error}") from error
    if not isinstance(table, dict) or (not allow_empty and not table):
        raise ValueError(f"Expected a {'nonempty ' if not allow_empty else ''}JSON object in {path}")
    result = {}
    for key, value in table.items():
        if not key_pattern.fullmatch(key) or not isinstance(value, str) or not value.strip():
            raise ValueError(f"Invalid entry {key!r} in {path}")
        if key_pattern is not VARIANT:
            key = key.upper()
        if key_pattern is IDENTITY:
            key = key.replace(":", " ")
        if key in result:
            raise ValueError(f"Duplicate normalized key {key!r} in {path}")
        result[key] = value
    return result


def compressed_section(table):
    raw = json.dumps(table, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
    if len(raw) > MAX_JSON:
        return None
    compressor = zlib.compressobj(level=9, wbits=-zlib.MAX_WBITS)
    compressed = compressor.compress(raw) + compressor.flush()
    return compressed if len(compressed) <= MAX_PART else None


def catalog_bytes(directory: Path) -> bytes:
    directory = Path(directory)
    identities = read_table(directory / "sgbd_index.json", IDENTITY)
    names = read_table(directory / "unit_names.json", VARIANT)
    variants = set(identities.values())
    for variant in sorted(variants):
        if not VARIANT.fullmatch(variant) or variant not in names:
            raise ValueError(f"Invalid or unnamed variant in sgbd_index.json: {variant!r}")
    texts = directory / "texts"
    if texts.is_symlink() or not texts.is_dir():
        raise ValueError(f"Missing or invalid texts directory: {texts}")
    filenames = {file.stem for file in texts.glob("*.json")}
    if filenames != variants:
        raise ValueError(f"Variant table mismatch: missing {sorted(variants - filenames)}, "
                         f"unmapped {sorted(filenames - variants)}")

    files, split = {}, {}
    stored_parts = {}
    payload = bytearray()

    def append(name, part):
        if part is None:
            raise ValueError(f"Catalog section exceeds the deployed reader's size limits: {name}")
        # When one variant serves several addresses, identical sections share the same bytes.
        if part in stored_parts:
            files[name] = stored_parts[part]
            return
        if len(payload) + len(part) > MAX_FILE:
            raise ValueError("Catalog exceeds the deployed reader's file size limit")
        files[name] = [len(payload), len(part)]
        stored_parts[part] = files[name]
        payload.extend(part)

    def add_table(name, table, shardable=False):
        part = compressed_section(table)
        if part is not None or not shardable:
            append(name, part)
            return
        # fault-pack.js selects a section by the first two hex digits of the
        # requested code (or the module address for an address-specific table).
        groups = {}
        for key, value in table.items():
            groups.setdefault(key[:2], {})[key] = value
        split[name] = True
        for prefix in sorted(groups):
            append(f"{name}#{prefix}", compressed_section(groups[prefix]))

    add_table("pp_catalog.json", {"schema": 1, "precedence": "addressOverridesFirst"})
    add_table("sgbd_index.json", identities)
    add_table("unit_names.json", names)
    overrides = directory / "dtc_texts.json"
    if overrides.exists() or overrides.is_symlink():
        add_table("dtc_texts.json", read_table(overrides, ADDRESS_CODE, allow_empty=True), shardable=True)
    addresses_by_variant = {variant: set() for variant in variants}
    for identity, variant in identities.items():
        addresses_by_variant[variant].add(identity[:2])
    agreed_by_address = {}
    for variant in sorted(variants):
        name = f"texts/{variant}.json"
        table = read_table(directory / name, CODE)
        add_table(name, table, shardable=True)
        for address in addresses_by_variant[variant]:
            if address in agreed_by_address:
                previous = agreed_by_address[address]
                agreed_by_address[address] = {key: value for key, value in previous.items()
                                               if table.get(key) == value}
            else:
                agreed_by_address[address] = {key: value for key, value in table.items()
                                               if not PLACEHOLDER.fullmatch(value.strip())}

    # These sections apply only when the ECU did not return a software identity.
    # A code absent from even one mapped variant at the address does not qualify.
    for address, agreed in sorted(agreed_by_address.items()):
        if agreed:
            add_table(f"tables/unidentified/{address}.json", agreed, shardable=True)

    index = compressed_section({"files": files, "split": split})
    if index is None:
        raise ValueError("Catalog directory exceeds the deployed reader's size limits")
    if 12 + len(index) + len(payload) > MAX_FILE:
        raise ValueError("Catalog exceeds the deployed reader's file size limit")
    return b"MGUPACK1" + struct.pack("<I", len(index)) + index + payload


def write_pack(directory, destination):
    content = catalog_bytes(directory)
    destination = Path(destination)
    destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=destination.parent, prefix=".fault-catalog-", delete=False) as output:
        try:
            output.write(content)
            output.flush()
            os.fsync(output.fileno())
            output.close()
            os.replace(output.name, destination)
        finally:
            Path(output.name).unlink(missing_ok=True)
    return len(content)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path, help="directory containing sgbd_index.json, unit_names.json and texts/")
    parser.add_argument("output", type=Path, help="destination .pack file")
    args = parser.parse_args()
    try:
        size = write_pack(args.directory, args.output)
    except (OSError, ValueError) as error:
        parser.exit(1, f"Fault catalog preparation failed: {error}\n")
    print(f"Wrote {size} bytes to {args.output}")


if __name__ == "__main__":
    main()
