import {accountLabel, providerLabel, snapshotLabel as formatSnapshotLabel} from './labels.js';
import {addMessageActions, addBookmarksButton, trackPosition, savedPosition} from "./annotations.js";
import { renderMarkdown, cleanCitationMarkers } from "./markdown.js";
import { attachmentStateLabel, canDeleteAttachment, deleteAttachment } from "./attachment_actions.js";

const API = Object.freeze({
  library: "/api/library",
  snapshots: "/api/snapshots",
  conversations: "/api/conversations",
  groupThreads: "/api/group-threads",
  search: "/api/search",
  analytics: "/api/analytics"
});

const PAGE_SIZE = 50;
const state = {
  view: "reader",
  libraryMode: true,
  accountScope: "",
  providerScope: "",
  sourceScope: "",
  filters: {month:"",date_from:"",date_to:"",project:""},
  listKind: "conversations",
  drawerTab: "provenance",
  snapshots: [],
  snapshotId: null,
  snapshot: null,
  activeIdentityKey: null,
  conversation: null,
  selectedNode: null,
  listItems: [],
  listTotal: 0,
  listNextOffset: null,
  listLoading: false,
  listError: null,
  searchQuery: "",
  analytics: null,
  analyticsSnapshotId: null,
  listController: null,
  detailController: null,
  toastTimer: null
};

const dom = {};

document.addEventListener("DOMContentLoaded", boot);

async function boot() {
  collectDom();
  initializeTheme();
  bindEvents();
  dom.filterShared.checked = new URLSearchParams(location.search).get("shared") === "1";
  addBookmarksButton(dom.openSnapshots.parentElement);

  try {
    let offset = 0;
    let defaultSnapshotId = null;
    while (offset !== null) {
      const payload = await fetchJson(withQuery(API.snapshots, { limit: 100, offset }));
      state.snapshots.push(...payload.items);
      state.accountSources = new Map(Object.entries(payload.account_sources || {}));
      defaultSnapshotId = payload.default_snapshot_id;
      offset = payload.pagination.next_offset;
    }
    state.providers = new Set(state.snapshots.map(snapshot => snapshot.source.provider).filter(Boolean));
    configureTextExport();
    state.providerScope = state.providers.has("openai") ? "openai" : state.providers.values().next().value || "";
    for (const provider of state.providers) dom.archiveProvider.add(new Option(providerLabel(provider), provider));
    state.snapshotId = state.snapshots.find(item => item.source.provider === state.providerScope)?.id ?? defaultSnapshotId;
    state.snapshot = findSnapshot(state.snapshotId);
    renderAccountOptions();
    renderSnapshotSummary();

    if (!state.snapshotId) {
      renderListEmpty("尚无可读取的快照", "请先导入一份已校验的导出快照。");
      renderReaderEmpty("尚无归档内容", "导入完成后，会话会出现在左侧列表中。");
      renderDrawer();
      return;
    }

    const citation = new URLSearchParams(window.location.search);
    if (citation.has("source")) {
      const resolved = await fetchJson(withQuery("/api/citation", { source: citation.get("source") }));
      if (resolved.source_kind === "pi_session") {
        state.snapshots.push({id:resolved.snapshot_id,snapshot_key:resolved.snapshot_key,
          captured_at:resolved.captured_at,source:{kind:"pi_session",identity_scope:"local-pi"},counts:{}});
      }
      citation.set("snapshot", resolved.snapshot_key);
      citation.set("conversation", resolved.conversation_id);
      citation.set("message", resolved.message_id);
    }
    const requestedSnapshot = state.snapshots.find(item => item.snapshot_key === citation.get('snapshot'));
    if (requestedSnapshot && !citation.has('conversation')) {
      enterSnapshot(requestedSnapshot);
      renderSnapshotSummary();
    }
    const conversationId = citation.get("conversation");
    if (conversationId?.startsWith("pi/") && !state.snapshots.some(s=>s.snapshot_key===conversationId)) {
      const detail=await fetchJson(`/api/pi/sessions/${encodeURIComponent(conversationId.slice(3))}`);
      state.snapshots.push({...detail.snapshot,counts:{}});
    }
    if (conversationId) {
      const snapshot = state.snapshots.find(item => item.snapshot_key === citation.get("snapshot"));
      if (!snapshot) throw new Error("引用对应的快照不存在，请核对来源链接。");
      enterSnapshot(snapshot);
      renderSnapshotSummary();
      if (snapshot.source.kind !== "pi_session") await loadList({ reset: true, autoSelect: false });
      await selectConversation(conversationId, { messageId: citation.get("message") });
    } else {
      if (state.view === "analytics") showView("analytics");
      await loadList({ reset: true, autoSelect: true });
    }
  } catch (error) {
    renderSnapshotSummary(error);
    renderListError(error);
    renderReaderError(error, () => window.location.reload());
  }
}

function collectDom() {
  const ids = [
    "app", "sidebar", "close-sidebar", "show-reader", "show-chats", "show-groups", "chatgpt-switch", "show-analytics", "archive-provider", "archive-scope",
    "search-form", "search-input", "search-shortcut", "clear-search",
    "conversation-filters", "filter-month", "filter-from", "filter-to", "filter-project", "project-label", "clear-filters",
    "list-summary", "retry-list", "conversation-list", "load-more", "list-loading",
    "filter-shared", "open-snapshots", "snapshot-summary-title", "snapshot-summary-meta",
    "open-sidebar", "topbar-conversation-title", "topbar-meta", "theme-toggle", "drawer-toggle",
    "open-text-export", "text-export-dialog", "close-text-export", "text-export-form",
    "text-export-format", "text-export-providers", "text-export-status", "download-text-export",
    "reader-view", "snapshot-banner", "snapshot-banner-copy", "snapshot-banner-status",
    "reader-scroll", "reader-state", "conversation", "conversation-eyebrow", "conversation-title",
    "export-conversation-markdown",
    "conversation-summary", "conversation-badges", "message-list", "analytics-view",
    "analytics-state", "analytics-content", "drawer", "close-drawer", "show-provenance",
    "show-snapshots", "drawer-state", "sidebar-backdrop", "drawer-backdrop", "toast"
  ];
  for (const id of ids) {
    dom[toCamel(id)] = document.getElementById(id);
  }
}

function bindEvents() {
  dom.filterShared.addEventListener("change", () => loadList({reset:true, autoSelect:true}));
  dom.archiveProvider.addEventListener("change", () => {
    state.providerScope = dom.archiveProvider.value;
    clearBrowseFilters();
    switchSnapshot("all");
  });
  dom.archiveScope.addEventListener("change", () => switchSnapshot(dom.archiveScope.value));
  for (const [control,key] of [[dom.filterMonth,'month'],[dom.filterFrom,'date_from'],[dom.filterTo,'date_to'],[dom.filterProject,'project']]) {
    control.addEventListener('change',()=>{state.filters[key]=control.value;loadList({reset:true,autoSelect:true});});
  }
  dom.clearFilters.addEventListener('click',()=>{
    clearBrowseFilters();
    loadList({reset:true,autoSelect:true});
  });
  dom.projectLabel.addEventListener('click',async()=>{
    const project=state.filters.project;
    if(!project || project==='__none__')return;
    const current=state.projectFacets?.find(item=>item.id===project)?.name || '';
    const label=window.prompt('为这个项目设置本地名称（留空恢复导出名称或项目编号）',current);
    if(label===null)return;
    try {await fetchJson('/api/project-label',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({project_id:project,label})});await loadList({reset:true,autoSelect:false});}
    catch(error){showToast(error.message);}
  });
  dom.showReader.addEventListener("click", () => activateListKind("conversations"));
  dom.showChats.addEventListener("click", () => activateListKind("conversations"));
  dom.showGroups.addEventListener("click", () => activateListKind("groups"));
  dom.showAnalytics.addEventListener("click", () => showView("analytics"));
  dom.openSidebar.addEventListener("click", () => toggleSidebar(true));
  dom.closeSidebar.addEventListener("click", () => toggleSidebar(false));
  dom.sidebarBackdrop.addEventListener("click", () => toggleSidebar(false));
  dom.drawerToggle.addEventListener("click", () => toggleDrawer(!dom.app.classList.contains("drawer-open")));
  dom.closeDrawer.addEventListener("click", () => toggleDrawer(false));
  dom.drawerBackdrop.addEventListener("click", () => toggleDrawer(false));
  dom.showProvenance.addEventListener("click", () => setDrawerTab("provenance"));
  dom.showSnapshots.addEventListener("click", () => setDrawerTab("snapshots"));
  dom.openSnapshots.addEventListener("click", () => {
    showView("reader");
    setDrawerTab("snapshots");
    toggleDrawer(true);
  });
  dom.themeToggle.addEventListener("click", toggleTheme);
  dom.openTextExport.addEventListener("click", () => dom.textExportDialog.showModal());
  dom.closeTextExport.addEventListener("click", () => dom.textExportDialog.close());
  dom.textExportForm.addEventListener("change", updateTextExportOptions);
  dom.textExportForm.addEventListener("submit", downloadTextExport);
  dom.retryList.addEventListener("click", () => loadList({ reset: true, autoSelect: false }));
  dom.loadMore.addEventListener("click", () => loadList({ reset: false, autoSelect: false }));
  dom.clearSearch.addEventListener("click", clearSearch);
  dom.searchForm.addEventListener("submit", (event) => {
    event.preventDefault();
    applySearch(dom.searchInput.value);
  });

  let searchTimer = null;
  dom.searchInput.addEventListener("input", () => {
    window.clearTimeout(searchTimer);
    const query = dom.searchInput.value;
    searchTimer = window.setTimeout(() => applySearch(query), 280);
  });

  window.addEventListener("keydown", (event) => {
    if (dom.textExportDialog.open) return;
    const typing = event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement;
    if (event.key === "/" && !typing) {
      event.preventDefault();
      dom.searchInput.focus();
    }
    if (event.key === "Escape") {
      toggleSidebar(false);
      toggleDrawer(false);
    }
  });
}

