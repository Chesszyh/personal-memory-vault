from __future__ import annotations

import io
import hashlib
import json
import tempfile
import unittest
import zipfile
from contextlib import redirect_stdout
from pathlib import Path

from personal_vault.annotations import AnnotationStore
from personal_vault.archive_validation import validate_archive
from personal_vault.chatgpt_export import import_chatgpt_export
from personal_vault.cli import main
from personal_vault.decode_export import DECODE_SCHEMA, decode_export
from personal_vault.decoded import DecodeError
from personal_vault.evidence import build_manifest, write_manifest
from personal_vault.provider_import import import_export
from personal_vault.reader import ReaderRepository
from personal_vault.update_export import conversation_versions


class ProviderArchiveTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.vault = self.root / "vault"

    def write_chatgpt(self, body):
        message = {"id": "message", "author": {"role": "user"}, "content": body}
        path = self.root / "conversations.json"
        path.write_text(json.dumps([{
            "id": "same", "title": "Same title", "current_node": "message",
            "mapping": {"message": {"id": "message", "parent": None, "message": message}},
        }]))
        return path

    def write_claude(self):
        path = self.root / "claude.zip"
        with zipfile.ZipFile(path, "w") as archive:
            archive.writestr("conversations.json", json.dumps([{
                "uuid": "same", "name": "Same title",
                "chat_messages": [{
                    "uuid": "message", "sender": "human",
                    "content": [{"type": "text", "text": "shared needle Claude"}],
                    "future_field": {"kept": True},
                }],
            }]))
        return path

    def write_deepseek(self):
        path = self.root / "deepseek.zip"
        with zipfile.ZipFile(path, "w") as archive:
            archive.writestr("manifest.json", '{"export_format_version":3}')
            archive.writestr("user.json", '{"user_id":"test-account"}')
            archive.writestr("chat_sessions/same.json", json.dumps({
                "id": "same", "title": "Same title", "current_message_id": "alternative",
                "messages": [
                    {"id": "message", "role": "USER", "parent_id": None,
                     "fragments": [{"type": "REQUEST", "content": "shared needle DeepSeek"}]},
                    {"id": "first", "role": "ASSISTANT", "parent_id": "message",
                     "fragments": [{"type": "RESPONSE", "content": "first branch"}]},
                    {"id": "alternative", "role": "ASSISTANT", "parent_id": "message",
                     "fragments": [{"type": "THINK", "content": "fixture reasoning", "elapsed_secs": 0},
                                   {"type": "TOOL_SEARCH", "queries": ["fixture query"], "results": [{"title": "A result"}]},
                                   {"type": "RESPONSE", "content": "current answer"},
                                   {"type": "FILE", "files": [
                                       {"export_path": "chat_sessions/diagram.png", "file_name": "diagram.png"},
                                       {"id": "unavailable", "file_name": "missing.pdf"},
                                   ]}]},
                ],
            }))
            archive.writestr("chat_sessions/diagram.png", b"synthetic asset")
        return path

    def test_delete_deepseek_asset_keeps_the_message_and_raw_export_valid(self):
        archive = self.write_deepseek()
        result = import_export("deepseek", archive, self.vault)
        reader = ReaderRepository(self.vault / "canonical/archive.sqlite", self.vault)
        digest = hashlib.sha256(b"synthetic asset").hexdigest()
        copy, = (self.vault / "raw").rglob("diagram.png")
        message_file = copy.with_name("same.json")
        original = message_file.read_bytes()
        reader.delete_asset(digest)
        self.assertFalse(copy.exists())
        self.assertEqual(message_file.read_bytes(), original)
        self.assertEqual(import_export("deepseek", archive, self.vault)["snapshot_id"], result["snapshot_id"])
        with zipfile.ZipFile(archive) as original_zip:
            self.assertEqual(original_zip.read("chat_sessions/diagram.png"), b"synthetic asset")
        item = reader.library()["items"][0]
        detail = reader.get_conversation(item["snapshot_id"], item["identity_key"])["conversation"]
        message = detail["current_branch"][-1]["message"]
        self.assertEqual(message["attachments"][0]["status"], "deleted")
        self.assertIsNone(message["attachments"][0]["download_url"])
        self.assertTrue(validate_archive(self.vault).ok)

    def test_text_chats_cli_exports_all_providers_and_chatgpt_format(self):
        chatgpt = self.root / "chatgpt"
        chatgpt.mkdir()
        self.write_chatgpt({"content_type": "text", "parts": ["Archived ChatGPT"]}).rename(
            chatgpt / "conversations.json"
        )
        manifest = self.root / "chatgpt-manifest.json"
        write_manifest(
            build_manifest(chatgpt, source_id="fixture", source_kind="chatgpt_official_export",
                           captured_at="2026-11-30"),
            manifest, evidence_root=chatgpt,
        )
        import_chatgpt_export(
            evidence_root=chatgpt, manifest_path=manifest, output_root=self.vault, identity_scope="fixture",
        )
        import_export("claude", self.write_claude(), self.vault, scope="fixture")
        import_export("deepseek", self.write_deepseek(), self.vault)

        for mode in ("markdown", "chatgpt"):
            output = self.root / f"{mode}.zip"
            stdout = io.StringIO()
            with redirect_stdout(stdout):
                code = main(["export", "text-chats", str(self.vault), str(output), "--format", mode])
            self.assertEqual(code, 0)
            result = json.loads(stdout.getvalue())
            with zipfile.ZipFile(output) as archive:
                if mode == "chatgpt":
                    self.assertEqual(result["providers"], {"chatgpt": 1})
                    self.assertEqual(archive.namelist(), ["conversations.json"])
                    self.assertEqual(
                        json.loads(archive.read("conversations.json")),
                        json.loads((chatgpt / "conversations.json").read_text()),
                    )
                    continue
                self.assertEqual(result["providers"], {"chatgpt": 1, "claude": 1, "deepseek": 1})
                index = json.loads(archive.read("index.json"))
                self.assertEqual([item["native_id"] for item in index], ["same"] * 3)
                texts = {item["provider"]: archive.read(item["path"]).decode() for item in index}
                self.assertIn("Archived ChatGPT", texts["chatgpt"])
                self.assertIn("shared needle Claude", texts["claude"])
                self.assertIn("current answer", texts["deepseek"])
                self.assertIn("first branch", texts["deepseek"])
                self.assertNotIn("fixture reasoning", texts["deepseek"])
                self.assertFalse(any(name.endswith(".png") for name in archive.namelist()))

        selected = self.root / "selected.zip"
        with redirect_stdout(io.StringIO()):
            self.assertEqual(main([
                "export", "text-chats", str(self.vault), str(selected),
                "--provider", "claude", "--provider", "deepseek",
            ]), 0)
        with zipfile.ZipFile(selected) as archive:
            index = json.loads(archive.read("index.json"))
            self.assertEqual({item["provider"] for item in index}, {"claude", "deepseek"})

    def test_identity_search_branch_attachments_and_legacy_citation(self):
        legacy = self.root / "legacy"
        legacy.mkdir()
        self.write_chatgpt({"content_type": "text", "parts": ["shared needle ChatGPT"]}).rename(
            legacy / "conversations.json"
        )
        self.vault.mkdir()
        manifest = self.vault / "evidence.json"
        write_manifest(
            build_manifest(legacy, source_id="chatgpt-fixture", source_kind="chatgpt_official_export",
                           captured_at="2026-11-30"),
            manifest, evidence_root=legacy,
        )
        import_chatgpt_export(evidence_root=legacy, manifest_path=manifest, output_root=self.vault,
                              identity_scope="same-account")
        reader = ReaderRepository(self.vault / "canonical/archive.sqlite", self.vault)
        first = reader.library()["items"][0]
        before = reader.get_conversation(first["snapshot_id"], first["identity_key"])
        message = before["conversation"]["current_branch"][0]["message"]
        annotation = AnnotationStore(self.vault)
        annotation.bookmark(message["identity_key"], message["source_id"], "Same title")

        for provider, export in (("claude", self.write_claude()), ("deepseek", self.write_deepseek())):
            result = import_export(provider, export, self.vault, scope="same-account")
            repeated = import_export(provider, export, self.vault, scope="same-account")
            self.assertEqual(repeated["status"], "no_op")
            self.assertEqual(repeated["snapshot_id"], result["snapshot_id"])
        import_export("deepseek", self.root / "deepseek.zip", self.vault)
        self.assertEqual(list(conversation_versions(self.vault, "same-account")), [first["identity_key"]])
        repeated = import_chatgpt_export(evidence_root=legacy, manifest_path=manifest, output_root=self.vault,
                                         identity_scope="same-account")
        self.assertEqual(repeated.status, "no_op")

        items = reader.library(query="shared needle")["items"]
        self.assertEqual({item["provider"] for item in items}, {"openai", "claude", "deepseek"})
        self.assertEqual({item["native_id"] for item in items}, {"same"})
        self.assertEqual({item["title"] for item in items}, {"Same title"})
        self.assertEqual(len({item["identity_key"] for item in items}), 4)
        self.assertEqual(reader.library(provider="deepseek", identity_scope="same-account")["pagination"]["total"], 1)
        self.assertEqual(reader.library(source_key="deepseek_export:same-account")["pagination"]["total"], 1)
        supplemental = "deepseek_export:same-account"
        primary = next(item["source_key"] for item in items if item["provider"] == "deepseek"
                       and item["source_key"] != supplemental)
        (self.vault / "reader-accounts.json").write_text(json.dumps({supplemental: primary}))
        self.assertEqual(reader.list_snapshots()["account_sources"], {supplemental: primary})
        grouped = reader.library(source_key=primary, provider="deepseek", latest_only=True)
        self.assertEqual({item["source_key"] for item in grouped["items"]}, {primary, supplemental})
        hits = reader.library(query="first branch", provider="deepseek")["items"]
        self.assertEqual(len(hits), 2)
        for item in hits:
            self.assertEqual(item["preview"], "first branch")
            self.assertEqual(item["matched_message_id"], item["identity_key"] + "/messages/first")

        for item in items:
            entry = reader.get_conversation(item["snapshot_id"], item["identity_key"])["conversation"]
            hit = entry["current_branch"][0]["message"]
            self.assertTrue(hit["text"].startswith("shared needle"))
            self.assertEqual(reader.citation(hit["source_id"])["conversation_id"], item["identity_key"])
            if item["provider"] == "deepseek":
                self.assertEqual(entry["stats"]["branch_points"], 1)
                self.assertEqual(entry["alternative_nodes"][0]["message"]["text"], "first branch")
                answer = entry["current_branch"][1]["message"]
                self.assertEqual(answer["text"], "current answer")
                reasoning, tool = answer["evidence"]
                self.assertEqual(reasoning["text"], "fixture reasoning")
                self.assertEqual(reasoning["data"]["耗时（秒）"], 0)
                self.assertEqual(tool["pointer"], "/messages/2/fragments/1")
                self.assertEqual(tool["data"]["查询"], ["fixture query"])
                self.assertFalse(reader.library(query="fixture reasoning", provider="deepseek")["items"])
                attachments = answer["attachments"]
                self.assertEqual([asset["status"] for asset in attachments], ["resolved", "unresolved"])
                with reader.open_asset(attachments[0]["sha256"]) as asset:
                    self.assertEqual(asset.file.read(), b"synthetic asset")
        self.assertEqual(annotation.bookmarks()[0]["message_id"], message["identity_key"])
        self.assertEqual(reader.citation(message["source_id"])["snapshot_key"], "chatgpt-fixture")
        self.assertEqual(reader.get_conversation(first["snapshot_id"], first["identity_key"]), before)
        result = validate_archive(self.vault)
        self.assertTrue(result.ok, [(i.name, i.count) for i in result.checks if i.status == "fail"])

    def test_chatgpt_content_shape_change_preserves_normalized_message(self):
        def decode(body):
            stream = io.StringIO()
            count = decode_export("chatgpt", self.write_chatgpt(body), stream, scope="fixture")
            self.assertEqual(count, 1)
            header, record = map(json.loads, stream.getvalue().splitlines())
            self.assertEqual(header["schema"], DECODE_SCHEMA)
            return record["nodes"][0]["message"]

        previous = decode({"content_type": "text", "parts": [{"text": "format variation"}]})
        changed = decode({"content_type": "text", "text": "format variation", "revision": 2})
        self.assertEqual(previous["text"], changed["text"])
        self.assertEqual(changed["pointer"], "/0/mapping/message/message")
        self.assertEqual(changed["raw"]["content"]["revision"], 2)

    def test_legacy_csv_keeps_source_rows_and_unknown_timezone(self):
        source = self.root / "chat.csv"
        source.write_text("id,time,role,content\n"
                          "10,2024-01-01 12:00:00,user,legacy prompt\n"
                          "11,2024-01-01 12:00:00,assistant,legacy answer\n")
        with self.assertRaisesRegex(DecodeError, "identity-scope"):
            import_export("deepseek", source, self.vault)
        import_export("deepseek", source, self.vault, scope="legacy")
        reader = ReaderRepository(self.vault / "canonical/archive.sqlite", self.vault)
        self.assertEqual(reader.library()["items"][0]["preview"], "legacy prompt")
        item = reader.library(query="legacy answer")["items"][0]
        self.assertEqual(item["preview"], "legacy answer")
        entry = reader.get_conversation(item["snapshot_id"], item["identity_key"])["conversation"]
        self.assertIsNone(entry["create_time"])
        self.assertEqual(entry["source"]["json_pointer"], "/rows/0")
        self.assertEqual(entry["current_branch"][1]["message"]["json_pointer"], "/rows/1")
        self.assertEqual({note["code"] for note in entry["diagnostics"]},
                         {"missing_timestamp_timezone", "inferred_legacy_thread"})

    def test_claude_official_root_and_unselected_branches(self):
        export = self.root / "claude"
        export.mkdir()
        (export / "users.json").write_text('[{"uuid":"account","email_address":"fixture@example.test"}]')
        (export / "conversations.json").write_text(json.dumps([{
            "uuid": "conversation", "name": "Claude branch fixture", "account": {"uuid": "account"},
            "chat_messages": [
                {"uuid": "root", "sender": "human", "parent_message_uuid": "00000000-0000-4000-8000-000000000000",
                 "content": [{"type": "text", "text": "Root fixture"}]},
                {"uuid": "left", "sender": "assistant", "parent_message_uuid": "root",
                 "attachments": [{"file_name": "notes.txt", "extracted_content": "Extracted fixture text"}],
                 "content": [
                     {"type": "thinking", "thinking": "A brief thought", "summaries": [{"summary": "Summary"}]},
                     {"type": "tool_use", "name": "fixture", "id": "tool-1", "input": {"key": "value"}},
                     {"type": "tool_result", "name": "fixture", "tool_use_id": "tool-1", "is_error": False,
                      "content": [{"type": "text", "text": "Tool output"}]},
                     {"type": "text", "text": "Search alternate fixture", "citations": [{"uuid": "ref"}]},
                 ]},
                {"uuid": "right", "sender": "assistant", "parent_message_uuid": "root",
                 "content": [{"type": "text", "text": "Second answer fixture"}]},
            ],
        }]))
        import_export("claude", export, self.vault)
        reader = ReaderRepository(self.vault / "canonical/archive.sqlite", self.vault)
        item = reader.library(query="Search alternate", provider="claude")["items"][0]
        detail = reader.get_conversation(item["snapshot_id"], item["identity_key"])
        self.assertEqual(detail["snapshot"]["source"]["account_email"], "fixture@example.test")
        self.assertEqual(reader.list_snapshots()["items"][0]["source"]["account_email"], "fixture@example.test")
        conversation = detail["conversation"]
        self.assertEqual(conversation["current_branch"], [])
        self.assertEqual(len(conversation["alternative_nodes"]), 3)
        self.assertEqual(conversation["stats"]["branch_points"], 1)
        self.assertIn("missing_current_message", {item["code"] for item in conversation["diagnostics"]})
        message = next(n["message"] for n in conversation["alternative_nodes"] if n["native_id"] == "left")
        self.assertEqual(message["text"], "Search alternate fixture")
        reasoning, call, result, citation, attachment = message["evidence"]
        self.assertEqual(reasoning["data"]["摘要"], ["Summary"])
        self.assertEqual(call["data"]["调用 ID"], result["data"]["调用 ID"])
        self.assertEqual(result["text"], "Tool output")
        self.assertEqual(citation["pointer"], "/0/chat_messages/1/content/3/citations")
        self.assertEqual(attachment["pointer"], "/0/chat_messages/1/attachments/0/extracted_content")
        self.assertEqual(attachment["text"], "Extracted fixture text")
        self.assertIsNone(message["attachments"][0]["download_url"])

    def test_claude_manifest_needs_conversation_payload(self):
        source = self.root / "manifest.json"
        source.write_text('{"data_files":[]}')
        with self.assertRaisesRegex(DecodeError, "downloaded conversations ZIP"):
            decode_export("claude", source, io.StringIO())
