import contextlib
import io
import json
import os
import shutil
import sqlite3
import tempfile
import unittest
import zipfile
from pathlib import Path

from personal_vault.archive_validation import validate_archive
from personal_vault.evidence import load_manifest, verify_manifest
from personal_vault.reader import ReaderRepository
from personal_vault.update_export import extract_export, latest_export, main
from personal_vault.workflow import WorkflowError, compact_chatgpt_zip_assets
from tests import test_chatgpt_export


class UpdateExportTests(unittest.TestCase):
    def test_deleted_zip_attachment_preserves_messages_and_stays_deleted_on_import(self):
        with tempfile.TemporaryDirectory() as temporary, contextlib.redirect_stdout(io.StringIO()):
            root = Path(temporary)
            vault = root / "vault"
            conversation = test_chatgpt_export.ChatGPTExportImportTests.conversation()
            conversation["mapping"]["message-1"]["message"]["metadata"]["attachments"] = [
                {"id": "file-asset-1", "name": "source.txt"}
            ]
            original = json.dumps([conversation])
            packages = [root / f"2026-10-{day:02d}.zip" for day in (2, 3, 4)]
            for archive in packages:
                with zipfile.ZipFile(archive, "w") as bundle:
                    bundle.writestr("export/conversations.json", original)
                    bundle.writestr("export/file-asset-1.dat", b"synthetic attachment")
            def update(archive):
                self.assertEqual(main([str(archive), "--vault-root", str(vault)]), 0)
            for archive in packages[:2]:
                update(archive)

            database_path = vault / "canonical/archive.sqlite"
            def rows():
                with contextlib.closing(sqlite3.connect(database_path)) as db:
                    return (
                        db.execute("SELECT * FROM message_versions ORDER BY id").fetchall(),
                        db.execute("SELECT * FROM message_asset_refs ORDER BY id").fetchall(),
                    )
            before = rows()
            self.assertEqual(len(before[1]), 2)
            with contextlib.closing(sqlite3.connect(database_path)) as db:
                digest, storage_path = db.execute("SELECT sha256, storage_path FROM assets").fetchone()
            repository = ReaderRepository(database_path, vault)
            repository.delete_asset(digest)
            repository.delete_asset(digest)
            self.assertEqual(rows(), before)
            self.assertFalse((vault / storage_path).exists())
            update(packages[0])
            self.assertEqual(rows(), before)
            update(packages[2])
            for archive in packages:
                snapshot = f"chatgpt-new-account-2026-10-{archive.stem[-2:]}"
                export = vault / "evidence" / "zip" / snapshot / "export"
                self.assertFalse((export / "file-asset-1.dat").exists())
                self.assertEqual((export / "conversations.json").read_text(), original)
            self.assertFalse((vault / storage_path).exists())
            self.assertTrue(validate_archive(vault).ok)

    def test_latest_selection_and_real_repeat_import(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            exports = root / "exports"
            exports.mkdir()
            for name in ("2026-09-01", "2026-09-24"):
                path = exports / name
                path.mkdir()
                conversation = test_chatgpt_export.ChatGPTExportImportTests.conversation()
                (path / "conversations-000.json").write_text(json.dumps([conversation]))
                (path / "attachment.dat").write_bytes(b"asset")
            (exports / "2026-09-25").mkdir()
            self.assertEqual(latest_export(exports).name, "2026-09-24")
            args = ["--export-root", str(exports), "--vault-root", str(root / "vault")]
            with contextlib.redirect_stdout(io.StringIO()) as out:
                self.assertEqual(main(args), 0)
                self.assertEqual(main(args), 0)
            self.assertIn('"import_status": "no_op"', out.getvalue())
            with contextlib.closing(sqlite3.connect(root / "vault/canonical/archive.sqlite")) as db:
                self.assertEqual(db.execute("SELECT count(*) FROM snapshots").fetchone()[0], 1)
                asset_path = db.execute("SELECT storage_path FROM assets").fetchone()[0]
            source_asset = exports / "2026-09-24/attachment.dat"
            self.assertFalse(source_asset.samefile(root / "vault" / asset_path))

    def test_zip_import_progress_repeat_and_change_summary(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            archive = root / "2026-10-02.zip"
            conversation = test_chatgpt_export.ChatGPTExportImportTests.conversation()
            conversation["mapping"]["message-1"]["message"]["content"] = {
                "content_type": "image_asset_pointer",
                "asset_pointer": "file-service://file-asset-1",
            }
            with zipfile.ZipFile(archive, "w") as bundle:
                bundle.writestr("export/conversations.json", json.dumps([conversation]))
                bundle.writestr("export/file-asset-1.dat", b"asset")
            args = [str(archive), "--vault-root", str(root / "vault")]
            with contextlib.redirect_stdout(io.StringIO()) as out:
                self.assertEqual(main(args), 0)
                self.assertIn('"added_conversations": 1', out.getvalue())
                self.assertIn("阶段：增量导入", out.getvalue())
            vault = root / "vault"
            snapshot = "chatgpt-new-account-2026-10-02"
            evidence = vault / "evidence" / "zip" / snapshot / "export"
            with contextlib.closing(sqlite3.connect(vault / "canonical/archive.sqlite")) as db:
                asset_path = db.execute("SELECT storage_path FROM assets").fetchone()[0]
                self.assertEqual(db.execute(
                    "SELECT resolution_status FROM message_asset_refs"
                ).fetchone()[0], "resolved")
            extracted_asset = evidence / "file-asset-1.dat"
            stored_asset = vault / asset_path
            self.assertTrue(extracted_asset.samefile(stored_asset))
            manifest = load_manifest(vault / "manifests" / "sources" / snapshot / "manifest.json")
            self.assertTrue(verify_manifest(evidence, manifest).ok)
            with contextlib.redirect_stdout(io.StringIO()) as out:
                self.assertEqual(main(args), 0)
                self.assertIn('"import_status": "no_op"', out.getvalue())
                self.assertIn('"added_conversations": 0', out.getvalue())
                self.assertIn('"unchanged_conversations": 1', out.getvalue())
            extracted_asset.unlink()
            extracted_asset.write_bytes(b"other")
            with self.assertRaisesRegex(WorkflowError, "content no longer matches"):
                compact_chatgpt_zip_assets(evidence_root=evidence, vault_root=vault, manifest=manifest)
            self.assertEqual(extracted_asset.read_bytes(), b"other")
            self.assertEqual(stored_asset.read_bytes(), b"asset")
            extracted_asset.write_bytes(b"asset")
            self.assertEqual(compact_chatgpt_zip_assets(
                evidence_root=evidence, vault_root=vault, manifest=manifest
            ), 1)
            self.assertTrue(extracted_asset.samefile(stored_asset))
            next_archive = root / "2026-10-03.zip"
            shutil.copyfile(archive, next_archive)
            with contextlib.redirect_stdout(io.StringIO()) as out:
                self.assertEqual(main([str(next_archive), "--vault-root", str(vault)]), 0)
                self.assertIn('"unchanged_conversations": 1', out.getvalue())
            next_asset = evidence.parent.with_name("chatgpt-new-account-2026-10-03") / "export" / extracted_asset.name
            self.assertTrue(next_asset.samefile(extracted_asset))

    def test_non_dated_directory_requires_date(self):
        with tempfile.TemporaryDirectory() as temporary, contextlib.redirect_stderr(io.StringIO()):
            with self.assertRaises(SystemExit) as result:
                main([temporary])
            self.assertEqual(result.exception.code, 1)


class ZipIdentityTests(unittest.TestCase):
    def test_same_path_size_and_mtime_with_changed_content_is_rejected(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            archive = root / "export.zip"
            def write(value):
                with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_STORED) as bundle:
                    bundle.writestr("conversations.json", value)
            write('["before"]')
            original = archive.stat()
            extracted = extract_export(archive, root / "vault", "snapshot")
            self.assertEqual(extract_export(archive, root / "vault", "snapshot"), extracted)
            write('["after!"]')
            os.utime(archive, ns=(original.st_atime_ns, original.st_mtime_ns))
            self.assertEqual(archive.stat().st_size, original.st_size)
            self.assertEqual(archive.stat().st_mtime_ns, original.st_mtime_ns)
            with self.assertRaisesRegex(ValueError, "source-id"):
                extract_export(archive, root / "vault", "snapshot")
            self.assertEqual((extracted / "conversations.json").read_text(), '["before"]')
            fresh = extract_export(archive, root / "vault", "snapshot-new")
            self.assertEqual((fresh / "conversations.json").read_text(), '["after!"]')

    def test_legacy_marker_cannot_certify_existing_extraction(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            archive = root / "export.zip"
            with zipfile.ZipFile(archive, "w") as bundle:
                bundle.writestr("conversations.json", "[]")
            extract_export(archive, root / "vault", "snapshot")
            marker = root / "vault/evidence/zip/snapshot.zip-input.json"
            stat = archive.stat()
            marker.write_text(json.dumps({"path": str(archive), "size": stat.st_size, "mtime_ns": stat.st_mtime_ns}))
            with self.assertRaisesRegex(ValueError, "source-id"):
                extract_export(archive, root / "vault", "snapshot")