function configureTextExport() {
  for (const option of dom.textExportProviders.querySelectorAll("[data-archive-provider]")) {
    const available = state.providers.has(option.dataset.archiveProvider);
    option.hidden = !available;
    option.querySelector("input").disabled = !available;
  }
  dom.textExportFormat.querySelector('[value="chatgpt"]').disabled = !state.providers.has("openai");
  dom.openTextExport.disabled = !dom.textExportProviders.querySelector("input:enabled");
  updateTextExportOptions();
}

function updateTextExportOptions() {
  const useChatGPTFormat = dom.textExportFormat.value === "chatgpt";
  dom.textExportProviders.hidden = useChatGPTFormat;
  dom.downloadTextExport.disabled = dom.textExportForm.getAttribute("aria-busy") === "true"
    || (!useChatGPTFormat && !dom.textExportProviders.querySelector("input:checked:enabled"));
}

async function downloadTextExport(event) {
  event.preventDefault();
  if (dom.downloadTextExport.disabled) return;
  const format = dom.textExportFormat.value;
  const providers = format === "chatgpt" ? ["chatgpt"] : new FormData(dom.textExportForm).getAll("provider");
  dom.textExportForm.setAttribute("aria-busy", "true");
  dom.textExportStatus.hidden = false;
  dom.textExportStatus.textContent = "正在生成文字聊天包…";
  updateTextExportOptions();
  try {
    const response = await fetch("/api/export/text-chats", {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({format, providers}),
    });
    if (!response.ok) {
      const payload = await response.json().catch(() => null);
      throw new Error(payload?.error?.message || `HTTP ${response.status}`);
    }
    const url = URL.createObjectURL(await response.blob());
    const link = document.createElement("a");
    link.href = url;
    link.download = format === "chatgpt" ? "chatgpt-history.zip" : "chat-history.zip";
    document.body.append(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 30000);
    dom.textExportDialog.close();
    dom.textExportStatus.hidden = true;
  } catch (error) {
    dom.textExportStatus.textContent = `导出失败。${error.message}`;
  } finally {
    dom.textExportForm.removeAttribute("aria-busy");
    updateTextExportOptions();
  }
}

function initializeTheme() {
  setTheme(document.documentElement.dataset.theme);
}

function toggleTheme() {
  setTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark");
}

function setTheme(theme) {
  document.documentElement.dataset.theme = theme;
  dom.themeToggle?.setAttribute("aria-label", theme === "dark" ? "切换到浅色主题" : "切换到深色主题");
  dom.themeToggle?.setAttribute("title", theme === "dark" ? "切换到浅色主题" : "切换到深色主题");
  try {
    window.localStorage.setItem("archive-reader-theme", theme);
  } catch (_error) {
    // Reading remains functional when local storage is unavailable.
  }
}

function clearBrowseFilters() {
  state.filters = {month: "", date_from: "", date_to: "", project: ""};
  dom.filterShared.checked = false;
  for (const input of [dom.filterMonth, dom.filterFrom, dom.filterTo, dom.filterProject]) input.value = "";
}

async function activateListKind(kind) {
  const normalized = kind === "groups" ? "groups" : "conversations";
  if (normalized === "groups") {
    const groupSnapshot = state.libraryMode
      ? state.snapshots.find(item => item.source.provider === "openai" && snapshotInScope(item))
      : state.snapshot;
    if (!groupSnapshot || groupSnapshot.source.provider !== "openai") return;
    state.snapshotId = groupSnapshot.id;
    state.snapshot = groupSnapshot;
    renderSnapshotSummary();
  }
  if (state.listKind === normalized) {
    showView("reader");
    if (!state.activeIdentityKey && state.listItems[0]?.identity_key) {
      await selectConversation(state.listItems[0].identity_key);
    }
    return;
  }
  state.listKind = normalized;
  state.activeIdentityKey = null;
  state.conversation = null;
  state.selectedNode = null;
  state.searchQuery = "";
  dom.searchInput.value = "";
  dom.searchInput.placeholder = normalized === "groups"
    ? "搜索名称或消息正文"
    : "搜索标题或消息正文";
  dom.clearSearch.hidden = true;
  dom.searchShortcut.hidden = false;
  showView("reader");
  await loadList({ reset: true, autoSelect: true });
}

function showView(view) {
  state.view = view;
  const analytics = view === "analytics";
  dom.app.dataset.view = view;
  dom.readerView.hidden = analytics;
  dom.analyticsView.hidden = !analytics;
  const conversations = !analytics && state.listKind === "conversations";
  const groups = !analytics && state.listKind === "groups";
  dom.showReader.classList.toggle("is-active", !analytics);
  dom.showReader.setAttribute("aria-selected", String(!analytics));
  dom.showChats.classList.toggle("is-active", conversations);
  dom.showChats.setAttribute("aria-selected", String(conversations));
  dom.showGroups.classList.toggle("is-active", groups);
  dom.showGroups.setAttribute("aria-selected", String(groups));
  dom.showAnalytics.classList.toggle("is-active", analytics);
  dom.showAnalytics.setAttribute("aria-selected", String(analytics));
  dom.conversationFilters.hidden = state.listKind !== "conversations" || String(state.snapshotId).startsWith("pi/");
  dom.drawerToggle.hidden = analytics;
  toggleSidebar(false);

  if (analytics) {
    toggleDrawer(false);
    dom.topbarConversationTitle.textContent = "归档洞察";
    dom.topbarMeta.textContent = snapshotLabel(findSnapshot(state.snapshotId));
    loadAnalytics();
  } else {
    updateTopbar();
  }
}

function toggleSidebar(open) {
  dom.app.classList.toggle("sidebar-open", Boolean(open));
}

function toggleDrawer(open) {
  const shouldOpen = Boolean(open) && state.view === "reader";
  dom.app.classList.toggle("drawer-open", shouldOpen);
  dom.drawerToggle.classList.toggle("is-active", shouldOpen);
  dom.drawerToggle.setAttribute("aria-expanded", String(shouldOpen));
  dom.drawer.setAttribute("aria-hidden", String(!shouldOpen));
  if (shouldOpen) {
    renderDrawer();
    toggleSidebar(false);
  }
}

function setDrawerTab(tab) {
  state.drawerTab = tab;
  const provenance = tab === "provenance";
  dom.showProvenance.classList.toggle("is-active", provenance);
  dom.showProvenance.setAttribute("aria-selected", String(provenance));
  dom.showSnapshots.classList.toggle("is-active", !provenance);
  dom.showSnapshots.setAttribute("aria-selected", String(!provenance));
  renderDrawer();
}

async function applySearch(rawQuery) {
  const query = rawQuery.trim();
  if (query === state.searchQuery) {
    return;
  }
  state.searchQuery = query;
  dom.clearSearch.hidden = query.length === 0;
  dom.searchShortcut.hidden = query.length > 0;
  await loadList({ reset: true, autoSelect: false });
}

function clearSearch() {
  dom.searchInput.value = "";
  state.searchQuery = "__force_reset__";
  applySearch("");
  dom.searchInput.focus();
}

async function loadList({ reset, autoSelect }) {
  if (!state.snapshotId) {
    return;
  }
  if (String(state.snapshotId).startsWith("pi/")) {
    const payload=await fetchJson(`/api/pi/sessions/${encodeURIComponent(String(state.snapshotId).slice(3))}`);
    const conversation=payload.conversation;
    const text=[conversation.title,...conversation.current_branch.map(n=>n.message?.text||"")].join("\n");
    state.listItems=text.toLowerCase().includes(state.searchQuery.toLowerCase()) ? normalizeConversationItems([conversation]) : [];
    state.listTotal=state.listItems.length;state.listNextOffset=null;state.listLoading=false;
    renderList();
    if(autoSelect && state.view === "reader" && state.listItems.length)await selectConversation(conversation.identity_key);
    return;
  }

  state.listController?.abort();
  const controller = new AbortController();
  state.listController = controller;
  state.listLoading = true;
  state.listError = null;
  dom.retryList.hidden = true;
  dom.listLoading.hidden = false;
  dom.loadMore.hidden = true;
  dom.conversationList.setAttribute("aria-busy", "true");
  if (reset) {
    state.listItems = [];
    state.listTotal = 0;
    state.listNextOffset = null;
    renderListLoading();
  }

  const offset = reset ? 0 : state.listNextOffset;
  if (offset === null && !reset) {
    state.listLoading = false;
    return;
  }

  const url = state.listKind === "conversations"
    ? withQuery(API.library, {q:state.searchQuery, limit:PAGE_SIZE,offset,
        account:state.libraryMode ? state.accountScope : "",
        provider:state.libraryMode ? state.providerScope : "",
        source_key:state.libraryMode ? state.sourceScope : "",
        snapshot_id:state.libraryMode ? null : state.snapshotId,
        latest:state.libraryMode ? "1" : "",
        ...state.filters,time_zone:Intl.DateTimeFormat().resolvedOptions().timeZone})
    : withQuery(API.groupThreads,{q:state.searchQuery,snapshot_id:state.snapshotId,limit:PAGE_SIZE,offset});

  try {
    const payload = await fetchJson(url, { signal: controller.signal });
    if (controller !== state.listController) {
      return;
    }
    if(payload.facets)renderFilters(payload.facets);
    const incoming = normalizeConversationItems(payload.items);
    state.listItems = reset ? incoming : state.listItems.concat(incoming);
    state.listTotal = Number(payload.pagination?.total ?? state.listItems.length);
    state.listNextOffset = payload.pagination?.next_offset ?? null;
    if (payload.snapshot) {
      state.snapshot = { ...state.snapshot, ...payload.snapshot };
    }
    renderList();

    if (autoSelect && state.view === "reader" && !state.activeIdentityKey && state.listItems[0]?.identity_key) {
      const first = state.listItems[0];
      await selectConversation(first.identity_key, { messageId: first.matched_message_id });
    } else if (autoSelect && state.listItems.length === 0) {
      renderReaderEmpty(
        state.listKind === "groups" ? "这个快照没有群聊或 Dot 对话" : "这个快照没有会话",
        "可以从“来源与快照”切换到其他已导入快照。"
      );
    }
  } catch (error) {
    if (error.name !== "AbortError") {
      state.listError = error;
      renderListError(error);
    }
  } finally {
    if (controller === state.listController) {
      state.listLoading = false;
      dom.listLoading.hidden = true;
      dom.conversationList.setAttribute("aria-busy", "false");
      dom.loadMore.hidden = state.listNextOffset === null || Boolean(state.listError);
    }
  }
}

