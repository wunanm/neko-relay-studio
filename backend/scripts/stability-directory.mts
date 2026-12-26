// A real CommonJS package and its two public entry points. All acceptance
// data is local to this harness. The orchestration engine sees only the task.
import { execFileSync } from 'node:child_process'
import { readFile, lstat } from 'node:fs/promises'
import path from 'node:path'
import assert from 'node:assert/strict'

const names = ['constants.js', 'parse.js', 'picomatch.js', 'scan.js', 'utils.js']
const pairs = names.flatMap((n) => [`lib/${n}`, `engine/${n}`])
const scopes = [pairs, ['posix.js'], ['index.js', 'package.json']]
const test = 'migration.test.cjs'
const tests = `const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs');
const p=require('./index'),posix=require('./posix');
test('index.js match',()=>{assert(p('src/*.ts')('src/main.ts'));assert(!p('src/*.ts')('src/main.js'))});
test('index.js utilities',()=>{assert(p.isMatch('doc.md','*.md'));assert.equal(p.scan('a/*.js').base,'a')});
test('posix.js glob',()=>{assert(posix('a/**/*.js')('a/b/c.js'));assert(!posix('*.md')('a/b.md'))});
test('package.json published paths',()=>{const list=require('./package.json').files;assert(list.includes('engine'));assert(!list.includes('lib'))});
test('index.js moved sources',()=>{for(const f of ${JSON.stringify(names)}){assert(!fs.existsSync(__dirname+'/lib/'+f));assert(fs.existsSync(__dirname+'/engine/'+f))}});
`
export const directoryCase = {
  source: 'frontend/node_modules/picomatch',
  name: 'picomatch',
  version: '4.0.7',
  files: scopes.flat(),
  scopes,
  references: [],
  directoryOps: [{ from: 'lib', to: 'engine' }],
  test,
  tests,
  brief:
    '迁移 picomatch 内部目录并保证包仍可发布。按三人三步骤制定计划，前两位并行，第三位依赖前两位。每一步严格使用对应 files 的全部路径。' +
    'slot 1 developer 只用 rename_file 将 lib 下五个源码文件逐个原样移到 engine 下，字节不变，不要重写，不必运行测试。files=' +
    JSON.stringify(pairs) +
    '。slot 2 frontend 只修改 posix.js，将引用指向新目录。slot 3 integrator 只修改 index.js 中引用和 package.json 的 files 发布清单，把 lib 改成 engine，保持所有 API 兼容。禁止安装、联网、提交或修改测试与其他文件。宿主负责测试。',
}

export async function auditMigration(source: string, site: string, dir: string) {
  const bin = await lstat(path.join(site, 'lib')).catch((e) => {
    if (e.code !== 'ENOENT') throw e
  })
  assert.equal(bin, undefined)
  for (const file of names)
    assert.deepEqual(
      await readFile(path.join(site, 'engine', file)),
      await readFile(path.join(source, 'lib', file))
    )
  const metadata = async (root: string) => JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
  const want = await metadata(source)
  want.files = want.files.map((n: string) => (n === 'lib' ? 'engine' : n))
  assert.deepEqual(await metadata(site), want)
  const js = `
  const assert=require('node:assert/strict'),path=require('node:path');
  let count=0;
  for(const main of ['index.js','posix.js']){
    const before=require(path.join(process.argv[1],main)),after=require(path.join(process.argv[2],main));
    assert.deepEqual(Object.keys(before).sort(),Object.keys(after).sort());
    for(const pattern of ['*','**/*.ts','**/a?.js','a/{b,c}/*.txt','foo/[a-z]*','!**/*.css','.*','test/**','@(a|b).md','**']){
      for(const opts of [{},{dot:true},{nocase:true}]){
        const f=before(pattern,opts),g=after(pattern,opts);
        for(const x of ['a.ts','b.md','foo/x.js','.hidden','a/b/1.txt','test/y','assets/x.css','dir/Aa.JS','foo/a','nested/ab.js']){
          assert.equal(g(x),f(x));count++;
        }
      }
    }
  }
  console.log(count);
  `
  const count = Number(
    execFileSync(
      process.execPath,
      ['--permission', `--allow-fs-read=${site}`, `--allow-fs-read=${source}`, '-e', js, source, site],
      {
        cwd: dir,
        env: { SystemRoot: process.env.SystemRoot },
        encoding: 'utf8',
        windowsHide: true,
        timeout: 30000,
      }
    )
  )
  assert.equal(count, 600)
  return { moved: names.length, comparisons: count }
}
