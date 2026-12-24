import path from 'node:path';
import {normalizeRelativePath} from '../handoffBuilder.mjs';
import {exclusion} from './workspace/policy.mjs';

// Names are hints, never instructions. Only host-defined modes may execute.
export const adapterVersion=1;
export const nodeEntry=/\.(?:[cm]?[jt]sx?|css)$/i;
const definitions=[
  {id:'node',manifest:/^(?:package\.json|tsconfig(?:\.[\w-]+)?\.json)$/i,source:/\.[cm]?[jt]sx?$/i,modes:['snapshot','live']},
  {id:'python',manifest:/^(?:pyproject\.toml|requirements(?:[-.][\w-]+)?\.txt|setup\.(?:py|cfg)|Pipfile)$/i,source:/\.py$/i,modes:['functions','pytest']},
  {id:'go',manifest:/^go\.(?:mod|work)$/i,source:/\.go$/i,modes:['go-test']},
  {id:'rust',manifest:/^Cargo\.toml$/i,source:/\.rs$/i,modes:['cargo-test']}
];

export function identifyFile(file){
  const name=path.posix.basename(file);
  for(const {id,manifest,source} of definitions){
    if(manifest.test(name))return {id,kind:'manifest'};
    if(source.test(name))return {id,kind:'source'};
  }
}

export function detectProject(files,{pythonConfigured=false,pytestConfigured=false,browser=false}={}){
  const byId=new Map();
  for(const file of new Set(files)){
    const hit=identifyFile(file);
    if(!hit)continue;
    if(!byId.has(hit.id))byId.set(hit.id,{manifest:[],source:[]});
    byId.get(hit.id)[hit.kind].push(file);
  }
  /** @type {{id:string, kind:string, evidence:string[], count:number,
   *   modes:{mode:string, blocked?:string}[], tools?:{name:string, located:boolean}[]}[]} */
  const candidates=[];
  for(const {id,modes} of definitions){
    const hits=byId.get(id);
    if(!hits)continue;
    const kind=hits.manifest.length?'manifest':'source';
    const names=hits[kind].sort();
    candidates.push({id,kind,evidence:names.slice(0,12),count:names.length,
      modes:modes.map(mode=>({mode,...(id==='python'&&!pythonConfigured?{blocked:'PYTHON_UNAVAILABLE'}:
        mode==='pytest'&&!pytestConfigured?{blocked:'PYTEST_WHEELS'}:
        mode==='live'&&!browser?{blocked:'BROWSER_UNAVAILABLE'}:{})}))});
  }
  // Keep secondary source hints visible without letting a helper script
  // override a package manifest. No automatic choice across equal signals.
  const manifests=candidates.filter(c=>c.kind==='manifest');
  const top=manifests.length?manifests:candidates;
  return {version:adapterVersion,type:top.length>1?'mixed':top[0]?.id??'unknown',candidates};
}

function invalid(code,message){throw Object.assign(Error(message),{status:400,code})}

const projectModes={go:'go-test',rust:'cargo-test',mixed:'joint'};
const readOnlyPath=/(?:^|\/)(?:tests?|testdata|testing|__tests__|vendor|fixtures?|benches|examples|node_modules)(?:\/|$)/i;
export const usesProjectTests=id=>typeof id==='string'&&Object.hasOwn(projectModes,id);
export const relativeToTarget=({root},file)=>root==='.'?file:file.startsWith(root+'/')?file.slice(root.length+1):null;
const sources={
  go:file=>file.endsWith('.go')&&!/_test\.go$|(?:^|\/)_/i.test(file),
  rust:file=>/^(?:[\w-]+\/)*src\/.+\.rs$/.test(file)&&!/(?:^|\/)(?:build|tests?|.*_tests?)\.rs$/i.test(file),
  python:file=>file.endsWith('.py')&&!/(?:^|\/)(?:test_[^/]*|[^/]*_test|test|conftest|setup|sitecustomize|usercustomize)\.py$/i.test(file),
  node:file=>/\.[cm]?js$/.test(file)&&!/\.(?:test|spec)\.[cm]?js$/i.test(file)
};