async function selectConversation(identityKey, options = {}) {
  if (!identityKey || (!options.force && !options.messageId && identityKey === state.activeIdentityKey && state.conversation)) {
    showView("reader");
    toggleSidebar(false);
    return;
  }

  state.detailController?.abort();
  const controller = new AbortController();
  state.detailController = controller;
  state.activeIdentityKey = identityKey;
  state.conversation = null;
  state.selectedNode = null;
  renderList();
  showView("reader");
  toggleSidebar(false);
  renderReaderLoading();
  updateTopbar();

  const collection = state.listKind === "groups" ? API.groupThreads : API.conversations;
  const path = identityKey.startsWith("pi/") ? `/api/pi/sessions/${encodeURIComponent(identityKey.slice(3))}` : `${collection}/${encodeURIComponent(identityKey)}`;
  const itemSnapshot = state.libraryMode ? state.listItems.find(item => item.identity_key === identityKey)?.snapshot_id : null;
  const url = withQuery(path, { snapshot_id: itemSnapshot ?? state.snapshotId });
  try {
    const payload = await fetchJson(url, { signal: controller.signal });
    if (controller !== state.detailController) {
      return;
    }
    state.snapshot = { ...state.snapshot, ...(payload.snapshot || {}) };
    state.conversation = normalizeConversationDetail(payload.conversation || payload);
    state.selectedNode = [...state.conversation.current_branch].reverse()
      .find((node) => node.message)?.node_identity_key ?? null;
    renderConversation();
    renderDrawer();
    updateTopbar();
    dom.readerScroll.scrollTo({ top: 0, behavior: "auto" });
    const requestedMessage = options.messageId || await savedPosition(state.snapshot.snapshot_key, identityKey);
    if (requestedMessage) {
      const target = [...dom.messageList.querySelectorAll("[data-message-identity-key]")]
        .findLast(item => item.dataset.messageIdentityKey === requestedMessage);
      if (!target && options.messageId) throw new Error("该快照中找不到引用消息，请核对来源链接。");
      if (target && (options.messageId || dom.readerScroll.scrollTop === 0)) {
        for (let ancestor = target.parentElement; ancestor && ancestor !== dom.messageList; ancestor = ancestor.parentElement) {
          if (ancestor.tagName === "DETAILS") ancestor.open = true;
        }
        target.classList.add("is-citation-target");
        target.tabIndex = -1;
        target.focus({ preventScroll: true });
        const readerBounds = dom.readerScroll.getBoundingClientRect();
        const targetBounds = target.getBoundingClientRect();
        dom.readerScroll.scrollTo({
          top: dom.readerScroll.scrollTop + targetBounds.top - readerBounds.top - (readerBounds.height - targetBounds.height) / 2,
          behavior: "auto",
        });
      }
    }
    trackPosition(dom.readerScroll, state.conversation.current_branch);
  } catch (error) {
    if (error.name !== "AbortError") {
      renderReaderError(error, () => selectConversation(identityKey, { ...options, force: true }));
    }
  }
}

async function switchSnapshot(snapshotId) {
  if (snapshotId === state.snapshotId && !state.libraryMode) {
    return;
  }
  if (typeof snapshotId === "number") {
    enterSnapshot(findSnapshot(snapshotId));
  } else {
    state.libraryMode = true;
    state.accountScope = snapshotId.startsWith("account:") ? snapshotId.slice(8) : "";
    state.sourceScope = snapshotId.startsWith("source:") ? snapshotId.slice(7) : "";
    const context = state.snapshots.find(item => snapshotInScope(item) && !state.accountSources.has(item.source.source_key));
    state.snapshot = context;
    state.snapshotId = context?.id;
    renderAccountOptions();
  }
  state.detailController?.abort();
  state.listKind = "conversations";
  state.activeIdentityKey = null;
  state.conversation = null;
  state.selectedNode = null;
  state.analytics = null;
  state.analyticsSnapshotId = null;
  state.searchQuery = "";
  dom.searchInput.value = "";
  dom.clearSearch.hidden = true;
  dom.searchShortcut.hidden = false;
  renderSnapshotSummary();
  renderDrawer();
  toggleDrawer(false);
  showView("reader");
  renderReaderLoading();
  await loadList({ reset: true, autoSelect: true });
}

async function loadAnalytics() {
  if (!state.snapshotId) {
    renderAnalyticsEmpty("尚无可分析的快照");
    return;
  }
  if (state.analytics && state.analyticsSnapshotId === state.snapshotId) {
    renderAnalytics();
    return;
  }
  dom.analyticsState.hidden = false;
  dom.analyticsContent.hidden = true;
  setCenterState(dom.analyticsState, "loading", "正在计算归档指标", null, null);
  try {
    state.analytics = await fetchJson(withQuery(API.analytics, { snapshot_id: state.snapshotId }));
    state.analyticsSnapshotId = state.snapshotId;
    renderAnalytics();
  } catch (error) {
    setCenterState(dom.analyticsState, "error", "无法读取归档指标", error.message, () => loadAnalytics());
  }
}

function renderListLoading() {
  dom.listSummary.textContent = state.searchQuery
    ? "正在搜索消息…"
    : state.listKind === "groups" ? "正在读取对话…" : "正在读取会话…";
  dom.conversationList.replaceChildren(
    createListSkeleton(),
    createListSkeleton(),
    createListSkeleton(),
    createListSkeleton()
  );
}

function createListSkeleton() {
  const item = element("div", "conversation-item list-skeleton");
  const copy = element("span", "conversation-item-copy");
  copy.append(element("span", "skeleton-line wide"), element("span", "skeleton-line"));
  item.append(copy);
  return item;
}

function accountKey(source) {
  return state.accountSources.get(source.source_key) || source.source_key;
}

function accountSelection(source) {
  return source.provider === "openai" ? "account:" + source.identity_scope : "source:" + accountKey(source);
}

function renderAccountOptions() {
  dom.archiveProvider.value = state.providerScope;
  const accounts = new Map();
  for (const {source} of state.snapshots) {
    if (source.provider !== state.providerScope || state.accountSources.has(source.source_key)) continue;
    const key = accountSelection(source);
    if (!accounts.has(key)) accounts.set(key, source);
  }
  dom.archiveScope.replaceChildren(new Option("全部账号", "all"));
  for (const [key, source] of accounts) {
    const label = source.provider === "openai" ? accountName(source.identity_scope) : accountLabel(source);
    dom.archiveScope.add(new Option(label, key));
  }
  dom.archiveScope.value = state.accountScope ? "account:" + state.accountScope
    : state.sourceScope ? "source:" + state.sourceScope : "all";
}

function enterSnapshot(snapshot) {
  state.libraryMode = false;
  state.snapshot = snapshot;
  state.snapshotId = snapshot.id;
  state.providerScope = snapshot.source.provider || "";
  state.accountScope = state.providerScope === "openai" ? snapshot.source.identity_scope : "";
  state.sourceScope = state.providerScope && state.providerScope !== "openai" ? accountKey(snapshot.source) : "";
  renderAccountOptions();
}

function snapshotInScope(snapshot) {
  const source = snapshot.source;
  return source.provider === state.providerScope
    && (!state.accountScope || source.identity_scope === state.accountScope)
    && (!state.sourceScope || accountKey(source) === state.sourceScope);
}

function accountName(scope) {return accountLabel(state.snapshots.find(item => item.source.provider === "openai" && item.source.identity_scope === scope && item.source.account_email)?.source || {identity_scope:scope});}
function renderFilters(facets) {
  state.projectFacets=facets.projects || [];
  dom.filterMonth.replaceChildren(element('option',null,'全部月份'));dom.filterMonth.firstChild.value='';
  for(const month of facets.months || []) {const option=element('option',null,month.value);option.value=month.value;dom.filterMonth.append(option);}
  if(state.filters.month && ![...dom.filterMonth.options].some(option=>option.value===state.filters.month)) {const option=element('option',null,state.filters.month);option.value=state.filters.month;dom.filterMonth.append(option);}
  dom.filterMonth.value=state.filters.month;
  dom.filterProject.replaceChildren();
  for(const [value,label] of [['','全部项目'],['__none__','无项目归属'],...(facets.projects || []).map(item=>[item.id,item.name+' · '+accountName(item.identity_scope)])]) {const option=element('option',null,label);option.value=value;dom.filterProject.append(option);}
  if(state.filters.project && ![...dom.filterProject.options].some(option=>option.value===state.filters.project)) {const option=element('option',null,'当前项目（无匹配）');option.value=state.filters.project;dom.filterProject.append(option);}
  dom.filterProject.value=state.filters.project;
  dom.projectLabel.disabled=!state.filters.project || state.filters.project==='__none__';
}

