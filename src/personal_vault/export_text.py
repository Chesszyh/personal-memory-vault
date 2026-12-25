"""ZIP exports of chat history from the canonical archive."""

from __future__ import annotations

import json
import os
import sqlite3
import tempfile
from collections import Counter
from contextlib import closing
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

from .decoders.chatgpt import message_presentation
from .export_archive import ArchiveExportError
from .reader import connect_reader_database

CHAT_PROVIDERS = ("chatgpt", "claude", "deepseek")


def _latest_chats(
    database: sqlite3.Connection, providers: tuple[str, ...], *, group: bool,
) -> sqlite3.Cursor:
    entity = "group_thread" if group else "conversation"
    title = "name" if group else "title"
    placeholders = ", ".join("?" for _ in providers)
    source_providers = tuple("openai" if provider == "chatgpt" else provider for provider in providers)
    return database.execute(
        f"""WITH ranked AS (
                SELECT i.id AS chat_id, o.id AS observation_id, o.snapshot_id,
                       o.{entity}_version_id AS version_id, so.source_key,
                       CASE so.provider WHEN 'openai' THEN 'chatgpt' ELSE so.provider END AS provider,
                       s.snapshot_key, i.native_id,
                       row_number() OVER (
                           PARTITION BY i.id ORDER BY s.captured_at_us DESC, s.id DESC
                       ) AS rank
                  FROM {entity}_observations o
                  JOIN {entity}_identities i ON i.id = o.{entity}_identity_id
                  JOIN snapshots s ON s.id = o.snapshot_id
                  JOIN sources so ON so.id = i.source_id
                 WHERE so.provider IN ({placeholders})
            )
            SELECT r.*, v.{title} AS title
              FROM ranked r JOIN {entity}_versions v ON v.id = r.version_id
             WHERE r.rank = 1
             ORDER BY r.provider, r.source_key, r.chat_id""",
        source_providers,
    )


def _transcript(database: sqlite3.Connection, chat: sqlite3.Row, *, group: bool) -> str:
    title = " ".join((chat["title"] or "未命名会话").split())
    lines = [f"# {title}"]
    if group:
        rows = database.execute(
            """SELECT v.role, v.text FROM group_message_observations o
                JOIN group_message_versions v ON v.id = o.group_message_version_id
                WHERE o.snapshot_id = ? AND o.group_thread_observation_id = ?
                ORDER BY coalesce(v.created_at, ''), o.id""",
            (chat["snapshot_id"], chat["observation_id"]),
        )
        for role, body in rows:
            if body and body.strip():
                lines.extend((f"## {role or '未知'}", body))
    else:
        rows = database.execute(
            """SELECT cb.depth, mv.author_role, mv.recipient, mv.raw_json, sd.content
                 FROM node_observations no
                 JOIN message_observations mo
                   ON mo.snapshot_id = no.snapshot_id
                  AND mo.message_identity_id = no.message_identity_id
                 JOIN message_versions mv ON mv.id = mo.message_version_id
                 JOIN search_documents sd ON sd.message_version_id = mv.id
                 LEFT JOIN current_branch_nodes cb
                   ON cb.snapshot_id = no.snapshot_id AND cb.node_identity_id = no.node_identity_id
                  AND cb.conversation_identity_id = ?
                WHERE no.snapshot_id = ? AND no.source_record_id = (
                      SELECT source_record_id FROM conversation_observations WHERE id = ?)
                  AND mv.author_role IN ('user', 'assistant')
                ORDER BY cb.depth IS NULL, cb.depth, no.id""",
            (chat["chat_id"], chat["snapshot_id"], chat["observation_id"]),
        )
        alternatives = False
        for depth, role, recipient, raw, body in rows:
            if chat["provider"] == "chatgpt":
                presentation = message_presentation(json.loads(raw), body)
                if presentation["collapsed"] or (role == "assistant" and recipient not in (None, "all")):
                    continue
                body = presentation["text"]
            if not body.strip():
                continue
            if depth is None and not alternatives:
                lines.append("## 其他分支")
                alternatives = True
            heading = "###" if alternatives else "##"
            lines.extend((f"{heading} {'用户' if role == 'user' else '助手'}", body))
    return "\n\n".join(lines) + "\n"


