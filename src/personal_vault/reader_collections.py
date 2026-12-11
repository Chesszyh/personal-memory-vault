"""Read auxiliary export families from their preserved source records."""
from contextlib import contextmanager
from datetime import date, datetime
import hashlib
from http import HTTPStatus
import json
from pathlib import Path, PurePosixPath
import shutil
import subprocess
import tempfile
from urllib.parse import urlencode
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from .annotations import AnnotationStore


def _error(message, status=HTTPStatus.BAD_REQUEST):
    from .reader import ReaderError
    return ReaderError(message, status=status)


def _url(endpoint, **params):
    return endpoint + '?' + urlencode(params)


class ArchiveCollections:
    def __init__(self, repository):
        self.repository = repository

    def _snapshot(self, database, snapshot_id):
        return self.repository._snapshot(database, snapshot_id)

    def _records(self, database, snapshot_id, prefix):
        rows = database.execute("""SELECT id,source_file_path,raw_json FROM source_records
            WHERE snapshot_id=? AND record_scope='file_root'
            AND substr(source_file_path,1,?)=? ORDER BY source_file_path""",
            (snapshot_id, len(prefix), prefix))
        return {r['source_file_path']: {'record_id': r['id'], 'data': json.loads(r['raw_json'])} for r in rows}

    def _coverage(self, database, snapshot_id):
        return {r['evidence_path']: dict(r) for r in database.execute(
            'SELECT * FROM source_file_coverage WHERE snapshot_id=?', (snapshot_id,))}

    def _download(self, snapshot_id, path):
        return _url('/api/archive/download', snapshot_id=snapshot_id, path=path)

    def _works(self, database, snapshot_id):
        records = self._records(database, snapshot_id, 'sites/projects/')
        records.update(self._records(database, snapshot_id, 'pages/'))
        result = []
        for path, record in records.items():
            parts = PurePosixPath(path).parts
            data = record['data']
            if len(parts) == 4 and parts[:2] == ('sites', 'projects') and parts[-1] == 'project.json':
                meta = data.get('metadata', {})
                result.append(dict(id=parts[2], kind='site', title=meta.get('title') or parts[2],
                    description=meta.get('description', ''), url=meta.get('current_live_url'),
                    record_id=record['record_id']))
            elif len(parts) == 4 and parts[0] == 'pages' and parts[2:] == ('content', 'current.json'):
                projection = data.get('projection') or {}
                result.append(dict(id=parts[1], kind='page', title=projection.get('title') or '未命名文档',
                    description=projection.get('preview') or '', updated_at=projection.get('updated_at'),
                    record_id=record['record_id']))
        return result

    def works(self, snapshot_id, query='', kind=''):
        if kind not in ('', 'site', 'page'):
            raise _error('作品类型无效。')
        with self.repository._connection() as db:
            self._snapshot(db, snapshot_id)
            items = self._works(db, snapshot_id)
        query = query.strip().casefold()
        items = [x for x in items if (not kind or x['kind'] == kind) and
                 (not query or query in (x['title'] + '\n' + x['description']).casefold())]
        return {'items': items, 'total': len(items)}

    def work(self, snapshot_id, work_id, version=''):
        with self.repository._connection() as db:
            snapshot = self._snapshot(db, snapshot_id)
            item = next((x for x in self._works(db, snapshot_id) if x['id'] == work_id), None)
            if item is None:
                raise _error('作品未在这份快照中找到。', HTTPStatus.NOT_FOUND)
            prefix = ('sites/projects/' if item['kind'] == 'site' else 'pages/') + work_id + '/'
            records = self._records(db, snapshot_id, prefix)
            coverage = self._coverage(db, snapshot_id)
            files = [dict(path=p, size_bytes=r['size_bytes'],
                          download_url=self._download(snapshot_id, p),
                          available=self._evidence_path(snapshot['snapshot_key'], p) is not None)
                     for p, r in coverage.items() if p.startswith(prefix)]
            # JSON source records remain readable even when the original evidence tree was moved.
            sources = [dict(path=p, record_id=r['record_id'], data=r['data']) for p, r in records.items()]
            item.update(files=files, sources=sources)
            if item['kind'] == 'site':
                item['versions'] = [r for r in sources if '/versions/' in r['path']]
                item['deployments'] = [r for r in sources if '/deployments/' in r['path']]
                item['repositories'] = [f for f in files if f['path'].endswith('.bundle')]
                context = self._records(db, snapshot_id, 'sites/projects/edit-contexts/')
                item['sources'] += [r | {'path': p} for p, r in context.items()
                                    if p == 'sites/projects/edit-contexts/' + work_id + '.json']
            else:
                current = records[prefix + 'content/current.json']['data']
                checkpoints = [r for r in sources if '/checkpoints/' in r['path']]
                item['versions'] = checkpoints
                item['history'] = [r for r in sources if '/history/' in r['path']]
                item['projection'] = current.get('projection') or {}
                selected = next((r for r in checkpoints if str(r['record_id']) == version), None)
                if version and selected is None:
                    raise _error('文档版本未找到。', HTTPStatus.NOT_FOUND)
                if selected is None:
                    head = current.get('head') or {}
                    selected = next((r for r in checkpoints if
                        r['data'].get('checkpoint', {}).get('checkpoint_id') == head.get('checkpoint_id')), None)
                item['document'] = selected['data'].get('document') if selected else None
                item['selected_version'] = selected['record_id'] if selected else None
                item['current_sequence'] = current.get('through_sequence')
                item['historical'] = bool(version)
                item['deltas'] = current.get('deltas') or []
        return item

    def files(self, snapshot_id, query='', kind='', status='', limit=50, offset=0, *,
              date_from='', date_to='', project='', time_zone='UTC'):
        from .reader import _pagination, _pagination_payload
        limit, offset = _pagination(limit, offset, maximum=200)
        if kind not in ('', 'image', 'audio', 'video', 'document', 'other'):
            raise _error('文件类型无效。')
        if status not in ('', 'resolved', 'unresolved', 'ambiguous', 'deleted', 'deletion_pending'):
            raise _error('文件状态无效。')
        try:
            zone = ZoneInfo(time_zone)
            for value in (date_from, date_to):
                if value:
                    date.fromisoformat(value)
            if date_from and date_to and date_from > date_to:
                raise ValueError()
        except (ValueError, ZoneInfoNotFoundError) as error:
            raise _error('日期范围或时区无效。') from error
        with self.repository._connection() as db:
            snapshot = self._snapshot(db, snapshot_id)
            rows = db.execute("""SELECT sr.id,sr.raw_json,lr.resolution_status,a.sha256
                FROM source_records sr LEFT JOIN library_asset_refs lr
                ON lr.snapshot_id=sr.snapshot_id AND lr.evidence_path=json_extract(sr.raw_json,'$.file_id')
                LEFT JOIN asset_observations ao ON ao.id=lr.asset_observation_id
                LEFT JOIN assets a ON a.id=ao.asset_id
                WHERE sr.snapshot_id=? AND sr.record_kind='library_file' ORDER BY sr.array_index,sr.id""", (snapshot_id,))
            conversations = self._conversation_links(db, snapshot)
            labels = AnnotationStore(self.repository.vault_root).project_labels()
            items, projects = [], {}
            for row in rows:
                raw = json.loads(row['raw_json'])
                mime = raw.get('mime_type') or ''
                category = mime.split('/')[0] if mime.split('/')[0] in ('image', 'audio', 'video') else (
                    'document' if mime.startswith('text/') or any(x in mime for x in ('pdf', 'document', 'sheet', 'presentation')) else 'other')
                native = raw.get('origination_thread_id')
                asset_status = self.repository.attachment_status(row['sha256'], row['resolution_status'] or 'unresolved')
                item = dict(id=row['id'], title=raw.get('file_name') or raw.get('normalized_name') or raw.get('file_id'),
                    kind=category, mime=mime, size_bytes=raw.get('file_size_bytes'),
                    created_at=raw.get('file_upload_time') or raw.get('created_at'),
                    status=asset_status, sha256=row['sha256'],
                    state=raw.get('state'), deleted_at=raw.get('deleted_at'),
                    conversation_url=conversations.get(native),
                    download_url=_url('/api/archive/file', record_id=row['id'])
                    if row['sha256'] and asset_status == 'resolved' else None)
                project_id = raw.get('gizmo_id') if raw.get('is_project') else None
                item['project_id'] = project_id
                item['project_name'] = labels.get(snapshot['identity_scope'] + ':' + project_id,
                    '项目 ' + project_id[-8:]) if project_id else None
                if project_id:
                    projects[project_id] = item['project_name']
                try:
                    day = datetime.fromisoformat(item['created_at']).astimezone(zone).date().isoformat() if item['created_at'] else None
                except (ValueError, TypeError):
                    day = None
                if ((not query or query.casefold() in str(item['title']).casefold()) and
                        (not kind or kind == category) and (not status or status == item['status']) and
                        (not project or (project_id is None if project == '__none__' else project_id == project)) and
                        (not date_from or (day and day >= date_from)) and
                        (not date_to or (day and day <= date_to))):
                    items.append(item)
        return dict(items=items[offset:offset + limit], pagination=_pagination_payload(limit, offset, len(items)),
            projects=[dict(id=key, name=value) for key, value in sorted(projects.items())])

    def file(self, record_id):
        with self.repository._connection() as db:
            row = db.execute("""SELECT sr.*,a.sha256 FROM source_records sr
                LEFT JOIN library_asset_refs lr ON lr.snapshot_id=sr.snapshot_id
                    AND lr.evidence_path=json_extract(sr.raw_json,'$.file_id')
                LEFT JOIN asset_observations ao ON ao.id=lr.asset_observation_id
                LEFT JOIN assets a ON a.id=ao.asset_id WHERE sr.id=? AND sr.record_kind='library_file'""", (record_id,)).fetchone()
            if row is None:
                raise _error('文件记录未找到。', HTTPStatus.NOT_FOUND)
            return dict(id=row['id'], snapshot_id=row['snapshot_id'], raw=json.loads(row['raw_json']), sha256=row['sha256'])

    def open_file(self, record_id):
        record = self.file(record_id)
        if not record['sha256']:
            raise _error('这条记录没有可下载的原件。', HTTPStatus.NOT_FOUND)
        asset = self.repository.open_asset(record['sha256'])
        from .reader import _safe_download_name
        asset.download_name = _safe_download_name(record['raw'].get('file_name'), asset.sha256)
        mime = record['raw'].get('mime_type')
        asset.content_type = mime if mime in ('image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'text/plain') else 'application/octet-stream'
        return asset

    def shares(self, snapshot_id, query='', conversation_id=None):
        with self.repository._connection() as db:
            snapshot = self._snapshot(db, snapshot_id)
            conversations = self._conversation_links(db, snapshot)
            rows = db.execute("""SELECT id,raw_json FROM source_records
                WHERE snapshot_id=? AND record_kind='shared_conversation' ORDER BY id""", (snapshot_id,))
            items = []
            for row in rows:
                raw = json.loads(row['raw_json'])
                if conversation_id and raw.get('conversation_id') != conversation_id:
                    continue
                if query and query.casefold() not in str(raw.get('title', '')).casefold():
                    continue
                items.append(dict(id=row['id'], title=raw.get('title') or '未命名分享',
                    anonymous=raw.get('is_anonymous'), conversation_url=conversations.get(raw.get('conversation_id')), raw=raw))
        return {'items': items, 'total': len(items)}

    def account(self, snapshot_id):
        with self.repository._connection() as db:
            snapshot = self._snapshot(db, snapshot_id)
            roots = {r['source_file_path']: dict(record_id=r['id'], data=json.loads(r['raw_json']))
                     for r in db.execute("""SELECT id,source_file_path,raw_json FROM source_records
                         WHERE snapshot_id=? AND record_scope='file_root'
                         AND source_file_path IN ('user.json','user_settings.json')""", (snapshot_id,))}
            return dict(identity_scope=snapshot['identity_scope'], captured_at=snapshot['captured_at'],
                profile=roots.get('user.json'), settings=roots.get('user_settings.json'))

    def record(self, record_id):
        with self.repository._connection() as db:
            row = db.execute('SELECT raw_json FROM source_records WHERE id=?', (record_id,)).fetchone()
            if row is None:
                raise _error('来源记录未找到。', HTTPStatus.NOT_FOUND)
            return json.loads(row[0])

    @staticmethod
    def _conversation_links(database, snapshot):
        rows = database.execute("""WITH ranked AS (SELECT ci.native_id,ci.identity_key,s.snapshot_key,
            row_number() OVER(PARTITION BY ci.id ORDER BY s.captured_at_us DESC,s.id DESC) AS rank
            FROM conversation_identities ci JOIN conversation_observations co ON co.conversation_identity_id=ci.id
            JOIN snapshots s ON s.id=co.snapshot_id
            WHERE ci.source_id=? AND (s.captured_at_us<? OR (s.captured_at_us=? AND s.id<=?)))
            SELECT * FROM ranked WHERE rank=1""", (snapshot['source_id'], snapshot['captured_at_us'],
                snapshot['captured_at_us'], snapshot['id']))
        return {r['native_id']: _url('/', snapshot=r['snapshot_key'], conversation=r['identity_key']) for r in rows}

    def _evidence_path(self, snapshot_key, path):
        base = self.repository.vault_root / 'evidence' / 'zip' / snapshot_key
        if base.is_symlink() or not base.is_dir():
            return None
        # ZIP imports allow either a root export or one wrapping directory.
        roots = [base] + [p for p in base.iterdir() if p.is_dir() and not p.is_symlink()]
        for root in roots:
            if (root / 'conversations.json').is_file() or next(root.glob('conversations-*.json'), None):
                target = root / path
                return target.relative_to(self.repository.vault_root) if target.is_file() else None
        return None

    def open_evidence(self, snapshot_id, path):
        from .reader import OpenedAsset, _open_regular_beneath, _safe_download_name
        with self.repository._connection() as db:
            snapshot = self._snapshot(db, snapshot_id)
            row = db.execute('SELECT * FROM source_file_coverage WHERE snapshot_id=? AND evidence_path=?',
                             (snapshot_id, path)).fetchone()
        if row is None:
            raise _error('文件未在来源清单中找到。', HTTPStatus.NOT_FOUND)
        relative = self._evidence_path(snapshot['snapshot_key'], path)
        if relative is None:
            raise _error('这份档案的原始导出文件当前不可用。', HTTPStatus.NOT_FOUND)
        file = _open_regular_beneath(self.repository.vault_root, relative.parts)
        try:
            if hashlib.file_digest(file, 'sha256').hexdigest() != row['sha256']:
                raise _error('文件内容与导入时的记录不一致。', HTTPStatus.CONFLICT)
            file.seek(0)
            return OpenedAsset(file, row['size_bytes'], row['sha256'],
                _safe_download_name(PurePosixPath(path).name, row['sha256']), 'application/octet-stream')
        except BaseException:
            file.close()
            raise

    @contextmanager
    def _site_repository(self, snapshot_id, work_id):
        work = self.work(snapshot_id, work_id)
        bundles = work.get('repositories', [])
        if not bundles:
            raise _error('这份作品没有源码备份。', HTTPStatus.NOT_FOUND)
        with tempfile.TemporaryDirectory(prefix='pmv-site-source-') as temporary:
            root = Path(temporary)
            with self.open_evidence(snapshot_id, bundles[0]['path']) as source, (root / 'source.bundle').open('wb') as output:
                shutil.copyfileobj(source.file, output)
            self._git('clone', '--bare', str(root / 'source.bundle'), str(root / 'repo.git'))
            yield root / 'repo.git'

    @staticmethod
    def _git(*args):
        try:
            return subprocess.run(['git', '-c', 'core.hooksPath=/dev/null', *map(str, args)],
                capture_output=True, check=True, timeout=30).stdout
        except (OSError, subprocess.SubprocessError) as error:
            raise _error('无法读取这份源码备份。') from error

    def source(self, snapshot_id, work_id, revision='HEAD', path=''):
        if revision != 'HEAD' and (len(revision) != 40 or any(c not in '0123456789abcdef' for c in revision)):
            raise _error('源码版本无效。')
        with self._site_repository(snapshot_id, work_id) as repo:
            commit = self._git('--git-dir', repo, 'rev-parse', '--verify', revision + '^{commit}').decode().strip()
            tree = self._git('--git-dir', repo, 'ls-tree', '-r', '-l', '-z', commit)
            files = []
            for entry in tree.split(b'\0'):
                if not entry:
                    continue
                fields, name = entry.split(b'\t', 1)
                mode, kind, sha, size = fields.split()
                if kind == b'blob':
                    files.append(dict(path=name.decode('utf-8', 'replace'), size_bytes=int(size), object_id=sha.decode()))
            result = {'revision': commit, 'files': files}
            if path:
                selected = next((f for f in files if f['path'] == path), None)
                if selected is None:
                    raise _error('源码文件未找到。', HTTPStatus.NOT_FOUND)
                if selected['size_bytes'] > 1024 * 1024:
                    result['preview_status'] = 'too_large'
                else:
                    data = self._git('--git-dir', repo, 'cat-file', 'blob', selected['object_id'])
                    result['preview_status'] = 'binary' if b'\0' in data else 'text'
                    if result['preview_status'] == 'text':
                        result['text'] = data.decode('utf-8', 'replace')
            return result