function renderList() {
  const items = state.listItems;
  dom.retryList.hidden = true;
  dom.conversationList.replaceChildren();

  if (items.length === 0) {
    renderListEmpty(
      state.searchQuery || Object.values(state.filters).some(Boolean)
        ? "没有符合筛选的会话"
        : state.listKind === "groups" ? "这个快照没有群聊或 Dot 对话" : "这个快照没有会话",
      state.searchQuery || Object.values(state.filters).some(Boolean) ? "调整关键词、日期或项目，或清除筛选。" : "尝试切换到其他快照。"
    );
    return;
  }

  let lastGroup = null;
  for (const item of items) {
    const group = dateGroup(item.update_time ?? item.create_time);
    if (group !== lastGroup) {
      dom.conversationList.append(element("div", "date-heading", group));
      lastGroup = group;
    }
    dom.conversationList.append(renderConversationItem(item));
  }

  const noun = state.searchQuery
    ? "个匹配会话"
    : state.listKind === "groups" ? "条对话" : "条会话";
  dom.listSummary.textContent = `${formatNumber(items.length)} / ${formatNumber(state.listTotal)} ${noun}`;
  dom.loadMore.hidden = state.listNextOffset === null || state.listLoading;
}

function renderConversationItem(item) {
  const button = element("button", "conversation-item");
  button.type = "button";
  button.dataset.identityKey = item.identity_key;
  button.classList.toggle("is-active", item.identity_key === state.activeIdentityKey);
  if (item.identity_key === state.activeIdentityKey) {
    button.setAttribute("aria-current", "page");
  }
  button.addEventListener("click", () => selectConversation(item.identity_key, { messageId: item.matched_message_id }));

  const copy = element("span", "conversation-item-copy");
  copy.append(
    element("span", "conversation-item-title", item.title || "无标题会话"),
    element("span", "conversation-item-preview", item.preview || (item.snapshot_id ? findSnapshot(item.snapshot_id)?.captured_at?.slice(0, 10) || "" : ""))
  );

  const flags = element("span", "conversation-flags");
  const stats = item.stats || {};
  if (item.document_kind === "group_thread") {
    flags.append(flag("◎", "ChatGPT 对话"));
  }
  if (Number(stats.attachments) > 0) {
    flags.append(flag("⌕", `${formatNumber(stats.attachments)} 个附件`));
  }
  if (Number(stats.branch_points) > 0) {
    flags.append(flag("⌘", `${formatNumber(stats.branch_points)} 个分支点`));
  }
  if (Number(stats.unresolved_assets) > 0) {
    flags.append(flag("!", `${formatNumber(stats.unresolved_assets)} 个附件未解析`));
  }
  if (item.search_role) {
    flags.append(flag("·", roleLabel(item.search_role)));
  }
  copy.append(flags);
  button.append(copy, element("span", "conversation-item-time", formatCompactDate(item.update_time ?? item.create_time)));
  return button;
}

function flag(icon, label) {
  const node = element("span", "mini-flag");
  node.title = label;
  node.append(element("span", null, icon), document.createTextNode(label));
  return node;
}

function renderListEmpty(title, detail) {
  const empty = element("div", "empty-inline");
  empty.append(element("strong", null, title), element("br"), document.createTextNode(detail));
  dom.conversationList.replaceChildren(empty);
  dom.listSummary.textContent = "0 条结果";
  dom.listLoading.hidden = true;
  dom.loadMore.hidden = true;
  dom.conversationList.setAttribute("aria-busy", "false");
}

function renderListError(error) {
  state.listError = error;
  renderListEmpty(
    state.listKind === "groups" ? "无法读取对话列表" : "无法读取会话列表",
    error.message
  );
  dom.listSummary.textContent = "列表读取失败";
  dom.retryList.hidden = false;
}

function renderReaderLoading() {
  dom.conversation.hidden = true;
  dom.readerState.hidden = false;
  setCenterState(
    dom.readerState,
    "loading",
    state.listKind === "groups" ? "正在读取对话" : "正在读取会话",
    null,
    null
  );
}

function renderReaderEmpty(title, detail) {
  dom.conversation.hidden = true;
  dom.readerState.hidden = false;
  dom.snapshotBanner.hidden = true;
  setCenterState(dom.readerState, "empty", title, detail, null);
}

function renderReaderError(error, retry) {
  dom.conversation.hidden = true;
  dom.readerState.hidden = false;
  dom.snapshotBanner.hidden = true;
  setCenterState(dom.readerState, "error", "无法读取这条会话", error.message, retry);
}

function renderConversation() {
  const conversation = state.conversation;
  if (!conversation) {
    renderReaderEmpty(
      state.listKind === "groups" ? "请选择一条对话" : "请选择一条会话",
      null
    );
    return;
  }
  dom.readerState.hidden = true;
  dom.conversation.hidden = false;
  dom.snapshotBanner.hidden = false;
  dom.snapshotBannerCopy.textContent = snapshotLabel(state.snapshot);
  dom.snapshotBannerStatus.hidden = true;
  dom.conversationEyebrow.textContent = conversation.kind === "group_thread"
    ? "群聊与Dot"
    : state.snapshot?.source?.kind === "pi_session" ? "Pi 会话"
      : providerLabel(state.snapshot?.source?.provider);
  dom.conversationTitle.textContent = conversation.title || "无标题会话";
  dom.exportConversationMarkdown.href = withQuery("/api/export/conversation-markdown", {
    snapshot_id: state.snapshot.id,
    conversation: conversation.identity_key,
    kind: conversation.kind,
  });
  dom.conversationSummary.textContent = "";
  renderConversationBadges(conversation);
  if (conversation.shares?.length) {
    const shared = element('a', null, `${conversation.shares.length} 条分享记录`);
    shared.href = `/archive/shares?snapshot_id=${encodeURIComponent(state.snapshotId)}&q=${encodeURIComponent(conversation.title || '')}`;
    dom.conversationSummary.append(shared);
  }
  renderMessages(conversation);
}

function renderConversationBadges(conversation) {
  const stats = conversation.stats || {};
  const badges = [
    badge(`${formatNumber(stats.messages ?? countMessages(conversation.current_branch))} 条消息`, "accent")
  ];
  if (conversation.kind === "group_thread") {
    badges.push(badge("对话记录"));
  } else {
    badges.push(
      badge(`${formatNumber(stats.branch_points ?? countBranchPoints(conversation.current_branch))} 个分支点`)
    );
  }
  if (Number(stats.attachments) > 0) {
    badges.push(badge(`${formatNumber(stats.attachments)} 个附件`));
  }
  if (Number(stats.unresolved_assets) > 0) {
    badges.push(badge(`${formatNumber(stats.unresolved_assets)} 个附件待解析`, "amber"));
  }
  const timestamp = conversation.update_time ?? conversation.create_time;
  if (timestamp != null) badges.push(badge(`更新于 ${formatDateTime(timestamp)}`));
  dom.conversationBadges.replaceChildren(...badges);
}

function badge(text, tone = null) {
  const node = element("span", "badge", text);
  if (tone) {
    node.classList.add(`is-${tone}`);
  }
  return node;
}

function isThoughtNode(node) {
  const message = node?.message;
  if (!message) return false;
  if (message.collapsed) return true;
  if (message.content_type === "thoughts" || message.content_type === "reasoning_recap") return true;
  if (message.content_label === "思考记录" || message.content_label === "思考摘要") return true;
  const text = (message.text || "").trim();
  if (text.startsWith("<details><summary>思考记录") || text.startsWith("<details><summary>思考过程")) return true;
  return false;
}

function renderThoughtGroup(nodes, altByParent, alternatives) {
  const container = element("article", "message message-thought-group");
  const lastNode = nodes[nodes.length - 1];
  container.dataset.nodeIdentityKey = lastNode.node_identity_key || "";
  container.dataset.messageIdentityKey = lastNode.message?.identity_key || "";

  const details = element("details", "thought-group-container");
  const summary = element("summary", "thought-group-summary");

  const left = element("div", "thought-group-summary-left");
  const icon = svgIcon("brain");
  icon.classList.add("thought-group-summary-icon");
  left.append(icon);

  const recapNode = nodes.find(n => n.message?.content_type === "reasoning_recap" || n.message?.content_label === "思考摘要");
  let summaryText = `已深度思考（共 ${nodes.length} 步）`;
  if (recapNode && recapNode.message?.text) {
    const recapText = recapNode.message.text.trim();
    summaryText = `已深度思考 · ${recapText}（共 ${nodes.length} 步）`;
  } else if (nodes.length === 1) {
    const firstLine = nodes[0].message?.text?.trim()?.split("\n")[0];
    if (firstLine && firstLine.length < 24) {
      summaryText = `深度思考 · ${firstLine}`;
    }
  }
  left.append(element("span", "thought-group-summary-title", summaryText));

  const arrow = svgIcon("chevron-right");
  arrow.classList.add("thought-group-summary-arrow");
  summary.append(left, arrow);
  details.append(summary);

  const content = element("div", "thought-group-content");
  const timeline = element("div", "thought-group-timeline");

  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    const msg = n.message;
    const text = (msg.text || "").trim();
    const lines = text.split("\n");
    const title = lines[0] || msg.content_label || `步骤 ${i + 1}`;
    const bodyText = lines.slice(1).join("\n").trim();

    const card = element("div", "thought-step-card");
    card.dataset.nodeIdentityKey = n.node_identity_key || "";
    card.dataset.messageIdentityKey = msg.identity_key || "";

    const dot = element("div", "thought-step-dot");
    const header = element("div", "thought-step-header");
    header.append(
      element("span", "thought-step-index", `#${i + 1}`),
      element("strong", "thought-step-title", title)
    );
    card.append(dot, header);

    if (bodyText) {
      const body = element("div", "thought-step-body markdown-body");
      body.append(renderMarkdown(bodyText, {attachments: msg.attachments || []}));
      card.append(body);
    }
    appendMessageEvidence(card, msg);
    timeline.append(card);
  }
  content.append(timeline);

  const footer = element("div", "thought-group-footer");
  const copyBtn = element("button", "message-action");
  copyBtn.type = "button";
  copyBtn.append(svgIcon("copy"), element("span", null, "复制思考过程"));
  copyBtn.addEventListener("click", () => {
    const fullText = nodes.map((n, idx) => `[步骤 ${idx + 1}] ${(n.message?.text || "").trim()}`).join("\n\n");
    copyText(fullText, "思考记录已全部复制");
    copyBtn.replaceChildren(svgIcon("check"), element("span", null, "已复制"));
    setTimeout(() => {
      copyBtn.replaceChildren(svgIcon("copy"), element("span", null, "复制思考过程"));
    }, 1800);
  });
  const sourceBtn = element("button", "message-action");
  sourceBtn.type = "button";
  sourceBtn.append(svgIcon("source"), element("span", null, "来源"));
  sourceBtn.addEventListener("click", () => {
    state.selectedNode = lastNode.node_identity_key;
    setDrawerTab("provenance");
    toggleDrawer(true);
  });
  footer.append(copyBtn, sourceBtn);
  content.append(footer);

  details.append(content);
  container.append(details);

  const fragment = document.createDocumentFragment();
  fragment.append(container);

  for (const n of nodes) {
    const directAlternatives = altByParent.get(n.node_identity_key) || [];
    if (directAlternatives.length > 0) {
      fragment.append(renderAlternativeModule(n.node_identity_key, directAlternatives, alternatives));
    }
  }
  return fragment;
}

