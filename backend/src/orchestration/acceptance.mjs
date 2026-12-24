import {projectAdapter} from './adapterCatalog.mjs';
import {matchesProjectTests,matchesProjectBuild} from './projectResults.mjs';
import { coversViews } from './browserCases.mjs';

function reject(code, detail) {
  throw Object.assign(new Error(code + ': ' + detail), {code});
}

export function acceptanceResults(ids, reports) {
  return ids.map(id => {
    const relevant = reports.filter(r => r.acceptanceIds.includes(id));
    const failed = !relevant.length || relevant.some(r => !['passed','received'].includes(r.status));
    const manual = relevant.some(r => r.kind === 'non_empty_check');
    return {id, status: failed ? 'failed' : manual ? 'awaiting_human' : 'passed',
      evidenceIds: relevant.map(r => r.id)};
  });
}

// Evidence and authorized waivers come from the engine's current transaction.
/**
 * @param {object & {evidence:object[]}} state
 * @param {{subjectHash?:string, acceptanceDefHash?:string}} context
 */
export function checkAcceptance(state, { subjectHash, acceptanceDefHash }) {
  if (!subjectHash || !acceptanceDefHash) reject('MISSING_EVIDENCE', 'integration');
  const current = state.evidence.filter(e => e.validity === 'valid' &&
    e.planVersion === state.planVersion && e.acceptanceDefHash === acceptanceDefHash &&
    e.subject.scope === 'integrated_tree' && e.subject.treeHash === subjectHash);
  for (const ac of state.plan.acceptanceCriteria) {
    if (ac.required === false) continue;
    const result = state.acceptance.find(item => item.id === ac.id);
    if (result?.status === 'awaiting_human') {
      const receipt = current.find(e => e.kind === 'non_empty_check' && e.source === 'engine' &&
        e.gateId === 'delivery' && e.status === 'received' && e.acceptanceIds.includes(ac.id));
      if (!state.project && state.policy.approval.merge === 'required' &&
          state.documents?.['result.md']?.trim() && receipt && result.evidenceIds.includes(receipt.id) &&
          result.evidenceIds.every(id=>id===receipt.id || current.some(e=>e.id===id &&
            e.status==='passed' && e.acceptanceIds.includes(ac.id))) &&
          !current.some(e=>e.gateId==='delivery' && e!==receipt)) continue;
      reject('ACCEPTANCE_PENDING', ac.id);
    }
    const waiver = result?.waived;
    if (result?.status === 'waived' && waiver?.authorizedBy && waiver.reason &&
      waiver.acceptanceDefHash === acceptanceDefHash && waiver.subjectHash === subjectHash) continue;
    const supported = result?.status === 'passed' && result.evidenceIds.length &&
      result.evidenceIds.every(id => current.some(e => e.id === id &&
        e.status === 'passed' && e.acceptanceIds.includes(ac.id)));
    if (!supported) reject('ACCEPTANCE_PENDING', ac.id);
  }
  // Old approved tasks have no pinned descriptor. A new plan cannot borrow
  // a build or test receipt from a different language, mode or contract.
  const pinned=state.project?.adapter&&projectAdapter(state.project);
  const receipts=pinned?current.filter(e=>e.adapter?.id===pinned.id&&
    e.adapter?.mode===pinned.mode&&e.adapter?.version===pinned.version):current;
  if(state.project?.live){
    const live=state.project.live;
    const run=receipts.find(e=>e.gateId==='project_scripts' && e.source==='engine' &&
      e.status==='passed'&&e.fingerprint===state.project.tree?.fingerprint);
    const expected=[...live.build.map(s=>['build',s]),...live.test.map(s=>['test',s]),
      ...(live.api?[['api',live.api]]:[]),['web',live.web]];
    if(!run||!expected.every(([phase,s])=>run.steps.some(step=>step.phase===phase&&step.script===s.key&&step.status==='passed')))
      reject('GATE_PENDING','project_scripts');
  }else if(state.project?.engineering && !receipts.some(e=>e.gateId==='build' && e.source==='engine' &&
      e.status==='passed' && e.exitCode===0 && e.outputs?.length&&matchesProjectBuild(state,e)))reject('GATE_PENDING','build');
  const gate = state.project?.suite?.cases.some(c => c.kind === 'browser') ? 'browser_test' : 'node_test';
  if ((state.policy.automation||pinned?.id==='python'||state.project?.projectTests) && !receipts.some(e => e.gateId === gate &&
    e.source === 'engine' && e.kind === 'automated_test' && e.status === 'passed' &&
    e.tests > 0 && e.exitCode === 0 &&
    (!state.project.pytest || (e.baselineHash===state.project.nativeBase?.baselineHash&&e.collectionHash&&e.passed>0&&
      !e.failures&&e.tests===e.passed&&e.discovered===e.passed+e.skipped)) &&
    matchesProjectTests(state.project,e)&&
    e.testHash === (state.project.projectTests?.hash ?? state.project.pytest?.hash ?? state.project.suite?.hash ?? state.project.baseline[state.project.test]) &&
    (!state.project.suite || (e.tests === state.project.suite.cases.length &&
      state.project.suite.cases.every((c,i) => e.cases?.[i]?.id === c.id &&
        e.cases[i].status === 'passed' && coversViews(c, e.screenshots)))))) {
    reject('GATE_PENDING', gate);
  }
  for (const gate of state.policy.requiredGates) {
    const runs = current.filter(e => e.gateId === gate);
    if (!runs.length || runs.some(e => e.status !== 'passed' || !['engine', 'human'].includes(e.source) ||
      ['static_check', 'static_review'].includes(e.kind) || (e.exitCode != null && e.exitCode !== 0))) {
      reject('GATE_PENDING', gate);
    }
  }
}