def conversation_markdown(
    database_path: Path, snapshot_id: int, identity_key: str, *, group: bool,
) -> tuple[str, str] | None:
    entity = "group_thread" if group else "conversation"
    title = "name" if group else "title"
    with closing(connect_reader_database(database_path)) as database:
        database.execute("BEGIN")
        chat = database.execute(
            f"""SELECT i.id AS chat_id, o.id AS observation_id, o.snapshot_id,
                       v.{title} AS title,
                       CASE s.provider WHEN 'openai' THEN 'chatgpt' ELSE s.provider END AS provider
                  FROM {entity}_observations o
                  JOIN {entity}_identities i ON i.id = o.{entity}_identity_id
                  JOIN {entity}_versions v ON v.id = o.{entity}_version_id
                  JOIN sources s ON s.id = i.source_id
                 WHERE o.snapshot_id = ? AND i.identity_key = ?""",
            (snapshot_id, identity_key),
        ).fetchone()
        if chat is None:
            return None
        return chat["title"] or "未命名会话", _transcript(database, chat, group=group)


def _write_markdown(
    archive: ZipFile, database: sqlite3.Connection, providers: tuple[str, ...],
) -> tuple[Counter[str], int]:
    counts: Counter[str] = Counter()
    index = []
    groups = 0
    for group in (False, True):
        for chat in _latest_chats(database, providers, group=group):
            provider = chat["provider"]
            kind = "group" if group else "conversation"
            path = f"{provider}/{kind}-{chat['chat_id']}.md"
            archive.writestr(path, _transcript(database, chat, group=group))
            index.append({
                "path": path, "kind": kind, "provider": provider,
                "source_key": chat["source_key"], "native_id": chat["native_id"],
                "snapshot_key": chat["snapshot_key"], "title": chat["title"],
            })
            counts[provider] += 1
            groups += group
    if not index:
        raise ArchiveExportError("no archived chats for the selected providers")
    archive.writestr("index.json", json.dumps(index, ensure_ascii=False, indent=2) + "\n")
    return counts, groups


def _write_chatgpt(archive: ZipFile, database: sqlite3.Connection) -> tuple[Counter[str], int]:
    counts: Counter[str] = Counter()
    groups = 0
    for group in (False, True):
        chats = _latest_chats(database, ("chatgpt",), group=group).fetchall()
        if not chats:
            continue
        ids = {chat["native_id"] for chat in chats}
        if len(ids) != len(chats):
            raise ArchiveExportError(
                "ChatGPT IDs overlap across accounts. Use Markdown format to retain every chat."
            )
        table = "group_thread_versions" if group else "conversation_versions"
        filename = "group_chats.json" if group else "conversations.json"
        with archive.open(filename, "w", force_zip64=True) as member:
            member.write(b'{"chats":[' if group else b"[")
            for position, chat in enumerate(chats):
                raw, = database.execute(
                    f"SELECT raw_json FROM {table} WHERE id = ?", (chat["version_id"],),
                ).fetchone()
                if position:
                    member.write(b",\n")
                member.write(raw.encode("utf-8"))
            member.write(b"]}\n" if group else b"]\n")
        counts["chatgpt"] += len(chats)
        groups += len(chats) if group else 0
    if not counts:
        raise ArchiveExportError("no archived ChatGPT chats")
    return counts, groups


def export_text_chats(
    database_path: Path,
    destination: Path,
    *,
    providers: tuple[str, ...] | None = None,
    format: str = "markdown",
) -> dict[str, object]:
    """Export the latest archived observation of each chat."""
    if format not in {"markdown", "chatgpt"}:
        raise ArchiveExportError("choose markdown or chatgpt as the text export format")
    if providers is None:
        providers = ("chatgpt",) if format == "chatgpt" else CHAT_PROVIDERS
    if not providers or set(providers).difference(CHAT_PROVIDERS):
        raise ArchiveExportError("select ChatGPT, Claude, or DeepSeek as text export providers")
    if format == "chatgpt" and set(providers) != {"chatgpt"}:
        raise ArchiveExportError("ChatGPT format only accepts the chatgpt provider. Use Markdown for other providers.")
    destination = destination.expanduser().absolute()
    if destination.exists():
        raise ArchiveExportError(f"text export destination already exists: {destination}")
    destination.parent.mkdir(parents=True, exist_ok=True)
    with closing(connect_reader_database(database_path.expanduser())) as database:
        database.execute("BEGIN")
        with tempfile.TemporaryDirectory(dir=destination.parent) as temporary:
            staging = Path(temporary) / "chat-history.zip"
            with ZipFile(staging, "w", ZIP_DEFLATED) as archive:
                if format == "chatgpt":
                    counts, groups = _write_chatgpt(archive, database)
                else:
                    counts, groups = _write_markdown(archive, database, providers)
            staging.chmod(0o600)
            try:
                os.link(staging, destination)
            except FileExistsError as error:
                raise ArchiveExportError(f"text export destination already exists: {destination}") from error
    return {
        "status": "exported", "path": str(destination), "format": format, "providers": dict(counts),
        "conversations": sum(counts.values()) - groups, "group_chats": groups,
    }