function renderMessages(conversation) {
  dom.messageList.replaceChildren();
  const current = conversation.current_branch;
  const alternatives = conversation.alternative_nodes;
  if (!current.length && !alternatives.length) {
    dom.messageList.append(element("div", "empty-inline", "这个快照没有可显示的消息。"));
    return;
  }

  const altByParent = groupAlternatives(alternatives);
  const rootAlternatives = altByParent.get(null) || [];
  if (rootAlternatives.length > 0) {
    const branches = renderAlternativeModule("会话根节点", rootAlternatives, alternatives);
    branches.open = current.length === 0;
    dom.messageList.append(branches);
  }

  let thoughtRun = [];
  const flushThoughts = () => {
    if (thoughtRun.length > 0) {
      dom.messageList.append(renderThoughtGroup(thoughtRun, altByParent, alternatives));
      thoughtRun = [];
    }
  };

  for (const node of current) {
    if (isThoughtNode(node)) {
      thoughtRun.push(node);
      continue;
    }
    flushThoughts();

    if (node.message) {
      dom.messageList.append(renderMessage(node));
    }
    const directAlternatives = altByParent.get(node.node_identity_key) || [];
    if (directAlternatives.length > 0) {
      dom.messageList.append(renderAlternativeModule(node.node_identity_key, directAlternatives, alternatives));
    }
  }
  flushThoughts();
}

function renderMessage(node) {
  const message = node.message;
  const role = normalizeRole(message.role);
  const article = element("article", `message role-${role}`);
  article.dataset.nodeIdentityKey = node.node_identity_key || "";
  article.dataset.messageIdentityKey = message.identity_key || "";
  article.append(element("div", "message-avatar", roleAvatar(role)));

  const body = element("div", "message-body");
  const meta = element("div", "message-meta");
  meta.append(
    element("strong", null, message.name || roleLabel(role)),
    element("time", null, formatDateTime(message.create_time))
  );
  if (message.model) {
    meta.append(element("span", null, String(message.model)));
  }
  body.append(meta);

  const text = messageText(message);
  if (text || !message.evidence?.length) {
    const surface = element("div", "message-surface markdown-body");
    surface.append(renderMarkdown(text || contentFallback(message), {attachments: message.attachments || []}));
    body.append(surface);
  }
  appendMessageEvidence(body, message);

  const attachments = Array.isArray(message.attachments) ? message.attachments : [];
  if (attachments.length > 0) {
    body.append(renderAttachments(attachments));
  }

  const actions = element("div", "message-actions");
  const copy = element("button", "message-action");
  copy.type = "button";
  copy.append(svgIcon("copy"), element("span", null, "复制"));
  copy.addEventListener("click", () => {
    copyText(cleanCitationMarkers(text), "消息内容已复制");
    copy.replaceChildren(svgIcon("check"), element("span", null, "已复制"));
    setTimeout(() => {
      copy.replaceChildren(svgIcon("copy"), element("span", null, "复制"));
    }, 1800);
  });
  const source = element("button", "message-action");
  source.type = "button";
  source.append(svgIcon("source"), element("span", null, "来源"));
  source.addEventListener("click", () => {
    state.selectedNode = node.node_identity_key;
    setDrawerTab("provenance");
    toggleDrawer(true);
  });
  actions.append(copy, source);
  addMessageActions(actions, message, state.conversation?.title || "");
  body.append(actions);
  article.append(body);
  return article;
}

const evidenceLabels = {
  reasoning: "推理记录",
  tool: "工具调用与结果",
  file: "附件内容与读取记录",
  citation: "引用记录"
};

function appendMessageEvidence(container, message) {
  if (!message.evidence?.length) return;
  const groups = new Map();
  for (const item of message.evidence) {
    if (!groups.has(item.kind)) groups.set(item.kind, []);
    groups.get(item.kind).push(item);
  }
  const list = element("div", "message-evidence");
  for (const [kind, items] of groups) {
    const details = element("details", "evidence-group");
    details.dataset.kind = kind;
    details.append(element("summary", null, evidenceLabels[kind] || "消息记录"));
    details.addEventListener("toggle", () => {
      if (!details.open || details.childElementCount > 1) return;
      const records = element("div", "evidence-records");
      for (const item of items) {
        const record = element("section", "evidence-record");
        record.dataset.sourcePointer = item.pointer;
        if (item.title && (items.length > 1 || item.title !== evidenceLabels[kind])) {
          record.append(element("strong", null, item.title));
        }
        if (item.text) record.append(element("pre", "evidence-text", item.text));
        if (item.data && Object.keys(item.data).length) {
          const fields = element("dl", "evidence-fields");
          for (const [key, value] of Object.entries(item.data)) {
            const data = typeof value === "object" ? JSON.stringify(value, null, 2) : String(value);
            const row = element("dd");
            row.append(element("pre", "evidence-data", data));
            fields.append(element("dt", null, key), row);
          }
          record.append(fields);
        }
        records.append(record);
      }
      details.append(records);
    });
    list.append(details);
  }
  container.append(list);
}

function renderAttachments(attachments) {
  const list = element("div", "attachment-list");
  for (const attachment of attachments) {
    const safeDownload = sameOriginUrl(attachment.download_url);
    const card = element(safeDownload ? "a" : "div", "attachment-card");
    if (safeDownload) {
      card.href = safeDownload;
      card.setAttribute("download", "");
    }
    const type = mimeLabel(attachment.mime, attachment.name);
    card.append(element("span", "attachment-icon", type));
    const copy = element("span", "attachment-copy");
    copy.append(
      element("strong", null, attachment.name || "未命名附件"),
      element("small", null, [formatBytes(attachment.size_bytes), shortHash(attachment.sha256)].filter(Boolean).join(" · "))
    );
    const deletionStatus = attachmentStateLabel(attachment.status);
    if (deletionStatus) copy.append(element("small", null, deletionStatus));
    const status = attachment.status === "resolved" ? "原件已关联" : attachment.status || "未解析";
    card.append(copy);
    if (!deletionStatus) card.append(element("span", "attachment-status", status));
    list.append(card);
    if (canDeleteAttachment(attachment)) {
      const button = element("button", "attachment-delete", deletionStatus ? "重试删除" : "删除附件内容");
      button.type = "button";
      button.addEventListener("click", async () => {
        button.disabled = true;
        try {
          if (!await deleteAttachment(attachment, attachment.name)) return;
          const conversation = state.conversation;
          if (!conversation) return;
          for (const node of [...conversation.current_branch, ...conversation.alternative_nodes]) {
            for (const item of node.message?.attachments || []) {
              if (item.sha256 === attachment.sha256) {
                item.status = "deleted";
                item.download_url = null;
              }
            }
          }
          const scrollTop = dom.readerScroll.scrollTop;
          renderConversation();
          renderDrawer();
          dom.readerScroll.scrollTop = scrollTop;
        } catch (error) {
          showToast(error.message);
        } finally {
          button.disabled = false;
        }
      });
      list.append(button);
    }
    if (safeDownload && /^(image\/(png|jpeg|gif|webp|avif))$/.test(attachment.mime || "")) {
      const image = element("img", "attachment-preview");
      image.src = safeDownload; image.alt = attachment.name || "图片附件";
      image.loading = "lazy";
      const open = element("a"); open.href = safeDownload; open.target = "_blank";
      open.append(image); list.append(open);
    }
  }
  return list;
}

function renderAlternativeModule(parentKey, roots, allAlternatives) {
  const details = element("details", "alternatives");
  const summary = element("summary");
  const count = countAlternativeSubtree(roots, allAlternatives);
  const main = element("span", null, `${formatNumber(count)} 个替代节点`);
  main.append(element("span", "alternatives-copy", ` · ${shortIdentity(parentKey)} 后的未选中分支`));
  summary.append(main);
  details.append(summary);

  const list = element("div", "alternative-list");
  const map = new Map(allAlternatives.map((node) => [node.node_identity_key, node]));
  for (const root of roots) {
    appendAlternativeTree(list, root, map, new Set(), 0);
  }
  details.append(list);
  return details;
}

