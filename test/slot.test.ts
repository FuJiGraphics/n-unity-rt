// 포크를 가볍게 켜는 판단
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'

const base = realpathSync(mkdtempSync(join(tmpdir(), 'unity-rt-slot-')))
process.env.UNITY_RT_HOME = join(base, '도구')
const { removePath } = await import('../src/files.ts')
const { codeDirs, usesBurst } = await import('../src/slot.ts')
const { childrenOf } = await import('../src/sys.ts')
after(() => removePath(base))

/** 반환값: 파일 하나만 있는 프로젝트가 Burst 를 쓰는 것으로 보이는지 */
async function burstWith(name: string, file: string, text: string): Promise<boolean> {
  const project = join(base, name)
  for (const d of ['Assets', 'Packages']) mkdirSync(join(project, d), { recursive: true })
  mkdirSync(dirname(join(project, file)), { recursive: true })
  writeFileSync(join(project, 'Packages', 'manifest.json'), '{"dependencies":{"com.unity.ugui":"2.0.0"}}')
  writeFileSync(join(project, file), text)
  return usesBurst(codeDirs(project))
}

test('프로젝트 코드에 BurstCompile 이 있으면 Burst 를 쓰는 것으로 본다', async () => {
  assert.equal(await burstWith('a', 'Assets/내 코드/Job.cs', 'using Unity.Burst;\n[BurstCompile]\nstruct A {}'), true)
  assert.equal(await burstWith('b', 'Packages/my.pkg/Job.cs', '  [BurstCompile(FloatMode = FloatMode.Fast)] struct A {}'), true)
  assert.equal(await burstWith('c', 'Assets/Job.cs', '\t[Serializable, Unity.Burst.BurstCompile]\r\n struct A {}'), true)
  assert.equal(await burstWith('d', 'Assets/Plugins/a.dll', 'MZ\0\0BurstCompileAttribute\0'), true)
})

test('주석, 이름이 비슷한 코드, Packages 밖의 패키지는 치지 않는다', async () => {
  assert.equal(await burstWith('e', 'Assets/A.cs', '// [BurstCompile] 은 쓰지 않는다\nclass BurstCompileChecker {}'), false)
  assert.equal(await burstWith('f', 'Library/PackageCache/com.unity.burst/A.cs', '[BurstCompile]\nstruct A {}'), false)
  assert.equal(await burstWith('g', 'Assets/A.cs', 'class A {}'), false)
})

test('링크로 넣은 코드 폴더도 본다. 자기를 가리키는 링크가 있어도 끝난다', async () => {
  const shared = join(base, '공용')
  mkdirSync(shared)
  writeFileSync(join(shared, 'Job.cs'), '[BurstCompile]\nstruct A {}')
  await burstWith('h', 'Assets/A.cs', 'class A {}')
  symlinkSync(join(base, 'h', 'Assets'), join(base, 'h', 'Assets', '순환'))
  assert.equal(await usesBurst(codeDirs(join(base, 'h'))), false)
  symlinkSync(shared, join(base, 'h', 'Assets', '공용'))
  assert.equal(await usesBurst(codeDirs(join(base, 'h'))), true)
})

test('manifest 가 file: 로 연결한 바깥 폴더와, 지정한 파일만도 볼 수 있다', async () => {
  const outside = join(base, '바깥 패키지')
  mkdirSync(outside)
  writeFileSync(join(outside, 'Job.cs'), '[BurstCompile]\nstruct A {}')
  await burstWith('i', 'Assets/A.cs', 'class A {}')
  const project = join(base, 'i')
  writeFileSync(join(project, 'Packages', 'manifest.json'), JSON.stringify({ dependencies: { 'my.pkg': 'file:../../바깥 패키지' } }))
  assert.equal(await usesBurst(codeDirs(project)), true)
  assert.equal(await usesBurst([join(project, 'Assets', 'A.cs'), join(project, '지운 파일.cs')]), false)
  assert.equal(await usesBurst([join(outside, 'Job.cs')]), true)
})

test('자식 프로세스는 바로 아래의 것만 찾는다', async () => {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)', '자식 31.25'], { stdio: 'ignore' })
  try {
    assert.deepEqual(await childrenOf(process.pid, /자식 31\.25$/), [child.pid])
    assert.deepEqual(await childrenOf(process.pid, /자식 99/), [])
    assert.deepEqual(await childrenOf(process.ppid, /자식 31\.25$/), [])
  } finally { child.kill() }
})
