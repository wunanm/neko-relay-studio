import { readFile } from 'node:fs/promises'
import path from 'node:path'
const core = '_baseInRange.js',
  dest = '_rangeBounds.js',
  old = '_baseRange.js',
  entry = 'inRange.js',
  factory = '_createRange.js'
const files = [core, dest, old, entry, factory],
  test = 'interval.test.cjs',
  scopes = [[core, dest, old], [core, old], files]
const fileOps = [
  { kind: 'rename', from: core, to: dest },
  { kind: 'delete', from: old },
]
async function dependencies(site: string) {
  const found = new Set<string>()
  async function visit(name: string) {
    if (found.has(name)) return
    found.add(name)
    const src = await readFile(path.join(site, name), 'utf8')
    for (const match of src.matchAll(/require\('\.\/(\w+)'\)/g)) await visit(`${match[1]}.js`)
  }
  for (const name of ['inRange.js', 'range.js', 'rangeRight.js']) await visit(name)
  return [...found].filter((n) => !files.includes(n))
}
const command = [
  '重构 Lodash 的 CommonJS 区间模块。严格三步，前两步独立并行，第三步依赖这两步。每步仅写自己的指定文件。各自保留原始实现和注释。不要改测试、不安装、不联网。宿主会负责集成测试。',
  'slot 1 developer 写 ' +
    scopes[0].join('、') +
    '。先用 rename_file 将 _baseInRange.js 改名为 _rangeBounds.js，然后用 insert_edge 在新文件末尾追加 module.exports.closed = 函数，对有限数字 (n,a,b) 做闭区间判断，支持反向边界。用 delete_file 删除 _baseRange.js，迁移其功能由第三步完成。完成即提交。',
  'slot 2 frontend 写 ' +
    scopes[1].join('、') +
    '。只编辑原路径，均不改名或删除。仅在 _baseInRange.js 末尾追加 module.exports.open = 函数，对有限数字 (n,a,b) 判断严格开区间，支持反向边界。仅在 _baseRange.js 末尾追加 module.exports.count = 函数，对整数 (start,end,step) 按现有 length 算法返回结果数量，包含 step=0 的情况，不分配数组。',
  'slot 3 integrator 写 ' +
    scopes[2].join('、') +
    '。合并两项冲突。新 _rangeBounds.js 保留原函数以及 open、closed；inRange.js 更新引用，导出原函数并在其上挂载 .open 与 .closed。把原 _baseRange.js 功能和新增的 count 迁入 _createRange.js，移除旧依赖，工厂返回的函数都暴露 .count，用于显式三整数参数且不构造数组。_baseRange.js 和 _baseInRange.js 两个旧路径都必须消失。旧 inRange、range、rangeRight 包括参数规范化语义保持不变。',
].join('\n')
const tests = `const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs');
const within=require('./inRange'),r=require('./range'),rr=require('./rangeRight');
test('_createRange.js retired paths',()=>{
 for(const f of ['_baseInRange.js','_baseRange.js'])assert.equal(fs.existsSync(__dirname+'/'+f),false);
 assert.equal(typeof require('./_rangeBounds'),'function');
});
test('inRange.js original',()=>{assert(within(2,3));assert(!within(5,5));assert(within('3','4','1'));assert(!within(NaN,1,5))});
test('inRange.js open',()=>{for(const [a,b] of [[-1,1],[1,-1]]){assert(within.open(0,a,b));for(const n of [a,b,7])assert(!within.open(n,a,b))}assert(!within.open(0,0,0))});
test('inRange.js closed',()=>{for(const [a,b] of [[0,1],[1,0]]){for(const n of [0,1,.5])assert(within.closed(n,a,b));assert(!within.closed(-2,a,b))}assert(within.closed(0,0,0))});
test('_createRange.js normalization',()=>{assert.deepEqual(r(-3),[0,-1,-2]);assert.deepEqual(r('0','4','2'),[0,2]);assert.deepEqual(rr(1,6,2),[5,3,1])});
test('_createRange.js zero',()=>{assert.deepEqual(r(1,4,0),[1,1,1]);assert.deepEqual(rr(4,1,0),[])});
test('_createRange.js count',()=>{for(const f of [r,rr])for(const [a,b,s,n] of [[2,9,2,4],[7,1,-2,3],[7,1,1,0],[1,4,0,3],[2,2,0,0],[2,3,-2,0]])assert.equal(f.count(a,b,s),n)});
test('_createRange.js enumeration',()=>{for(const f of [r,rr])for(let a=-3;a<4;a++)for(let b=-4;b<4;b++)for(let s=-2;s<=2;s++)assert.equal(f.count(a,b,s),f(a,b,s).length)});
`
const src = 'desktop/build/verification/deps/node_modules/lodash',
  version = '4.18.1',
  shared = [old, core],
  required = () => 1
export { core, files, scopes, command, test, tests, src, version, shared, required, dependencies, fileOps }