// Only explicit, relative project roots and business files become part of
// an approval. Commands, compiler paths and test filters are never options.
export function projectTargets(planning){
  const {adapter:id,files}=planning;
  const list=planning.targets===undefined&&id!=='mixed'?[{id,root:'.'}]:planning.targets;
  const reject=()=>invalid('INVALID_PROJECT_TARGETS','请为每个选中的工程指定对应的业务源码。测试、依赖和构建配置只读，工程目录不得重复或越界。');
  if(!usesProjectTests(id)||!Array.isArray(list)||!list.length||list.length>8||
      (id!=='mixed'&&(list.length!==1||list[0]?.id!==id))||
      (id==='mixed'&&new Set(list.map(t=>t?.id)).size<2)||!Array.isArray(files)||!files.length||
      new Set(files.map(f=>typeof f==='string'?f.toLowerCase():null)).size!==files.length)reject();
  const targets=list.map(t=>{
    if(!t||typeof t.id!=='string'||!Object.hasOwn(sources,t.id)||typeof t.root!=='string'||
        Object.keys(t).some(key=>!['id','root'].includes(key)))reject();
    let root;
    try{root=t.root==='.'?'.':normalizeRelativePath(t.root)}catch{reject()}
    if(root!==t.root||readOnlyPath.test(root)||root!=='.'&&root.split('/').some(n=>n.startsWith('.')||exclusion(n,true,[])))reject();
    return {id:t.id,root,files:[]};
  });
  if(new Set(targets.map(t=>t.id+':'+t.root.toLowerCase())).size!==targets.length)reject();
  for(const file of files){
    try{if(typeof file!=='string'||file!==normalizeRelativePath(file))reject()}catch{reject()}
    const matches=targets.filter(t=>{
      const rel=relativeToTarget(t,file);
      return rel&&sources[t.id](rel)&&!readOnlyPath.test(rel)
        &&!rel.split('/').some(n=>n.startsWith('.')||exclusion(n,true,[]));
    });
    if(matches.length!==1)reject();
    matches[0].files.push(file);
  }
  if(targets.some(t=>!t.files.length))reject();
  return {id,targets:targets.map(t=>({...t,files:t.files.sort()}))};
}

export function requestedAdapter(planning,pythonConfigured){
  const id=planning.adapter===undefined?(planning.python===true?'python':'node'):planning.adapter;
  if(usesProjectTests(id)){
    if(planning.native!==true||planning.live||planning.python||planning.pytest||planning.visual||planning.fileOps||
       planning.directoryOps||planning.test||planning.generateTests)
      invalid('UNSUPPORTED_ADAPTER','项目测试需要原生工作区，不能同时选择其他验收方式或文件操作。');
    projectTargets(planning);
    return id;
  }
  if(!['node','python'].includes(id)||planning.targets!==undefined)invalid('UNSUPPORTED_ADAPTER','不支持此工程验收方式。');
  if(planning.python!==undefined&&planning.python!==(id==='python'))
    invalid('INVALID_ADAPTER','语言选择与 Python 选项冲突。');
  if(planning.pytest&&(id!=='python'||planning.test||planning.generateTests||planning.fileOps||
      planning.files.some(file=>/(?:^|\/)(?:tests?|testing)\/|(?:^|\/)(?:test_[^/]*|[^/]*_test|test|conftest|setup|sitecustomize|usercustomize)\.py$/i.test(file))))
    invalid('INVALID_PYTEST','pytest 只允许分配业务模块。测试、安装脚本和运行配置只读。');
  if(id==='python'){
    if(!pythonConfigured||!planning.generateTests&&!planning.pytest||!planning.native||planning.live||planning.visual||
        !planning.files.length||!planning.files.every(f=>/\.py$/i.test(f)))
      invalid('PYTHON_UNAVAILABLE','Python 需要宿主启用本地解释器，并选择原生工程和纯 Python 文件。');
  }else if(!planning.live&&!planning.fileOps&&planning.files.some(file=>/\.(?:go|rs)$/i.test(file))){
    invalid('UNSUPPORTED_ADAPTER','请在原生工作区明确选择 Go、Rust 或联合验收。');
  }else if(!planning.live&&!planning.fileOps&&planning.files.length&&!planning.files.some(f=>nodeEntry.test(f))){
    const {type}=detectProject(planning.files);
    if(type==='python')invalid('PYTHON_OPT_IN_REQUIRED','请明确启用 Python 函数验收。');
    if(['go','rust','mixed'].includes(type))invalid('UNSUPPORTED_ADAPTER','请在原生工作区明确选择工程和验收方式。');
  }
  return id;
}

// Reconstruct the same execution mode for old tasks without changing their signed plan.
export function projectAdapter(project){
  const tests=project.projectTests;
  if(project.python&&project.live||project.pytest&&(!project.python||project.suite||project.test)||
      tests&&(!usesProjectTests(tests.id)||project.python||project.pytest||project.suite||project.test||project.live||project.generateTests||project.fileOps))
    invalid('INVALID_ADAPTER','验收模式冲突。');
  const id=tests?tests.id:project.python?'python':'node';
  const mode=tests?projectModes[id]:project.pytest?'pytest':project.python?'functions':project.live?'live':'snapshot';
  const pinned=project.adapter;
  if(pinned!==undefined&&(pinned?.version!==adapterVersion||pinned.id!==id||pinned.mode!==mode))
    invalid('INVALID_ADAPTER','工程适配器与已确认计划不符。');
  return {version:adapterVersion,id,mode};
}