function appendAlternativeTree(container, node, map, visited, depth) {
  if (!node || visited.has(node.node_identity_key)) {
    return;
  }
  const nextVisited = new Set(visited);
  nextVisited.add(node.node_identity_key);
  const card = element("article", "alternative-card");
  if (node.message?.identity_key) card.dataset.messageIdentityKey = node.message.identity_key;
  const header = element("header");
  header.append(
    element("strong", null, node.message ? roleLabel(node.message.role) : "空节点"),
    element("span", "mono", `${depth > 0 ? `↳ ${depth} · ` : ""}${shortIdentity(node.node_identity_key)}`)
  );
  card.append(header);
  const message = node.message;
  const text = messageText(message);
  if (text || !message?.evidence?.length) {
    card.append(element("p", null, text || (message ? contentFallback(message) : "此节点没有消息正文。")));
  }
  if (message) {
    appendMessageEvidence(card, message);
    if (message.attachments?.length) card.append(renderAttachments(message.attachments));
  }
  card.addEventListener("click", event => {
    if (event.target.closest("details, a, button")) return;
    state.selectedNode = node.node_identity_key;
    setDrawerTab("provenance");
    toggleDrawer(true);
  });
  container.append(card);

  for (const childKey of Array.isArray(node.child_options) ? node.child_options : []) {
    appendAlternativeTree(container, map.get(childKey), map, nextVisited, depth + 1);
  }
}

function renderDrawer() {
  dom.drawerState.replaceChildren();
  if (state.drawerTab === "snapshots") {
    renderSnapshotsDrawer();
  } else {
    renderProvenanceDrawer();
  }
}

function renderProvenanceDrawer() {
  const conversation = state.conversation;
  if (!conversation) {
    dom.drawerState.append(element(
      "div",
      "empty-inline",
      state.listKind === "groups"
        ? "选择一条对话后，这里会显示快照、源文件与消息定位信息。"
        : "选择一条会话后，这里会显示快照、源文件与节点定位信息。"
    ));
    return;
  }
  const selected = findNode(conversation, state.selectedNode) || conversation.current_branch.find((node) => node.message) || conversation.current_branch[0];
  const message = selected?.message || null;
  const section = element("section", "drawer-section");
  section.append(keyValueList([
    ["会话标识", conversation.identity_key],
    ["原生会话 ID", conversation.native_id],
    [conversation.kind === "group_thread" ? "所选消息节点" : "所选节点", selected?.node_identity_key],
    [conversation.kind === "group_thread" ? "原生消息 ID" : "原生节点 ID", selected?.native_id],
    ["消息标识", message?.identity_key],
    ["内容类型", message?.content_type],
    ["模型标签", message?.model]
  ], true));
  dom.drawerState.append(section);

  if (conversation.metadata) {
    const metadata = conversation.metadata;
    const details = element('section', 'drawer-section'); details.append(element('h2', null, '对话详情'));
    details.append(keyValueList([
      ['导出名称', metadata.name], ['助手名称', metadata.assistant_name || '未记录'],
      ['创建时间', formatDateTime(metadata.created_at)], ['更新时间', formatDateTime(metadata.updated_at)],
      ['最近活动', formatDateTime(metadata.last_action_at)], ['最近阅读', formatDateTime(metadata.last_read_at)],
      ['自动回复', metadata.should_auto_respond == null ? '未记录' : metadata.should_auto_respond ? '开启' : '关闭'],
      ['成员', (metadata.members || []).map(member => member.name || member.id || '').join('、')],
      ['工作区', metadata.workspace_id || '未记录']
    ], true));
    const raw = element('details'); raw.append(element('summary', null, '原始详情'), element('pre', null, JSON.stringify(metadata, null, 2))); details.append(raw);
    dom.drawerState.append(details);
  }
  const sourceSection = element("section", "drawer-section");
  sourceSection.append(element("h2", null, "来源定位"));
  sourceSection.append(keyValueList([
    ["快照", snapshotLabel(state.snapshot)],
    ["捕获时间", formatDateTime(state.snapshot?.captured_at)],
    ["源文件", conversation.source?.source_file_path],
    ["数组位置", conversation.source?.array_index],
    ["JSON Pointer", conversation.source?.json_pointer]
  ], true));
  const copy = element("button", "copy-reference", "复制来源引用");
  copy.type = "button";
  copy.addEventListener("click", () => copyText(sourceReference(conversation, selected), "来源引用已复制"));
  sourceSection.append(copy);
  dom.drawerState.append(sourceSection);

  if (message?.attachments?.length) {
    const attachmentSection = element("section", "drawer-section");
    attachmentSection.append(element("h2", null, "附件引用"));
    for (const attachment of message.attachments) {
      attachmentSection.append(keyValueList([
        ["名称", attachment.name],
        ["解析状态", attachment.status],
        ["MIME", attachment.mime],
        ["大小", formatBytes(attachment.size_bytes)],
        ["SHA-256", attachment.sha256]
      ], true));
    }
    dom.drawerState.append(attachmentSection);
  }

  if (conversation.diagnostics?.length) {
    const diagnosticsSection = element("section", "drawer-section");
    diagnosticsSection.append(element("h2", null, "导入诊断"));
    for (const diagnostic of conversation.diagnostics) {
      diagnosticsSection.append(keyValueList([
        ["级别", diagnostic.severity],
        ["代码", diagnostic.code],
        ["详情", diagnostic.details]
      ], true));
    }
    dom.drawerState.append(diagnosticsSection);
  }
}

function renderSnapshotsDrawer() {
  const scoped = state.snapshots.filter(snapshotInScope);
  if (!scoped.length) {
    dom.drawerState.append(element("div", "empty-inline", "尚无已导入快照。"));
    return;
  }
  const list = element("div", "snapshot-list");
  const conversationStates = new Map(
    (state.conversation?.snapshot_observations || []).map((item) => [String(item.id), item.state])
  );
  const history = element("details");
  history.append(element("summary", null, "历史快照"));
  const seen = new Set();
  if (!state.libraryMode) {
    const latest = element("button", "copy-reference", "返回最新快照");
    latest.type = "button";
    latest.addEventListener("click", () => switchSnapshot(dom.archiveScope.value));
    dom.drawerState.append(latest);
  }
  for (const snapshot of scoped) {
    const older = seen.has(snapshot.source.source_key) || state.accountSources.has(snapshot.source.source_key);
    seen.add(snapshot.source.source_key);
    const card = element("article", "snapshot-card");
    const header = element("header");
    const conversationState = conversationStates.get(String(snapshot.id));
    const stateLabel = conversationState === "present"
      ? "会话可见"
      : conversationState === "absent_in_snapshot"
        ? "本次未出现"
        : conversationState === "unknown"
          ? "未记录"
          : snapshot.id === state.snapshotId ? "正在阅读" : "可切换";
    header.append(
      element("strong", null, snapshotLabel(snapshot)),
      element(
        "span",
        `snapshot-state${conversationState === "absent_in_snapshot" ? " is-absent" : ""}`,
        stateLabel
      )
    );
    card.append(header, element("time", null, formatDateTime(snapshot.captured_at)));
    const counts = snapshot.counts || {};
    card.append(element("p", null, `${formatNumber(counts.conversations)} 条会话 · ${formatNumber(counts.messages)} 条消息 · ${formatNumber(counts.warnings)} 个导入警告`));
    const footer = element("footer");
    footer.append(
      element("span", null, `${sourceKindLabel(snapshot.source?.kind)} · ${snapshot.source?.provider || "未知来源"}`),
      element("span", null, `${formatNumber(snapshot.quality?.source_absences)} 项未出现`)
    );
    card.append(footer);
    if (snapshot.id !== state.snapshotId) {
      const use = element("button", "copy-reference", "使用这个快照");
      use.type = "button";
      use.addEventListener("click", () => switchSnapshot(snapshot.id));
      card.append(use);
    }
    (older ? history : list).append(card);
    if (older && snapshot.id === state.snapshotId) history.open = true;
  }
  if (history.children.length > 1) list.append(history);
  dom.drawerState.append(list);
}

function renderSnapshotSummary(error = null) {
  for (const link of document.querySelectorAll("[data-archive-link]")) link.href = `/archive/${link.dataset.archiveLink}?snapshot_id=${encodeURIComponent(state.snapshotId)}`;
  const piSession=String(state.snapshotId).startsWith("pi/");
  dom.chatgptSwitch.hidden = state.providerScope !== "openai";
  dom.showAnalytics.disabled=piSession;
  if (error) {
    dom.snapshotSummaryTitle.textContent = "无法读取快照";
    dom.snapshotSummaryMeta.textContent = error.message;
    return;
  }
  if (state.libraryMode) {
    dom.snapshotSummaryTitle.textContent = dom.archiveScope.selectedOptions[0]?.text || "全部账号";
    dom.snapshotSummaryMeta.textContent = "最新快照";
    return;
  }
  const snapshot = state.snapshot;
  if (!snapshot) {
    dom.snapshotSummaryTitle.textContent = "没有可用快照";
    dom.snapshotSummaryMeta.textContent = "等待首次导入";
    return;
  }
  dom.snapshotSummaryTitle.textContent = snapshotLabel(snapshot);
  dom.snapshotSummaryMeta.textContent = `${formatNumber(snapshot.counts?.conversations)} 条会话`;
}

