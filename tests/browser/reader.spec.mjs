import {readFile} from 'node:fs/promises';
import {test, expect} from './fixtures.mjs';

test('downloads the open conversation from the selected snapshot as Markdown', async ({page, serverURL}) => {
  const conversation = encodeURIComponent('openai/chatgpt-official/fixture/conversations/c1');
  await page.goto(`${serverURL}/?snapshot=fixture-older&conversation=${conversation}`);
  const exportLink = page.getByRole('link', {name:'导出 Markdown'});
  const downloaded = page.waitForEvent('download');
  await exportLink.click();
  const file = await downloaded;
  expect(file.suggestedFilename()).toBe('中文归档.md');
  const markdown = await readFile(await file.path(), 'utf8');
  expect(markdown).toContain('# 中文归档\n');
  expect(markdown).toContain('稳定全文检索词 alpha。');
  expect(markdown).toContain('替代回答，仅用于分支测试。');
  expect(markdown).not.toContain('已更新');
  await expect(page.locator('#conversation-title')).toHaveText('中文归档');
});

test('downloads a text chat bundle from the reader toolbar', async ({page, serverURL}) => {
  await page.goto(serverURL);
  await page.getByRole('button', {name:'导出全部文字聊天包'}).click();
  const dialog = page.getByRole('dialog', {name:'导出全部文字聊天包'});
  const downloadButton = dialog.getByRole('button', {name:'下载 ZIP'});
  await expect(dialog.getByLabel('ChatGPT', {exact:true})).toBeChecked();
  await expect(dialog.getByLabel('Claude', {exact:true})).toBeHidden();
  await dialog.getByLabel('ChatGPT', {exact:true}).uncheck();
  await expect(downloadButton).toBeDisabled();
  await dialog.getByLabel('ChatGPT', {exact:true}).check();

  const downloaded = page.waitForEvent('download');
  await downloadButton.click();
  expect((await downloaded).suggestedFilename()).toBe('chat-history.zip');
  await expect(dialog).toBeHidden();

  await page.getByRole('button', {name:'导出全部文字聊天包'}).click();
  await dialog.getByLabel('格式').selectOption('chatgpt');
  await expect(dialog.getByRole('group', {name:'来源'})).toBeHidden();
  const nativeDownload = page.waitForEvent('download');
  await downloadButton.click();
  expect((await nativeDownload).suggestedFilename()).toBe('chatgpt-history.zip');
  await expect(dialog).toBeHidden();
});

for (const endpoint of ['snapshots', 'library']) {
  test(`keeps insights open when the initial ${endpoint} request is delayed`, async ({page, serverURL}) => {
    let releaseRequest;
    let requestStarted;
    const waiting = new Promise(resolve => { requestStarted = resolve; });
    const delayed = new Promise(resolve => { releaseRequest = resolve; });
    await page.route(`**/api/${endpoint}?*`, async route => {
      requestStarted();
      await delayed;
      await route.continue();
    }, {times: 1});
    await page.goto(serverURL);
    try {
      await waiting;
      await page.locator('#show-analytics').click();
    } finally {
      releaseRequest();
    }
    await expect(page.locator('.conversation-item').first()).toBeAttached();
    await expect(page.locator('#analytics-content').getByRole('heading', {name:'快照差异'})).toBeVisible();
    await page.locator('#show-reader').click();
    await expect(page.locator('#message-list [data-message-identity-key]').first()).toBeVisible();
  });
}

test('shows insights without implementation notes and keeps assistant archives neutral', async ({page, serverURL}) => {
  await page.goto(serverURL);
  await page.locator('#show-analytics').click();
  const content = page.locator('#analytics-content');
  await expect(content).toBeVisible();
  await expect(content.getByRole('heading', {name:'快照差异'})).toBeVisible();
  await expect(content).not.toContainText('deterministic_sql');
  await expect(content).not.toContainText('account_complete');
  await expect(content).not.toContainText('分开计算');
  await expect(page.locator('.analytics-header')).not.toContainText('模型推断');
  await page.getByRole('tab', {name:'群聊与Dot', exact:true}).click();
  await expect(page.locator('.conversation-item')).toHaveCount(1);
  await expect(page.locator('.conversation-item')).not.toContainText('ChatGPT 群聊');
  await page.locator('.conversation-item').click();
  await expect(page.locator('#conversation-badges')).not.toContainText('群聊线性记录');
});

