import test from 'node:test';
import assert from 'node:assert/strict';
import {generateSuite} from './generatedTests.mjs';
import {integrationBuild} from './moduleBuild.mjs';
import {testCandidate} from './project.mjs';
import {pythonCheck} from './pythonCheck.mjs';
import {leafModulePrompt} from './staticContext.mjs';

function fixture(file,python=false){
 const project={files:[file],python,source:{},references:[],baseline:{[file]:null},test:'.test.mjs'};
 project.suite=generateSuite([{file,criterion:1,title:'increment',kind:'call',input:'["inc",2]',expected:'3'}],project,[1]);
 return {project,policy:{automation:{}},documents:{}};
}
test('TS / typed exports build and execute against generated assertions',async()=>{
 const s=fixture('calc.ts');
 s.documents['calc.ts']='export function inc(n:number):number{return n+1}';
 const signal=AbortSignal.timeout(20000);
 assert.equal((await integrationBuild(s,signal)).status,'passed');
 const {result}=await testCandidate(s,signal);
 assert.equal(result.status,'passed',result.detail);
});
test('Python / opt-in required and unsafe module names cannot enter the runner',async()=>{
 assert.throws(()=>fixture('calc.py'));
 assert.throws(()=>fixture('../calc.py',true));
 const s=fixture('calc.py',true);
 await assert.rejects(pythonCheck(s,new AbortController().signal),/interpreter/);
 assert.match(leafModulePrompt({orchestration:s},{writeScope:['calc.py'],dependsOn:[],id:'task'}),/calc.py/);
});
test('Python / check compiled artifacts and distinguish errors from wrong values',{skip:!process.env.NEKO_TEST_PYTHON},async()=>{
 const s=fixture('calc.py',true);
 const check=source=>{
   s.documents['calc.py']=source;
   return pythonCheck(s,AbortSignal.timeout(10000),process.env.NEKO_TEST_PYTHON);
 };
 assert.equal((await check('def inc(n): return n+1')).result.status,'passed');
 assert.equal((await check('def inc(n): return n')).result.status,'failed');
 assert.equal((await check('def inc(n): return True')).result.status,'failed');
 assert.equal((await check('def inc(n): raise TypeError()')).result.status,'failed');
 assert.equal((await check('def inc(')).build.status,'failed');
});

test('opt-in function coverage rejects incomplete acceptance and checks every module',()=>{
 const project={files:['a.ts','b.ts']};
 const row=(file,n)=>({file,criterion:1,title:'inc',kind:'call',input:JSON.stringify(['inc',n]),expected:JSON.stringify(n+1)});
 const cases=[row('a.ts',1),row('a.ts',2),row('b.ts',1),row('b.ts',2)];
 const validate=(rows,criteria=[1])=>generateSuite(rows,project,criteria,false,2);
 assert.equal(validate(cases).complete,true);
 assert.throws(()=>validate([]),{code:'INVALID_TEST_CASE'});
 assert.throws(()=>validate(cases.slice(1)),{code:'INVALID_TEST_CASE'});
 assert.throws(()=>validate(cases,[1,2]),{code:'INVALID_TEST_CASE'});
 assert.equal(generateSuite(cases,project,[1,2]).complete,false);
});
