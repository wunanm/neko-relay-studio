import {acceptanceView} from './reviewedChanges.mjs';
import {createPytestSession} from './pytest.mjs';
import {createProjectSession} from './projectTests.mjs';
import {projectAdapter} from './adapterCatalog.mjs';
import {runSession} from './adapterLifecycle.mjs';
import {discoveryAccess} from './exploration.mjs';
import {isolatedTests} from './isolatedJs.mjs';
import {buildModules,integrationBuild} from './moduleBuild.mjs';
import {testCandidate} from './project.mjs';
import {createLiveSession} from './runProject.mjs';
import {createPythonSession} from './pythonCheck.mjs';

function snapshot({state,signal,browser,nativeHome}){
  if(state.planning?.discovery){
    const access=discoveryAccess(nativeHome,state,signal);
    const files={...state.project.source,...state.documents};
    if(state.project.test&&!state.project.suite)throw Error('探索模式需要已授权的隔离用例。');
    return {
      build:()=>buildModules(files,state.project.files,signal,{access}),
      ...(state.project.suite&&{test:async()=>({result:await isolatedTests(files,state.project.suite,signal,access)})})
    };
  }
  return {
    ...(state.project.engineering&&{build:()=>integrationBuild(state,signal)}),
    ...(state.project.test&&{test:()=>testCandidate(state,signal,browser)})
  };
}

const factories={node:{snapshot,live:createLiveSession},python:{functions:createPythonSession,pytest:createPytestSession},
  go:{'go-test':createProjectSession},rust:{'cargo-test':createProjectSession},mixed:{joint:createProjectSession}};

export async function runAcceptance(context){
  const adapter=projectAdapter(context.state.project);
  const create=factories[adapter.id][adapter.mode];
  const reports=await runSession(create({...context,state:acceptanceView(context.state)}),context.signal);
  for(const report of [reports.build,reports.result,reports.projectRun]){
    if(report)report.adapter=adapter;
  }
  return reports;
}
