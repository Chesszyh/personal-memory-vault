from contextlib import closing
import json
from pathlib import Path
import sqlite3
import tempfile
import threading
import unittest
import urllib.error
import urllib.request

from personal_vault.reader import ReaderError, ReaderRepository, create_reader_server
from personal_vault.reader_collections import ArchiveCollections
from tests.collection_fixture import add_collections
from tests.test_reader import ReaderFixture


class CollectionTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name) / 'vault'
        self.fixture = ReaderFixture(self.root)
        self.data = add_collections(self.fixture)
        self.reader = ReaderRepository(self.fixture.database_path, self.root)
        self.collections = ArchiveCollections(self.reader)

    def test_site_source_versions_downloads_and_read_only_queries(self):
        with closing(sqlite3.connect(self.reader.database_path)) as db:
            before = db.iterdump()
            original = '\n'.join(before)
        works = self.collections.works(2)
        self.assertEqual({x['kind'] for x in works['items']}, {'site','page'})
        self.assertEqual(self.collections.works(1)['items'], [])
        detail = self.collections.work(2,'project-0001')
        self.assertEqual(len(detail['versions']),1)
        self.assertEqual(len(detail['deployments']),1)
        source = self.collections.source(2,'project-0001',path='README.md')
        self.assertEqual(source['text'],'Synthetic source\n')
        self.assertEqual(self.collections.source(2,'project-0001',path='data.bin')['preview_status'],'binary')
        for revision, path in [('--help',''),('HEAD','../README.md')]:
            with self.assertRaises(ReaderError):
                self.collections.source(2,'project-0001',revision=revision,path=path)
        bundle = detail['repositories'][0]
        with self.collections.open_evidence(2,bundle['path']) as asset:
            self.assertTrue(asset.file.read().startswith(b'# v2 git bundle'))
        with closing(sqlite3.connect(self.reader.database_path)) as db:
            self.assertEqual('\n'.join(db.iterdump()),original)

    def test_evidence_hash_and_file_boundary_are_enforced(self):
        path = 'sites/projects/project-0001/cloudflare/r2/data.bin'
        target = self.data['evidence'] / path
        target.write_bytes(b'changed')
        with self.assertRaisesRegex(ReaderError,'不一致'):
            self.collections.open_evidence(2,path)
        target.unlink()
        target.symlink_to('/etc/hosts')
        with self.assertRaises(ReaderError):
            self.collections.open_evidence(2,path)
        with self.assertRaises(ReaderError):
            self.collections.open_evidence(2,'../../etc/hosts')

    def test_page_checkpoints_history_and_invalid_versions(self):
        item = self.collections.work(2,'page-synthetic')
        self.assertEqual(len(item['versions']),2)
        self.assertEqual(len(item['history']),1)
        self.assertEqual(item['document']['through_sequence'],1)
        old = next(v for v in item['versions'] if v['data']['checkpoint']['through_sequence'] == 0)
        self.assertEqual(self.collections.work(2,'page-synthetic',str(old['record_id']))['document']['through_sequence'],0)
        with self.assertRaises(ReaderError): self.collections.work(2,'page-synthetic','missing')

    def test_files_pagination_filters_originals_and_missing_links(self):
        data = self.collections.files(2,limit=1)
        self.assertEqual(data['pagination']['total'],3)
        self.assertEqual(data['pagination']['next_offset'],1)
        self.assertNotEqual(data['items'][0]['id'],self.collections.files(2,limit=1,offset=1)['items'][0]['id'])
        self.assertEqual(self.collections.files(2,status='resolved')['pagination']['total'],1)
        self.assertEqual(self.collections.files(2,project='g-p-synthetic')['pagination']['total'],1)
        self.assertEqual(self.collections.files(2,date_from='2026-10-02',date_to='2026-10-02',time_zone='Asia/Shanghai')['pagination']['total'],3)
        self.assertEqual(self.collections.files(2,date_from='2026-10-02',time_zone='UTC')['pagination']['total'],0)
        self.assertEqual(self.collections.files(2,query='file 2')['items'][0]['conversation_url'],None)
        self.assertIn('conversation=',data['items'][0]['conversation_url'])
        with self.collections.open_file(self.data['files'][0]) as asset:
            self.assertEqual(asset.file.read(),self.fixture.asset_bytes)
            self.assertEqual(asset.download_name,'Synthetic file 0.txt')
        with self.assertRaises(ReaderError): self.collections.open_file(self.data['files'][1])
        with self.assertRaises(ReaderError): self.collections.files(2,date_from='invalid')

    def test_file_catalog_keeps_removed_attachment_records(self):
        record_id = self.data['files'][0]
        original = self.collections.file(record_id)
        self.reader.delete_asset(original['sha256'])

        self.assertEqual(self.collections.files(2, status='resolved')['items'], [])
        item, = self.collections.files(2, status='deleted')['items']
        self.assertEqual(item['id'], record_id)
        self.assertIsNone(item['download_url'])
        self.assertEqual(self.collections.file(record_id), original)
        with self.assertRaises(ReaderError) as error:
            self.collections.open_file(record_id)
        self.assertEqual(error.exception.status, 410)

    def test_shares_attach_to_conversations_and_filter_the_library(self):
        self.assertEqual(self.collections.shares(2)['total'],2)
        self.assertIsNone(self.collections.shares(2,query='Missing')['items'][0]['conversation_url'])
        self.assertEqual(self.reader.library(shared_only=True)['pagination']['total'],1)
        detail = self.reader.get_conversation(2,self.fixture.c1_key)['conversation']
        self.assertEqual(len(detail['shares']),1)
        self.assertTrue(detail['shares'][0]['anonymous'])

    def test_account_and_dot_metadata_keep_unknown_fields(self):
        account = self.collections.account(2)
        self.assertEqual(account['profile']['data']['email'],'fixture@example.invalid')
        snapshots = {item['id']: item for item in self.reader.list_snapshots()['items']}
        self.assertEqual(snapshots[2]['source']['account_email'], 'fixture@example.invalid')
        self.assertIsNone(snapshots[1]['source']['account_email'])
        detail = self.reader.get_conversation(2, self.fixture.c1_key)
        self.assertEqual(detail['snapshot']['source']['account_email'], 'fixture@example.invalid')
        self.assertTrue(account['settings']['data'][0]['settings']['unknown_setting']['retained'])
        self.assertIsNone(self.collections.account(1)['profile'])
        group = self.reader.get_group_thread(2,self.fixture.group_key)['conversation']
        self.assertTrue(group['metadata']['should_auto_respond'])
        self.assertEqual(group['metadata']['name'],'dot')

    def test_http_routes_downloads_and_errors(self):
        server = create_reader_server(self.reader.database_path,self.root)
        worker = threading.Thread(target=server.serve_forever,daemon=True)
        worker.start()
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        base = 'http://127.0.0.1:' + str(server.server_port)
        try:
            for route in ['/archive/works','/archive/files','/archive/account','/archive/shares',
                          '/api/archive/works?snapshot_id=2','/api/archive/files?snapshot_id=2']:
                with opener.open(base+route) as response: self.assertEqual(response.status,200)
            with opener.open(base+'/api/archive/file?record_id='+str(self.data['files'][0])) as response:
                self.assertIn('attachment',response.headers['Content-Disposition'])
                self.assertEqual(response.read(),self.fixture.asset_bytes)
            with self.assertRaises(urllib.error.HTTPError) as error:
                opener.open(base+'/api/archive/work?snapshot_id=2&id=missing')
            self.assertEqual(error.exception.code,404)
            error.exception.close()
        finally:
            server.shutdown(); server.server_close(); worker.join()
