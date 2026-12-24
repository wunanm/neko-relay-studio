import test from 'node:test';
import assert from 'node:assert/strict';
import {presentationOnly,reuseIntegration,webHints} from './staticWeb.mjs';
import {advance} from './graph.mjs';
import {nativePrompt} from './native.mjs';
import {continuation,contractHash} from './nativeContext.mjs';

const page=rule=>'<head><style>/* layout */ .title{width:80px}'+rule+'</style><script src="main.js"></script></head><p>Demo</p>';
const old=page('.artist{color:#777}');
const fixed=page('#list :is(.artist,small){color:#555}');
test('static / narrow colour recognition leaves structural and script changes for integration',()=>{
  assert.equal(presentationOnly('index.html',old,fixed),true);
  assert.equal(presentationOnly('index.html','<head></head>','<head>\n<style>small{color:#555}</style>\n</head>'),true);
  assert.equal(presentationOnly('theme.css','p{width:5px;color:#aaa}','p{width:5px;color:#111}'),true);
  for(const bad of [fixed.replace('80px','90px'),fixed.replace('main.js','other.js'),fixed.replace('Demo','changed'),
    page('.artist{display:none;color:#555}'),page('.artist{background:url(x)}'),old])
    assert.equal(presentationOnly('index.html',old,bad),false);
  assert.equal(presentationOnly('script.js','p{color:#aaa}','p{color:#eee}'),false);
});

function scenario(){
  const a={id:'a',writeScope:['index.html'],dependsOn:[],duty:'frontend'};
  const b={id:'b',writeScope:['main.js'],dependsOn:['a'],duty:'integrator'};
  const files={'main.js':'render()'};
  return {status:'running',planVersion:1,planning:{native:true},plan:{nodes:[a,b],strategy:'team'},
    policy:{automation:{}},project:{test:'auto',engineering:true,suite:{cases:[{kind:'browser'}]}},
    invocations:[],assignments:{a:'cat',b:'codex'},decisions:[],
    repairCheckpoint:{round:1,planVersion:1,nodeIds:['a'],attempts:{a:'1',b:'2'},reason:'browser_test'},
    repairs:[{round:1,nodeIds:['a','b'],feedback:'文字对比度不足'}],
    nodeStates:{a:{status:'succeeded',currentAttemptId:'3'},b:{status:'pending',repairRound:1}},
    attempts:[{id:'1',nodeId:'a',agentId:'cat',status:'succeeded',files:{'index.html':old}},
      {id:'2',nodeId:'b',agentId:'codex',status:'succeeded',files}],
    outputs:{a:{files:{'index.html':fixed}},b:{files:{...files}}}};
}

test('static / image sizing needs browser evidence and unchanged geometry-independent JS',()=>{
  const rule='.card button.cover{display:block;width:100%;height:auto;min-width:0;aspect-ratio:1;overflow:hidden}';
  const next=page('.artist{color:#777}'+rule);
  assert.equal(presentationOnly('index.html',old,next),false);
  for(const bad of ['width:0','width:1px','display:none','width:var(--w)'])
    assert.equal(presentationOnly('index.html',old,next.replace('width:100%',bad),true),false);
  for(const js of ['render()','x.getBoundingClientRect()']){
    const s=scenario();
    s.repairs[0].feedback='图片被压缩';
    s.outputs.a.files['index.html']=next;
    s.outputs.b.files['main.js']=s.attempts[1].files['main.js']=js;
    s.revisionHistory=[{kind:'repair',checkpointRound:1,rerun:['a','b'],kept:[]}];
    reuseIntegration(s,'now');
    assert.equal(s.nodeStates.b.status,js==='render()'?'succeeded':'pending');
    assert.deepEqual(s.revisionHistory[0].kept,js==='render()'?['b']:[]);
  }
  const hints=webHints({references:['base.css'],source:{'base.css':'p{color:red}button:has(svg){width:25px}#panel{height:280px;overflow:hidden}'}},scenario().plan.nodes[0],{});
  assert.deepEqual(hints.clippedContainers,['#panel']);
  assert.deepEqual(hints.fixedSizeSelectors,['button:has(svg){width:25px}']);
});

test('static / reuse original attempt but force candidate through tests again',()=>{
  const s=scenario();
  reuseIntegration(s,'now');
  assert.equal(s.nodeStates.b.currentAttemptId,'2');
  assert.equal(advance(s).status,'testing');
  assert.equal(s.documents['index.html'],fixed);
  assert.equal(s.documents['main.js'],'render()');
  assert.deepEqual(s.repairs[0].reused,['b']);
  for(const change of [s=>s.outputs.b.files['main.js']='other()',s=>s.assignments.b='other',
    s=>s.project.live=true,s=>s.repairCheckpoint.nodeIds.push('b'),s=>s.planVersion++,
    s=>s.outputs.a.files['index.html']=fixed+'<div></div>',s=>s.repairs[0].rollbackRound=1]){
    const altered=scenario();change(altered);reuseIntegration(altered,'now');
    assert.equal(altered.nodeStates.b.status,'pending');
  }
});

test('static / compact data hints and visual rework preserve title mismatches without hardcoded project names',()=>{
  const s=scenario();
  const [a,b]=s.plan.nodes;
  s.project.source={'labels.js':'const titles=["First","Second"]','items.js':'[{title:"First"},{title:"Third"}]',
    'base.css':'.artist{color:#888}','index.html':old};
  s.project.references=['labels.js','items.js','base.css'];
  const task={command:'Create a demo',orchestration:s};
  assert.deepEqual(webHints(s.project,a,{}).lightText,['.artist']);
  assert.match(nativePrompt(task,a),/禁止任何终端/);
  const prompt=nativePrompt(task,b);
  const delta=continuation(nativePrompt(task,b,'change title'),contractHash(prompt));
  assert.match(delta,/Second/);
  assert.match(delta,/Third/);
  assert.doesNotMatch(delta,/Create a demo/);
  s.project.source['items.js']='[{title:"First"},{title:"Second"}]';
  assert.equal(webHints(s.project,b,{})?.titleMismatch,undefined);
});
