import { command as base, tests as suite } from './multimodule-case.mjs'
export {
  core,
  files,
  scopes,
  test,
  src,
  version,
  shared,
  required,
  dependencies,
} from './multimodule-case.mjs'
export const command =
  base +
  '\n' +
  [
    '以上三个 slot 的额外验收如下，必须在各自文件内完成，不新增步骤。实现订单与票据的流式对账，所有 API 严格类型检查可通过，不依赖第三方库。',
    'slot 1 在 order.ts 另导出 parseCents(x:unknown):number|null，字符串只去两端空格，非负金额，整数位不能有多余前导零，只允许 1 至 7 位十进制整数，上限 9999999，可选小数点后 1 或 2 位，拒绝符号、指数、分隔符，精确到分，不使用浮点四舍五入。index.ts 一并导出。',
    'slot 2 在 ticket.ts 另导出 parseRows(chunks:Iterable<string>):string[][]，用单次遍历的状态机解析 CSV，禁止整体拼接后解析。支持开头单个 BOM、任意分块含空块、逗号、CRLF 或 LF、双引号包围的字段中保留逗号和原样换行、连续两双引号转义。只允许在字段开头进入引号，闭引号之后只能是逗号/换行/结束，拒绝孤立的引号、未闭引号和引号外独立 CR，抛 SyntaxError。保留空字段和空行，空输入返回 []，最后一个换行不增加额外记录。index.ts 一并导出。',
    'slot 3 在 batch.ts 另导出 reconcile(chunks:Iterable<string>)，通过 ./index.ts 导入并复用 parseRows、parseCents 及两种规范化函数。无表头，每个逻辑行恰为订单、票据、金额三列。逐行按优先级拒绝原因 width / order / ticket / amount / duplicate / conflict，行号从1起。相同规范化订单+票据+分数再次出现为 duplicate，订单或票据此前被已接受的行占用为 conflict。拒绝行不得占用标识符。返回 {accepted:{order:string,ticket:string,cents:number}[],rejected:{row:number,reason:string}[],totalCents:number}，按输入顺序，合计仅已接受行。CSV 语法错误直接抛出。',
    'slot 3 增加 exportReport(report:ReturnType<typeof reconcile>):string，以 report.accepted 顺序生成无表头规范 CSV，数值固定两位小数，以 CRLF 分行，末尾无换行，可重导入。另导出 mergeReports(reports:ReadonlyArray<ReturnType<typeof reconcile>>)，仅取各份 accepted 串联后重新全局对账，行号按串联后的记录计算，空数组也可，输入深冻也能工作。',
  ].join('\n')
export const tests =
  suite +
  String.raw`
import {parseCents,parseRows} from './src/v4/refs/index.ts';
import {reconcile,exportReport,mergeReports} from './src/v4/refs/batch.ts';
test('order.ts exact cents',()=>{
 for(const [s,c] of [['0',0],['0.29',29],[' 1.1 ',110],['9999999.99',999999999]])assert.equal(parseCents(s),c);
 for(const v of [0,{},null,'','1.','1.123','01','.5','-0','1e2','10000000','+1','2,300'])assert.equal(parseCents(v),null);
});
test('ticket.ts split CSV',()=>{
 const s='\ufeff"aa,b","x""y","z\r\nh",\r\n\r\n,,last\n';
 const expected=[['aa,b','x"y','z\r\nh',''],[''],['','','last']];
 for(let i=0;i<=s.length;i++)assert.deepEqual(parseRows([s.slice(0,i),'',s.slice(i)]),expected);
 assert.deepEqual(parseRows(s[Symbol.iterator]()),expected);
 assert.deepEqual(parseRows(['','','']),[]);assert.deepEqual(parseRows(['""']),[['']]);
 assert.deepEqual(parseRows(['x,']),[['x','']]);
});
test('ticket.ts invalid quoting',()=>{for(const s of ['a"b','"x','"x" ','y\rz','x\r','"x""'])assert.throws(()=>parseRows([...s]),SyntaxError)});
const a='ORD-000101',b='ORD-000202',x='TKT-RD0042',y='TKT-BA0432';
const row=(o,t,c)=>[o,t,c].join(',');
test('batch.ts reasons and stable order',()=>{
 const bad=['1,2','no,no,x',a+',no,x',row(a,x,'010')];
 const rows=[...bad,row(a,x,'0.29'),row(a.toLowerCase(),x,'0.29'),row(b,x,'0.00'),row(a,y,'2'),row(a,x,'2'),row(b,y,'1.2')];
 const report=reconcile(rows.join('\n')[Symbol.iterator]());
 assert.deepEqual(report,{accepted:[{order:a,ticket:x,cents:29},{order:b,ticket:y,cents:120}],rejected:['width','order','ticket','amount',null,'duplicate','conflict','conflict','conflict'].flatMap((reason,i)=>reason?[{row:i+1,reason}]:[]),totalCents:149});
 assert.throws(()=>reconcile(['"']),SyntaxError);
});
test('batch.ts round trip',()=>{
 const first=reconcile([row(a,x,'0.4')]),second=reconcile([row(b,x,'3')+'\n'+row(uuid,ulid,'0')]);
 Object.freeze(first.accepted[0]);Object.freeze(first.accepted);Object.freeze(first);
 const result=mergeReports(Object.freeze([first,second]));
 assert.equal(result.totalCents,40);assert.deepEqual(result.rejected,[{row:2,reason:'conflict'}]);
 const csv=exportReport(result);
 assert.equal(csv,row(a,x,'0.40')+'\r\n'+row(uuid,ulid,'0.00'));
 assert.deepEqual(reconcile([csv]).accepted,result.accepted);
 assert.deepEqual(mergeReports([]),{accepted:[],rejected:[],totalCents:0});assert.equal(exportReport(mergeReports([])),'');
});
test('batch.ts sustained unique input',()=>{
 function* stream(){for(let i=0;i<3000;i++)yield row('ORD-'+String(i).padStart(6,'0'),'TKT-AA'+String(i).padStart(4,'0'),'9999999.99')+'\r\n'}
 const r=reconcile(stream());assert.equal(r.accepted.length,3000);assert.equal(r.totalCents,2999999997000);assert.equal(r.rejected.length,0);
});
`
