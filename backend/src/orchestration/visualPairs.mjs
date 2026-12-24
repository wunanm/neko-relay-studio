import {webHints} from './staticWeb.mjs';

// Rank only unique reciprocal matches. A hint never substitutes for image evidence.
const normalize=s=>s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu,'');
function score(a,b){
  const x=normalize(a),y=normalize(b);
  if(!x||!y)return 0;
  if(x===y)return 2;
  const grams=new Set();
  for(let i=0;i<x.length-1;i++)grams.add(x.slice(i,i+2));
  let hits=0;
  for(const g of grams)if(y.includes(g))hits++;
  return hits/Math.max(x.length-1,y.length-1,1);
}
function best(scores){
  const max=Math.max(...scores);
  return max>=.25&&scores.indexOf(max)===scores.lastIndexOf(max)?scores.indexOf(max):-1;
}
export function associations(pair){
  if(!pair)return [];
  const data=pair.find(x=>x.kind==='records'),art=pair.find(x=>x.kind==='labels');
  if(!data||!art)return [];
  const matrix=data.names.map(name=>art.names.map(label=>score(name,label)));
  const result=[];
  matrix.forEach((row,i)=>{
    const j=best(row);
    if(j<0||j===i||best(matrix.map(r=>r[j]))!==i)return;
    result.push({title:data.names[i],asset:art.names[j],index:j,atSamePosition:art.names[i]});
  });
  // Only flag closed permutations. A shared phrase alone may be incidental.
  return result.filter(row=>{
    let i=row.index;
    for(let n=0;n<result.length;n++){
      if(data.names[i]===row.title)return true;
      const next=result.find(r=>r.title===data.names[i]);
      if(!next)return false;
      i=next.index;
    }
    return false;
  }).slice(0,8);
}

export function reviewPairs(state){
  if(!state.project)return [];
  const hints=state.project.live?undefined:webHints(state.project,{duty:'integrator',writeScope:[]},{});
  const hintsByTitle=associations(hints?.titleMismatch);
  const titles=state.testResult?.visual?.titles;
  if(!titles?.length)return hintsByTitle;
  return titles.map((title,i)=>({title,position:i+1,...hintsByTitle.find(h=>h.title===title)}));
}

export const observationSchema={type:'array',items:{type:'object',additionalProperties:false,
  required:['title','viewport','seen','verdict'],properties:{
    title:{type:'string'},viewport:{type:'string',enum:['桌面','手机']},
    seen:{type:'string'},verdict:{type:'string',enum:['match','mismatch','unverified']}
  }}};

export function verifyObservations(state,report){
  const pairs=reviewPairs(state);
  if(!pairs.length)return [];
  const rows=report?.observations;
  if(!Array.isArray(rows)||rows.length!==pairs.length)return;
  const target=state.plan?.nodes?.find(n=>n.duty==='integrator')?.writeScope?.find(f=>/\.[cm]?js$/i.test(f));
  const file=target&&state.project.files.includes(target)?target:state.project.files[0];
  const issues=[];
  for(const p of pairs){
    const row=p.position?rows[p.position-1]:rows.find(r=>r?.title===p.title);
    if(row?.title!==p.title||!['桌面','手机'].includes(row.viewport)||typeof row.seen!=='string'||
       row.seen.trim().length<2||row.seen.length>240||!['match','mismatch','unverified'].includes(row.verdict))return;
    if(row.verdict==='unverified'||normalize(row.seen)===normalize(p.title))return;
    if(row.verdict==='mismatch')issues.push({file,viewport:row.viewport,
      difference:'图文对应错误「'+p.title+'」实测为'+row.seen,
      fix:'保留标题和顺序，按实际主题修正图像主体，必要时绘制局部原创图形，勿只改文字。'});
  }
  return issues;
}
