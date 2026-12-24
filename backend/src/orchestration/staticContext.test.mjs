import {test} from 'node:test';
import assert from 'node:assert/strict';
import {markupPacket,assemblyContext,resumeAssembly} from './staticContext.mjs';
import {assemblyPrompt,patchScript} from './integration.mjs';
import {sha256} from './workspace/manifest.mjs';
import {prepareComparison,finishComparison,comparisonSchema} from './visualComparison.mjs';

function example(){
  const project={files:['home.html','render.js'],source:{'home.html':'<head></head><body><svg><defs>long path</defs></svg></body>'},
    references:[],suite:{cases:[{kind:'browser',id:'demo'}]}};
  return {command:'demo',orchestration:{project,planning:{visual:true},nodeStates:{},
    plan:{nodes:[{duty:'integrator',writeScope:['render.js']}]},
    testResult:{status:'passed',cases:[{id:'demo'}],screenshots:[{name:'桌面',width:1280,imageId:'a',status:'passed',caseId:'demo',issues:[],
      detailId:'b',inventory:{titles:['Plum','Sunrise','Apple']}},{name:'手机',width:390,imageId:'c',status:'passed',caseId:'demo',issues:[]}]}}};
}
test('context / bounded markup snapshot retains anchors and patches the original bytes',()=>{
  const task=example(),node={writeScope:['home.html'],dependsOn:[],duty:'frontend'};
  const packet=markupPacket(task,node);
  assert.doesNotMatch(packet.prompt,/long path/);
  assert.match(patchScript(packet.source,[{before:'</head>',after:'<style></style></head>'}]),/long path/);
  task.orchestration.repairs=[{reason:'submission'}];
  assert.equal(markupPacket(task,node),undefined);
  task.orchestration.repairs=[];
  task.orchestration.project.live=true;
  assert.equal(markupPacket(task,node),undefined);
});
test('context / same script, assignment and input contract required to omit code on repair',()=>{
  const task=example(),node=task.orchestration.plan.nodes[0],js='render();';
  const page={dom:'<main>Demo</main>',incremental:false};
  const original=assemblyPrompt(task,node,page);
  const saved={contextHash:assemblyContext(original).hash,scriptHash:sha256(js)};
  const next=assemblyPrompt(task,node,{...page,incremental:true,prior:js},'change label');
  const delta=resumeAssembly(next,saved,js);
  assert.match(delta,/change label/);
  assert.doesNotMatch(delta,/render\(\)|<main>/);
  for(const changed of [next.replace('Demo','Different'),next.replace('render.js','other.js'),next.replace('render();','rollback();')])
    assert.equal(resumeAssembly(changed,saved,js),changed);
  assert.equal(resumeAssembly(next,saved,'rollback();'),next);
});
const rows=['Plum','Sunrise','Apple'].map(title=>({title,seen:'position and shape',viewport:'桌面',verdict:'match'}));
function verify(observations){
  const s=example().orchestration;
  prepareComparison(s);
  assert.ok(comparisonSchema(s).required.includes('observations'));
  finishComparison(s,{id:'1'},JSON.stringify({target:'gallery',desktop:'grid',mobile:'column',issues:[],observations}));
  return s.testResult;
}
test('visual / dynamic DOM inventory without reference arrays requires every ordered card',()=>{
  assert.equal(verify(rows).visual.status,'passed');
  for(const partial of [rows.slice(0,2),[...rows].reverse(),[rows[0],rows[0],rows[2]],
    [{...rows[0],seen:rows[0].title},...rows.slice(1)]])
    assert.equal(verify(partial).visual.status,'not_run');
  const failed=verify([...rows.slice(0,2),{...rows[2],verdict:'mismatch'}]);
  assert.equal(failed.visual.status,'failed');
  assert.deepEqual(failed.failure.paths,['render.js']);
});
test('visual / missing detail and inventory overflow stop delivery',()=>{
  for(const change of [a=>delete a.detailId,a=>a.inventory.overflow=true]){
    const s=example().orchestration;
    change(s.testResult.screenshots[0]);
    prepareComparison(s);
    assert.equal(s.testResult.status,'failed');
  }
});

test('visual / enforce one named response per title in the model schema and preserve order',()=>{
  const s=example().orchestration;
  prepareComparison(s);
  const slots=comparisonSchema(s).properties.observations;
  assert.deepEqual(slots.required,['card1','card2','card3']);
  assert.deepEqual(slots.properties.card3.properties.title.enum,['Apple']);
  assert.equal(verify({}).visual.status,'not_run');
  const v=verify({card3:rows[2],card2:rows[1],card1:rows[0]});
  assert.deepEqual(v.visual.observations,rows);
  assert.equal(v.visual.status,'passed');
});
test('visual / only isolated stylesheet changes may reuse the prior script',async()=>{
  const {styleEdit}=await import('./staticWeb.mjs');
  const a='<head><style>#a{height:23px}</style></head><main>Example</main>';
  const b=a.replace('23px','42px');
  assert.ok(styleEdit(a,b));
  for(const bad of [b+'<script></script>',b.replace('42px','42px;display:none'),b.replace('height:42px','background:url(x)')])
    assert.equal(styleEdit(a,bad),false);
});

