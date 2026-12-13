import {mkdir, writeFile, rename} from 'node:fs/promises'
import {dirname, join} from 'node:path'
import {environment, pin} from '../src/environment.ts'
import {compile} from '../src/sandbox.ts'
import {modules} from '../test/workflow.ts'

// Compile a small dependency diamond with the pinned package libraries.
// Stage the sources together with the compiled dependencies to avoid a
// second, partially populated top-level module prefix shadowing the first.
export async function buildProject(cwd) {
  await writeFile(join(cwd,'lean-toolchain'),`${pin}\n`)
  const lib = join(cwd,'.lake/build/lib/lean')
  for (const {name,code} of modules) {
    const path = name.replaceAll('.','/')
    const source = `${path}.lean`
    const dest = join(lib,`${path}.olean`)
    await mkdir(dirname(dest),{recursive:true})
    await mkdir(dirname(join(cwd,source)),{recursive:true})
    await writeFile(join(lib,source),code)
    const result = await compile(environment(cwd,'radar'),lib,source,`${dest}.new`,new AbortController().signal)
    if (result.code) throw Error(`${name}: ${result.stderr}`)
    await rename(join(lib,source),join(cwd,source))
    await rename(`${dest}.new`,dest)
  }
  return lib
}

export async function rebuildReward(cwd,lib) {
  const reward = modules.find(m=>m.name==='Lab.Reward')
  const file = 'Lab/Reward.lean'
  const dest = join(lib,'Lab/Reward.olean')
  await writeFile(join(lib,file),reward.code+'\n\ndef Lab.newRevision : Nat := 2\n')
  const result = await compile(environment(cwd,'radar'),lib,file,`${dest}.new`,new AbortController().signal)
  if (result.code) throw Error(result.stderr)
  await rename(join(lib,file),join(cwd,file))
  await rename(`${dest}.new`,dest)
}