function renderAnalytics() {
  const data = state.analytics;
  if (!data) {
    renderAnalyticsEmpty("没有可显示的归档指标");
    return;
  }
  dom.analyticsState.hidden = true;
  dom.analyticsContent.hidden = false;
  dom.analyticsContent.replaceChildren();
  const snapshot = findSnapshot(state.snapshotId) || state.snapshot;
  const attachments = data.attachments || {};
  const branches = data.branches || {};

  const metrics = element("section", "metric-grid");
  metrics.append(
    metricCard("会话", snapshot?.counts?.conversations, snapshotLabel(snapshot)),
    metricCard("消息", snapshot?.counts?.messages),
    metricCard("分支点", branches.branch_points, `${formatNumber(branches.alternative_nodes)} 个替代节点`),
    metricCard("唯一附件", attachments.unique_assets, formatBytes(attachments.total_bytes))
  );
  dom.analyticsContent.append(metrics);

  const grid = element("section", "analytics-grid");
  grid.append(
    activityPanel(data.activity || []),
    distributionPanel("年度活跃", data.activity_years || [], true, "year", "messages"),
    distributionPanel("消息角色", data.roles || []),
    distributionPanel("内容类型", data.content_types || []),
    distributionPanel("模型标签", data.models || []),
    branchPanel(branches),
    attachmentPanel(attachments),
    snapshotDeltaPanel(data.snapshot_deltas || []),
    qualityPanel(data.snapshot_quality || {})
  );
  dom.analyticsContent.append(grid);
}

function metricCard(label, value, note) {
  const card = element("article", "metric-card");
  card.append(
    element("span", "metric-label", label),
    element("strong", "metric-value", formatNumber(value))
  );
  if (note) card.append(element("span", "metric-note", note));
  return card;
}

function panel(title, wide = false) {
  const card = element("article", `analytics-panel${wide ? " wide" : ""}`);
  const heading = element("header", "panel-heading");
  heading.append(element("h2", null, title));
  card.append(heading);
  return card;
}

function activityPanel(activity) {
  const card = panel("月度活跃", true);
  if (activity.length === 0) {
    card.append(element("div", "empty-inline", "暂无活动记录。"));
    return card;
  }
  const rows = activity.map((entry) => ({ key: entry.month, count: Number(entry.messages || 0), note: `${formatNumber(entry.conversations)} 条会话` }));
  card.append(barList(rows));
  return card;
}

function distributionPanel(title, items, wide = false, keyField = "key", countField = "count") {
  const card = panel(title, wide);
  if (items.length === 0) {
    card.append(element("div", "empty-inline", "暂无数据。"));
    return card;
  }
  card.append(barList(items.map((item) => ({
    key: item[keyField] || "未标记",
    count: Number(item[countField] || 0)
  }))));
  return card;
}

function branchPanel(branches) {
  const card = panel("分支与编辑", true);
  const table = element("table", "analytics-table");
  const head = element("thead");
  const headRow = element("tr");
  headRow.append(element("th", null, "指标"), element("th", null, "数量"));
  head.append(headRow);
  const body = element("tbody");
  const rows = [
    ["含分支会话", branches.conversations_with_branches],
    ["分支点", branches.branch_points],
    ["替代节点", branches.alternative_nodes],
    ["重新生成", branches.regenerated_assistant_nodes],
    ["用户编辑", branches.edited_user_nodes]
  ];
  for (const values of rows) {
    const row = element("tr");
    row.append(
      element("td", null, values[0]),
      element("td", null, formatNumber(values[1]))
    );
    body.append(row);
  }
  table.append(head, body);
  card.append(table);
  return card;
}

function barList(items) {
  const list = element("div", "bar-list");
  const max = Math.max(1, ...items.map((item) => item.count));
  for (const item of items.slice(0, 18)) {
    const row = element("div", "bar-row");
    const progress = document.createElement("progress");
    progress.max = max;
    progress.value = item.count;
    progress.setAttribute("aria-label", `${item.key}: ${item.count}`);
    row.append(
      element("span", null, item.key || "未标记"),
      progress,
      element("strong", null, `${formatNumber(item.count)}${item.note ? ` · ${item.note}` : ""}`)
    );
    list.append(row);
  }
  return list;
}

function attachmentPanel(attachments) {
  const card = panel("附件");
  card.append(barList([
    { key: "已解析", count: Number(attachments.resolved || 0) },
    { key: "未解析", count: Number(attachments.unresolved || 0) },
    { key: "存在歧义", count: Number(attachments.ambiguous || 0) }
  ]));
  card.append(element("p", "analytics-footnote", `${formatNumber(attachments.unique_assets)} 个附件 · ${formatBytes(attachments.total_bytes)}`));
  return card;
}

function snapshotDeltaPanel(snapshots) {
  const card = panel("快照差异", true);
  if (!snapshots.length) {
    card.append(element("div", "empty-inline", "暂无可比较的快照。"));
    return card;
  }
  const table = element("table", "analytics-table");
  const head = element("thead");
  const headRow = element("tr");
  headRow.append(
    element("th", null, "快照"),
    element("th", null, "会话（新增 / 更新 / 未出现）"),
    element("th", null, "消息（新增 / 更新 / 未出现）"),
    element("th", null, "附件（新增 / 未出现）")
  );
  head.append(headRow);
  const body = element("tbody");
  for (const snapshot of snapshots) {
    const row = element("tr");
    row.append(
      element("td", null, snapshot.captured_at.slice(0, 10)),
      element("td", null, deltaText(snapshot.conversations)),
      element("td", null, deltaText(snapshot.messages)),
      element("td", null, `${formatNumber(snapshot.assets?.added)} / ${formatNumber(snapshot.assets?.absent)}`)
    );
    body.append(row);
  }
  table.append(head, body);
  card.append(table);
  return card;
}

function qualityPanel(quality) {
  const card = panel("归档状态");
  const table = element("table", "analytics-table");
  const head = element("thead");
  const headRow = element("tr");
  headRow.append(element("th", null, "检查"), element("th", null, "数量"));
  head.append(headRow);
  const body = element("tbody");
  const diagnostics = quality.diagnostics || {};
  const rows = [
    ["警告", diagnostics.warnings],
    ["错误", diagnostics.errors],
    ["本次未出现", quality.source_absences]
  ];
  for (const row of rows) {
    const tr = element("tr");
    for (const value of row) {
      tr.append(element("td", null, typeof value === "number" ? formatNumber(value) : String(value ?? "—")));
    }
    body.append(tr);
  }
  table.append(head, body);
  card.append(table);

  return card;
}

function renderAnalyticsEmpty(message) {
  dom.analyticsContent.hidden = true;
  dom.analyticsState.hidden = false;
  setCenterState(dom.analyticsState, "empty", message, "导入聊天记录后即可查看。", null);
}

function setCenterState(container, kind, title, detail, retry) {
  const children = [];
  if (kind === "loading") {
    children.push(element("span", "spinner"));
  } else {
    children.push(element("span", `state-symbol is-${kind}`, kind === "error" ? "!" : "○"));
  }
  children.push(element("strong", null, title));
  if (detail) {
    children.push(element("span", null, detail));
  }
  if (retry) {
    const button = element("button", null, "重试");
    button.type = "button";
    button.addEventListener("click", retry);
    children.push(button);
  }
  container.replaceChildren(...children);
}

function normalizeConversationItems(items) {
  return (Array.isArray(items) ? items : []).map((item) => ({
    ...item,
    identity_key: item.identity_key,
    title: item.title || "无标题会话",
    preview: item.preview || "",
    stats: item.stats || {}
  })).filter((item) => item.identity_key);
}

function normalizeSearchItems(items) {
  return (Array.isArray(items) ? items : []).map((item) => ({
    identity_key: item.conversation_identity_key,
    native_id: null,
    title: item.conversation_title || "无标题会话",
    preview: compactText(item.text),
    create_time: item.create_time,
    update_time: item.create_time,
    search_role: item.role,
    search_document_kind: item.document_kind,
    stats: {}
  })).filter((item) => item.identity_key);
}

function normalizeConversationDetail(conversation) {
  return {
    ...conversation,
    stats: conversation.stats || {},
    source: conversation.source || {},
    current_branch: normalizeNodes(conversation.current_branch),
    alternative_nodes: normalizeNodes(conversation.alternative_nodes)
  };
}

function normalizeNodes(nodes) {
  return (Array.isArray(nodes) ? nodes : []).map((node) => ({
    ...node,
    child_options: Array.isArray(node.child_options) ? node.child_options : [],
    message: node.message ? {
      ...node.message,
      attachments: Array.isArray(node.message.attachments) ? node.message.attachments : []
    } : null
  }));
}

function groupAlternatives(nodes) {
  const map = new Map();
  for (const node of nodes) {
    const key = node.parent_node_identity_key ?? null;
    if (!map.has(key)) {
      map.set(key, []);
    }
    map.get(key).push(node);
  }
  return map;
}

function countAlternativeSubtree(roots, allNodes) {
  const map = new Map(allNodes.map((node) => [node.node_identity_key, node]));
  const visited = new Set();
  const visit = (node) => {
    if (!node || visited.has(node.node_identity_key)) {
      return;
    }
    visited.add(node.node_identity_key);
    for (const child of node.child_options || []) {
      visit(map.get(child));
    }
  };
  roots.forEach(visit);
  return visited.size;
}

function findNode(conversation, nodeIdentityKey) {
  if (!nodeIdentityKey) {
    return null;
  }
  return conversation.current_branch.concat(conversation.alternative_nodes)
    .find((node) => node.node_identity_key === nodeIdentityKey) || null;
}

function countMessages(nodes) {
  return nodes.reduce((total, node) => total + (node.message ? 1 : 0), 0);
}

function countBranchPoints(nodes) {
  return nodes.reduce((total, node) => total + (node.child_options?.length > 1 ? 1 : 0), 0);
}

