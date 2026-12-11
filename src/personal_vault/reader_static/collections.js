import {snapshotLabel} from './labels.js';
import {renderPageDocument} from './page_document.js';
import {attachmentStateLabel, canDeleteAttachment, deleteAttachment} from './attachment_actions.js';

const $ = id => document.getElementById(id);
const section = location.pathname.split('/').at(-1);
const titles = {works:'网站与文档', files:'文件库', shares:'分享记录', account:'账号与设置'};
let params = new URLSearchParams(location.search), snapshots = [], controller, nextOffset = null;
const content = $('collection-content'), status = $('collection-status-text');
function node(tag, text, className) {
  const el = document.createElement(tag);
  if (text != null) el.textContent = text;
  if (className) el.className = className;
  return el;
}
function link(label, url, download=false) {
  const a = node('a', label);
  const target = new URL(url, location.href);
  if (!['http:', 'https:'].includes(target.protocol)) return node('span', label);
  a.href = target.href;
  if (target.origin !== location.origin) { a.target = '_blank'; a.rel = 'noopener noreferrer'; }
  if (download) a.download = '';
  return a;
}
function button(label, action) {
  const b = node('button', label, 'activity-button'); b.type = 'button';
  b.addEventListener('click', () => Promise.resolve().then(action).catch(showError));
  return b;
}
function formatDate(value) {
  if (!value) return '时间未记录';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString('zh-CN');
}
function formatSize(value) {
  if (value == null) return '大小未记录';
  if (value < 1024) return value + ' B';
  if (value < 1048576) return (value / 1024).toFixed(1) + ' KB';
  return (value / 1048576).toFixed(1) + ' MB';
}
function rawDetails(title, value, recordId) {
  const details = node('details'); details.append(node('summary', title));
  details.append(node('pre', JSON.stringify(value, null, 2)));
  if (recordId) details.append(link('下载记录', '/api/archive/record?record_id=' + recordId, true));
  return details;
}
const labels = {email:'邮箱', birth_year:'出生年份', chatgpt_plus_user:'Plus 订阅', id:'标识', user_id:'用户标识',
  title:'名称', name:'名称', assistant_name:'助手名称', created_at:'创建时间', updated_at:'更新时间',
  should_auto_respond:'自动回复', last_action_at:'最近活动', last_read_at:'最近阅读', members:'成员',
  status:'状态', state:'状态', current_live_url:'网站地址', description:'简介', slug:'网址名称',
  source_commit_sha:'源码版本', source_kind:'源码类型', source_provider:'来源', version_number:'版本',
  url:'网址', kind:'类型', branch:'分支', provider:'提供方', document_type:'文档类型', deleted_at:'删除时间',
  file_name:'文件名', file_size_bytes:'文件大小', mime_type:'文件类型', file_upload_time:'上传时间',
  voice_name:'语音', voice_main_language:'语音语言', voice_mode:'语音模式', chat_theme:'主题',
  training_allowed:'允许用于训练', developer_mode:'开发者模式', connector_search_enabled:'连接器搜索',
  default_model_config:'默认模型', last_used_model_config:'最近使用模型', sidebar_customization:'侧栏设置',
  model_picker_persists_ultra_effort:'记住推理强度', model_picker_reasoning_effort_visibility:'显示推理强度',
  beta_settings:'实验功能', announcements:'通知', settings:'设置'};
