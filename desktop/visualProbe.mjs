// Runs in a separate Chromium world. Arguments are JSON data, never page scripts.
export function inspectPage(mode, payload) {
  const shown = el => !!el?.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
    el.getClientRects().length > 0 && el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0;
  const rgb = color => /^rgb\((\d+), (\d+), (\d+)\)$/.exec(color)?.slice(1).map(Number);
  const hex = color => rgb(color)?.reduce((s, n) => s + n.toString(16).padStart(2,'0'), '#') ?? color;
  const clip = value => String(value).replace(/\s+/g, ' ').trim().slice(0, 100);
  const describe = el => el.id ? '#' + el.id : el.tagName.toLowerCase() + Array.from(el.classList).slice(0,2).map(c=>'.'+c.slice(0,36)).join('') + ' ' + clip(el.innerText).slice(0, 22);
  const geometry=el=>{
    const r=el.getBoundingClientRect(),style=getComputedStyle(el);
    return describe(el)+'['+[r.x,r.y,r.width,r.height].map(Math.round).join(',')+' '+style.position+']';
  };
  const issues = [];
  const find = selector => {
    try { return [...document.querySelectorAll(selector)]; }
    catch { issues.push('选择器无效 ' + selector); return []; }
  };

  if(mode==='detail'){
    const rects=[],titles=[],seen=new Set();
    for(const card of find('article,figure,[role="listitem"],li,[class*="card"]')){
      const title=card.querySelector('figcaption,[class$="-title"],h2,h3,h4,[role="heading"]');
      if(!shown(title)||seen.has(title))continue;
      const media=Array.from(card.querySelectorAll('img,svg,canvas,video,picture,[role="img"]')).find(el=>
        shown(el)&&el.getBoundingClientRect().width>=60&&el.getBoundingClientRect().height>=50);
      if(!media||card.querySelectorAll('figcaption,[class$="-title"],h2,h3,h4,[role="heading"]').length>1)continue;
      const box=card.getBoundingClientRect();
      if(box.width<40||box.height<40||box.height>innerHeight||box.top<0)continue;
      const name=clip(title.innerText);
      if(!name)continue;
      seen.add(title);
      titles.push(name);
      rects.push(box);
      if(rects.length>32)return {titles,overflow:true};
    }
    if(!rects.length)return null;
    const y=Math.max(0,Math.floor(Math.min(...rects.map(b=>b.top))+scrollY)-8);
    const x=Math.max(0,Math.floor(Math.min(...rects.map(b=>b.left))+scrollX)-8);
    const right=Math.min(innerWidth,Math.ceil(Math.max(...rects.map(b=>b.right))+scrollX)+8);
    const bottom=Math.min(document.documentElement.scrollHeight,Math.ceil(Math.max(...rects.map(b=>b.bottom))+scrollY)+8);
    if(right<=x||bottom<=y||bottom-y>2400)return {titles,overflow:true};
    return {titles,bounds:{x,y,width:right-x,height:bottom-y,scale:1}};
  }
  if(mode==='artwork'){
    const pairs=[];
    for(const card of find('article,figure,[role="listitem"],li')){
      if(!shown(card))continue;
      const caption=card.querySelector('figcaption,[class$="-title"],h2,h3,h4,[role="heading"]');
      const svg=card.querySelector('svg[role="img"],svg[aria-label]');
      if(!shown(caption)||!shown(svg)||svg.getBoundingClientRect().width<60)continue;
      const title=clip(caption.innerText),label=clip(svg.getAttribute('aria-label')??'');
      const text=clip(Array.from(svg.querySelectorAll('text')).filter(shown).map(t=>t.textContent).join(''));
      pairs.push({title,label,text,matches:!!title&&label.includes(title)&&text.includes(title)});
      if(pairs.length>=64)break;
    }
    return pairs;
  }

  if (mode === 'target') {
    const [action, selector] = payload;
    const matches = find(selector).filter(shown);
    if (issues.length) return { error: issues[0] };
    if (matches.length !== 1) return { error: selector + ' 匹配到 ' + matches.length + ' 个可见元素' };
    const el = matches[0];
    el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    const box = el.getBoundingClientRect();
    const x = box.left + box.width / 2, y = box.top + box.height / 2;
    const hit=document.elementFromPoint(x,y);
    if (!el.contains(hit)) return { error: selector + ' 被遮挡或超出视口 '+geometry(el)+(hit?' 命中 '+geometry(hit):''), blockedByLayout:true };
    if (el.matches(':disabled,[aria-disabled=true]')) return { error: selector + ' 处于禁用状态' };
    if (action === 'fill' && !el.matches('input:not([type=file]):not([type=password]),textarea,[contenteditable=true]')) {
      return { error: selector + ' 不能输入普通文本' };
    }
    if (action !== 'click') el.focus({ preventScroll: true });
    if (action === 'fill') {
      if (typeof el.select === 'function') el.select();
      else document.getSelection().selectAllChildren(el);
    }
    return { x, y };
  }

  if (mode === 'assert') {
    for (const [kind, selector, expected] of payload) {
      const matches = find(selector);
      const el = matches.find(shown);
      if (kind === 'count') {
        if (matches.length !== expected) issues.push(selector + ' 应有 ' + expected + ' 个，实际 ' + matches.length + ' 个');
        continue;
      }
      if (kind === 'hidden') {
        if (el) issues.push(selector + ' 应隐藏，但仍可见');
        continue;
      }
      if (!el) { issues.push(selector + ' 不可见'); continue; }
      if (kind === 'visible') continue;
      if (kind === 'noOverlap') {
        const other = find(expected).find(shown);
        if (!other) { issues.push(expected + ' 不可见'); continue; }
        const a = el.getBoundingClientRect(), b = other.getBoundingClientRect();
        const w = Math.min(a.right,b.right) - Math.max(a.left,b.left);
        const h = Math.min(a.bottom,b.bottom) - Math.max(a.top,b.top);
        if (w > 1 && h > 1) issues.push(selector + ' 与 ' + expected + ' 重叠 ' + Math.round(w) + '×' + Math.round(h) + 'px');
        continue;
      }
      const style = getComputedStyle(el);
      const actual = kind === 'text' ? el.innerText ?? el.textContent : kind === 'checked' ? el.checked :
        kind === 'value' ? el.value : hex(kind === 'color' ? style.color : style.backgroundColor);
      const match = kind === 'text' ? actual.includes(expected) :
        ['color','background'].includes(kind) ? actual === expected.toLowerCase() : actual === expected;
      if (!match) issues.push(selector + ' 的 ' + kind + ' 应为 ' + clip(expected) + '，实际 ' + clip(actual));
    }
    return issues.slice(0, 5);
  }

  const root = document.documentElement;
  const limit = root.clientWidth;
  if (limit > payload.width + 2) issues.push('页面布局宽度为 ' + limit + 'px，请检查 viewport');
  if (root.scrollWidth > limit + 2) issues.push('页面横向溢出 ' + (root.scrollWidth - limit) + 'px');
  function luminance(color) {
    const [r,g,b] = color.map(v => v / 255).map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
    return .2126 * r + .7152 * g + .0722 * b;
  }
  // Only compare opaque, solid colors. Gradients and background images need a different measurement.
  function solidBackground(el) {
    for (let p = el; p; p = p.parentElement) {
      const style = getComputedStyle(p);
      if (style.backgroundImage !== 'none' || style.opacity !== '1') return;
      if (style.backgroundColor !== 'rgba(0, 0, 0, 0)') return rgb(style.backgroundColor);
    }
    return [255,255,255];
  }
  // Group repeated failures, so one row of low-contrast labels cannot
  // hide a different footer or control regression on the same page.
  const groups=new Set();
  const issue=(el,kind,message)=>{
    const key=[kind,el.classList.length?el.tagName:el.id||el.tagName,el.className,getComputedStyle(el).color,el.parentElement?.className].join('/');
    if(!groups.has(key)){groups.add(key);issues.push(geometry(el)+' '+message);}
  };
  // Sample the rendered text, not the bounding box of a full-width row.
  // A transparent hit surface by itself is not evidence of occlusion.
  function occluder(el){
    if(el.closest('svg,[aria-hidden=true]'))return;
    const text=Array.from(el.childNodes).find(n=>n.nodeType===3&&n.textContent.trim().length>=2);
    if(!text)return;
    const range=document.createRange();
    range.selectNodeContents(text);
    const box=range.getClientRects()[0];
    if(!box||box.width<12||box.height<8||box.bottom>innerHeight||box.top<0)return;
    const votes=new Map();
    for(const fraction of [.15,.32,.5,.68,.85]){
      const x=box.left+fraction*box.width,y=box.top+box.height/2;
      const stack=document.elementsFromPoint(x,y);
      if(!stack.includes(el))continue;
      for(const above of stack){
        if(above===el||above.contains(el))break;
        if(el.contains(above))continue;
        const paint=getComputedStyle(above);
        if(+paint.opacity<.9||!(above.matches('img,canvas,video,svg')||
          paint.backgroundImage!=='none'||rgb(paint.backgroundColor)))continue;
        const hits=(votes.get(above)??0)+1;
        if(hits>=3)return above;
        votes.set(above,hits);
        break;
      }
    }
  }
  const nodes = document.querySelectorAll('body :is(h1,h2,h3,h4,p,button,label,a,li,span,small,div,strong,input,textarea,[role=button])');
  for (const el of [...nodes].slice(0, 400)) {
    if (issues.length >= 8) break;
    const control = el.matches('button,a[href],input,textarea,[role=button]');
    if (!shown(el) || el.matches(':disabled,[aria-disabled=true]')) continue;
    const box = el.getBoundingClientRect();
    if (control && (box.left < -2 || box.right > limit + 2) && box.right > 0 && box.left < limit) {
      issues.push(describe(el) + ' 超出屏幕边界');
    }
    if(control) {
      for(let p=el.parentElement;p&&p!==document.body;p=p.parentElement){
        const cs=getComputedStyle(p);
        const frame=p.getBoundingClientRect();
        if(['hidden','clip'].includes(cs.overflowX)&&box.width>12&&box.right>frame.left&&box.left<frame.right&&
           (box.left<frame.left-3||box.right>frame.right+3)&&box.bottom>frame.top&&box.top<frame.bottom){
          issue(el,'clipX','控件被父容器裁切(水平) '+geometry(p));
          break;
        }
        if(!['hidden','clip'].includes(cs.overflowY))continue;
        if(box.bottom>frame.bottom+3||box.top<frame.top-3){
          if(box.top<frame.bottom&&box.bottom>frame.top && box.height>12)
            issue(el,'clip','控件被父容器裁切(垂直) '+geometry(p));
          break;
        }
      }
      const art=el.querySelector('svg[role="img"],img');
      if(art&&box.width>72&&['hidden','clip'].includes(getComputedStyle(el).overflowY)&&
          art.getBoundingClientRect().height>box.height*2)
        issue(el,'cover','图片被压缩在 '+Math.round(box.height)+'px 高的控件内');
    }
    if (![...el.childNodes].some(n => n.nodeType === 3 && n.textContent.trim())) continue;
    const style = getComputedStyle(el);
    if (control && style.overflowX === 'hidden' && el.scrollWidth > el.clientWidth + 2 && style.textOverflow !== 'ellipsis') {
      issues.push(describe(el) + ' 文字被截断');
    }
    const blocker=occluder(el);
    if(blocker)issue(el,'occluded','文字被图层遮挡 '+geometry(blocker));
    const bg = solidBackground(el), fg = rgb(style.color);
    if (!bg || !fg || style.textShadow !== 'none') continue;
    const a = luminance(bg), b = luminance(fg);
    const ratio = (Math.max(a,b) + .05) / (Math.min(a,b) + .05);
    const size = parseFloat(style.fontSize);
    const min = size >= 24 || (size >= 18.66 && Number(style.fontWeight) >= 700) ? 3 : 4.5;
    if (ratio < min) issue(el,'contrast'+ratio.toFixed(2),'文字对比度 ' + ratio.toFixed(2) + '，应至少为 ' + min + ' (前景/背景 RGB '+fg.join(',')+'/'+bg.join(',')+')');
  }
  return issues;
}
