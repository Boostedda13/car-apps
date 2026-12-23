#!/usr/bin/env python3
"""Build PP DATA's installable source archive with a local, offline fault catalog."""

import argparse
import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import re
import runpy
import shutil
import struct
import tarfile
import tempfile
import urllib.request
import zlib


REFERENCE_URL = ("https://raw.githubusercontent.com/IterioDev/car-apps/"
                 "7a460bda7968c686611cdcaaaa0db287e31d888d/apps/iteriodev_dtcscan/"
                 "iteriodev_dtcscan%401.2.2.tgz")
REFERENCE_SHA256 = "450b7d730fe549f554ba9811e8097cbb102b942cacc2b2d66ad900e725b4c676"
REFERENCE_SIZE = 2_791_101
TABLE = re.compile(r"iteriodev_dtcscan@1\.2\.2/(sgbd_index\.json|unit_names\.json|dtc_texts\.json|texts/[A-Za-z0-9_-]{1,64}\.json)")
CATALOG_PATH = "package/data/fault-catalog.pack"
PREPARE = runpy.run_path(str(Path(__file__).with_name("prepare-fault-catalog.py")))


def download_reference():
    with urllib.request.urlopen(REFERENCE_URL, timeout=60) as response:
        # Content-Length can be absent or inaccurate. Bound the actual body.
        data = response.read(REFERENCE_SIZE + 1)
    if len(data) != REFERENCE_SIZE or hashlib.sha256(data).hexdigest() != REFERENCE_SHA256:
        raise ValueError("Fault reference download is incomplete or differs from the pinned release")
    return data


def build_catalog(work):
    reference = download_reference()
    seen = set()
    (work / "texts").mkdir()
    with tarfile.open(fileobj=io.BytesIO(reference), mode="r|gz") as archive:
        for member in archive:
            match = TABLE.fullmatch(member.name)
            if not match:
                continue
            name = match[1]
            if name in seen or not member.isfile() or not 0 < member.size <= 1_048_576:
                raise ValueError(f"Invalid or duplicate reference table: {name}")
            seen.add(name)
            with archive.extractfile(member) as table, (work / name).open("xb") as destination:
                shutil.copyfileobj(table, destination)
    if "dtc_texts.json" not in seen:
        raise ValueError("Missing address-specific fault corrections")
    # The packer checks the identity index and requires one table per mapped variant.
    return PREPARE["catalog_bytes"](work)


def check_bundled_pack(data):
    """Read the same bounded sections as the deployed Node reader before passing a private build through."""
    def section(raw):
        decoder = zlib.decompressobj(-zlib.MAX_WBITS)
        decoded = decoder.decompress(raw, PREPARE["MAX_JSON"] + 1)
        if len(decoded) > PREPARE["MAX_JSON"] or not decoder.eof or decoder.unused_data:
            raise ValueError("Invalid section in the bundled fault catalog")
        table = json.loads(decoded)
        if not isinstance(table, dict):
            raise ValueError("Invalid table in the bundled fault catalog")
        return table

    if len(data) < 12 or data[:8] != b"MGUPACK1":
        raise ValueError("Invalid bundled fault catalog header")
    size, = struct.unpack_from("<I", data, 8)
    start = 12 + size
    if not 0 < size <= PREPARE["MAX_PART"] or start > len(data):
        raise ValueError("Invalid bundled fault catalog index length")
    files = section(data[12:start]).get("files")
    if not isinstance(files, dict) or not {"sgbd_index.json", "unit_names.json"} <= files.keys():
        raise ValueError("Invalid bundled fault catalog index")
    for entry in files.values():
        if not isinstance(entry, list) or len(entry) != 2 or not all(type(n) is int for n in entry):
            raise ValueError("Invalid bundled fault catalog offset")
        offset, length = entry
        if offset < 0 or not 0 < length <= PREPARE["MAX_PART"] or start + offset + length > len(data):
            raise ValueError("Bundled fault catalog section is out of bounds")
        section(data[start + offset:start + offset + length])


def provision(source, out_dir):
    source = Path(source)
    out_dir = Path(out_dir)
    target = out_dir / source.name
    if not source.is_file() or source.suffix != ".tgz" or not out_dir.is_dir():
        raise ValueError("Expected a PP DATA source .tgz and an existing MGU_OUT directory")
    with tempfile.TemporaryDirectory(dir=out_dir, prefix=".pp-catalog-") as temp:
        work = Path(temp)
        result = work / "app.tgz"
        with tarfile.open(source, "r:gz") as original:
            members = original.getmembers()
            names = [member.name for member in members]
            if len(set(names)) != len(names) or "mgu-app.json" not in names or "package/package.json" not in names:
                raise ValueError("Invalid or duplicate entries in PP DATA source archive")
            if CATALOG_PATH in names:
                existing = original.getmember(CATALOG_PATH)
                if not existing.isfile() or not 0 < existing.size <= PREPARE["MAX_FILE"]:
                    raise ValueError("Invalid bundled fault catalog")
                with original.extractfile(existing) as bundled:
                    check_bundled_pack(bundled.read())
                shutil.copyfile(source, result)
            else:
                data = build_catalog(work)
                with result.open("wb") as output, gzip.GzipFile(filename="", fileobj=output, mode="wb", mtime=0) as compressed:
                    with tarfile.open(fileobj=compressed, mode="w", format=tarfile.USTAR_FORMAT) as enriched:
                        for member in members:
                            if member.isfile():
                                with original.extractfile(member) as payload:
                                    enriched.addfile(member, payload)
                            elif member.isdir():
                                enriched.addfile(member)
                            else:
                                raise ValueError(f"Unexpected PP DATA source member type: {member.name}")
                        catalog = tarfile.TarInfo(CATALOG_PATH)
                        catalog.mode = 0o644
                        catalog.size = len(data)
                        enriched.addfile(catalog, io.BytesIO(data))
        os.replace(result, target)
    return target


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path, help="PP DATA source .tgz from its Store folder")
    args = parser.parse_args()
    try:
        target = provision(args.source, os.environ["MGU_OUT"])
    except (KeyError, OSError, EOFError, ValueError, tarfile.TarError, zlib.error) as error:
        parser.exit(1, f"PP DATA fault catalog build failed: {error}\n")
    print(f"Prepared {target.name} with an offline fault catalog")


if __name__ == "__main__":
    main()