test('opens saved messages from a topic without showing the Pi browsing entry', async ({page, serverURL}) => {
  await page.goto(serverURL);
  await expect(page.getByRole('button', {name:'收藏与专题', exact:true})).toBeVisible();
  await expect(page.getByRole('button', {name:'Pi 会话', exact:true})).toHaveCount(0);
  await page.locator('#message-list').getByRole('button', {name:'收藏', exact:true}).first().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('专题').fill('验收专题');
  await dialog.getByLabel('备注').fill('验收备注');
  await dialog.getByRole('button', {name:'保存收藏'}).click();
  await expect(dialog).toHaveCount(0);
  await page.reload();
  await page.getByRole('button', {name:'收藏与专题', exact:true}).click();
  await dialog.getByLabel('筛选专题').selectOption('验收专题');
  await expect(dialog.getByText('验收备注')).toBeVisible();
  await dialog.getByRole('link').click();
  await expect(page.locator('.is-citation-target')).toHaveCount(1);
  await page.getByRole('button', {name:'收藏与专题', exact:true}).click();
  await dialog.getByRole('button', {name:'移除', exact:true}).click();
  await expect(dialog.getByText('还没有收藏。')).toBeVisible();
});

test('shows a search excerpt and opens its message in an alternative branch', async ({page, serverURL}) => {
  await page.goto(serverURL + '/?snapshot=fixture-older');
  const search = page.locator('#search-input');
  await search.fill('替代回答');
  await search.press('Enter');
  const hit = page.locator('.conversation-item').filter({hasText:'替代回答'});
  await expect(hit).toHaveCount(1);
  await hit.click();
  const message = page.locator('.alternative-card.is-citation-target');
  await expect(message).toBeVisible();
  await expect(message).toContainText('仅用于分支测试');
});

test('expands message evidence on the main and alternative branches as inert text', async ({page, serverURL}) => {
  await page.route('**/api/conversations/**', async route => {
    const response = await route.fetch();
    const data = await response.json();
    const assistant = data.conversation.current_branch.find(node => node.message?.role === 'assistant');
    assistant.message.evidence = [
      {kind:'reasoning', title:'推理记录', pointer:'/fixture/0', text:'推理样本'},
      {kind:'tool', title:'工具调用 · fixture', pointer:'/fixture/1',
        data:{'结果': '<img src="/no-image" onerror="bad()">'}},
    ];
    data.conversation.alternative_nodes[0].message.evidence = [
      {kind:'file', title:'notes.txt', pointer:'/fixture/2', text:'附件提取文本样本'},
    ];
    await route.fulfill({response,json:data});
  });
  await page.goto(serverURL + '/?snapshot=fixture-older');
  const evidence = page.locator('.message .evidence-group[data-kind="reasoning"]');
  await expect(evidence.locator('summary')).toBeVisible();
  await expect(page.getByText('推理样本')).toHaveCount(0);
  await evidence.locator('summary').click();
  await expect(evidence.locator('pre')).toHaveText('推理样本');
  const tool = page.locator('.message .evidence-group[data-kind="tool"]');
  await tool.locator('summary').click();
  await expect(tool.locator('pre')).toHaveText('<img src="/no-image" onerror="bad()">');
  await expect(tool.locator('img')).toHaveCount(0);
  await page.locator('details.alternatives > summary').first().click();
  const attachment = page.locator('.alternative-card .evidence-group[data-kind="file"]');
  await attachment.locator('summary').click();
  await expect(attachment.locator('pre')).toHaveText('附件提取文本样本');
  await expect(page.locator('#drawer-toggle')).toHaveAttribute('aria-expanded', 'false');
});

async function render(page, serverURL, text, context = {}) {
  await page.goto(serverURL);
  await page.locator(".conversation-item").first().click();
  await page.locator("#message-list [data-message-identity-key]").first().waitFor();
  await page.evaluate(async ({text, context}) => {
    const {renderMarkdown} = await import('/static/markdown.js');
    const target = document.createElement('div'); target.id = 'render-test'; target.className = 'markdown-body';
    target.append(renderMarkdown(text, context));
    document.querySelector('#message-list').replaceChildren(target);
  }, {text, context});
}

