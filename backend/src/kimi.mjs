import {setTimeout as delay} from 'node:timers/promises';
import { readFile } from 'node:fs/promises';
export const kimiReady = () =>
  !!(process.env.MOONSHOT_API_KEY && /^[\w.-]+$/.test(process.env.KIMI_MODEL || ''));

/** @returns {{input:number,output:number,cached?:number,thinking?:number,reportedTotal?:number}|undefined} */
function tokenUsage(usage) {
  const input = usage?.prompt_tokens, output = usage?.completion_tokens;
  if (!Number.isSafeInteger(input) || !Number.isSafeInteger(output) || input < 0 || output < 0) return;
  const cached = usage.prompt_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens;
  const thinking=usage.completion_tokens_details?.reasoning_tokens;
  return {input,output,...(Number.isSafeInteger(cached)&&cached>=0&&{cached}),
    ...(Number.isSafeInteger(thinking)&&thinking>=0&&{thinking}),
    ...(Number.isSafeInteger(usage.total_tokens)&&usage.total_tokens>=0&&{reportedTotal:usage.total_tokens})};
}
export async function runKimi({ handoffPrompt, signal, onDelta=undefined, images=[] }) {
  if (!kimiReady()) throw Error('Kimi 未配置 MOONSHOT_API_KEY 和 KIMI_MODEL');
  return completion('https://api.moonshot.cn/v1/chat/completions',process.env.MOONSHOT_API_KEY,
    process.env.KIMI_MODEL, {handoffPrompt,signal,onDelta,images}, 'Kimi');
}

// Retry only failures which could not have sent the POST. A lost reply,
// response status, reset, abort or read timeout must never spend a second call.
async function sendCompletion(url,options,reconnect){
  try{return await fetch(url,options)}
  catch(error){
    if(!reconnect||options.signal.aborted||
       !['UND_ERR_CONNECT_TIMEOUT','EAI_AGAIN','ECONNREFUSED'].includes(error.cause?.code))throw error;
    await delay(400,undefined,{signal:options.signal});
    return fetch(url,options);
  }
}

/**
 * @param {string} url
 * @param {string} key
 * @param {string} model
 * @param {{handoffPrompt?:string, signal:AbortSignal, images?:string[], reasoningEffort?:string,
 *   onDelta?:(event:{type:string,textDelta:string})=>void, maxOutputTokens?:number,
 *   onRequestId?:(id:string | null)=>void, messages?:object[], tools?:object[]}} request
 * @param {string} label
 * @returns {Promise<{rawResponse:string, usage?:ReturnType<typeof tokenUsage>,
 *   receipt?:string, truncated?:boolean, toolCalls?:object[]}>}
 */
export async function completion(url,key,model,{handoffPrompt,signal,onDelta,images=[],reasoningEffort,maxOutputTokens,onRequestId,messages,tools},label) {
  /** @type {({type:'text',text:string}|{type:'image_url',image_url:{url:string}})[]} */
  const content=[{type:'text',text:handoffPrompt}];
  let size=0;
  for(const file of images){
    const bytes=await readFile(file);
    if((size+=bytes.length)>32*1024*1024)throw Error('视觉接口图片总量超过 32 MiB，请减少图片');
    const mime=file.endsWith('.jpg')?'jpeg':file.endsWith('.webp')?'webp':'png';
    content.push({type:'image_url',image_url:{url:'data:image/'+mime+';base64,'+bytes.toString('base64')}});
  }
  const res = await sendCompletion(url, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(180000)]),
    headers: {
      'content-type': 'application/json',
      ...(key && {authorization: 'Bearer ' + key})
    },
    body: JSON.stringify({
      model,
      ...(label==='百炼'
        ? {
            enable_thinking: maxOutputTokens === undefined,
            ...(maxOutputTokens === undefined ? {} : { max_tokens: maxOutputTokens }),
            ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {})
          }
        : label==='兼容 API' ? {max_tokens:maxOutputTokens,...(reasoningEffort && {reasoning_effort:reasoningEffort})} : {}),
      ...(onDelta ? { stream: true, stream_options: { include_usage: true } } : {}),
      ...(tools?.length?{tools,tool_choice:'auto'}:{}),
      messages: messages??[{ role: 'user', content: images.length?content:handoffPrompt }]
    })
  },label==='百炼'&&!!tools?.length);
  onRequestId?.(res.headers.get('x-request-id'));
  if (!res.ok) throw Error(label+' HTTP ' + res.status);
  if (onDelta && res.headers.get('content-type')?.includes('text/event-stream')) {
    let buffer = '', rawResponse = '', usage, done = false;
    for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
      const lines = (buffer + chunk).split('\n');
      buffer = lines.pop();
      if (buffer.length > 2_000_000) throw Error(label+' 响应过长');
      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (payload === '[DONE]') { done = true; break; }
        if (!payload) continue;
        const event = JSON.parse(payload);
        if (event.error) throw Error(label+' 输出中断');
        if(event.choices?.[0]?.finish_reason==='length')throw Error(label+' 输出上限');
        const text = event.choices?.[0]?.delta?.content;
        if (typeof text === 'string' && text) {
          rawResponse += text;
          if (rawResponse.length > 2_000_000) throw Error(label+' 响应过长');
          onDelta({ type: 'message_delta', textDelta: text });
        }
        if (event.usage) usage = tokenUsage(event.usage) ?? usage;
      }
      if (done) break;
    }
    if (!done) throw Error(label+' 输出中断');
    return { rawResponse, usage };
  }
  const data = await res.json(),
    u = data.usage;
  const truncated = data.choices?.[0]?.finish_reason === 'length';
  if (truncated && maxOutputTokens === undefined) throw Error(label+' 输出上限');
  return {
    ...(maxOutputTokens !== undefined || onRequestId ? { receipt: data.id, truncated } : {}),
    rawResponse: data.choices?.[0]?.message?.content,
    ...(tools?.length && {toolCalls:data.choices?.[0]?.message?.tool_calls}),
    usage: tokenUsage(u)
  };
}
