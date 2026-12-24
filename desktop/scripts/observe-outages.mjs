// Test-only loopback link. Disconnect only the three observer pages, never the
// model providers, scheduler, approval client or the independent control pages.
import {tcpPort} from '../../backend/src/tcpPort.mjs';
import {createServer,request} from 'node:http';
import {once} from 'node:events';
import {setTimeout as wait} from 'node:timers/promises';
import assert from 'node:assert/strict';

export async function observeOutages({url,pageFor,button,tab,shot,json}){
  const target=new URL(url),streams=new Set(),cuts=[];
  let down=false,denied=0,opens=0;
  const proxy=createServer((req,res)=>{
    if(down){denied++;res.destroy();return}
    const headers={...req.headers,host:target.host};
    if(headers.origin)headers.origin=url;
    const upstream=request({hostname:'127.0.0.1',port:target.port,path:req.url,method:req.method,headers},r=>{
      res.writeHead(r.statusCode,r.headers);res.flushHeaders();
      r.on('error',()=>res.destroy());r.pipe(res);
    });
    if(req.url==='/api/events'){streams.add(res);opens++}
    res.on('close',()=>{streams.delete(res);upstream.destroy()});
    upstream.on('error',()=>res.destroy());
    req.pipe(upstream);
  });
  proxy.listen(0,'127.0.0.1');await once(proxy,'listening');
  const base='http://127.0.0.1:'+tcpPort(proxy);
  const pages=await Promise.all(['graph','channels','diff'].map(mode=>pageFor(mode,base)));
  const [graph,terminal,diff]=pages;
  await tab(terminal,'终端');await terminal.locator('.wc').nth(2).waitFor();
  await tab(diff,'Diff');await button(diff,'跟随最新提交').click();
  const waitStatus=state=>Promise.all(pages.map(p=>p.locator('.core-pulse[data-observation="'+state+'"]').waitFor({timeout:32000})));
  const snapshot=async()=>{
    const [canvas,lanes,compare]=await Promise.all([
      graph.evaluate(()=>({nodes:[...document.querySelectorAll('.lb-node')].map(n=>n.getAttribute('data-tone')),
        members:[...document.querySelectorAll('.lb-team button')].map(n=>[n.querySelector('b').textContent,n.getAttribute('data-tone')])})),
      terminal.evaluate(()=>[...document.querySelectorAll('.wc')].map(c=>({id:c.getAttribute('data-member'),status:c.getAttribute('data-tone'),
        rows:[...c.querySelectorAll('[data-seq]')].map(r=>r.getAttribute('data-call')+'/'+r.getAttribute('data-seq'))}))),
      diff.evaluate(()=>({attempt:document.querySelector('.ct-history')?.getAttribute('data-attempt'),
        follow:document.querySelector('.ct-history button')?.getAttribute('aria-pressed'),pairs:document.querySelectorAll('.pd-pair').length}))
    ]);
    return {at:Date.now(),canvas,lanes,compare};
  };
  await waitStatus('live');
  let pending,failed;
  async function interrupt(ms,stage){
    const cut={stage,before:await snapshot(),connections:streams.size,start:Date.now()};cuts.push(cut);
    down=true;
    for(const res of streams)res.destroy();
    proxy.closeAllConnections();
    try{
      await waitStatus('retry');
      cut.noticed=Date.now();
      await shot(terminal,'offline-'+stage);
      await wait(Math.max(0,ms-(Date.now()-cut.start)));
      cut.offline=await snapshot();
    }finally{down=false;cut.end=Date.now()}
    await waitStatus('live');
    cut.reconnected=Date.now();
    await wait(400);cut.after=await snapshot();
    await shot(terminal,'recovered-'+stage);
    await shot(diff,'diff-'+stage);
    await json('interruptions',{cuts,denied,opens});
  }
  function observe(state){
    if(failed||pending)return;
    const n=state.invocations.filter(c=>c.kind==='execution'&&c.status==='running').length;
    if(!cuts.length&&n>=2||cuts.length===1&&(state.invocations.some(c=>c.nodeId===state.plan.nodes.at(-1).id&&c.status==='running')||state.status==='awaiting_merge_approval')){
      pending=interrupt(cuts.length?4200:18500,cuts.length?'integration':'parallel')
        .catch(err=>{failed=err}).finally(()=>{pending=undefined});
    }
  }
  async function finish(state){
    await pending;
    if(failed)throw failed;
    await waitStatus('live');
    await graph.locator('.lb-node[data-tone=done]').nth(4).waitFor();
    await diff.locator('.pd-pair').first().waitFor();
    const final=await snapshot();
    const expected=state.invocations.filter(c=>c.kind==='execution');
    const all=expected.flatMap(c=>(c.terminal??[]).map(r=>({id:c.id+'/'+r.seq,t:Date.parse(r.at),agent:c.agentId})));
    const latest=state.attempts.filter(a=>a.files).sort((a,b)=>a.endedAt.localeCompare(b.endedAt)).at(-1);
    for(const cut of cuts){
      const lost=all.filter(r=>r.t>cut.start&&r.t<cut.end);
      const recovered=new Set(cut.after.lanes.flatMap(l=>l.rows));
      cut.missed=lost.length;
      cut.restored=lost.filter(r=>recovered.has(r.id)).length;
    }
    const proof={opens,denied,cuts,final,total:all.length};
    await json('interruptions',proof);
    await shot(terminal,'resumed-final');await shot(diff,'resumed-diff');
    assert.equal(cuts.length,2);
    assert(denied>0&&opens>=9);
    for(const cut of cuts){
      assert.equal(cut.connections,3);
      assert.equal(cut.missed,cut.restored);
      assert.equal(cut.offline.lanes.length,3);
      assert.equal(cut.after.compare.follow,'true');
      assert(cut.before.lanes.every(l=>l.rows.every(id=>cut.offline.lanes.some(a=>a.id===l.id&&a.rows.includes(id)))));
    }
    assert(cuts.some(c=>c.missed>0),'No output produced during outage');
    assert.equal(final.compare.attempt,latest.id);
    assert.equal(final.compare.follow,'true');
    assert.equal(final.lanes.length,3);
    assert(final.canvas.members.every(m=>m[1]==='done'));
    for(const lane of final.lanes){
      assert.equal(lane.status,'done');
      assert.deepEqual(lane.rows.sort(),all.filter(r=>r.agent===lane.id).map(r=>r.id).sort());
    }
    return {total:all.length,missed:cuts.reduce((n,c)=>n+c.missed,0),opens,denied};
  }
  return {observe,finish,close(){down=true;proxy.closeAllConnections();proxy.close()}};
}