const chart = `<Chart content="{&quot;chartType&quot;:&quot;line&quot;,&quot;xKey&quot;:&quot;day&quot;,&quot;series&quot;:[{&quot;dataKey&quot;:&quot;temperature&quot;,&quot;label&quot;:&quot;Temperature&quot;}],&quot;data&quot;:[{&quot;day&quot;:&quot;A&quot;,&quot;temperature&quot;:12},{&quot;day&quot;:&quot;B&quot;,&quot;temperature&quot;:18}]}"/>`;

test('renders exported charts, grids and captions instead of tag source', async ({page, serverURL}) => {
  await render(page, serverURL, `<grid columns="2" gap="3"><grid-item><AsyncImage query="synthetic landscape" aspectRatio="3:4"/><caption>Landscape</caption></grid-item><grid-item>${chart}<caption>Daily values</caption></grid-item></grid>`);
  await expect(page.locator('#render-test .intel-grid')).toHaveCount(1);
  await expect(page.locator('#render-test .intel-chart svg')).toHaveCount(1);
  await expect(page.locator('#render-test .intel-caption')).toHaveText(['Landscape', 'Daily values']);
  await expect(page.locator('#render-test')).not.toContainText('<Chart');
  await expect(page.locator('#render-test')).not.toContainText('<grid');
});

test('keeps sidebar and shell fixed while scrolling and restoring an anchor', async ({page, serverURL}) => {
  await page.goto(serverURL);
  await page.locator('.conversation-item').first().click();
  await page.locator('#message-list [data-message-identity-key]').first().waitFor();
  const before = await page.evaluate(() => {
    const list = document.querySelector('#conversation-list');
    for (let i=0; i<80; i++) { const row=document.createElement('div'); row.textContent='Synthetic sidebar item '+i; row.style.height='50px'; list.append(row); }
    return document.querySelector('#sidebar').getBoundingClientRect().top;
  });
  await page.evaluate(() => document.querySelector('#message-list [data-message-identity-key]:last-child').scrollIntoView({block:'center'}));
  const state = await page.evaluate(() => ({
    sidebarTop: document.querySelector('#sidebar').getBoundingClientRect().top,
    rootScroll: document.scrollingElement.scrollTop,
    shellScroll: document.querySelector('#app').scrollTop,
    readerHeight: document.querySelector('#reader-scroll').clientHeight,
    viewport: innerHeight,
  }));
  expect(state.sidebarTop).toBe(before);
  expect(state.rootScroll).toBe(0);
  expect(state.shellScroll).toBe(0);
  expect(state.readerHeight).toBeLessThan(state.viewport);
  await page.locator('#reader-scroll').hover();
  await page.mouse.wheel(0, 50000);
  await page.waitForTimeout(100);
  await page.mouse.wheel(0, -50000);
  await expect.poll(() => page.locator('#reader-scroll').evaluate(el => el.scrollTop)).toBe(0);
});


test('handles nested JSX attributes and quoted chart metadata without corrupting code samples', async ({page, serverURL}) => {
  const data={chartType:'line',meta:{title:'Synthetic > chart',footer:'A & B'},xKey:'day',series:[{dataKey:'n',label:'Count'}],data:[{day:'A',n:-2},{day:'B',n:null},{day:'C',n:4}]};
  const source='<Chart content={' + JSON.stringify(data) + '}/>';
  const code='```jsx\n'+source+'\n```\n\n`<grid columns="2">literal</grid>`\n\n';
  await render(page,serverURL,code+'<box><title>Summary</title>'+source+'<caption>Values &amp; units</caption></box>');
  await expect(page.locator('#render-test .intel-chart svg')).toHaveCount(1);
  await expect(page.locator('#render-test pre code')).toHaveText(source);
  await expect(page.locator('#render-test code').last()).toHaveText('<grid columns="2">literal</grid>');
  await expect(page.locator('#render-test .intel-caption')).toHaveText('Values & units');
  await expect(page.locator('#render-test .intel-chart')).toContainText('Synthetic > chart');
  await expect(page.locator('#render-test .intel-chart')).not.toContainText('&quot;');
  await page.locator('#render-test .intel-chart summary').click();
  await expect(page.locator('#render-test .intel-chart tbody tr')).toHaveCount(3);
});

