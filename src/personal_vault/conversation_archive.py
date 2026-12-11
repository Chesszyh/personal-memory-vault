"""Write decoded conversations to the canonical archive and search index."""
from __future__ import annotations

import hashlib
import json
import os
import tempfile
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Callable, Iterable
from urllib.parse import quote

from personal_vault.database import SCHEMA_VERSION
from personal_vault.decoded import Conversation, canonical_json as _canonical_json, json_hash as _json_hash
from .asset_storage import asset_deleted, asset_path


class ArchiveImportError(RuntimeError):
    """Raised when a decoded archive cannot be written."""


@dataclass(frozen=True, slots=True)
class AssetResolution:
    normalized: str | None
    status: str
    method: str | None
    observation_id: int | None
    candidates: tuple[str, ...]


def _child_key(prefix: str, kind: str, native_id: str, escape_ids: bool) -> str:
    return f"{prefix}/{kind}/{quote(native_id, safe='') if escape_ids else native_id}"


def _file_hash(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _now() -> str:
    return datetime.now(UTC).isoformat()


def _integer_id(database: Any, table: str, key_column: str, key: str) -> int:
    row = database.execute(
        f"SELECT id FROM {table} WHERE {key_column} = ?", (key,)
    ).fetchone()
    assert row is not None
    return int(row[0])


def _copy_to_content_store(
    *, source: Path, output_root: Path, sha256: str, size_bytes: int
) -> str:
    relative = asset_path(sha256)
    target = output_root / relative
    target.parent.mkdir(parents=True, exist_ok=True)

    def verify_target() -> None:
        if target.stat().st_size != size_bytes or _file_hash(target) != sha256:
            raise ArchiveImportError(f"content-addressed asset conflict: {relative.as_posix()}")

    if target.exists():
        if not target.is_file():
            raise ArchiveImportError(f"content-addressed asset is not a file: {relative.as_posix()}")
        verify_target()
        return relative.as_posix()

    descriptor, temporary_name = tempfile.mkstemp(
        prefix=f".{sha256}.", suffix=".tmp", dir=target.parent
    )
    temporary = Path(temporary_name)
    try:
        digest = hashlib.sha256()
        copied = 0
        with source.open("rb") as input_file, os.fdopen(descriptor, "wb") as output_file:
            for chunk in iter(lambda: input_file.read(1024 * 1024), b""):
                output_file.write(chunk)
                digest.update(chunk)
                copied += len(chunk)
            output_file.flush()
            os.fsync(output_file.fileno())
        if copied != size_bytes or digest.hexdigest() != sha256:
            raise ArchiveImportError(f"asset changed while copying: {source.name}")
        try:
            os.link(temporary, target)
        except FileExistsError:
            pass
        verify_target()
    finally:
        temporary.unlink(missing_ok=True)
    return relative.as_posix()


def _publish_no_clobber(staging: Path, target: Path, expected_sha256: str) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    if target.exists():
        if not target.is_file() or _file_hash(target) != expected_sha256:
            raise ArchiveImportError(f"published artifact conflict: {target.name}")
        staging.unlink()
        return
    try:
        os.link(staging, target)
    except FileExistsError:
        if not target.is_file() or _file_hash(target) != expected_sha256:
            raise ArchiveImportError(f"published artifact conflict: {target.name}")
    staging.unlink()


def _stored_path(path: Path, output_root: Path) -> str:
    try:
        return path.resolve().relative_to(output_root.resolve()).as_posix()
    except ValueError:
        return str(path.resolve())


def _record_diagnostic(
    database: Any,
    *,
    import_run_id: str,
    snapshot_id: int,
    conversation_identity_id: int | None,
    code: str,
    details: dict[str, Any],
) -> None:
    database.execute(
        """INSERT INTO diagnostics
               (import_run_id, snapshot_id, conversation_identity_id,
                severity, code, details_json)
             VALUES (?, ?, ?, 'warning', ?, ?)""",
        (
            import_run_id,
            snapshot_id,
            conversation_identity_id,
            code,
            _canonical_json(details),
        ),
    )


def _insert_identity(
    database: Any,
    *,
    table: str,
    identity_key: str,
    native_id: str,
    source_id: int | None = None,
    conversation_identity_id: int | None = None,
    error_type: type[RuntimeError] = ArchiveImportError,
) -> int:
    if table == "conversation_identities":
        database.execute(
            """INSERT OR IGNORE INTO conversation_identities
                   (source_id, identity_key, native_id) VALUES (?, ?, ?)""",
            (source_id, identity_key, native_id),
        )
    else:
        database.execute(
            f"""INSERT OR IGNORE INTO {table}
                    (conversation_identity_id, identity_key, native_id)
                  VALUES (?, ?, ?)""",
            (conversation_identity_id, identity_key, native_id),
        )
    row = database.execute(
        f"SELECT * FROM {table} WHERE identity_key = ?", (identity_key,)
    ).fetchone()
    assert row is not None
    if table == "conversation_identities":
        if row["source_id"] != source_id or row["native_id"] != native_id:
            raise error_type("conversation identity conflict")
    elif (
        row["conversation_identity_id"] != conversation_identity_id
        or row["native_id"] != native_id
    ):
        raise error_type(f"{table} identity conflict")
    return int(row["id"])


def _insert_source_records(
    database: Any, *, snapshot_id: int, source_records_path: Path
) -> dict[tuple[str, str], int]:
    records: dict[tuple[str, str], int] = {}
    with source_records_path.open("r", encoding="utf-8") as source_records:
        for line in source_records:
            envelope = json.loads(line)
            provenance = envelope["provenance"]
            cursor = database.execute(
                """INSERT INTO source_records
                       (snapshot_id, record_kind, provider_record_kind, record_scope,
                        native_id, source_file_path,
                        array_index, json_pointer, raw_sha256, raw_json,
                        ndjson_line_number)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    snapshot_id,
                    envelope["record_kind"],
                    envelope["provider_record_kind"],
                    envelope["record_scope"],
                    envelope.get("native_id"),
                    provenance["source_file"],
                    provenance.get("array_index"),
                    provenance["json_pointer"],
                    envelope["raw_sha256"],
                    _canonical_json(envelope["raw"]),
                    provenance["line_number"],
                ),
            )
            records[(provenance["source_file"], provenance["json_pointer"])] = int(
                cursor.lastrowid
            )
    return records


def insert_conversation(
    database: Any,
    *,
    conversation: Conversation,
    source_id: int,
    snapshot_id: int,
    identity_key: str,
    import_run_id: str,
    resolve_asset: Callable[[str], AssetResolution],
    source_records: dict[tuple[str, str], int],
    escape_ids: bool = True,
    error_type: type[RuntimeError] = ArchiveImportError,
) -> int:
    prefix = identity_key
    conversation_identity_id = _insert_identity(
        database, table="conversation_identities", identity_key=prefix,
        native_id=conversation.native_id, source_id=source_id, error_type=error_type,
    )
    source_record_id = source_records[(conversation.source_file, conversation.pointer)]

    node_ids: dict[str, int] = {}
    message_ids: dict[str, int] = {}
    for node in conversation.nodes:
        node_ids[node.native_id] = _insert_identity(
            database, table="node_identities",
            identity_key=_child_key(prefix, "nodes", node.native_id, escape_ids),
            native_id=node.native_id, conversation_identity_id=conversation_identity_id,
            error_type=error_type,
        )
        if node.message is not None:
            native_id = node.message.native_id
            message_ids[native_id] = _insert_identity(
                database, table="message_identities",
                identity_key=_child_key(prefix, "messages", native_id, escape_ids),
                native_id=native_id, conversation_identity_id=conversation_identity_id,
                error_type=error_type,
            )

    conversation_raw_json = _canonical_json(conversation.raw)
    database.execute(
        """INSERT INTO conversation_versions
               (conversation_identity_id, raw_sha256, raw_json, unknown_json,
                title, create_time, update_time)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(conversation_identity_id, raw_sha256) DO NOTHING""",
        (
            conversation_identity_id,
            _json_hash(conversation.raw),
            conversation_raw_json,
            _canonical_json(conversation.extra),
            conversation.title,
            conversation.created,
            conversation.updated,
        ),
    )
    conversation_version = database.execute(
        """SELECT id, raw_json FROM conversation_versions
             WHERE conversation_identity_id = ? AND raw_sha256 = ?""",
        (conversation_identity_id, _json_hash(conversation.raw)),
    ).fetchone()
    assert conversation_version is not None
    if conversation_version["raw_json"] != conversation_raw_json:
        raise error_type("conversation version hash collision")
    conversation_cursor = database.execute(
        """INSERT INTO conversation_observations
               (snapshot_id, conversation_identity_id, conversation_version_id,
                source_record_id, current_node_identity_key)
             VALUES (?, ?, ?, ?, ?)""",
        (
            snapshot_id,
            conversation_identity_id,
            conversation_version["id"],
            source_record_id,
            (_child_key(prefix, "nodes", conversation.branch[-1], escape_ids)
             if conversation.branch else ""),
        ),
    )
    conversation_observation_id = int(conversation_cursor.lastrowid)

    asset_warnings = 0
    for node in conversation.nodes:
        node_native_id = node.native_id
        message = node.message
        message_identity_id = None if message is None else message_ids[message.native_id]
        parent = node.parent_id
        node_raw_json = _canonical_json(node.raw)
        node_raw_sha256 = _json_hash(node.raw)
        database.execute(
            """INSERT INTO node_versions
                   (node_identity_id, raw_sha256, raw_json, unknown_json,
                    declared_children_json)
                 VALUES (?, ?, ?, ?, ?)
                 ON CONFLICT(node_identity_id, raw_sha256) DO NOTHING""",
            (
                node_ids[node_native_id],
                node_raw_sha256,
                node_raw_json,
                _canonical_json(node.extra),
                _canonical_json(node.children) if node.children is not None else None,
            ),
        )
        node_version = database.execute(
            """SELECT id, raw_json FROM node_versions
                 WHERE node_identity_id = ? AND raw_sha256 = ?""",
            (node_ids[node_native_id], node_raw_sha256),
        ).fetchone()
        assert node_version is not None
        if node_version["raw_json"] != node_raw_json:
            raise error_type("node version hash collision")
        node_pointer = node.pointer
        node_cursor = database.execute(
            """INSERT INTO node_observations
                   (snapshot_id, node_identity_id, node_version_id, source_record_id,
                    json_pointer, parent_node_identity_id, message_identity_id)
                 VALUES (?, ?, ?, ?, ?, ?, ?)""",
            (
                snapshot_id,
                node_ids[node_native_id],
                node_version["id"],
                source_record_id,
                node_pointer,
                None if parent is None else node_ids[parent],
                message_identity_id,
            ),
        )
        node_observation_id = int(node_cursor.lastrowid)
        if message is not None:
            message_raw_json = _canonical_json(message.raw)
            message_raw_sha256 = _json_hash(message.raw)
            database.execute(
                """INSERT INTO message_versions
                       (message_identity_id, raw_sha256,
                        raw_json, unknown_json, author_role, author_name, content_type,
                        create_time, update_time, status, recipient)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                     ON CONFLICT(message_identity_id, raw_sha256) DO NOTHING""",
                (
                    message_identity_id,
                    message_raw_sha256,
                    message_raw_json,
                    _canonical_json(message.extra),
                    message.role,
                    message.author,
                    message.content_type,
                    message.created,
                    message.updated,
                    message.status,
                    message.recipient,
                ),
            )
            message_version = database.execute(
                """SELECT id, raw_json FROM message_versions
                     WHERE message_identity_id = ? AND raw_sha256 = ?""",
                (message_identity_id, message_raw_sha256),
            ).fetchone()
            assert message_version is not None
            if message_version["raw_json"] != message_raw_json:
                raise error_type("message version hash collision")
            message_version_id = int(message_version["id"])
            message_pointer = message.pointer
            message_cursor = database.execute(
                """INSERT INTO message_observations
                       (snapshot_id, message_identity_id, message_version_id,
                        node_observation_id, source_record_id, json_pointer)
                     VALUES (?, ?, ?, ?, ?, ?)""",
                (
                    snapshot_id,
                    message_identity_id,
                    message_version_id,
                    node_observation_id,
                    source_record_id,
                    message_pointer,
                ),
            )
            message_observation_id = int(message_cursor.lastrowid)
            database.execute(
                """INSERT INTO search_documents
                       (document_kind, message_version_id, group_message_version_id,
                        identity_key, author_role, content_type, content)
                     VALUES ('conversation_message', ?, NULL, ?, ?, ?, ?)
                     ON CONFLICT(message_version_id) DO NOTHING""",
                (
                    message_version_id,
                    _child_key(prefix, "messages", message.native_id, escape_ids),
                    message.role,
                    message.content_type,
                    message.text,
                ),
            )
            search_document = database.execute(
                """SELECT document_kind, identity_key, author_role, content_type, content
                     FROM search_documents
                     WHERE message_version_id = ?""",
                (message_version_id,),
            ).fetchone()
            assert search_document is not None
            if tuple(search_document) != (
                "conversation_message",
                _child_key(prefix, "messages", message.native_id, escape_ids),
                message.role,
                message.content_type,
                message.text,
            ):
                raise error_type("search document conflict")
            for ordinal, (kind, reference, raw_reference) in enumerate(
                message.attachments
            ):
                resolution = resolve_asset(reference)
                database.execute(
                    """INSERT INTO message_asset_refs
                           (snapshot_id, message_observation_id, ordinal, reference_kind,
                            reference_value, normalized_reference, asset_observation_id,
                            resolution_status, resolution_method, candidate_count,
                            candidates_json, raw_json)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                    (
                        snapshot_id,
                        message_observation_id,
                        ordinal,
                        kind,
                        reference,
                        resolution.normalized,
                        resolution.observation_id,
                        resolution.status,
                        resolution.method,
                        len(resolution.candidates),
                        _canonical_json(resolution.candidates),
                        _canonical_json(raw_reference),
                    ),
                )
                if resolution.status != "resolved":
                    asset_warnings += 1
                    _record_diagnostic(
                        database,
                        import_run_id=import_run_id,
                        snapshot_id=snapshot_id,
                        conversation_identity_id=conversation_identity_id,
                        code=f"asset_reference_{resolution.status}",
                        details={
                            "message_id": message.native_id,
                            "reference_kind": kind,
                            "normalized_reference": resolution.normalized,
                            "candidates": resolution.candidates,
                        },
                    )

    for depth, node_native_id in enumerate(conversation.branch):
        database.execute(
            """INSERT INTO current_branch_nodes
                   (snapshot_id, conversation_identity_id, conversation_observation_id,
                    node_identity_id, depth)
                 VALUES (?, ?, ?, ?, ?)""",
            (
                snapshot_id,
                conversation_identity_id,
                conversation_observation_id,
                node_ids[node_native_id],
                depth,
            ),
        )
    for code, details in conversation.diagnostics:
        _record_diagnostic(
            database,
            import_run_id=import_run_id,
            snapshot_id=snapshot_id,
            conversation_identity_id=conversation_identity_id,
            code=code,
            details=details,
        )
    return asset_warnings


_SNAPSHOT_DIRECT_STATE_TABLES = (
    "source_records",
    "conversation_observations",
    "node_observations",
    "message_observations",
    "current_branch_nodes",
    "asset_observations",
    "message_asset_refs",
    "library_asset_refs",
    "library_source_refs",
    "diagnostics",
    "snapshot_claims",
    "source_file_coverage",
    "source_absences",
    "group_thread_observations",
    "group_message_observations",
    "group_message_asset_refs",
)

_SNAPSHOT_RELATED_STATE_QUERIES = (
    (
        "sources",
        "SELECT src.* FROM sources src JOIN snapshots s ON s.source_id = src.id WHERE s.id = ?",
    ),
    ("snapshots", "SELECT * FROM snapshots WHERE id = ?"),
    ("import_runs", "SELECT * FROM import_runs WHERE snapshot_id = ?"),
    (
        "conversation_identities",
        """SELECT DISTINCT i.* FROM conversation_identities i
              JOIN conversation_observations o ON o.conversation_identity_id = i.id
             WHERE o.snapshot_id = ?""",
    ),
    (
        "conversation_versions",
        """SELECT DISTINCT v.* FROM conversation_versions v
              JOIN conversation_observations o ON o.conversation_version_id = v.id
             WHERE o.snapshot_id = ?""",
    ),
    (
        "node_identities",
        """SELECT DISTINCT i.* FROM node_identities i
              JOIN node_observations o ON o.node_identity_id = i.id
             WHERE o.snapshot_id = ?""",
    ),
    (
        "node_versions",
        """SELECT DISTINCT v.* FROM node_versions v
              JOIN node_observations o ON o.node_version_id = v.id
             WHERE o.snapshot_id = ?""",
    ),
    (
        "message_identities",
        """SELECT DISTINCT i.* FROM message_identities i
              JOIN message_observations o ON o.message_identity_id = i.id
             WHERE o.snapshot_id = ?""",
    ),
    (
        "message_versions",
        """SELECT DISTINCT v.* FROM message_versions v
              JOIN message_observations o ON o.message_version_id = v.id
             WHERE o.snapshot_id = ?""",
    ),
    (
        "assets",
        """SELECT DISTINCT a.* FROM assets a
              JOIN asset_observations o ON o.asset_id = a.id
             WHERE o.snapshot_id = ?""",
    ),
    (
        "group_thread_identities",
        """SELECT DISTINCT i.* FROM group_thread_identities i
              JOIN group_thread_observations o ON o.group_thread_identity_id = i.id
             WHERE o.snapshot_id = ?""",
    ),
    (
        "group_thread_versions",
        """SELECT DISTINCT v.* FROM group_thread_versions v
              JOIN group_thread_observations o ON o.group_thread_version_id = v.id
             WHERE o.snapshot_id = ?""",
    ),
    (
        "group_message_identities",
        """SELECT DISTINCT i.* FROM group_message_identities i
              JOIN group_message_observations o ON o.group_message_identity_id = i.id
             WHERE o.snapshot_id = ?""",
    ),
    (
        "group_message_versions",
        """SELECT DISTINCT v.* FROM group_message_versions v
              JOIN group_message_observations o ON o.group_message_version_id = v.id
             WHERE o.snapshot_id = ?""",
    ),
    (
        "search_documents",
        """SELECT DISTINCT d.* FROM search_documents d
             WHERE d.message_version_id IN (
                       SELECT o.message_version_id FROM message_observations o
                        WHERE o.snapshot_id = ?
                   )
                OR d.group_message_version_id IN (
                       SELECT o.group_message_version_id FROM group_message_observations o
                        WHERE o.snapshot_id = ?
                   )""",
    ),
)


def _canonical_state_row_digests(rows: Iterable[Any]) -> tuple[str, ...]:
    digests: list[str] = []
    for row in rows:
        canonical_row = _canonical_json({key: row[key] for key in row.keys()})
        digests.append(hashlib.sha256(canonical_row.encode("utf-8")).hexdigest())
    return tuple(sorted(digests))


def _snapshot_state_digest(database: Any, *, snapshot_id: int) -> tuple[str, dict[str, int]]:
    sections: list[dict[str, Any]] = []
    counts: dict[str, int] = {}
    for table in _SNAPSHOT_DIRECT_STATE_TABLES:
        row_digests = _canonical_state_row_digests(
            database.execute(f"SELECT * FROM {table} WHERE snapshot_id = ?", (snapshot_id,))
        )
        counts[table] = len(row_digests)
        sections.append({"name": table, "row_sha256": row_digests})
    for name, query in _SNAPSHOT_RELATED_STATE_QUERIES:
        row_digests = _canonical_state_row_digests(
            database.execute(query, (snapshot_id,) * query.count("?"))
        )
        counts[name] = len(row_digests)
        sections.append({"name": name, "row_sha256": row_digests})
    payload = {
        "digest_format": "snapshot-state-v1",
        "schema_version": SCHEMA_VERSION,
        "sections": sections,
    }
    return _json_hash(payload), counts


def _store_snapshot_state_digest(database: Any, *, snapshot_id: int) -> None:
    state_sha256, counts = _snapshot_state_digest(database, snapshot_id=snapshot_id)
    database.execute(
        """INSERT INTO snapshot_state_digests
               (snapshot_id, algorithm, state_sha256, details_json)
             VALUES (?, 'sha256-canonical-json-v1', ?, ?)
             ON CONFLICT(snapshot_id) DO UPDATE SET
                 algorithm = excluded.algorithm,
                 state_sha256 = excluded.state_sha256,
                 details_json = excluded.details_json""",
        (
            snapshot_id,
            state_sha256,
            _canonical_json(
                {
                    "digest_format": "snapshot-state-v1",
                    "schema_version": SCHEMA_VERSION,
                    "section_row_counts": counts,
                }
            ),
        ),
    )


def _store_source_snapshot_state_digests(database: Any, *, source_id: int) -> None:
    for row in database.execute(
        "SELECT id FROM snapshots WHERE source_id = ? ORDER BY captured_at_us, snapshot_key",
        (source_id,),
    ):
        _store_snapshot_state_digest(database, snapshot_id=int(row[0]))


def _verify_snapshot_state_digest(database: Any, *, snapshot_id: int) -> None:
    stored = database.execute(
        """SELECT algorithm, state_sha256, details_json FROM snapshot_state_digests
             WHERE snapshot_id = ?""",
        (snapshot_id,),
    ).fetchone()
    if stored is None or stored["algorithm"] != "sha256-canonical-json-v1":
        raise ArchiveImportError("snapshot state digest is missing or unsupported")
    actual, counts = _snapshot_state_digest(database, snapshot_id=snapshot_id)
    if actual != stored["state_sha256"]:
        raise ArchiveImportError("snapshot state digest changed")
    expected_details = _canonical_json(
        {
            "digest_format": "snapshot-state-v1",
            "schema_version": SCHEMA_VERSION,
            "section_row_counts": counts,
        }
    )
    if stored["details_json"] != expected_details:
        raise ArchiveImportError("snapshot state digest details changed")


def _record_source_absences(
    database: Any, *, source_id: int
) -> None:
    queries = {
        "conversation": """SELECT ci.identity_key FROM conversation_observations cv
                              JOIN conversation_identities ci
                                ON ci.id = cv.conversation_identity_id
                             WHERE cv.snapshot_id = ?""",
        "node": """SELECT ni.identity_key FROM node_observations nv
                      JOIN node_identities ni ON ni.id = nv.node_identity_id
                     WHERE nv.snapshot_id = ?""",
        "message": """SELECT mi.identity_key FROM message_observations mv
                         JOIN message_identities mi ON mi.id = mv.message_identity_id
                        WHERE mv.snapshot_id = ?""",
        "group_thread": """SELECT gi.identity_key FROM group_thread_observations go
                                JOIN group_thread_identities gi
                                  ON gi.id = go.group_thread_identity_id
                               WHERE go.snapshot_id = ?""",
        "group_message": """SELECT gi.identity_key FROM group_message_observations go
                                 JOIN group_message_identities gi
                                   ON gi.id = go.group_message_identity_id
                                WHERE go.snapshot_id = ?""",
        "asset": """SELECT 'asset:sha256:' || a.sha256 FROM asset_observations ao
                        JOIN assets a ON a.id = ao.asset_id
                       WHERE ao.snapshot_id = ?""",
    }
    database.execute("DELETE FROM source_absences WHERE source_id = ?", (source_id,))
    snapshots = tuple(
        int(row[0])
        for row in database.execute(
            """SELECT id FROM snapshots WHERE source_id = ?
                 ORDER BY captured_at_us, snapshot_key""",
            (source_id,),
        )
    )
    for kind, query in queries.items():
        last_present_snapshot: dict[str, int] = {}
        for snapshot_id in snapshots:
            current = {str(row[0]) for row in database.execute(query, (snapshot_id,))}
            database.executemany(
                """INSERT INTO source_absences
                       (source_id, snapshot_id, prior_snapshot_id, entity_kind, identity_key)
                     VALUES (?, ?, ?, ?, ?)""",
                (
                    (
                        source_id,
                        snapshot_id,
                        last_present_snapshot[identity_key],
                        kind,
                        identity_key,
                    )
                    for identity_key in sorted(last_present_snapshot.keys() - current)
                ),
            )
            for identity_key in current:
                last_present_snapshot[identity_key] = snapshot_id


def insert_asset(
    database: Any, *, entry: dict[str, Any], evidence_root: Path,
    output_root: Path, snapshot_id: int, declared_name: str | None,
    managed_source: bool = False,
) -> int:
    evidence_path = entry["path"]
    sha256 = entry.get("sha256")
    size_bytes = entry.get("size")
    if not isinstance(sha256, str) or not isinstance(size_bytes, int):
        raise ArchiveImportError(f"asset manifest entry is incomplete: {evidence_path}")
    source = evidence_root / evidence_path
    if asset_deleted(output_root, sha256):
        if managed_source:
            source.unlink(missing_ok=True)
        storage_path = asset_path(sha256).as_posix()
    else:
        storage_path = _copy_to_content_store(
            source=source, output_root=output_root, sha256=sha256, size_bytes=size_bytes
        )
    database.execute(
        """INSERT INTO assets (sha256, size_bytes, storage_path)
             VALUES (?, ?, ?) ON CONFLICT(sha256) DO NOTHING""",
        (sha256, size_bytes, storage_path),
    )
    asset_row = database.execute(
        "SELECT id, size_bytes, storage_path FROM assets WHERE sha256 = ?", (sha256,)
    ).fetchone()
    assert asset_row is not None
    if asset_row["size_bytes"] != size_bytes or asset_row["storage_path"] != storage_path:
        raise ArchiveImportError(f"content asset identity conflict: {sha256}")
    cursor = database.execute(
        """INSERT INTO asset_observations
               (snapshot_id, asset_id, evidence_path, sha256, size_bytes,
                declared_name, observation_kind, raw_json)
             VALUES (?, ?, ?, ?, ?, ?, 'physical_export_file', ?)""",
        (
            snapshot_id,
            asset_row["id"],
            evidence_path,
            sha256,
            size_bytes,
            declared_name,
            _canonical_json(entry),
        ),
    )
    return int(cursor.lastrowid)