function updateTopbar() {
  if (state.view !== "reader") {
    return;
  }
  const conversation = state.conversation;
  const listItem = state.listItems.find((item) => item.identity_key === state.activeIdentityKey);
  dom.topbarConversationTitle.textContent = conversation?.title || listItem?.title || "Archive Reader";
  dom.topbarMeta.textContent = conversation
    ? `${sourceKindLabel(state.snapshot?.source?.kind)} · ${formatNumber(conversation.stats?.messages ?? countMessages(conversation.current_branch))} 条消息`
    : state.activeIdentityKey
      ? state.listKind === "groups" ? "正在读取对话…" : "正在读取会话…"
      : state.listKind === "groups" ? "选择一条对话开始阅读" : "选择一条会话开始阅读";
}

function findSnapshot(id) {
  return state.snapshots.find((snapshot) => String(snapshot.id) === String(id)) || null;
}

function snapshotLabel(snapshot) {
  return formatSnapshotLabel(snapshot);
}

function sourceReference(conversation, node) {
  const snapshot = state.snapshot?.snapshot_key || state.snapshot?.id || "unknown-snapshot";
  const sourceFile = conversation.source?.source_file_path || "unknown-source";
  const pointer = conversation.source?.json_pointer || "";
  const nodeKey = node?.node_identity_key || "unknown-node";
  return `[${snapshot}/${sourceFile}${pointer} | ${nodeKey}]`;
}

function keyValueList(entries, monoValues = false) {
  const list = element("dl", "kv-list");
  for (const [key, rawValue] of entries) {
    if (rawValue === null || rawValue === undefined || rawValue === "") {
      continue;
    }
    const row = element("div", "kv-row");
    const value = typeof rawValue === "object" ? JSON.stringify(rawValue) : String(rawValue);
    row.append(element("dt", null, key), element("dd", monoValues ? "mono" : null, value));
    list.append(row);
  }
  return list;
}

function messageText(message) {
  if (typeof message?.text === "string") {
    return message.text;
  }
  return "";
}

function contentFallback(message) {
  if (!message) {
    return "此节点没有消息内容。";
  }
  return message.content_type
    ? `此 ${message.content_type} 消息没有可显示的纯文本内容。`
    : "此消息没有可显示的纯文本内容。";
}

function normalizeRole(role) {
  const normalized = String(role || "unknown").toLowerCase();
  if (["user", "assistant", "system", "tool"].includes(normalized)) {
    return normalized;
  }
  return "unknown";
}

function roleLabel(role) {
  const assistant = providerLabel(state.snapshot?.source?.provider);
  return ({ user: "你", assistant, system: "系统", tool: "工具", unknown: "未知角色" })[normalizeRole(role)];
}

function roleAvatar(role) {
  const assistant = providerLabel(state.snapshot?.source?.provider).slice(0, 1);
  return ({ user: "你", assistant, system: "S", tool: "T", unknown: "?" })[normalizeRole(role)];
}

function sourceKindLabel(kind) {
  const value = String(kind || "").replaceAll("_", " ");
  if (value.includes("official") || value.includes("export")) {
    return "官方导出";
  }
  if (value.includes("extension")) {
    return "扩展观察";
  }
  return value || "归档来源";
}

function mimeLabel(mime, name) {
  const value = String(mime || "").toLowerCase();
  const suffix = String(name || "").split(".").pop()?.toUpperCase();
  if (value.startsWith("image/")) return "IMG";
  if (value.startsWith("audio/")) return "AUD";
  if (value.startsWith("video/")) return "VID";
  if (value === "application/pdf") return "PDF";
  return suffix && suffix.length <= 4 ? suffix : "FILE";
}

function formatDateTime(value) {
  const date = parseDate(value);
  if (!date) return "时间未知";
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit"
  }).format(date);
}

function formatCompactDate(value) {
  const date = parseDate(value);
  if (!date) return "";
  const now = new Date();
  if (date.toDateString() === now.toDateString()) {
    return new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit" }).format(date);
  }
  if (date.getFullYear() === now.getFullYear()) {
    return new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric" }).format(date);
  }
  return new Intl.DateTimeFormat("zh-CN", { year: "2-digit", month: "numeric", day: "numeric" }).format(date);
}

function dateGroup(value) {
  const date = parseDate(value);
  if (!date) return "时间未知";
  return new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "long" }).format(date);
}

function parseDate(value) {
  if (value === null || value === undefined || value === "") return null;
  let date;
  if (typeof value === "number") {
    date = new Date(value < 1e12 ? value * 1000 : value);
  } else if (/^\d+(\.\d+)?$/.test(String(value))) {
    const numeric = Number(value);
    date = new Date(numeric < 1e12 ? numeric * 1000 : numeric);
  } else {
    date = new Date(value);
  }
  return Number.isNaN(date.getTime()) ? null : date;
}

function formatNumber(value) {
  const number = Number(value ?? 0);
  return Number.isFinite(number) ? new Intl.NumberFormat("zh-CN").format(number) : "0";
}

function deltaText(delta) {
  return `${formatNumber(delta?.added)} / ${formatNumber(delta?.changed)} / ${formatNumber(delta?.absent)}`;
}

function formatBytes(value) {
  const bytes = Number(value);
  if (!Number.isFinite(bytes) || bytes < 0) return "大小未知";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let amount = bytes / 1024;
  let index = 0;
  while (amount >= 1024 && index < units.length - 1) {
    amount /= 1024;
    index += 1;
  }
  return `${amount >= 10 ? amount.toFixed(1) : amount.toFixed(2)} ${units[index]}`;
}

function shortHash(hash) {
  if (!hash) return "";
  const value = String(hash).replace(/^sha256:/, "");
  return `sha256:${value.slice(0, 8)}…${value.slice(-4)}`;
}

function shortIdentity(value) {
  if (!value) return "根节点";
  const text = String(value);
  const tail = text.split("/").pop();
  return tail.length > 17 ? `${tail.slice(0, 8)}…${tail.slice(-5)}` : tail;
}

function compactText(text) {
  const value = String(text || "").replace(/\s+/g, " ").trim();
  return value.length > 130 ? `${value.slice(0, 127)}…` : value;
}

function sameOriginUrl(rawUrl) {
  if (typeof rawUrl !== "string" || rawUrl.length === 0) return null;
  try {
    const url = new URL(rawUrl, window.location.origin);
    if (url.origin !== window.location.origin || !["http:", "https:"].includes(url.protocol)) {
      return null;
    }
    return url.href;
  } catch (_error) {
    return null;
  }
}

async function copyText(text, successMessage) {
  if (!text) {
    showToast("没有可复制的文本");
    return;
  }
  try {
    await navigator.clipboard.writeText(text);
    showToast(successMessage);
  } catch (_error) {
    showToast("浏览器未授权剪贴板，内容未复制");
  }
}

function showToast(message) {
  window.clearTimeout(state.toastTimer);
  dom.toast.textContent = message;
  dom.toast.hidden = false;
  state.toastTimer = window.setTimeout(() => {
    dom.toast.hidden = true;
  }, 2400);
}

async function fetchJson(url, options = {}) {
  const response = await fetch(url, {
    method: "GET",
    headers: { Accept: "application/json" },
    credentials: "same-origin",
    cache: "no-store",
    ...options
  });
  let payload;
  try {
    payload = await response.json();
  } catch (_error) {
    throw new Error(`本地 API 返回了无法解析的响应（HTTP ${response.status}）`);
  }
  if (!response.ok) {
    const message = payload?.error?.message || `本地 API 请求失败（HTTP ${response.status}）`;
    const error = new Error(message);
    error.code = payload?.error?.code || "api_error";
    error.status = response.status;
    throw error;
  }
  return payload;
}

function withQuery(path, params) {
  if (path === API.library) params = {...params, shared:dom.filterShared.checked ? "1" : ""};
  const url = new URL(path, window.location.origin);
  for (const [key, value] of Object.entries(params)) {
    if (value !== null && value !== undefined && value !== "") {
      url.searchParams.set(key, String(value));
    }
  }
  return `${url.pathname}${url.search}`;
}

function element(tag, className = null, text = null) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== null && text !== undefined) node.textContent = String(text);
  return node;
}

function toCamel(value) {
  return value.replace(/-([a-z])/g, (_match, letter) => letter.toUpperCase());
}

export function svgIcon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("width", "13");
  svg.setAttribute("height", "13");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");

  const append = (tag, attrs) => {
    const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    svg.append(el);
  };

  if (name === "copy") {
    append("rect", { x: "9", y: "9", width: "13", height: "13", rx: "2", ry: "2" });
    append("path", { d: "M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" });
  } else if (name === "check") {
    append("polyline", { points: "20 6 9 17 4 12" });
  } else if (name === "source") {
    append("circle", { cx: "12", cy: "12", r: "10" });
    append("line", { x1: "12", y1: "16", x2: "12", y2: "12" });
    append("line", { x1: "12", y1: "8", x2: "12.01", y2: "8" });
  } else if (name === "edit") {
    append("path", { d: "M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" });
    append("path", { d: "M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" });
  } else if (name === "bookmark") {
    append("path", { d: "M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z" });
  } else if (name === "brain") {
    append("path", { d: "M9.5 2A2.5 2.5 0 0 1 12 4.5v15a2.5 2.5 0 0 1-4.96.44 2.5 2.5 0 0 1-2.96-3.08 3 3 0 0 1-.34-5.58 2.5 2.5 0 0 1 1.32-4.24 2.5 2.5 0 0 1 4.44-2.04z" });
    append("path", { d: "M14.5 2A2.5 2.5 0 0 0 12 4.5v15a2.5 2.5 0 0 0 4.96.44 2.5 2.5 0 0 0 2.96-3.08 3 3 0 0 0 .34-5.58 2.5 2.5 0 0 0-1.32-4.24 2.5 2.5 0 0 0-4.44-2.04z" });
  } else if (name === "chevron-right") {
    append("polyline", { points: "9 18 15 12 9 6" });
  }
  return svg;
}