function valueText(v) { return v == null || v === '' ? '未记录' : v === true ? '开启' : v === false ? '关闭' : typeof v === 'object' ? JSON.stringify(v, null, 2) : String(v); }
function fields(data) {
  const dl = node('dl', null, 'collection-fields');
  for (const [key, value] of Object.entries(data || {})) {
    dl.append(node('dt', labels[key] || key), node('dd', valueText(value)));
  }
  return dl;
}
function card(title, meta='') {
  const el = node('article', null, 'collection-card');
  if (meta) el.append(node('div', meta, 'collection-meta'));
  el.append(node('h2', title)); return el;
}
function showError(error) { status.textContent = error.message; }
async function api(route, query={}, signal) {
  const response = await fetch('/api/archive/' + route + '?' + new URLSearchParams({snapshot_id:params.get('snapshot_id'), ...query}), {signal});
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error?.message || '读取失败');
  return payload;
}
function navigate(values={}, replace=false) {
  params = new URLSearchParams({snapshot_id:params.get('snapshot_id'), ...values});
  history[replace ? 'replaceState' : 'pushState'](null, '', location.pathname + '?' + params);
  load();
}
function syncControls() {
  $('collection-query').value = params.get('q') || '';
  $('collection-kind').value = params.get('kind') || '';
  $('collection-status').value = params.get('status') || '';
  $('file-date-from').value = params.get('date_from') || '';
  $('file-date-to').value = params.get('date_to') || '';
  $('collection-search').hidden = section === 'account' || params.has('id');
  for (const a of document.querySelectorAll('[data-collection]')) {
    a.href = '/archive/' + a.dataset.collection + '?snapshot_id=' + params.get('snapshot_id');
    if (a.dataset.collection === section) a.setAttribute('aria-current', 'page');
  }
}
async function load(append=false) {
  controller?.abort(); controller = new AbortController(); const signal = controller.signal;
  if (!append) content.replaceChildren();
  $('collection-more').hidden = true; content.setAttribute('aria-busy', 'true');
  status.textContent = '正在读取…'; syncControls();
  try {
    if (section === 'works' && params.has('id')) {
      await showWork(await api('work', {id:params.get('id'), version:params.get('version') || ''}, signal));
      status.textContent = '';
    } else if (section === 'account') {
      showAccount(await api('account', {}, signal)); status.textContent = '';
    } else {
      const data = await api(section, {q:params.get('q') || '', kind:params.get('kind') || '',
        status:params.get('status') || '', offset:append ? nextOffset : 0,
        date_from:params.get('date_from') || '', date_to:params.get('date_to') || '',
        project:params.get('project') || '', time_zone:Intl.DateTimeFormat().resolvedOptions().timeZone}, signal);
      if (data.projects) {
        const select = $('file-project'); select.replaceChildren();
        for (const item of [{id:'',name:'全部项目'},{id:'__none__',name:'无项目归属'},...data.projects]) { const option=node('option',item.name); option.value=item.id; select.append(option); }
        select.value=params.get('project') || '';
      }
      nextOffset = data.pagination?.next_offset ?? null;
      status.textContent = `${data.pagination?.total ?? data.total} 项`;
      for (const item of data.items) content.append(section === 'works' ? workCard(item) : section === 'files' ? fileCard(item) : shareCard(item));
      if (!data.items.length && !append) content.append(node('div', '暂无符合条件的记录。', 'collection-empty'));
      $('collection-more').hidden = nextOffset == null;
    }
  } catch (error) {
    if (error.name !== 'AbortError') { showError(error); content.append(button('重试', () => load(append))); }
  } finally { if (!signal.aborted) content.setAttribute('aria-busy', 'false'); }
}
function workCard(item) {
  const el = card(item.title, item.kind === 'site' ? '网站' : '文档');
  el.append(node('p', item.description));
  el.append(button('查看' + (item.kind === 'site' ? '作品' : '文档'), () => navigate({id:item.id})));
  return el;
}
async function showWork(item) {
  content.append(button('返回网站与文档', () => navigate()));
  const el = card(item.title, item.kind === 'site' ? '网站' : '文档'); content.append(el);
  if (item.kind === 'site') {
    el.append(node('p', item.description));
    const actions = node('div', null, 'collection-actions');
    if (item.url) actions.append(link('打开网站', item.url));
    for (const f of item.repositories) if (f.available) actions.append(link('下载源码备份', f.download_url, true));
    el.append(actions);
    el.append(node('h3', '版本与部署'));
    for (const source of [...item.versions, ...item.deployments]) {
      const details = node('details'); const meta = source.data.metadata || {};
      details.append(node('summary', source.path.includes('/versions/') ? '版本 ' + (meta.version_number ?? '未编号') : '部署 · ' + ({succeeded:'成功', failed:'失败'}[meta.status] || meta.status || '未记录')),
        fields(meta));
      if (meta.url) details.append(link('打开网站', meta.url));
      el.append(details);
    }
    if (item.repositories.some(f => f.available)) addSourceBrowser(el, item);
  } else {
    if (item.versions.length) {
      const select = node('select'); select.setAttribute('aria-label', '文档版本');
      const current = node('option', '当前正文'); current.value = ''; select.append(current);
      for (const v of item.versions) {
        const checkpoint = v.data.checkpoint || {};
        const option = node('option', `${formatDate(checkpoint.created_at)} · 版本 ${checkpoint.through_sequence ?? '未编号'}`);
        option.value = v.record_id; select.append(option);
      }
      select.value = item.historical ? String(item.selected_version) : '';
      select.addEventListener('change', () => navigate({id:item.id, version:select.value})); el.append(select);
    }
    const body = node('div', null, 'collection-document markdown-body');
    body.append(renderPageDocument(item)); el.append(body);
    if (item.history.length || item.deltas.length) {
      const history = node('details'); history.append(node('summary', '编辑历史'));
      for (const h of item.history) history.append(rawDetails(h.path.split('/').at(-1), h.data, h.record_id));
      if (item.deltas.length) history.append(rawDetails('当前变更', item.deltas));
      el.append(history);
    }
  }
  const sources = node('details'); sources.append(node('summary', '来源与文件'));
  for (const source of item.sources) sources.append(rawDetails(source.path, source.data, source.record_id));
  for (const file of item.files.filter(f => !f.path.endsWith('.json'))) {
    const row = node('p'); row.append(file.available ? link(file.path.split('/').at(-1), file.download_url, true) : node('span', file.path + ' · 原件不可用'), node('small', ' · ' + formatSize(file.size_bytes))); sources.append(row);
  }
  el.append(sources);
}
function addSourceBrowser(el, item) {
  const details = node('details'); details.append(node('summary', '浏览源码'));
  const revision = node('select'); revision.setAttribute('aria-label', '源码版本');
  const latest = node('option', '最新版本'); latest.value = 'HEAD'; revision.append(latest);
  for (const v of item.versions) {
    const meta = v.data.metadata || {};
    if (!meta.source_commit_sha) continue;
    const option = node('option', '版本 ' + meta.version_number); option.value = meta.source_commit_sha; revision.append(option);
  }
  const browser = node('div', null, 'collection-source'), files = node('div', null, 'collection-source-files'), code = node('pre', '选择一个源码文件', 'collection-source-code');
  browser.append(files, code); details.append(revision, browser); el.append(details);
  let loaded = false, request;
  async function read(path='') {
    request?.abort(); request = new AbortController(); const signal = request.signal;
    code.textContent = '正在读取源码…';
    try {
      const data = await api('source', {id:item.id, revision:revision.value, path}, signal);
      if (!path) {
        files.replaceChildren();
        for (const file of data.files) files.append(button(file.path, async () => {
          for (const b of files.children) b.removeAttribute('aria-current');
          [...files.children].find(b => b.textContent === file.path)?.setAttribute('aria-current', 'true');
          await read(file.path);
        }));
      }
      code.textContent = path ? data.text ?? (data.preview_status === 'binary' ? '二进制文件，可下载源码备份查看。' : '文件较大，可下载源码备份查看。') : '选择一个源码文件';
    } catch (error) { if (error.name !== 'AbortError') { code.textContent = error.message; loaded = false; } }
  }
  details.addEventListener('toggle', () => { if (details.open && !loaded) { loaded = true; read(); } });
  revision.addEventListener('change', () => read());
}
function fileCard(item) {
  const deletionStatus = attachmentStateLabel(item.status);
  const state = deletionStatus || {resolved:'有原件', unresolved:'仅有记录', ambiguous:'待匹配'}[item.status];
  const el = card(item.title, `${state} · ${formatSize(item.size_bytes)} · ${formatDate(item.created_at)}`);
  if (item.kind === 'image' && item.download_url) {
    const image = node('img', null, 'collection-thumbnail'); image.src = item.download_url; image.alt = item.title; image.loading = 'lazy'; el.append(image);
  }
  if (item.project_name) el.append(node('p', item.project_name, 'collection-meta'));
  if (item.deleted_at) el.append(node('p', '来源删除时间：' + formatDate(item.deleted_at), 'collection-meta'));
  const actions = node('div', null, 'collection-actions');
  if (item.download_url) actions.append(link('下载原件', item.download_url, true));
  if (canDeleteAttachment(item)) {
    actions.append(button(deletionStatus ? '重试删除' : '删除附件内容', async () => {
      if (await deleteAttachment(item, item.title)) await load();
    }));
  }
  if (item.conversation_url) actions.append(link('查看原会话', item.conversation_url));
  const details = node('details'); details.append(node('summary', '文件详情'));
  let loaded = false;
  details.addEventListener('toggle', async () => {
    if (!details.open || loaded) return; loaded = true;
    const target = node('div', '正在读取…'); details.append(target);
    try { const data = await api('file-detail', {record_id:item.id}); target.replaceChildren(fields(data.raw)); }
    catch (error) { target.textContent = error.message; loaded = false; details.addEventListener('toggle', () => target.remove(), {once:true}); }
  });
  el.append(actions, details); return el;
}
function shareCard(item) {
  const el = card(item.title, item.anonymous == null ? '分享方式未记录' : item.anonymous ? '匿名分享' : '署名分享');
  if (item.conversation_url) el.append(link('查看原会话', item.conversation_url));
  else el.append(node('p', '原会话未在档案中找到。'));
  el.append(rawDetails('分享详情', item.raw, item.id)); return el;
}
function showAccount(data) {
  const profile = card('账号资料', data.captured_at); content.append(profile);
  if (data.profile) profile.append(fields(data.profile.data), rawDetails('原始记录', data.profile.data, data.profile.record_id));
  else profile.append(node('p', '这份导出没有账号资料。'));
  if (!data.settings) { content.append(card('这份导出没有账号设置')); return; }
  const settings = card('账号设置'); content.append(settings);
  const rows = Array.isArray(data.settings.data) ? data.settings.data : [data.settings.data];
  for (const row of rows) {
    const common = {}, other = {};
    for (const [key, value] of Object.entries(row.settings || {})) (labels[key] ? common : other)[key] = value;
    settings.append(fields(common));
    const extra = node('details'); extra.append(node('summary', '其他设置'), fields(other)); settings.append(extra);
    for (const [key, value] of Object.entries(row)) {
      if (key === 'settings') continue;
      const detail = node('details'); detail.append(node('summary', labels[key] || key), typeof value === 'object' && !Array.isArray(value) ? fields(value) : node('pre', valueText(value))); settings.append(detail);
    }
  }
  settings.append(rawDetails('原始记录', data.settings.data, data.settings.record_id));
}
function theme(value) {
  document.documentElement.dataset.theme = value;
  $('collection-theme').setAttribute('aria-label', value === 'dark' ? '切换到浅色主题' : '切换到深色主题');
  try { localStorage.setItem('archive-reader-theme', value); } catch {}
}
theme(document.documentElement.dataset.theme);
$('collection-theme').onclick = () => theme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
$('collection-heading').textContent = titles[section]; document.title = titles[section] + ' · 个人档案';
if (section === 'files' || section === 'works') {
  const types = section === 'files' ? [['','全部类型'],['image','图片'],['document','文档'],['audio','音频'],['video','视频'],['other','其他']] : [['','全部作品'],['site','网站'],['page','文档']];
  for (const [value, label] of types) { const option = node('option', label); option.value = value; $('collection-kind').append(option); }
  $('collection-file-filters').hidden = section !== 'files';
  $('collection-kind').hidden = false; $('collection-status').hidden = section !== 'files';
}
$('collection-search').onsubmit = event => { event.preventDefault(); navigate({q:$('collection-query').value.trim(), kind:$('collection-kind').value, status:$('collection-status').value, date_from:$('file-date-from').value, date_to:$('file-date-to').value, project:$('file-project').value}); };
$('collection-clear').onclick = () => navigate();
$('collection-more').onclick = () => load(true);
$('collection-snapshot').onchange = event => { params.set('snapshot_id', event.target.value); navigate(); };
window.addEventListener('popstate', () => { params = new URLSearchParams(location.search); $('collection-snapshot').value = params.get('snapshot_id'); load(); });
try {
  const response = await fetch('/api/snapshots?limit=200'); const data = await response.json();
  if (!response.ok) throw new Error(data.error?.message || '无法读取快照');
  const selected = data.items.find(s => String(s.id) === params.get('snapshot_id'))
    || data.items.find(s => s.source.provider === 'openai')
    || data.items.find(s => s.id === data.default_snapshot_id);
  snapshots = data.items.filter(s => s.source.provider === selected?.source.provider);
  for (const s of snapshots) { const option = node('option', snapshotLabel(s)); option.value = s.id; $('collection-snapshot').append(option); }
  if (selected) params.set('snapshot_id', selected.id);
  $('collection-snapshot').value = params.get('snapshot_id');
  history.replaceState(null, '', location.pathname + '?' + params); await load();
} catch (error) { showError(error); }
