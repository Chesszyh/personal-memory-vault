"""Vault-owned attachment paths and durable content deletion."""

from __future__ import annotations

import hashlib
import os
import re
import sqlite3
from contextlib import closing, contextmanager
from pathlib import Path


ASSET_ROOT = "assets/sha256"
DELETION_ROOT = "asset-deletions"
_SHA256 = re.compile(r"[0-9a-f]{64}")


def asset_path(sha256: str) -> Path:
    if not _SHA256.fullmatch(sha256):
        raise ValueError("invalid attachment digest")
    return Path(ASSET_ROOT) / sha256[:2] / sha256


def asset_deleted(vault: Path, sha256: str | None) -> bool:
    return bool(sha256 and _SHA256.fullmatch(sha256) and (vault / DELETION_ROOT / sha256).is_file())


def managed_zip(vault: Path, snapshot: str) -> Path | None:
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,159}", snapshot):
        return None
    root = vault / "evidence" / "zip"
    if (root / f"{snapshot}.zip-input.json").is_file():
        return root / snapshot
    return None


def is_managed_zip(vault: Path, root: Path, snapshot: str) -> bool:
    extraction = managed_zip(vault, snapshot)
    return extraction is not None and extraction in (root, root.parent)


def provider_raw_path(manifest_path: str) -> Path:
    path = Path(manifest_path)
    return Path("raw").joinpath(*path.parts[1:-1], path.stem)


def omitted_assets(vault: Path, entries, paths: set[str]) -> set[str]:
    return {entry["path"] for entry in entries if entry["path"] in paths
            and entry["kind"] == "file" and asset_deleted(vault, entry["sha256"])}


def omitted_zip_assets(vault: Path, root: Path, manifest: dict) -> set[str]:
    if not is_managed_zip(vault, root, manifest["source"]["id"]):
        return set()
    entries = manifest["entries"]
    return omitted_assets(vault, entries, {entry["path"] for entry in entries if entry["path"].endswith(".dat")})


def managed_attachment_copies(database: sqlite3.Connection, vault: Path, sha256: str) -> set[Path]:
    copies = set()
    rows = database.execute(
        """SELECT DISTINCT s.snapshot_key, src.kind, s.evidence_manifest_path,
                  ao.evidence_path, coalesce(fc.source_record_count, 0)
             FROM assets a JOIN asset_observations ao ON ao.asset_id=a.id
             JOIN snapshots s ON s.id=ao.snapshot_id
             JOIN sources src ON src.id=s.source_id
             LEFT JOIN source_file_coverage fc
               ON fc.snapshot_id=s.id AND fc.evidence_path=ao.evidence_path
            WHERE a.sha256=?""",
        (sha256,),
    )
    for snapshot, kind, manifest, name, source_records in rows:
        if source_records:
            continue
        relative = Path(name)
        if relative.is_absolute() or ".." in relative.parts:
            raise ValueError("invalid archived attachment path")
        if kind != "chatgpt_official_export":
            copies.add(vault / provider_raw_path(manifest) / relative)
        else:
            extraction = managed_zip(vault, snapshot)
            if extraction is None or not extraction.is_dir():
                continue
            roots = [extraction, *(p for p in extraction.iterdir() if p.is_dir())]
            for root in roots:
                if (root / "conversations.json").is_file() or any(root.glob("conversations-*.json")):
                    copies.add(root / relative)
    return copies


@contextmanager
def archive_asset_writer(database_path: Path):
    with closing(sqlite3.connect(f"{database_path.as_uri()}?mode=rw", uri=True)) as database:
        # Import transactions also hold the archive write lock while publishing blobs.
        database.execute("BEGIN IMMEDIATE")
        yield database


def _sync_directory(path: Path) -> None:
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def delete_asset_content(database_path: Path, vault: Path, sha256: str) -> None:
    content = vault / asset_path(sha256)
    with archive_asset_writer(database_path) as database:
        row = database.execute("SELECT size_bytes FROM assets WHERE sha256=?", (sha256,)).fetchone()
        if row is None:
            raise FileNotFoundError("attachment is not indexed")
        copies = managed_attachment_copies(database, vault, sha256)
        verified = set()
        for path in copies | {content}:
            if not path.is_relative_to(vault) or path.resolve() != path:
                raise ValueError("invalid archived attachment path")
            if not path.exists():
                continue
            metadata = path.stat()
            if not path.is_file() or metadata.st_size != row[0]:
                raise ValueError("attachment file differs from the archive")
            inode = (metadata.st_dev, metadata.st_ino)
            if inode not in verified:
                with path.open("rb") as handle:
                    if hashlib.file_digest(handle, "sha256").hexdigest() != sha256:
                        raise ValueError("attachment file differs from the archive")
                verified.add(inode)
        deleted = vault / DELETION_ROOT
        deleted.mkdir(mode=0o700, exist_ok=True)
        marker = deleted / sha256
        marker.touch(mode=0o600)
        _sync_directory(deleted)
        _sync_directory(vault)
        for path in sorted(copies):
            if path.exists():
                path.unlink()
                _sync_directory(path.parent)
        if content.exists():
            content.unlink()
            _sync_directory(content.parent)
