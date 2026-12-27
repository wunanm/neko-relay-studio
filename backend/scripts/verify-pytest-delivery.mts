import type { Invocation } from './verification-evidence.mts'
// Independent black-box checks. Never write to the delivered project or feed
// feedback to a member. Use a fresh copy and a new private interpreter.
import { verificationRoot } from './verification-temp.mts'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import path from 'node:path'
import { cp, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { preparePython } from '../src/orchestration/pythonEnv.mts'
import { scanManifest, sha256 } from '../src/orchestration/workspace/manifest.mts'

const dir = path.resolve(process.argv[2])
assert.equal(path.dirname(dir), verificationRoot)
assert.match(path.basename(dir), /^pytest-live-[\w-]+$/)
const read = async (name: string) => JSON.parse(await readFile(path.join(dir, `${name}.json`), 'utf8'))
const { before, bind, freeze } = await read('baseline')
const { status, calls, tests, build } = await read('report')
const after = await read('after')
const retest = await read('retest')
assert.equal(status, 'completed')
assert.equal(tests.collectionHash, retest.collectionHash)
assert.equal(tests.status, 'passed')
assert.equal(retest.status, 'passed')
assert.equal(tests.baselineHash, before.baselineHash)
assert.equal(tests.testHash, bind.hash)
assert.equal(
  new Set(
    calls
      .filter((c: Invocation) => c.kind === 'execution' && c.status === 'succeeded')
      .map((c: { agent: string }) => c.agent)
  ).size,
  3
)
const site = path.join(dir, 'site')
const root = await mkdtemp(path.join(verificationRoot, 'py-audit-'))
await cp(site, root, { recursive: true })
const delivered = await scanManifest(root)
assert.equal(delivered.baselineHash, after.baselineHash)
for (const [f, e] of Object.entries(before.files)) assert.deepEqual(delivered.files[f], e)
const added = Object.keys(delivered.files)
  .filter((f) => !before.files[f])
  .sort()
assert.deepEqual(added, build.outputs.map((o: { name: string }) => o.name).sort())
for (const output of build.outputs) assert.equal(delivered.files[output.name].sha256, output.sha256)

const exercise = `
import sys, json, random
sys.path.insert(0,"src")
import click
from click.catalog import export_catalog
from click.command_tree import walk_commands
from click.parameter_info import describe_parameters
rnd=random.Random(262)
def fail(*args,**kwargs):
    raise AssertionError("callback invoked")
for i in range(40):
    root=click.Group("树"+str(i),callback=fail)
    cmd=click.Command("internal",callback=fail,params=[click.Option(["--opt-"+str(i)],multiple=True),click.Argument(["arg"],required=False)])
    names=["别名"+str(j) for j in range(rnd.randrange(1,12))]
    rnd.shuffle(names)
    for key in names: root.add_command(cmd,key)
    root.add_command(click.Group("invisible",hidden=True))
    original=list(root.commands)
    first=export_catalog(root)
    obj=json.loads(first)
    assert first==export_catalog(root)
    assert list(root.commands)==original
    assert [r["path"] for r in obj]==[[root.name]]+[[root.name,key] for key in sorted(names)]
    for item in obj[1:]:
        a,b=item["parameters"]
        assert a["name"]=="opt_"+str(i) and a["flags"]==["--opt-"+str(i)] and not a["required"]
        assert b["name"]=="arg" and b["kind"]=="argument" and not b["required"]
    root.add_command(root,"loop")
    try: export_catalog(root)
    except ValueError: pass
    else: raise AssertionError("cycle went undetected")
print("PASS 40 independent CLI trees")
`
const signal = AbortSignal.timeout(120000)
const python = await preparePython({
  root,
  plan: bind,
  pythonExecutable: process.env.NEKO_TEST_PYTHON,
  pythonWheels: process.env.NEKO_TEST_WHEELS,
  signal,
})
try {
  const { stdout } = await promisify(execFile)(python.python, ['-I', '-B', '-c', exercise], {
    cwd: root,
    env: python.env,
    signal,
    windowsHide: true,
  })
  assert.equal(stdout.trim(), 'PASS 40 independent CLI trees')
  assert.equal((await scanManifest(site)).baselineHash, after.baselineHash)
  const audit = {
    freeze,
    originalFiles: Object.keys(before.files).length,
    added,
    hash: after.baselineHash,
    exercise: sha256(exercise),
    result: stdout.trim(),
  }
  await writeFile(path.join(dir, 'audit.json'), JSON.stringify(audit, null, 2))
  console.log(JSON.stringify(audit))
} finally {
  await python.dispose()
}
