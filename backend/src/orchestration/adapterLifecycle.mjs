// One session per candidate. Absent hooks mean "not requested", never a pass.
// Build yields a build report; test and accept yield {result, images?}.
// Optional service startup and browser acceptance follow package tests.
export async function runSession(session,signal){
  const {projectRun}=session;
  let build,checked;
  try{
    signal.throwIfAborted();
    await session.prepare?.();
    signal.throwIfAborted();
    if(session.build){
      build=await session.build();
      signal.throwIfAborted();
      requireReport(build);
      if(build.status!=='passed')return {build};
    }
    if(session.test){
      checked=await session.test();
      signal.throwIfAborted();
      requireReport(checked?.result);
      if(checked.result.status!=='passed')return {build,...checked};
    }
    if(session.start){
      await session.start();
      signal.throwIfAborted();
    }
    if(session.accept){
      checked=await session.accept();
      signal.throwIfAborted();
      requireReport(checked?.result);
    }
    // Live script steps already have their own gate. Only browser evidence
    // may populate testResult, including when that browser gate fails.
    return projectRun?{projectRun,...checked}:{build,...checked};
  }catch(error){
    signal.throwIfAborted();
    if(!session.diagnose)throw error;
    return await session.diagnose(error);
  }finally{
    await session.cleanup?.();
  }
}

function requireReport(report){
  if(!['passed','failed','not_run'].includes(report?.status))
    throw Object.assign(Error('验收阶段未返回有效回执。'),{code:'INCOMPLETE_ACCEPTANCE'});
}