test('renders archived sandbox images and downloads and identifies missing originals', async ({page, serverURL}) => {
  const sha='a'.repeat(64),csv='b'.repeat(64);
  await page.route('**/api/assets/'+sha,route=>route.fulfill({contentType:'image/png',body:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=','base64')}));
  const attachments=[{name:'plot.png',mime:'image/png',download_url:'/api/assets/'+sha},{name:'values.csv',mime:'text/csv',download_url:'/api/assets/'+csv}];
  await render(page,serverURL,'![Plot](sandbox:/mnt/data/plot.png)\n\n[Download values](sandbox:/mnt/data/values.csv)\n\n<AsyncImage query="unavailable original"/><caption>Original caption</caption>',{attachments});
  await expect(page.locator('#render-test img')).toHaveAttribute('src',serverURL+'/api/assets/'+sha);
  await expect(page.locator('#render-test a[download]')).toHaveAttribute('href',serverURL+'/api/assets/'+csv);
  await expect(page.locator('#render-test')).toContainText('导出未包含可显示的原图');
  await expect(page.locator('#render-test .intel-caption')).toHaveText('Original caption');
});

test('confirms removal of attachment content and keeps the message visible', async ({page, serverURL}) => {
  const sha256 = 'a'.repeat(64);
  const download_url = '/api/assets/' + sha256;
  const name = 'synthetic-report.txt';
  let deletionCount = 0;
  await page.route('**/api/conversations/**', async route => {
    const response = await route.fetch();
    const data = await response.json();
    const node = data.conversation.current_branch.find(node => node.message?.role === 'assistant');
    node.message.attachments = [{sha256, download_url, name, status:'resolved'}];
    await route.fulfill({response, json:data});
  });
  await page.route('**/api/assets/delete', async route => {
    expect(route.request().postDataJSON()).toEqual({sha256});
    deletionCount++;
    await route.fulfill({json:{status:'deleted'}});
  });

  await page.goto(serverURL);
  const download = page.getByRole('link', {name:new RegExp(name)});
  const message = download.locator('xpath=ancestor::*[@data-message-identity-key]');
  const button = message.getByRole('button', {name:'删除附件内容'});
  await expect(download).toHaveAttribute('href', serverURL + download_url);
  page.once('dialog', dialog => dialog.dismiss());
  await button.click();
  await expect(download).toBeVisible();
  expect(deletionCount).toBe(0);

  const messageKey = await message.getAttribute('data-message-identity-key');
  const updatedMessage = page.locator(`[data-message-identity-key="${messageKey}"]`).first();
  const messageText = await updatedMessage.locator('p').first().textContent();
  let confirmation;
  page.once('dialog', async dialog => {
    confirmation = dialog.message();
    await dialog.accept();
  });
  await button.click();
  await expect(updatedMessage).toContainText('内容已删除');
  await expect(updatedMessage).toContainText(name);
  await expect(updatedMessage).toContainText(messageText);
  await expect(updatedMessage.locator('a[download]')).toHaveCount(0);
  expect(confirmation).toContain('原始消息和附件记录会保留');
  expect(deletionCount).toBe(1);
});

test('never executes component expressions, raw HTML or SVG event handlers', async ({page, serverURL}) => {
  await render(page,serverURL,'<Chart content={globalThis.__injected = true}/><box><text>Visible</text></box><svg viewBox="0 0 100 100" onload="window.__injected=true"><script>window.__injected=true</script><rect width="10" height="10" fill="red" onclick="window.__injected=true"/></svg>\n\n[Bad](javascript:alert(1))');
  expect(await page.evaluate(()=>window.__injected)).toBeUndefined();
  await expect(page.locator('#render-test script, #render-test [onload], #render-test [onclick], #render-test a[href^="javascript:"]')).toHaveCount(0);
  await expect(page.locator('#render-test .intel-drawing svg rect')).toHaveCount(1);
});

for (const type of ['bar','area','scatter','pie','donut']) test('renders '+type+' chart with readable source data',async ({page,serverURL})=>{
  const data={chartType:type,xKey:'label',series:[{dataKey:'value',label:'Synthetic values'}],data:[{label:'A',value:1},{label:'B',value:3}]};
  await render(page,serverURL,'<Chart content={'+JSON.stringify(data)+'}/>');
  await expect(page.locator('#render-test .intel-chart svg')).toHaveCount(1);
  await expect(page.locator('#render-test .intel-chart tbody tr')).toHaveCount(2);
});

test('restores source anchors within the reader with a long sidebar on desktop and mobile',async ({page,request,serverURL})=>{
  await page.route('**/api/library?*',async route=>{
    const response=await route.fetch();const data=await response.json();
    const seed=data.items[0];data.items.push(...Array.from({length:80},(_,i)=>({...seed,identity_key:'synthetic-'+i,title:'Synthetic sidebar '+i})));
    await route.fulfill({response,json:data});
  });
  const listResponse = await request.get(serverURL + '/api/library?provider=openai&latest=1&limit=1');
  await expect(listResponse).toBeOK();
  const [first] = (await listResponse.json()).items;
  const detailResponse = await request.get(
    serverURL + '/api/conversations/' + encodeURIComponent(first.identity_key) + '?snapshot_id=' + first.snapshot_id
  );
  await expect(detailResponse).toBeOK();
  const detail = await detailResponse.json();
  const sourceId = detail.conversation.current_branch.filter(item => item.message).at(-1).message.source_id;
  for(const width of [1280,390]) {
    await page.setViewportSize({width,height:800});await page.goto(serverURL+'/?source='+sourceId);
    await expect(page.locator('.is-citation-target')).toHaveCount(1);
    const geometry=await page.evaluate(()=>({root:document.scrollingElement.scrollTop,shell:document.querySelector('#app').scrollTop,reader:document.querySelector('#reader-scroll').scrollTop,readerHeight:document.querySelector('#reader-scroll').clientHeight}));
    expect(geometry.root).toBe(0);expect(geometry.shell).toBe(0);expect(geometry.readerHeight).toBeLessThan(800);expect(geometry.reader).toBeGreaterThan(0);
  }
});


test('dedents pretty-printed component children without changing ordinary indented code',async ({page,serverURL})=>{
  const source='    <grid columns="2">literal code</grid>\n\n<grid columns={2}>\n  <grid-item>\n    <AsyncImage query="synthetic image"/>\n    <caption>Indented caption</caption>\n  </grid-item>\n  <grid-item>\n    <text>Second item</text>\n  </grid-item>\n</grid>';
  await render(page,serverURL,source);
  await expect(page.locator('#render-test .intel-grid')).toHaveCount(1);
  await expect(page.locator('#render-test .intel-caption')).toHaveText('Indented caption');
  await expect(page.locator('#render-test .intel-media-status')).toHaveCount(1);
  await expect(page.locator('#render-test pre code')).toHaveText('<grid columns="2">literal code</grid>');
});


test('keeps Markdown downloads after block-leading icons and renders block-leading text',async ({page,serverURL})=>{
  await render(page,serverURL,'<row gap={2}>\n  <icon name="download" color="secondary"/>\n  [Download CSV](sandbox:/mnt/data/missing.csv)\n</row>\n\n<text weight="bold">Readable text</text>');
  await expect(page.locator('#render-test .intel-icon')).toHaveText('↓');
  await expect(page.locator('#render-test .intel-unavailable-link')).toContainText('导出未包含附件');
  await expect(page.locator('#render-test .intel-text')).toHaveText('Readable text');
  await expect(page.locator('#render-test')).not.toContainText('<icon');
});

test('matches exact attachment references before names and refuses ambiguous image names',async ({page,serverURL})=>{
  const a='/api/assets/'+'a'.repeat(64), b='/api/assets/'+'b'.repeat(64);
  const attachments=[{name:'same.png',reference:'sandbox:/mnt/data/one/same.png',mime:'image/png',download_url:a},
    {name:'same.png',reference:'sandbox:/mnt/data/two/same.png',mime:'image/png',download_url:b},
    {name:'same.png',reference:'sandbox:/mnt/data/one/same.png',mime:'image/png',download_url:a}];
  await page.route('**/api/assets/*',route=>route.fulfill({status:204}));
  await render(page,serverURL,'![Exact](sandbox:/mnt/data/one/same.png)\n\n![Ambiguous](sandbox:/mnt/data/same.png)',{attachments});
  await expect(page.locator('#render-test img')).toHaveCount(1);
  await expect(page.locator('#render-test img')).toHaveAttribute('src',serverURL+a);
  await expect(page.locator('#render-test .intel-media-status')).toHaveCount(1);
});


test('switches archived tabs and preserves read-only input values',async ({page,serverURL})=>{
  await render(page,serverURL,'<tabs><tab title="First"><text>First panel</text></tab><tab title="Second"><text>Second panel</text></tab></tabs><slider min={100} max={500} value={300}/><select value="b"><option value="a">A</option><option value="b">B</option></select>');
  await expect(page.locator('#render-test [role=tabpanel]').first()).toBeVisible();
  await page.locator('#render-test [role=tab]').last().click();
  await expect(page.locator('#render-test [role=tabpanel]').last()).toBeVisible();
  await expect(page.locator('#render-test [role=tabpanel]').first()).toBeHidden();
  await expect(page.locator('#render-test input[type=range]')).toHaveValue('300');
  await expect(page.locator('#render-test input[type=range]')).toBeDisabled();
  await expect(page.locator('#render-test select')).toHaveValue('b');
});

test('filters conversations by native project, month and date and saves a local project name',async ({page,serverURL})=>{
  await page.goto(serverURL);
  await expect(page.locator('#conversation-list .conversation-item')).toHaveCount(2);
  await page.locator('#filter-project').selectOption('fixture:g-p-synthetic');
  await expect(page.locator('#conversation-list .conversation-item')).toHaveCount(1);
  await page.locator('#filter-month').selectOption('2026-10');
  await page.locator('#filter-from').fill('2026-10-23');
  await page.locator('#filter-to').fill('2026-10-23');
  await expect(page.locator('#conversation-list .conversation-item')).toHaveCount(1);
  page.once('dialog',dialog=>dialog.accept('Synthetic Project Alias'));
  await page.locator('#project-label').click();
  await expect(page.locator('#filter-project option[value="fixture:g-p-synthetic"]')).toContainText('Synthetic Project Alias');
  await page.locator('#clear-filters').click();
  await expect(page.locator('#conversation-list .conversation-item')).toHaveCount(2);
  await expect(page.locator('#filter-from')).toHaveValue('');
  await page.locator('#archive-scope').selectOption('account:fixture');
  await expect(page.locator('#conversation-list .conversation-item')).toHaveCount(2);
  await expect(page.locator('#snapshot-summary-title')).toHaveText('fixture@example.invalid');
});

test('hides broken internal citation tokens but retains readable citation components and links',async ({page,serverURL})=>{
  await render(page,serverURL,'Before citeturn310843search7 middle fileciteturn0file1 after [Source](https://example.com) <Cite refs={["source-id"]}/>');
  await expect(page.locator('#render-test')).not.toContainText('turn310843');
  await expect(page.locator('#render-test')).not.toContainText('');
  await expect(page.locator('#render-test a')).toHaveAttribute('href','https://example.com/');
  await expect(page.locator('#render-test .intel-cite')).toHaveCount(1);
});

test('activity reports share the reader theme, render Markdown and expose their evidence', async ({page, serverURL}) => {
  await page.goto(serverURL + '/activities');
  await expect(page.locator('.activity-card')).toHaveCount(1);
  await expect(page.getByRole('heading', {name:'2026-10-01 日报'})).toBeVisible();
  await expect(page.locator('.activity-body')).toContainText('正在开发合成项目 X');
  await page.locator('.activity-evidence summary').first().click();
  await expect(page.locator('.activity-evidence pre').first()).toContainText('开发合成项目 X');
  const original = await page.locator('html').getAttribute('data-theme');
  await page.locator('#activity-theme').click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', original === 'dark' ? 'light' : 'dark');
  await page.locator('#activity-query').fill('不存在的日报');
  await page.locator('#activity-search').getByRole('button', {name:'搜索', exact:true}).click();
  await expect(page.getByRole('heading', {name:'没有找到匹配的日报'})).toBeVisible();
  await page.getByRole('button', {name:'清除', exact:true}).click();
  await expect(page.locator('.activity-card')).toHaveCount(1);
  await page.setViewportSize({width:390,height:844});
  await expect(page.getByRole('heading', {name:'活动日报', exact:true})).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.getByRole('link', {name:'聊天归档', exact:true}).click();
  await expect(page.getByRole('link', {name:'活动日报', exact:true})).toHaveCount(0);
  await expect(page.locator('html')).toHaveAttribute('data-theme', original === 'dark' ? 'light' : 'dark');
});

test('activity empty state explains the missing reports', async ({page, serverURL}) => {
  await page.route('**/api/activities?*', route => route.fulfill({json:{items:[]}}));
  await page.goto(serverURL + '/activities');
  await expect(page.getByRole('heading', {name:'暂无活动日报'})).toBeVisible();
  await expect(page.locator('#activity-list')).toHaveAttribute('aria-busy', 'false');
});
