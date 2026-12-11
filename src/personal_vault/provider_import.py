"""Preserve local export evidence and project decoded conversations into the vault."""

from __future__ import annotations

import json
import hashlib
import os
import uuid
from collections import Counter
from contextlib import closing
from datetime import UTC, datetime
from pathlib import Path
from urllib.parse import quote

from personal_vault.conversation_archive import (
    ArchiveImportError, AssetResolution, _canonical_json, _file_hash, _insert_source_records,
    _integer_id, _json_hash, _now, _publish_no_clobber, _record_source_absences,
    _store_source_snapshot_state_digests, _verify_snapshot_state_digest,
    insert_asset, insert_conversation,
)
from personal_vault.database import SCHEMA_VERSION, connect_database
from personal_vault.decode_export import (
    conversation_record, decode_conversations, export_tree, identity, write_header, write_record,
)
from personal_vault.decoded import DecodeError, conversation_from_record
from personal_vault.evidence import build_manifest, load_manifest, verify_manifest, write_manifest
from .asset_storage import omitted_assets

IMPORT_VERSION = 1


def import_export(
    provider: str, path: Path, vault: Path, *, scope: str | None = None,
    captured_at: str | None = None,
) -> dict:
    path = path.expanduser().resolve(strict=True)
    vault = vault.expanduser().resolve()
    if path.is_dir() and vault.is_relative_to(path):
        raise ArchiveImportError("vault cannot be inside the export directory")
    staging = vault / ".staging"
    staging.mkdir(parents=True, exist_ok=True)
    with export_tree(path, staging=staging) as (root, input_file):
        scope, account_raw = identity(provider, root, scope)
        if scope is None:
            # The manifest can be diagnosed without inventing an identity for it.
            if provider == "claude" and input_file:
                next(decode_conversations(provider, root, input_file), None)
            raise DecodeError("export has no account ID; give it a stable --identity-scope")
        source_kind = f"{provider}_export"
        account_key = quote(scope, safe="")
        scope_dir = hashlib.sha256(scope.encode()).hexdigest()
        source_key = f"{source_kind}:{account_key}"
        captured_at = captured_at or datetime.fromtimestamp(path.stat().st_mtime, UTC).isoformat()
        manifest = build_manifest(root, source_id="pending", source_kind=source_kind, captured_at=captured_at)
        fingerprint = manifest["tree_sha256"]
        snapshot_key = f"{provider}-{fingerprint}"
        manifest = build_manifest(root, source_id=snapshot_key, source_kind=source_kind, captured_at=captured_at)
        if manifest["tree_sha256"] != fingerprint:
            raise ArchiveImportError("export changed during import")

        artifact_dir = Path("decoded") / provider / f"v{IMPORT_VERSION}" / scope_dir / fingerprint
        decoded_path = artifact_dir / "conversations.ndjson"
        source_path = artifact_dir / "source-records.ndjson"
        manifest_path = Path("manifests") / provider / scope_dir / f"{fingerprint}.json"
        raw_path = Path("raw") / provider / scope_dir / fingerprint
        staged = root.parent
        decoded_file = staged / decoded_path.name
        source_file = staged / source_path.name
        evidence_files = {entry["path"]: entry for entry in manifest["entries"] if entry["kind"] == "file"}
        if any(entry["kind"] not in {"directory", "file"} for entry in manifest["entries"]):
            raise ArchiveImportError("provider export contains a symbolic link or special file")
        assets = {}
        source_counts: Counter[str] = Counter()
        conversations = nodes = messages = warnings = 0
        with decoded_file.open("w", encoding="utf-8") as decoded, source_file.open("w", encoding="utf-8") as records:
            write_header(decoded, provider=provider, scope=scope, account_raw=account_raw,
                         captured_at=captured_at, snapshot_key=snapshot_key)
            for index, conversation in enumerate(decode_conversations(provider, root, input_file)):
                write_record(decoded, conversation_record(conversation))
                write_record(records, {
                    "record_kind": "conversation", "provider_record_kind": source_kind,
                    "record_scope": "element" if conversation.pointer else "file_root",
                    "native_id": conversation.native_id, "raw": conversation.raw,
                    "raw_sha256": _json_hash(conversation.raw),
                    "provenance": {
                        "source_file": conversation.source_file, "json_pointer": conversation.pointer,
                        "array_index": conversation.array_index, "line_number": index,
                    },
                })
                conversations += 1
                source_counts[conversation.source_file] += 1
                nodes += len(conversation.nodes)
                for node in conversation.nodes:
                    if node.message is None:
                        continue
                    messages += 1
                    for _, reference, raw in node.message.attachments:
                        if reference in evidence_files:
                            assets.setdefault(reference, raw.get("file_name") or Path(reference).name)
                warnings += len(conversation.diagnostics)
            if account_raw:
                account_path = next((name for name in ("users.json", "user.json") if name in evidence_files), None)
                if account_path:
                    account_evidence = json.loads((root / account_path).read_bytes())
                    write_record(records, {
                        "record_kind": "account", "provider_record_kind": source_kind,
                        "record_scope": "file_root", "raw": account_evidence,
                        "raw_sha256": _json_hash(account_evidence),
                        "provenance": {"source_file": account_path, "json_pointer": "",
                                       "line_number": conversations},
                    })
                    source_counts[account_path] += 1
        if not conversations:
            raise DecodeError("export has no conversations")

        removable_paths = set(assets) - source_counts.keys()
        with closing(connect_database(vault / "canonical" / "archive.sqlite")) as db:
            db.execute("BEGIN IMMEDIATE")
            omitted = omitted_assets(vault, manifest["entries"], removable_paths)
            existing = db.execute(
                """SELECT s.* FROM snapshots s JOIN sources o ON o.id=s.source_id
                   WHERE o.source_key=? AND s.snapshot_key=?""", (source_key, snapshot_key),
            ).fetchone()
            if existing is not None:
                for field in ("decoded_ndjson", "source_records_ndjson", "evidence_manifest"):
                    if _file_hash(vault / existing[f"{field}_path"]) != existing[f"{field}_sha256"]:
                        raise ArchiveImportError(f"existing snapshot has changed {field}")
                if not verify_manifest(
                    vault / raw_path, load_manifest(vault / manifest_path), omitted_paths=omitted
                ).ok:
                    raise ArchiveImportError("existing raw export differs from its manifest")
                _verify_snapshot_state_digest(db, snapshot_id=existing["id"])
                return {"status": "no_op", "snapshot_id": existing["id"], "source_key": source_key,
                        "snapshot_key": snapshot_key, "conversations": conversations, "messages": messages}

            if (vault / raw_path).exists():
                if not verify_manifest(vault / raw_path, manifest, omitted_paths=omitted).ok:
                    raise ArchiveImportError("existing raw export differs from its manifest")
            else:
                (vault / raw_path).parent.mkdir(parents=True, exist_ok=True)
                os.replace(root, vault / raw_path)
            root = vault / raw_path

            if (vault / manifest_path).exists():
                manifest = load_manifest(vault / manifest_path)
                if manifest["tree_sha256"] != fingerprint or manifest["source"]["captured_at"] != captured_at:
                    raise ArchiveImportError("existing manifest differs from this import")
            else:
                write_manifest(manifest, vault / manifest_path, evidence_root=root)
            decoded_hash = _file_hash(decoded_file)
            source_hash = _file_hash(source_file)
            completed = _now()
            db.execute("""INSERT INTO sources(source_key,provider,kind,identity_scope)
                          VALUES(?,?,?,?) ON CONFLICT(source_key) DO NOTHING""",
                       (source_key, provider, source_kind, scope))
            source_id = _integer_id(db, "sources", "source_key", source_key)
            captured = datetime.fromisoformat(captured_at)
            captured_us = int(captured.replace(tzinfo=captured.tzinfo or UTC).timestamp() * 1_000_000)
            cur = db.execute(
                """INSERT INTO snapshots(source_id,snapshot_key,captured_at,captured_at_us,
                   raw_source_json,evidence_tree_sha256,evidence_manifest_sha256,evidence_manifest_path,
                   decoded_ndjson_path,decoded_ndjson_sha256,source_records_ndjson_path,
                   source_records_ndjson_sha256,imported_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                (source_id, snapshot_key, captured_at, captured_us, _canonical_json(manifest["source"]),
                 fingerprint, _file_hash(vault / manifest_path), manifest_path.as_posix(),
                 decoded_path.as_posix(), decoded_hash, source_path.as_posix(), source_hash, completed),
            )
            snapshot_id = int(cur.lastrowid)
            run = str(uuid.uuid4())
            db.execute(
                """INSERT INTO import_runs(id,source_id,snapshot_id,started_at,completed_at,status,
                   importer_version,schema_version,config_sha256,source_records_count,conversations_count,
                   nodes_count,messages_count,group_threads_count,group_messages_count,warnings_count)
                   VALUES(?,?,?,?,?,'completed',?,?,?,?,?,?,?,0,0,?)""",
                (run, source_id, snapshot_id, completed, completed, IMPORT_VERSION, SCHEMA_VERSION,
                 _json_hash({"provider": provider, "importer_version": IMPORT_VERSION}),
                 sum(source_counts.values()), conversations, nodes, messages, warnings),
            )
            source_records = _insert_source_records(db, snapshot_id=snapshot_id, source_records_path=source_file)
            observations = {
                reference: insert_asset(db, entry=evidence_files[reference], snapshot_id=snapshot_id,
                                        evidence_root=root, output_root=vault, declared_name=name,
                                        managed_source=reference in removable_paths)
                for reference, name in assets.items()
            }

            def resolve_asset(reference: str) -> AssetResolution:
                observation = observations.get(reference)
                if observation is None:
                    return AssetResolution(reference, "unresolved", None, None, ())
                return AssetResolution(reference, "resolved", "exact", observation, (reference,))

            with decoded_file.open(encoding="utf-8") as decoded:
                next(decoded)
                for line in decoded:
                    conversation = conversation_from_record(json.loads(line))
                    warnings += insert_conversation(
                        db, conversation=conversation, source_id=source_id, snapshot_id=snapshot_id,
                        identity_key=f"{provider}/{account_key}/conversations/{quote(conversation.native_id, safe='')}",
                        import_run_id=run, resolve_asset=resolve_asset, source_records=source_records,
                    )
            db.execute("UPDATE import_runs SET warnings_count=? WHERE id=?", (warnings, run))
            db.executemany(
                """INSERT INTO source_file_coverage VALUES(?,?,'file',?,?,?,?,?,?,?)""",
                ((snapshot_id, name, entry["size"], entry["sha256"],
                  "json" if name.endswith(".json") else "other",
                  "cas_verified" if name in observations else "decoded" if source_counts[name] else "preserved_opaque",
                  source_counts[name], int(name in observations), "{}")
                 for name, entry in evidence_files.items()),
            )
            _record_source_absences(db, source_id=source_id)
            _store_source_snapshot_state_digests(db, source_id=source_id)
            _publish_no_clobber(decoded_file, vault / decoded_path, decoded_hash)
            _publish_no_clobber(source_file, vault / source_path, source_hash)
            db.commit()
        return {"status": "imported", "snapshot_id": snapshot_id, "source_key": source_key,
                "snapshot_key": snapshot_key, "conversations": conversations, "messages": messages,
                "warnings": warnings, "resolved_attachment_files": len(assets)}
