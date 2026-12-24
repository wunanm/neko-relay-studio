// Runs inside the selected preview frame. Only layout and a bounded markup excerpt leave it.
function describe(x,y,doc=document) {
  const hit=doc.elementFromPoint(x,y);
  const el=hit?.closest('button,a,[role=button]')??hit;
  if(!el || hit.closest('input,textarea,select,[contenteditable=true],iframe')) return null;
  const parts=[];
  for(let n=el;n && parts.length<7;n=n.parentElement) {
    if(n.id){parts.unshift('#'+CSS.escape(n.id));break;}
    const siblings=Array.from(n.parentElement?.children||[]).filter(s=>s.localName===n.localName);
    parts.unshift(n.localName+(siblings.length>1?':nth-of-type('+(siblings.indexOf(n)+1)+')':''));
  }
  const style=doc.defaultView.getComputedStyle(el), box=el.getBoundingClientRect();
  const node=/** @type {Element} */ (el.cloneNode(false));
  for(const attr of Array.from(node.attributes))
    if(!['class','id','role','aria-label','title'].includes(attr.name)) node.removeAttribute(attr.name);
  node.textContent=('innerText' in el ? String(el.innerText) : '').slice(0,1200);
  const left=Math.max(0,box.left),top=Math.max(0,box.top);
  return {
    selector:parts.join(' > '),html:node.outerHTML.slice(0,2048),
    color:style.color, background:style.backgroundColor,
    width:box.width,height:box.height,
    left,top,right:Math.min(doc.defaultView.innerWidth,box.right),bottom:Math.min(doc.defaultView.innerHeight,box.bottom)
  };
}
export function registerPicker(ipcMain, windowFor, originFor) {
  ipcMain.handle('desktop:inspectElement',(event,target)=>select(event,target,true));
  ipcMain.handle('desktop:pickElement',(event,target)=>select(event,target,false));
  async function select(event,target,preview) {
    if(!target||typeof target.name!=='string')throw Error('拾取参数无效');
    const {name,x,y}=target;
    const wc=windowFor()?.webContents;
    if(!wc || event.sender!==wc || event.senderFrame!==wc.mainFrame ||
       new URL(wc.getURL()).origin!==originFor() || !/^neko-[a-f0-9-]{36}$/.test(name) ||
       !Number.isFinite(x)||!Number.isFinite(y)) throw Error('拾取来源无效');
    const frame=wc.mainFrame.frames.find(item=>item.name===name);
    if(!frame) throw Error('预览页尚未加载');
    const url=new URL(frame.url);
    if(url.href!=='about:srcdoc' && (!['http:','https:'].includes(url.protocol) ||
       !['127.0.0.1','localhost','[::1]'].includes(url.hostname)||url.origin===originFor()))
      throw Error('仅支持本地开发服或静态预览');
    const rect=async()=>wc.executeJavaScript('document.querySelector("iframe[name='+name+']")?.getBoundingClientRect().toJSON()');
    const box=await rect();
    if(!box || x<0||y<0||x>=box.width||y>=box.height)throw Error('请重新选择元素');
    // A sandboxed srcdoc has an opaque origin. Inspect it inside its own frame.
    // WebFrameMain has no isolated-world method. Use Chromium's per-frame
    // execution context and fail closed if the frame changes during selection.
    const inspector=wc.debugger;
    if(inspector.isAttached())throw Error('调试器正在使用，请稍后重试。');
    inspector.attach();
    let info;
    try{
      // Resolve the exact iframe element in this window. A sandboxed frame can
      // be a separate Chromium target, even for about:srcdoc.
      const send=(method,args={},session)=>inspector.sendCommand(method,args,session);
      const {root}=await send('DOM.getDocument');
      const {nodeIds}=await send('DOM.querySelectorAll',{nodeId:root.nodeId,selector:'iframe[name='+name+']'});
      if(nodeIds.length!==1)throw Error('预览位置已变化，请重试');
      const {node:{frameId}}=await send('DOM.describeNode',{nodeId:nodeIds[0]});
      if(!frameId)throw Error('预览尚未加载');
      const {frameTree}=await send('Page.getFrameTree');
      let session;
      if(!(frameTree.childFrames??[]).some(({frame:f})=>f.id===frameId&&f.url+ (f.urlFragment??'')===url.href)){
        const {targetInfos}=await send('Target.getTargets');
        const targetInfo=targetInfos.find(item=>item.targetId===frameId);
        if(targetInfo?.type!=='iframe'||targetInfo.parentFrameId!==frameTree.frame.id||targetInfo.url!==url.href)throw Error('预览位置已变化，请重试');
        session=(await send('Target.attachToTarget',{targetId:frameId,flatten:true})).sessionId;
      }
      const {executionContextId}=await send('Page.createIsolatedWorld',
        {frameId,worldName:'neko-preview-picker'},session);
      const {result}=await send('Runtime.evaluate',{contextId:executionContextId,
        expression:'('+describe.toString()+')('+x+','+y+')',returnByValue:true,timeout:1500},session);
      info=result?.value;
    }finally{if(inspector.isAttached())inspector.detach()}
    if(!info || !['width','height','left','top','right','bottom'].every(k=>Number.isFinite(info[k])))
      throw Error('请选择非输入框的可见元素');
    const current=await rect();
    if(frame.url!==url.href || JSON.stringify(current)!==JSON.stringify(box)) throw Error('预览位置已变化，请重试');
    const left=Math.max(0,Math.ceil(box.left+Math.max(0,info.left)));
    const top=Math.max(0,Math.ceil(box.top+Math.max(0,info.top)));
    const width=Math.floor(box.left+Math.min(box.width,info.right))-left;
    const height=Math.floor(box.top+Math.min(box.height,info.bottom))-top;
    if(width<1||height<1)throw Error('所选元素不可见');
    if(preview)return {left:left-box.left,top:top-box.top,width,height};
    wc.invalidate();
    await wc.executeJavaScript('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))');
    if (frame.url!==url.href || JSON.stringify(await rect())!==JSON.stringify(box))
      throw Error('预览位置已变化，请重试');
    if (!wc.isOffscreen() && (!windowFor().isVisible() || windowFor().isMinimized()))
      throw Error('请在可见的预览窗口拾取');
    const z=wc.getZoomFactor();
    const img=await wc.capturePage({x:Math.ceil(left*z),y:Math.ceil(top*z),
      width:Math.floor(width*z),height:Math.floor(height*z)},{stayHidden:true,stayAwake:true});
    if (frame.url!==url.href || JSON.stringify(await rect())!==JSON.stringify(box))
      throw Error('预览已变化，请重试');
    const png=img.toPNG();
    if(!png.length||png.length>8388608)throw Error('截图不可用或过大，请选择更小元素');
    const short=(s,n)=>String(s??'').slice(0,n);
    const html=new TextDecoder().decode(Buffer.from(short(info.html,2048)).subarray(0,2048),{stream:true});
    return {image:'data:image/png;base64,'+png.toString('base64'),
      text:['预览元素 '+short(info.selector,320),
        Math.round(info.width)+' × '+Math.round(info.height)+' px · 前景 '+short(info.color,64)+' · 背景 '+short(info.background,64),
        html].join('\n')};
  }
}
