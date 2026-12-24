const connections=new Map([['antigravity','agy'],['openai','codex-cli'],['anthropic','claude-cli'],['opencode','opencode-cli']]);
export function isLocalCli(call){
  return connections.has(call.providerId)&&connections.get(call.providerId)===call.connection?.connectionId;
}
export function interruptReceipt(call,reason=call.reason){
  return isLocalCli(call)&&reason===(call.providerId==='antigravity'?'AGY_INTERRUPTED':'CLI_INTERRUPTED');
}
export function cliCapabilities(agent){
  if(!isLocalCli(agent))return agent.capabilities;
  const codex=agent.providerId==='openai';
  return {...agent.capabilities,cli:{
    login:'probe',stream:codex,usage:'when_reported',resume:!!agent.runNative,
    workspace:!!agent.runNative,tools:!!agent.runNative,receipt:codex?'read_only':'exit_only',
    cancel:'await_exit'
  }};
}
