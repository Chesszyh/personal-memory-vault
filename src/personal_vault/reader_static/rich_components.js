import {attachmentStateLabel} from './attachment_actions.js';

const names = new Set('box row col grid grid-item title caption text badge cite memorycite filecite entity link icon asyncimage image chart divider card carousel list list-item table table-row table-cell table-header tabs tab-group tab progress stat button input textarea select option checkbox radio radio-group slider svg'.split(' '));
const voids = new Set('asyncimage image chart divider icon cite memorycite filecite entity input checkbox radio slider progress stat'.split(' '));
const inline = new Set('badge cite memorycite filecite entity link icon text'.split(' '));

export function decodeEntities(text) {
  return String(text).replace(/&(#x[\da-f]+|#\d+|quot|apos|amp|lt|gt);/gi, (whole, entity) => {
    const known = {quot:'"', apos:"'", amp:'&', lt:'<', gt:'>'};
    if (known[entity.toLowerCase()]) return known[entity.toLowerCase()];
    const code = entity[1].toLowerCase() === 'x' ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

function expressionEnd(source, start) {
  let depth = 0, quote = null;
  for (let i=start; i<source.length; i++) {
    const char = source[i];
    if (quote) { if (char === '\\') i++; else if (char === quote) quote = null; }
    else if (char === '"' || char === "'") quote = char;
    else if (char === '{') depth++;
    else if (char === '}' && --depth === 0) return i+1;
  }
  return -1;
}

export function readTag(source, offset=0) {
  const match = /^<(\/?)([a-z][\w-]*)\b/i.exec(source.slice(offset));
  if (!match) return null;
  let i=offset+match[0].length;
  const attrs = Object.create(null);
  while (i<source.length) {
    while (/\s/.test(source[i] || '') && i<source.length) i++;
    if (source[i] === '>' || source.slice(i,i+2) === '/>') {
      const selfClosing=source[i] === '/';
      return {tag:match[2].toLowerCase(), attrs, closing:!!match[1], selfClosing, end:i+(selfClosing?2:1)};
    }
    const key=/^[a-z_][\w:-]*/i.exec(source.slice(i));
    if (!key) return null;
    i+=key[0].length;
    while (/\s/.test(source[i] || '') && i<source.length) i++;
    let value=true;
    if (source[i] === '=') {
      i++; while (/\s/.test(source[i] || '') && i<source.length) i++;
      if (source[i] === '{') {
        const end=expressionEnd(source,i);
        if (end<0) return null;
        const literal=decodeEntities(source.slice(i+1,end-1));
        try { value=JSON.parse(literal); } catch { value=literal; }
        i=end;
      } else if (source[i] === '"' || source[i] === "'") {
        const quote=source[i++], start=i;
        while (i<source.length && source[i]!==quote) i++;
        if (i===source.length) return null;
        value=decodeEntities(source.slice(start,i++));
      } else {
        const literal=/^[^\s>]+/.exec(source.slice(i));
        if (!literal) return null;
        value=decodeEntities(literal[0].replace(/\/$/,''));
        i+=literal[0].length-(literal[0].endsWith('/')?1:0);
      }
    }
    attrs[key[0].toLowerCase()]=value;
  }
  return null;
}

export function componentStart(source, block=false) {
  const regex=/<([a-z][\w-]*)\b/gi; let match;
  while ((match=regex.exec(source))) {
    if (!names.has(match[1].toLowerCase()) || (block && inline.has(match[1].toLowerCase()))) continue;
    // Marked asks for block starts on source.slice(1); only later lines can split a paragraph safely.
    if (block && (match.index===0 || !/\n {0,3}$/.test(source.slice(0,match.index)))) continue;
    return match.index;
  }
}

export function componentToken(source, block=false) {
  const leading=block ? /^ {0,3}/.exec(source)[0].length : 0;
  const open=readTag(source,leading);
  if (!open || open.closing || !names.has(open.tag)) return;
  let end=open.end, inner='';
  if (!open.selfClosing && !voids.has(open.tag)) {
    let depth=1, cursor=open.end;
    while (cursor<source.length) {
      if (source[cursor]==='`') {
        const ticks=/^`+/.exec(source.slice(cursor))[0];
        const close=source.indexOf(ticks,cursor+ticks.length);
        if (close>=0) { cursor=close+ticks.length; continue; }
      }
      if (source[cursor] !== '<') { cursor++; continue; }
      const next=readTag(source,cursor);
      if (!next) { cursor++; continue; }
      if (next.tag === open.tag) {
        if (next.closing) depth--;
        else if (!next.selfClosing) depth++;
      }
      if (!depth) { inner=source.slice(open.end,cursor); end=next.end; break; }
      cursor=next.end;
    }
    if (depth) return;
  }
  return {type:block?'richBlock':'richInline', raw:source.slice(0,end), tag:open.tag, attrs:open.attrs, inner};
}

function node(tag, text, className) {
  const item=document.createElement(tag);
  if (text != null) item.textContent=String(text);
  if (className) item.className=className;
  return item;
}
function svg(tag, attrs={}) {
  const item=document.createElementNS('http://www.w3.org/2000/svg',tag);
  for (const [key,value] of Object.entries(attrs)) item.setAttribute(key,String(value));
  return item;
}
function number(value, fallback=0) { return Number.isFinite(Number(value)) ? Number(value) : fallback; }
function length(value) { if (typeof value === 'number' && Number.isFinite(value) && value>=0) return `${value}px`; return typeof value === 'string' && /^(?:\d+(?:\.\d+)?(?:px|rem|em|%|vw|vh)|auto)$/.test(value) ? value : undefined; }
function sourceName(value) {
  try { return decodeURIComponent(String(value)).replace(/^sandbox:/,'').replace(/\\/g,'/').split('/').pop(); }
  catch { return String(value); }
}
export function archivedAsset(reference, context={}) {
  const attachments=(context.attachments || []).filter(item=>item.download_url || attachmentStateLabel(item.status));
  const exact=attachments.filter(item=>[item.reference,item.reference_value,item.normalized_reference,item.name].some(value=>value===reference));
  const candidates=exact.length ? exact : attachments.filter(item=>[item.reference,item.reference_value,item.normalized_reference,item.name].some(value=>value && sourceName(value)===sourceName(reference)));
  const matches=[...new Map(candidates.map(item=>[item.download_url || item.sha256,item])).values()];
  return matches.length===1 ? matches[0] : null;
}
function localAssetURL(value) {
  try { const url=new URL(value,location.href); return url.origin===location.origin && url.pathname.startsWith('/api/assets/') ? url.href : null; } catch { return null; }
}
export function mediaNode(reference, label, context={}) {
  const asset=archivedAsset(reference,context);
  const url=asset && localAssetURL(asset.download_url);
  const figure=node('figure',null,'intel-media');
  if (url && /^image\/(?:png|jpeg|gif|webp|avif)$/.test(asset.mime || '')) {
    const image=node('img'); image.src=url; image.alt=label || asset.name || ''; image.loading='lazy'; figure.append(image);
  } else {
    figure.append(node('span',label || sourceName(reference) || '图片','intel-media-label'),
      node('small',attachmentStateLabel(asset?.status) || '导出未包含可显示的原图','intel-media-status'));
  }
  return figure;
}
export function linkNode(reference, label, context={}) {
  const asset=archivedAsset(reference,context);
  const assetURL=asset && localAssetURL(asset.download_url);
  const link=node('a',label || reference);
  if (assetURL) { link.href=assetURL; link.download=asset.name || ''; return link; }
  const deletionStatus=attachmentStateLabel(asset?.status);
  if (deletionStatus) return node('span',`${label || reference}（${deletionStatus}）`,'intel-unavailable-link');
  try {
    const url=new URL(String(reference));
    if (['http:','https:','mailto:'].includes(url.protocol)) {link.href=url.href;link.target='_blank';link.rel='noreferrer noopener';return link;}
  } catch {}
  const missing=node('span',null,'intel-unavailable-link');
  missing.append(link,node('small',String(reference).startsWith('sandbox:') ? '（导出未包含附件）' : ''));
  return missing;
}

const colors=['#4c9aff','#f29652','#36b69b','#b18ae8','#df6f99','#b4a63d'];
export function renderChart(attrs) {
  const figure=node('figure',null,'intel-chart');
  let content=attrs.content;
  try { if (typeof content === 'string') content=JSON.parse(decodeEntities(content)); } catch { content=null; }
  if (!content || !Array.isArray(content.data) || !Array.isArray(content.series)) {
    figure.append(node('figcaption','图表数据无法解析')); return figure;
  }
  const rows=content.data.filter(row=>row && typeof row==='object');
  const series=content.series.filter(item=>item && typeof item.dataKey==='string');
  const type=String(content.chartType || 'line').toLowerCase();
  const table=node('table'),thead=node('thead'),header=node('tr');
  const xKey=content.xKey || Object.keys(rows[0] || {})[0];
  header.append(node('th',xKey || '分类'));
  for (const item of series) header.append(node('th',item.label || item.dataKey));
  thead.append(header); table.append(thead);
  const body=node('tbody');
  for (const row of rows) {const tr=node('tr');tr.append(node('th',row[xKey]));for (const item of series) tr.append(node('td',row[item.dataKey]==null?'—':`${row[item.dataKey]}${item.valueSuffix || ''}`));body.append(tr);}
  table.append(body);
  const graph=svg('svg',{viewBox:'0 0 640 300',role:'img','aria-label':content.meta?.title || `${type} chart`});
  const values=rows.flatMap(row=>series.map(item=>row[item.dataKey])).filter(value=>typeof value==='number' && Number.isFinite(value));
  if (values.length && rows.length && series.length) {
    if (['pie','donut'].includes(type)) {
      const key=series[0].dataKey, total=rows.reduce((sum,row)=>sum+Math.max(0,number(row[key])),0);let angle=-Math.PI/2;
      if (total>0) rows.forEach((row,i)=>{
        const part=Math.max(0,number(row[key]))/total;if (!part) return;
        const next=angle+part*2*Math.PI;
        const start=[320+110*Math.cos(angle),145+110*Math.sin(angle)];
        const end=[320+110*Math.cos(next),145+110*Math.sin(next)];
        const shape=part===1 ? svg('circle',{cx:320,cy:145,r:110,fill:colors[i%colors.length]}) : svg('path',{d:`M320 145 L${start} A110 110 0 ${part>0.5?1:0} 1 ${end} Z`,fill:colors[i%colors.length]});
        const title=svg('title');title.textContent=`${row[xKey]}: ${row[key]}`;shape.append(title);graph.append(shape);angle=next;
      });
      if (type==='donut') graph.append(svg('circle',{cx:320,cy:145,r:62,fill:'var(--surface,white)'}));
    } else {
      let low=Math.min(...values),high=Math.max(...values);
      if (type==='bar' || type==='area') {low=Math.min(0,low);high=Math.max(0,high);}
      if (low===high) {low-=1;high+=1;}
      const y=value=>250-(value-low)/(high-low)*220;
      const numericX=type==='scatter' && rows.every(row=>typeof row[xKey]==='number' && Number.isFinite(row[xKey]));
      const xValues=numericX?rows.map(row=>row[xKey]):[];
      const lowX=numericX?Math.min(...xValues):0, highX=numericX?Math.max(...xValues):0;
      const x=index=>55+(numericX ? (highX===lowX?275:(rows[index][xKey]-lowX)*550/(highX-lowX)) : (rows.length===1?275:index*550/(rows.length-1)));
      for(let tick=0;tick<=4;tick++) {
        const value=low+(high-low)*tick/4;
        graph.append(svg('line',{x1:55,x2:605,y1:y(value),y2:y(value),stroke:'currentColor',opacity:'.15'}));
        const label=svg('text',{x:47,y:y(value)+4,'text-anchor':'end','font-size':11,fill:'currentColor'});label.textContent=Number(value.toFixed(2));graph.append(label);
      }
      series.forEach((item,index)=>{
        let segment=[];
        const flush=()=>{if(segment.length && type!=='scatter') {if(type==='area') graph.append(svg('polygon',{points:`${segment[0][0]},${y(0)} ${segment.map(p=>p.join(',')).join(' ')} ${segment.at(-1)[0]},${y(0)}`,fill:colors[index%6],opacity:'.18'}));graph.append(svg('polyline',{points:segment.map(p=>p.join(',')).join(' '),fill:'none',stroke:colors[index%6],'stroke-width':2}));}segment=[];};
        rows.forEach((row,i)=>{
          const value=row[item.dataKey]; if(typeof value!=='number' || !Number.isFinite(value)) {flush();return;}
          let mark;
          if(type==='bar') {const width=Math.max(2,480/rows.length/series.length);const pos=55+i*550/rows.length+index*width;mark=svg('rect',{x:pos,y:Math.min(y(0),y(value)),width:width*.85,height:Math.abs(y(value)-y(0)),fill:colors[index%6]});}
          else {segment.push([x(i),y(value)]);mark=svg('circle',{cx:x(i),cy:y(value),r:3,fill:colors[index%6]});}
          const title=svg('title');title.textContent=`${row[xKey]} · ${item.label || item.dataKey}: ${value}${item.valueSuffix || ''}`;mark.append(title);graph.append(mark);
        });flush();
      });
      const step=Math.max(1,Math.ceil(rows.length/8));
      rows.forEach((row,index)=>{if(index%step && index!==rows.length-1)return;const label=svg('text',{x:type==='bar'?55+(index+.5)*550/rows.length:x(index),y:275,'text-anchor':'middle','font-size':11,fill:'currentColor'});label.textContent=row[xKey];graph.append(label);});
    }
  }
  if(content.meta?.title) figure.append(node('figcaption',content.meta.title));
  figure.append(graph);
  const legend=node('div',null,'intel-chart-legend');
  series.forEach((item,index)=>{const label=node('span',item.label || item.dataKey);const dot=node('i');dot.style.backgroundColor=colors[index%6];label.prepend(dot);legend.append(label);});figure.append(legend);
  if(content.meta?.footer) figure.append(node('figcaption',content.meta.footer));
  const details=node('details');details.append(node('summary','查看图表数据'));const scroll=node('div',null,'table-scroll');scroll.append(table);details.append(scroll);figure.append(details);
  return figure;
}

function renderSVG(source) {
  const documentSVG=new DOMParser().parseFromString(`<svg xmlns="http://www.w3.org/2000/svg">${source}</svg>`,'image/svg+xml');
  const allowed=new Set('svg g path rect circle ellipse line polyline polygon text tspan defs marker linearGradient radialGradient stop clipPath title desc'.toLowerCase().split(' '));
  const attributes=new Set('viewBox width height x y x1 x2 y1 y2 cx cy r rx ry d points transform fill fill-opacity stroke stroke-width stroke-opacity stroke-dasharray opacity text-anchor font-size font-weight marker-start marker-end markerWidth markerHeight refX refY orient offset stop-color stop-opacity id clip-path preserveAspectRatio'.toLowerCase().split(' '));
  const copy=element=>{
    if(element.nodeType===3)return document.createTextNode(element.textContent);
    if(element.nodeType!==1)return document.createDocumentFragment();
    if(element.localName.toLowerCase()==='foreignobject') {
      const text=svg('text',{x:number(element.getAttribute('x')),y:number(element.getAttribute('y'))+16,fill:'currentColor'});text.textContent=element.textContent;return text;
    }
    if(!allowed.has(element.localName.toLowerCase()))return document.createDocumentFragment();
    const result=svg(element.localName);
    for(const attr of element.attributes) if(attributes.has(attr.name.toLowerCase()) && (!/url\s*\(/i.test(attr.value) || /^url\(#[\w-]+\)$/.test(attr.value))) result.setAttribute(attr.name,attr.value);
    for(const child of element.childNodes)result.append(copy(child));
    return result;
  };
  return copy(documentSVG.documentElement);
}

function componentBody(source) {
  // Indentation inside a parsed component formats its children; message-level indentation remains Markdown code.
  const lines=source.split('\n');
  const nonempty=lines.filter(line=>line.trim());
  const common=nonempty.length ? Math.min(...nonempty.map(line=>/^ */.exec(line)[0].length)) : 0;
  return common ? lines.map(line=>line.slice(Math.min(common,/^ */.exec(line)[0].length))).join('\n') : source;
}

export function renderComponent(token, render, context={}) {
  const {tag,attrs:a,inner:content}=token;
  const child=()=>render(componentBody(content || ''),context,inline.has(tag) || ['title','caption','option'].includes(tag));
  if(tag==='chart')return renderChart(a);
  if(tag==='asyncimage' || tag==='image') {
    const figure=mediaNode(a.src || a.url || a.ref || a.query || '',a.alt || a.query || '',context);
    figure.classList.add('intel-async-image');
    if(a.aspectratio && /^\d+(?:\.\d+)?[:/]\d+(?:\.\d+)?$/.test(a.aspectratio))figure.style.aspectRatio=a.aspectratio.replace(':','/');
    if(length(a.maxwidth))figure.style.maxWidth=a.maxwidth;
    return figure;
  }
  if(tag==='svg') {
    const wrapper=node('div',null,'intel-drawing');
    const drawing=renderSVG(token.raw);wrapper.append(...drawing.childNodes);return wrapper;
  }
  if(tag==='divider')return node('hr',null,'intel-divider');
  if(tag==='icon') {
    const icons={download:'↓',check:'✓','check-circle':'✓','alert-circle':'!', 'chevron-right':'›',image:'▧',search:'⌕',info:'ⓘ'};
    const icon=node('span',icons[a.name] || '•','intel-icon');icon.setAttribute('aria-hidden','true');return icon;
  }
  if(['cite','memorycite','filecite'].includes(tag)) {
    let refs=a.refs || (a.ref?[a.ref]:[]);
    if(typeof refs==='string') {try {refs=JSON.parse(refs);}catch {refs=[refs];}}
    const label=node('sup',`[${refs.length || 1}]`,'intel-cite');label.title=Array.isArray(refs)?refs.join(', '):String(refs);return label;
  }
  if(tag==='entity') {
    const item=node('span',a.value || content,'intel-entity');
    if(a.category)item.title=String(a.category)+(a.disambig?`: ${a.disambig}`:'');return item;
  }
  if(tag==='link')return linkNode(a.url || '',a.title || content || a.url,context);
  if(tag==='progress') {const item=node('progress');item.max=number(a.max,100);item.value=number(a.value);item.setAttribute('aria-label',a.label || '进度');return item;}
  if(tag==='stat') {const item=node('div',null,'intel-stat');item.append(node('small',a.label || ''),node('strong',a.value ?? ''));return item;}
  if(['button','input','textarea','select','checkbox','radio','slider'].includes(tag)) {
    const label=node('label',null,'intel-archived-control');
    if(a.label)label.append(node('span',a.label));
    const control=node(tag==='button'?'button':tag==='textarea'?'textarea':tag==='select'?'select':'input');
    if(tag==='button') {control.type='button';control.textContent=a.label || content;}
    else if(tag==='select') {control.append(child());if(a.value!=null)control.value=String(a.value);}
    else {if(control.tagName==='INPUT')control.type=tag==='slider'?'range':['checkbox','radio'].includes(tag)?tag:'text';for(const key of ['min','max','step'])if(a[key]!=null)control[key]=String(a[key]);control.value=String(a.value ?? content ?? '');if(a.checked)control.checked=true;}
    control.disabled=true;label.append(control);return label;
  }
  const elementTypes={title:'h3',caption:'figcaption',text:'span',badge:'span',list:'ul','list-item':'li',option:'option'};
  const el=node(elementTypes[tag] || 'div',null,`intel-${tag}`);
  if(tag==='badge' && a.color)el.classList.add(`is-${String(a.color).replace(/[^\w-]/g,'')}`);
  if(tag==='text' || tag==='title')for(const key of ['size','color','weight'])if(a[key])el.classList.add(`${key}-${String(a[key]).replace(/[^\w-]/g,'')}`);
  for(const key of ['width','height','minwidth','minheight','maxwidth'])if(length(a[key]))el.style[{minwidth:'minWidth',minheight:'minHeight',maxwidth:'maxWidth'}[key] || key]=a[key];
  if(a.gap!=null)el.style.gap=`${Math.max(0,Math.min(24,number(a.gap,2)))*4}px`;
  if(a.padding!=null)el.style.padding=`${Math.max(0,Math.min(24,number(a.padding,3)))*4}px`;
  if(a.flex!=null)el.style.flex=String(Math.max(0,number(a.flex,1)));
  if(['start','end','center','stretch'].includes(a.align))el.style.alignItems={start:'flex-start',end:'flex-end'}[a.align] || a.align;
  if(['between','start','end','center'].includes(a.justify))el.style.justifyContent={between:'space-between',start:'flex-start',end:'flex-end'}[a.justify] || a.justify;
  if(a.wrap==='wrap')el.style.flexWrap='wrap';
  if(a.background==='surface-secondary')el.classList.add('is-surface-secondary');
  if(a.radius==='lg')el.classList.add('radius-lg');
  if(tag==='grid')el.style.setProperty('--intel-columns',String(Math.max(1,Math.min(6,Math.floor(number(a.columns,2))))));
  if(tag==='option') {el.value=String(a.value ?? content);if(a.selected)el.selected=true;}
  if(tag==='tab')el.dataset.title=a.title || a.label || '选项';
  if(tag==='table')el.setAttribute('role','table');
  if(tag==='table-row')el.setAttribute('role','row');
  if(tag==='table-cell' || tag==='table-header')el.setAttribute('role',tag==='table-header'?'columnheader':'cell');
  el.append(child());
  if(tag==='tabs' || tag==='tab-group') {
    const panels=[...el.children].filter(item=>item.classList.contains('intel-tab'));
    const nav=node('div');nav.setAttribute('role','tablist');
    panels.forEach((panel,index)=>{
      const button=node('button',panel.dataset.title);button.type='button';button.setAttribute('role','tab');panel.setAttribute('role','tabpanel');
      const select=()=>{panels.forEach((other,i)=>{other.hidden=i!==index;nav.children[i].setAttribute('aria-selected',String(i===index));});};
      button.addEventListener('click',select);panel.hidden=index!==0;button.setAttribute('aria-selected',String(index===0));nav.append(button);
    });el.prepend(nav);
  }
  return el;
}
