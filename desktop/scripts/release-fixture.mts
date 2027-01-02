import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

export function upgradeFixture(version: string, latest: string) {
  if (version === latest) return
  if (['7.0.0', '7.1.0', '7.1.1', '7.1.2', '7.1.3', '7.1.4', '7.1.5', '7.1.6', '7.1.7'].includes(version))
    return { legacyDialog: false }
  if (['2.6.2', '3.0.1', '3.6.0', '3.6.1', '6.4.0'].includes(version)) return { legacyDialog: true }
}

// Both a missing-toolchain installation and a full test run inspect the same project.
export async function sampleProject(nativeSite: string) {
  const files = ['api/cost.go', 'cli/src/lib.rs']
  const outputs = [
    'package cost\nfunc Cost(n int) int {return n*2}\n',
    'pub fn cost(n: i32) -> i32 { n*2 }\n',
  ]
  const put = async (name: string, text: string) => {
    const file = path.join(nativeSite, name)
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, text, { flag: 'wx' })
  }
  await put('api/go.mod', 'module cost\n\ngo 1.20\n')
  await put(
    'api/cost_test.go',
    'package cost\nimport "testing"\nfunc TestCost(t *testing.T){if Cost(3)!=6{t.Fatal("cost")}}\n'
  )
  await put('cli/Cargo.toml', '[package]\nname="prices"\nversion="0.1.0"\nedition="2021"\n')
  await put(
    'cli/tests/price.rs',
    '#[test] fn price(){assert_eq!(prices::cost(3),6);}\n#[test]#[ignore]fn remote(){}\n'
  )
  for (const [i, file] of files.entries()) await put(file, outputs[i].replace('*2', '*0'))
  return { files, outputs }
}