test('visual / retry one wholly unreadable confirmed review, never override a defect or budget',()=>{
  const unavailable=rows.map(row=>({...row,verdict:'unverified',seen:'cannot read image'}));
  const review=(s,issues=[])=>finishComparison(s,{id:'inv',status:'succeeded'},JSON.stringify({
    target:'no image',desktop:'unknown',mobile:'unknown',issues,observations:unavailable}));
  function setup(){
    const s=example().orchestration;
    Object.assign(s,{status:'running',invocations:[{}],policy:{automation:{},budgets:{maxCalls:2}}});
    prepareComparison(s);
    return s;
  }
  const s=setup();
  review(s);
  assert.equal(s.testResult.visual.status,'pending');
  assert.equal(s.nodeStates['visual-check'].status,'pending');
  assert.equal(s.testResult.visual.recheck.invocationId,'inv');
  review(s);
  assert.equal(s.testResult.visual.status,'not_run');
  const empty=setup();
  finishComparison(empty,{id:'empty',status:'succeeded'},JSON.stringify({
    target:'gallery',desktop:'grid',mobile:'column',issues:[],observations:[]}));
  assert.equal(empty.testResult.visual.status,'pending');
  const blocked=setup();
  blocked.policy.budgets.maxCalls=1;
  review(blocked);
  assert.equal(blocked.testResult.visual.status,'not_run');
  const defect=setup();
  review(defect,[{file:'home.html',viewport:'桌面',difference:'overlap',fix:'restore spacing'}]);
  assert.equal(defect.testResult.visual.status,'failed');
  assert.match(defect.testResult.failure.summary,/overlap/);
  assert.equal(defect.testResult.visual.recheck,undefined);
});

test('joint review keeps reported defects when clipped artwork prevents full verification',()=>{
  const s=example().orchestration;
  Object.assign(s,{invocations:[],policy:{automation:{maxReworks:2},budgets:{maxCalls:6}}});
  Object.assign(s.testResult,{status:'failed',layoutOnly:true,failure:{summary:'clipped',paths:['home.html']}});
  s.testResult.screenshots[0].status='failed';
  prepareComparison(s);
  finishComparison(s,{id:'review',status:'succeeded'},JSON.stringify({
    target:'gallery',desktop:'grid',mobile:'list',observations:rows.map(r=>({...r,verdict:'unverified'})),
    issues:[{viewport:'桌面',file:'render.js',difference:'duplicate',fix:'change binding'}]}));
  assert.equal(s.testResult.visual.incompleteObservations,true);
  assert.equal(s.testResult.status,'failed');
  assert.deepEqual(s.testResult.failure.paths,['home.html','render.js']);
  assert.match(s.testResult.failure.summary,/clipped[\s\S]*change binding/);
});

test('responsive declarations stay in context during markup repair',()=>{
  const t=example(),p=t.orchestration.project;
  p.references=['grid.css'];
  p.source['grid.css']='@media (max-width:600px){.panel{grid-template-columns:1fr}}';
  p.source['home.html']=p.source['home.html'].replace('</head>','<style>.panel{color:black}</style></head>');
  const packet=markupPacket(t,{writeScope:['home.html'],dependsOn:[]},'overlap');
  for(const text of [packet.prompt,packet.delta]){
    assert.match(text,/grid-template-columns:1fr/);
    assert.match(text,/390×844/);
  }
});

test('small JS leaf requires a new tested file, bounded inputs and no upstream dependencies',async()=>{
  const {leafModulePrompt}=await import('./staticContext.mjs');
  const task=example(),s=task.orchestration;
  const node={id:'unit',goal:'format',writeScope:['format.mjs'],dependsOn:[]};
  Object.assign(s.project,{baseline:{'format.mjs':null},references:['base.js'],source:{'base.js':'module.exports = 1'},
    suite:{cases:[{kind:'call',file:'format.mjs',expected:'private assertion'}]}});
  const prompt=leafModulePrompt(task,node,'revise');
  assert.match(prompt,/module.exports/);
  assert.match(prompt,/revise/);
  assert.doesNotMatch(prompt,/private assertion/);
  assert.equal(leafModulePrompt(task,{...node,dependsOn:['a']}),undefined);
  assert.equal(leafModulePrompt(task,{...node,writeScope:['a.js','b.js']}),undefined);
  s.project.baseline['format.mjs']='existing';
  assert.equal(leafModulePrompt(task,node),undefined);
  s.project.baseline['format.mjs']=null;
  s.project.source['base.js']='x'.repeat(33000);
  assert.equal(leafModulePrompt(task,node),undefined);
  s.project.source['base.js']='';
  s.project.live=true;
  assert.equal(leafModulePrompt(task,node),undefined);
});
