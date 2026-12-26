// Independent assignment variants for opt-in live regression runs. The
// assertions live in the isolated project's host suite only, never in Neko.
import assert from 'node:assert/strict'
const ts = {
  rank: [
    '在 batch.ts 导出 rank(report,k:number)，按金额从大到小取 reconcile 报告 accepted 数组中前 k 项的订单号 string[]，同金额保持输入顺序。不足 k 项时全部返回。k 为非负安全整数，非法抛 RangeError。不得改输入或重排原数组。',
    'assert.deepEqual(fn(rec,2),[b,a]);assert.deepEqual(fn(rec,0),[]);assert.throws(()=>fn(rec,-1),RangeError)',
    "assert.deepEqual(fn(reconcile([row(b,y,'1')+'\\n'+row(a,x,'1')]),7),[b,a]);assert.deepEqual(fn(reconcile([]),3),[])",
  ],
  refund: [
    '在 batch.ts 导出 refund(report, orders:readonly string[])，report 为 reconcile 返回值。按 normalizeOrder 规范化退款请求，重复或未知的订单不扣第二次，返回 {remaining:剩余 accepted 数组, refundedCents:退款合计, unknown:首次无法匹配的有效订单号数组}。按原有交易顺序保留，未知按请求顺序去重，忽略非法请求。禁止改输入。',
    "assert.deepEqual(fn(rec,Object.freeze([b.toLowerCase(),b,'bad','ORD-000900','ord-000900'])),{remaining:[rec.accepted[0]],refundedCents:225,unknown:['ORD-000900']})",
    'assert.deepEqual(fn(reconcile([]),[a,a]),{remaining:[],refundedCents:0,unknown:[a]})',
  ],
  split: [
    '在 batch.ts 导出 split(report,weights:readonly number[])，按权重将 report.totalCents 精确分摊，返回同长度整数分数组，先取各自下整，再依精确余数从大到小分配剩余分，余数相同下标小者先。空权重、非正安全整数权重抛 RangeError。支持乘积超过 Number 安全精度。不得改输入。',
    'assert.deepEqual(fn(rec,Object.freeze([1,1,1])),[109,108,108]);assert.deepEqual(fn(rec,[1,3]),[81,244])',
    'assert.throws(()=>fn(rec,[]),RangeError);assert.throws(()=>fn(rec,[1,0]),RangeError);assert.deepEqual(fn(rec,[Number.MAX_SAFE_INTEGER,Number.MAX_SAFE_INTEGER]),[163,162])',
  ],
  compare: [
    '在 batch.ts 导出 compare(left,right) 接收两份 reconcile 报告，按订单号比较 accepted，返回 {added:string[],removed:string[],changed:string[],deltaCents:number}，仅右边有为新增，仅左边有为移除，两边都有但金额或票据不同为变更。新增与变更按右边顺序、移除按左边顺序，金额差为右总金额减左总金额。不改输入。',
    "assert.deepEqual(fn(rec, reconcile([row(a,y,'3')])),{added:[],removed:[b],changed:[a],deltaCents:-25})",
    'assert.deepEqual(fn(reconcile([]),rec),{added:[a,b],removed:[],changed:[],deltaCents:325});assert.deepEqual(fn(rec,rec).changed,[])',
  ],
  group: [
    '在 batch.ts 导出 group(report)，将 reconcile 返回报告的 accepted 按票据 TKT- 后的两个字母分组，其他票据归入 OTHER。每组输出 {key:string,count:number,cents:number,orders:string[]}，订单按输入顺序，组数组按分数降序、分数相同时 key 的 ASCII 升序。不改输入。',
    "assert.deepEqual(fn(rec),[{key:'BA',count:1,cents:225,orders:[b]},{key:'RD',count:1,cents:100,orders:[a]}])",
    "assert.deepEqual(fn(reconcile([])),[]);assert.equal(fn(reconcile([row(a,x,'1')+'\\n'+row(b,y,'1')]))[0].key,'BA')",
  ],
  partition: [
    '在 batch.ts 导出 partition(report,cap:number)，按原顺序将 reconcile 报告的 accepted 贪心装箱。每箱金额不超过 cap 分，当前加入就超出则另起一箱，单笔超限则独立成箱。返回 string[][]，元素为订单号。cap 必须为正安全整数，否则抛 RangeError。空集返回 []。不得改输入。',
    'assert.deepEqual(fn(rec,325),[[a,b]]);assert.deepEqual(fn(rec,324),[[a],[b]]);assert.deepEqual(fn(rec,10),[[a],[b]])',
    'assert.throws(()=>fn(rec,0),RangeError);assert.throws(()=>fn(rec,1.5),RangeError);assert.deepEqual(fn(reconcile([]),1),[])',
  ],
}
const js = {
  gaps: [
    'inRange.gaps(pairs,start,end) 输入多个有限整数端点组成的区间，均按左闭右开，反向端点自动交换。在 start 到 end（同样交换）内求未覆盖区间，返回按左端点递增的极大非空区间对数组。不能按单位展开，不修改输入。',
    'assert.deepEqual(fn(Object.freeze([[3,2],[1,2],[4,6],[9,8]]),10,0),[[0,1],[3,4],[6,8],[9,10]])',
    'assert.deepEqual(fn([[2,2]],-1e12,1e12),[[-1e12,1e12]]);assert.deepEqual(fn([],2,2),[])',
  ],
  cover: [
    'inRange.cover(pairs) 输入有限整数端点区间，反向端点自动交换，均按左闭右开。返回 {length:被覆盖总长度,peak:最大重叠数,first:首次达到该最大值的位置或空集为 null}。忽略零长度，不能按单位展开，不改输入。',
    'assert.deepEqual(fn(Object.freeze([[4,0],[2,7],[4,8],[2,2]])),{length:8,peak:2,first:2})',
    'assert.deepEqual(fn([[1,1]]),{length:0,peak:0,first:null});assert.deepEqual(fn([[1e12,-1e12]]),{length:2e12,peak:1,first:-1e12})',
  ],
  intersect: [
    'inRange.intersect(left,right) 输入两组有限整数端点区间对数组，均按左闭右开、反向端点自动交换。求两组覆盖范围的交集，返回按左端点递增排列且相邻或相交已合并的非空区间对数组。不能按单位展开，不改输入。',
    'assert.deepEqual(fn(Object.freeze([[7,2],[0,2],[8,9]]),[[1,4],[3,5],[7,10]]),[[1,5],[8,9]])',
    'assert.deepEqual(fn([],[[1,2]]),[]);assert.deepEqual(fn([[-1e12,1e12]],[[0,2],[1,3]]),[[0,3]])',
  ],
  schedule: [
    'inRange.schedule(pairs) 输入有限整数端点区间对数组，按左闭右开，反向端点自动交换，忽略零长度。按右端点升序且相同右端点按原下标升序，贪心选择最多的不重叠区间，返回选择顺序的原下标数组。不改输入。',
    'assert.deepEqual(fn(Object.freeze([[1,4],[2,4],[4,5],[2,1],[0,0]])),[3,1,2])',
    'assert.deepEqual(fn([]),[]);assert.deepEqual(fn([[-1e12,0],[1e12,0]]),[0,1])',
  ],
  windowed: [
    'inRange.windowed(values,width) 输入有限整数数组和正安全整数窗口宽度，按从左到右的每个完整连续窗口输出 [最小值,最大值]，返回区间对数组，非法宽度抛 RangeError。须摊还线性时间且不改输入。',
    'assert.deepEqual(fn(Object.freeze([1,3,2,-4,7,7]),3),[[1,3],[-4,3],[-4,7],[-4,7]])',
    'assert.deepEqual(fn([],1),[]);assert.throws(()=>fn([1],0),RangeError);assert.deepEqual(fn([1],2),[])',
  ],
}
export function scenario<T extends { tests: string; command: string }>(
  spec: T,
  key: string,
  lifecycle: boolean
) {
  const list: Record<string, string[]> = lifecycle ? js : ts
  assert(Object.hasOwn(list, key))
  const [brief, a, b] = list[key],
    file = lifecycle ? 'inRange.js' : 'batch.ts'
  const extra = lifecycle
    ? `const fn=within.${key};`
    : 'import {' +
      key +
      " as fn} from './src/v4/refs/batch.ts';\n" +
      "const rec=reconcile([row(a,x,'1.00')+'\\n'+row(b,y,'2.25')]);Object.freeze(rec.accepted);Object.freeze(rec);"
  const tests =
    spec.tests +
    '\n' +
    extra +
    '\n' +
    [a, b].map((body, i) => `test('${file} ${key} ${i}',()=>{${body}});`).join('\n') +
    '\n'
  return {
    ...spec,
    command:
      spec.command +
      '\n第三步还有一个关键交付，仍在已指定文件内完成，不增加步骤。' +
      (lifecycle ? '请在 inRange.js 为导出函数新增静态方法 ' : '') +
      brief,
    tests,
  }
}
// Each round has a unique contract. Keep earlier fixtures reproducible
// for offline analysis without replaying them in the release series.
export const tracks: [string, boolean][] = [
  ['split', false],
  ['cover', true],
  ['compare', false],
  ['intersect', true],
  ['group', false],
  ['schedule', true],
  ['partition', false],
  ['windowed', true],
  ['rank', false],
]
