// 사본을 지우고 다시 만들 때 고친 파일이 남고 원본이 그대로인지. Unity 없이 가짜 프로젝트로 시험한다
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'

const home = mkdtempSync(join(tmpdir(), 'unity-rt-tidy-'))
process.env.UNITY_RT_HOME = join(home, '도구')
const { stopReason } = await import('../src/life.ts')
const { copyEdits, EDITS, editsHint, loadSlot, registerSlot, slotDir, slotExists, syncSlot, tryLockSlot } = await import('../src/slot.ts')
const { discardCopy, editedRecently, makeCopy, removeSlot, tidy } = await import('../src/tidy.ts')
after(() => rmSync(home, { recursive: true, force: true }))

const write = (file: string, text: string) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text) }
const read = (file: string) => readFileSync(file, 'utf8')
const later = () => new Promise(r => setTimeout(r, 20))
const FILES = {
  'Assets/A.cs': 'a', 'Assets/A.cs.meta': 'guid: a', 'Assets/한글 폴더/나 [1].cs': 'b',
  'Packages/manifest.json': '{"dependencies":{"com.unity.pipeline":"1.1.0"}}', 'Packages/packages-lock.json': '{}',
  'ProjectSettings/ProjectVersion.txt': 'v', 'ProjectSettings/ProjectSettings.asset': '  productName: 게임\n',
}

/** 원본과, 그 원본을 방금 복사한 슬롯을 만든다 */
async function fake(name: string, prepare?: (source: string) => void): Promise<{ source: string, project: string }> {
  const source = join(home, '원본', name), project = join(slotDir(name), 'project')
  rmSync(source, { recursive: true, force: true })
  for (const [p, text] of Object.entries(FILES)) write(join(source, p), text)
  prepare?.(source)
  write(join(slotDir(name), 'slot.json'), JSON.stringify({ name, source, project, editorVersion: 'v', suffix: ' (rt)', created: false }))
  await makeCopy(name)
  await later()
  return { source, project }
}

/** 사본을 새로 만들고 결과를 돌려준다 */
async function rebuild(name: string) {
  const { restored } = await makeCopy(name)
  const { paths = [], backups = [] } = loadSlot(name).leftOut ?? {}
  return { restored: restored.sort(), leftOut: paths.sort(), backups }
}

test('사본을 지웠다가 다시 만들면 고친 파일이 돌아온다', async () => {
  const { project } = await fake('되돌리기')
  assert.deepEqual(await copyEdits(loadSlot('되돌리기')), [])
  write(join(project, 'Assets/한글 폴더/나 [1].cs'), '우회')
  write(join(project, 'Assets/새 파일.cs'), '새로 만듦')
  write(join(project, 'Assets/새 파일.cs.meta'), 'guid: 새')
  write(join(project, 'Assets/A.cs.meta'), 'guid: 사본')
  await discardCopy('되돌리기')
  assert.equal(loadSlot('되돌리기').created, false)
  // 지운 사본에 파일을 쓰면 바로 실패해야 한다
  assert.throws(() => mkdirSync(join(project, 'Assets'), { recursive: true }))
  assert.deepEqual(await copyEdits(loadSlot('되돌리기')), [])

  const r = await rebuild('되돌리기')
  assert.deepEqual([r.restored, r.leftOut], [['Assets/새 파일.cs', 'Assets/한글 폴더/나 [1].cs'], []])
  assert.equal(read(join(project, 'Assets/한글 폴더/나 [1].cs')), '우회')
  assert.equal(read(join(project, 'Assets/새 파일.cs.meta')), 'guid: 새') // 없으면 참조가 끊긴다
  assert.equal(read(join(project, 'Assets/A.cs')), 'a')
  // 다시 넣은 파일은 계속 사본에서 고친 것으로 본다
  assert.deepEqual((await copyEdits(loadSlot('되돌리기'))).sort(), r.restored)
})

test('원본이 바뀐 파일은 사본을 지우기 전이든 뒤든 넣지 않고 보관한다', async () => {
  for (const when of ['전', '뒤']) {
    const { source, project } = await fake(when)
    write(join(project, 'Assets/A.cs'), '우회')
    if (when === '전') write(join(source, 'Assets/A.cs'), '원본의 새 코드')
    await discardCopy(when)
    if (when === '뒤') write(join(source, 'Assets/A.cs'), '원본의 새 코드')
    const r = await rebuild(when)
    assert.deepEqual([r.restored, r.leftOut], [[], ['Assets/A.cs']])
    assert.equal(read(join(project, 'Assets/A.cs')), '원본의 새 코드')
    assert.equal(read(join(r.backups[0], 'Assets/A.cs')), '우회')
  }
})

test('원본에서 옮기거나 옛 시각의 파일로 바꾼 것도 넣지 않는다', async () => {
  const moved = await fake('원본 이동')
  write(join(moved.project, 'Assets/A.cs'), '우회')
  await syncSlot(loadSlot('원본 이동'), true)
  mkdirSync(join(moved.source, 'Assets/Core'))
  for (const f of ['A.cs', 'A.cs.meta']) renameSync(join(moved.source, 'Assets', f), join(moved.source, 'Assets/Core', f))
  await discardCopy('원본 이동')
  assert.deepEqual((await rebuild('원본 이동')).leftOut, ['Assets/A.cs']) // 넣으면 같은 클래스와 GUID 가 둘이 된다
  assert.equal(existsSync(join(moved.project, 'Assets/A.cs')), false)

  const old = await fake('원본 옛 시각'), file = join(home, 'a-old.cs')
  write(join(old.project, 'Assets/A.cs'), '우회')
  write(file, '원본의 다른 코드')
  utimesSync(file, 1e9, 1e9)
  renameSync(file, join(old.source, 'Assets/A.cs'))
  await discardCopy('원본 옛 시각')
  assert.deepEqual((await rebuild('원본 옛 시각')).leftOut, ['Assets/A.cs'])
})

test('AI 에게 알리기 전에 사본을 다시 지워도 빠진 파일을 잊지 않는다', async () => {
  const { source, project } = await fake('두 번')
  write(join(project, 'Assets/A.cs'), '우회')
  await discardCopy('두 번')
  write(join(source, 'Assets/A.cs'), '원본의 새 코드')
  await rebuild('두 번')
  await discardCopy('두 번')
  assert.deepEqual((await rebuild('두 번')).leftOut, ['Assets/A.cs'])
  // 다른 파일이 또 빠지면 합친다
  write(join(project, 'Assets/한글 폴더/나 [1].cs'), '우회 2')
  await discardCopy('두 번')
  write(join(source, 'Assets/한글 폴더/나 [1].cs'), '원본의 새 코드')
  const r = await rebuild('두 번')
  assert.deepEqual([r.leftOut, r.backups.length], [['Assets/A.cs', 'Assets/한글 폴더/나 [1].cs'], 2])
})

test('같은 이름의 파일과 폴더가 바뀌어도 다시 만들 수 있다', async () => {
  const { source, project } = await fake('종류', s => write(join(s, 'Assets/Data'), '파일'))
  rmSync(join(project, 'Assets/Data'))
  write(join(project, 'Assets/Data/x.txt'), '폴더로 바꿈')
  write(join(project, 'Assets/Tmp'), '새 파일')
  await discardCopy('종류')
  write(join(source, 'Assets/Tmp/y.txt'), '원본은 폴더')
  assert.deepEqual((await rebuild('종류')).leftOut, ['Assets/Data/x.txt', 'Assets/Tmp'])
})

test('심볼릭 링크가 있는 프로젝트에서 원본을 바꾸지 않는다', async () => {
  const shared = join(home, '공용')
  write(join(shared, '폴더/Boot.cs'), '공용 코드')
  write(join(shared, '폴더/Util.cs'), '고치지 않음')
  write(join(shared, 'One.cs'), '공용 파일')
  write(join(shared, 'manifest.json'), FILES['Packages/manifest.json'])
  write(join(shared, 'ProjectSettings.asset'), FILES['ProjectSettings/ProjectSettings.asset'])
  const { project } = await fake('링크', source => {
    symlinkSync(join(shared, '폴더'), join(source, 'Assets/Shared'))
    symlinkSync(join(shared, 'One.cs'), join(source, 'Assets/One.cs'))
    for (const f of ['Packages/manifest.json', 'ProjectSettings/ProjectSettings.asset']) {
      rmSync(join(source, f))
      symlinkSync(join(shared, f.split('/')[1]), join(source, f))
    }
  })
  assert.deepEqual(await copyEdits(loadSlot('링크')), [])
  // 링크를 실제 파일로 바꿔 고친 경우
  rmSync(join(project, 'Assets/Shared'))
  cpSync(join(shared, '폴더'), join(project, 'Assets/Shared'), { recursive: true })
  write(join(project, 'Assets/Shared/Boot.cs'), '우회')
  write(join(project, 'Assets/Shared/New.cs'), '새 파일')
  rmSync(join(project, 'Assets/One.cs'))
  write(join(project, 'Assets/One.cs'), '우회')
  // 링크로 되돌리다 실패하거나, 고치지 않은 파일을 지우면 안 된다
  for (let i = 0; i < 2; i++) assert.deepEqual((await syncSlot(loadSlot('링크'), true)).kept.sort(), ['Assets/One.cs', 'Assets/Shared/Boot.cs', 'Assets/Shared/New.cs'])
  assert.equal(read(join(project, 'Assets/Shared/Util.cs')), '고치지 않음')
  await discardCopy('링크')
  const r = await rebuild('링크')
  assert.deepEqual([r.restored, r.leftOut.sort()], [['Assets/One.cs'], ['Assets/Shared/Boot.cs', 'Assets/Shared/New.cs']])
  assert.equal(read(join(r.backups[0], 'Assets/Shared/Boot.cs')), '우회')
  assert.equal(read(join(project, 'Assets/One.cs')), '우회')
  assert.deepEqual(readdirSync(join(shared, '폴더')).sort(), ['Boot.cs', 'Util.cs'])
  assert.equal(read(join(shared, '폴더/Boot.cs')), '공용 코드')
  assert.equal(read(join(shared, 'One.cs')), '공용 파일')
  assert.equal(read(join(shared, 'manifest.json')), FILES['Packages/manifest.json'])
  assert.equal(read(join(shared, 'ProjectSettings.asset')), FILES['ProjectSettings/ProjectSettings.asset'])
})

test('수정 시각이 옛날인 파일도 사본에 새로 넣은 것이면 보관한다', async () => {
  const { project } = await fake('옛 시각')
  const old = join(home, 'old.cs')
  write(old, '옛 파일')
  utimesSync(old, 1e9, 1e9)
  renameSync(old, join(project, 'Assets/Old.cs'))
  assert.deepEqual(await copyEdits(loadSlot('옛 시각')), ['Assets/Old.cs'])
})

test('폴더째 옮겨 넣은 파일도 남긴다', async () => {
  // 폴더를 mv 하면 안쪽 파일의 시각은 mtime, ctime 모두 그대로다
  const work = join(home, 'work')
  write(join(work, 'Skip.cs'), '우회')
  await later()
  const { source, project } = await fake('폴더 이동')
  renameSync(work, join(project, 'Assets/Bypass'))
  assert.deepEqual((await syncSlot(loadSlot('폴더 이동'), true)).kept, ['Assets/Bypass/Skip.cs'])
  await later()
  renameSync(join(project, 'Assets/Bypass'), join(project, 'Assets/EditorBypass'))
  assert.deepEqual((await syncSlot(loadSlot('폴더 이동'), true)).kept, ['Assets/EditorBypass/Skip.cs'])
  // 원본에서 지운 폴더는 사본에서 넣은 것이 아니다
  rmSync(join(source, 'Assets/한글 폴더'), { recursive: true })
  assert.deepEqual(await copyEdits(loadSlot('폴더 이동')), ['Assets/EditorBypass/Skip.cs'])
  assert.equal(read(join((await removeSlot('폴더 이동'))!, 'Assets/EditorBypass/Skip.cs')), '우회')
})

test('이전 버전이 만든 사본에서 고치지 않은 파일을 고친 것으로 보지 않는다', async () => {
  for (const [name, record] of [['0.1.7', undefined], ['0.2.0', '']] as const) {
    const { source, project } = await fake(name)
    const synced = join(slotDir(name), 'synced')
    if (record === undefined) rmSync(synced)
    else writeFileSync(synced, record)
    // 원본보다 나중에 만든 사본이다. 복사한 파일은 원본의 수정 시각을 그대로 가진다
    for (const root of [source, project]) for (const f of ['Assets/A.cs', 'Assets/한글 폴더/나 [1].cs']) utimesSync(join(root, f), 1e9, 1e9)
    if (record !== undefined) { await later(); writeFileSync(synced, record) }
    await later()
    write(join(source, 'Assets/A.cs'), '원본의 새 코드')
    rmSync(join(source, 'Assets/한글 폴더'), { recursive: true })
    assert.deepEqual(await copyEdits(loadSlot(name)), [])
    write(join(project, 'Assets/B.cs'), '새 파일')
    assert.deepEqual(await copyEdits(loadSlot(name)), ['Assets/B.cs'])
  }
})

test('번호가 다른 슬롯에서 고친 파일도 알린다', async () => {
  for (const n of ['게임', '게임-2', '게임-Other']) {
    write(join((await fake(n)).project, 'Assets/A.cs'), '우회')
    await removeSlot(n)
  }
  const hint = editsHint('게임', '/어딘가/게임')
  assert.ok(hint.includes('/edits/게임/') && hint.includes('/edits/게임-2/') && !hint.includes('/edits/게임-Other/'))
  assert.ok(!editsHint('게임').includes('/edits/게임-2/'))
  assert.equal(editsHint('없음', '/어딘가/없음'), '')
})

test('슬롯을 지워도 고친 파일은 보관한다', async () => {
  const { project } = await fake('지우기')
  write(join(project, 'Assets/A.cs'), '우회')
  write(join(slotDir('지우기'), 'edits/2026-01-01/Assets/B.cs'), '0.2.0 이 보관한 것')
  const backup = await removeSlot('지우기')
  assert.equal(slotExists('지우기'), false)
  assert.equal(read(join(backup!, 'Assets/A.cs')), '우회')
  assert.equal(read(join(EDITS, '지우기/2026-01-01/Assets/B.cs')), '0.2.0 이 보관한 것')
  assert.throws(() => loadSlot('지우기'), (e: Error) => e.message.includes(backup!))

  // 사본만 먼저 지운 슬롯도 같다
  write(join((await fake('지우기')).project, 'Assets/A.cs'), '우회 2')
  await discardCopy('지우기')
  assert.equal(read(join((await removeSlot('지우기'))!, 'Assets/A.cs')), '우회 2')
  // 고친 것이 없으면 보관 폴더도 만들지 않는다
  const count = readdirSync(join(EDITS, '지우기')).length
  await fake('지우기')
  assert.equal(await removeSlot('지우기'), undefined)
  assert.equal(readdirSync(join(EDITS, '지우기')).length, count)
})

test('원본이 없어졌거나 일부만 남아도 고친 파일을 보관하고 지운다', async () => {
  for (const left of ['없음', '일부']) {
    const { source, project } = await fake(left)
    write(join(project, 'Assets/B.cs'), '남기기')
    await syncSlot(loadSlot(left), true)
    rmSync(join(project, 'Assets/B.cs')) // 남기기로 한 파일을 나중에 지운 경우
    await later()
    write(join(project, 'Assets/A.cs'), '우회')
    write(join(project, 'Packages/manifest.json'), '{"사본":1}')
    if (left === '없음') rmSync(source, { recursive: true })
    else { rmSync(join(source, 'Assets'), { recursive: true }); write(join(source, 'Library/x'), '') }
    assert.equal(await editedRecently(loadSlot(left)), true)
    const backup = await removeSlot(left)
    assert.equal(read(join(backup!, 'Assets/A.cs')), '우회')
    assert.deepEqual(readdirSync(backup!), ['Assets'])
    assert.equal(existsSync(join(backup!, 'Assets/한글 폴더')), false)
  }
})

test('슬롯이 지워진 뒤 옛 사본 경로에 쓴 파일은 새로 열 때 보관한다', { skip: !existsSync('/Applications/Unity/Hub/Editor') }, async () => {
  const { source, project } = await fake('옛 경로')
  const version = readdirSync('/Applications/Unity/Hub/Editor').find(v => v.startsWith('6000.'))!
  write(join(source, 'ProjectSettings/ProjectVersion.txt'), `m_EditorVersion: ${version}\n`)
  await removeSlot('옛 경로')
  write(join(project, 'Assets/New.cs'), '새로 씀')
  assert.equal(await registerSlot(source, '옛 경로'), true)
  assert.equal(existsSync(project), false)
  assert.equal(read(join(EDITS, '옛 경로', readdirSync(join(EDITS, '옛 경로')).at(-1)!, 'Assets/New.cs')), '새로 씀')
})

test('Unity 는 20분, 사본은 2시간 뒤에 정리한다', async () => {
  await fake('타이밍')
  const used = (min: number) => { const f = join(slotDir('타이밍'), 'used'), t = Date.now() / 1000 - min * 60; write(f, ''); utimesSync(f, t, t) }
  const ask = async (min: number, editorOn: boolean, watching = false, goneMin?: number) => {
    used(min)
    return (await stopReason('타이밍', editorOn, watching, goneMin === undefined ? undefined : Date.now() - goneMin * 60_000))?.what
  }
  assert.equal(await ask(19, true), undefined)
  assert.equal(await ask(21, true), 'editor')
  assert.equal(await ask(21, true, true), undefined) // 화면을 보고 있음
  assert.equal(await ask(1, true, true, 4), 'editor') // 쓰던 세션이 끝남
  assert.equal(await ask(1, true, false, 2), undefined)
  assert.equal(await ask(119, false), undefined)
  assert.equal(await ask(119, false, false, 100), undefined) // 세션이 끝나도 사본은 2시간 동안 둔다
  assert.equal(await ask(121, false, true), 'copy') // 꺼진 화면을 열어 둔 것은 쓰는 것이 아니다
  assert.equal(await ask(121, false, false, 2), undefined) // 앱을 다시 시작하는 중일 수 있다
  assert.equal(await ask(200, true), 'editor') // 켜져 있으면 끄기부터
})

test('쓰는 중인 슬롯은 정리하지 않는다', async () => {
  rmSync(join(home, '도구/slots'), { recursive: true })
  const old = (name: string) => utimesSync(join(slotDir(name), 'used'), 1e9, 1e9)
  for (const n of ['방금 씀', '오래됨', '작업 중', '고치는 중']) { await fake(n); write(join(slotDir(n), 'used'), '') }
  for (const n of ['오래됨', '작업 중', '고치는 중']) old(n)
  write(join(slotDir('고치는 중'), 'project/Assets/A.cs'), '우회')
  // 살아 있는 rt 만 잠금을 가진 것으로 보므로, 이름에 rt.ts 가 든 프로세스를 띄운다
  const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)', 'rt.ts'], { stdio: 'ignore' })
  write(join(slotDir('작업 중'), 'rt.lock'), String(holder.pid))
  write(join(EDITS, '.DS_Store'), '') // Finder 로 연 폴더
  const removed = async (now: boolean) => (await tidy(now)).filter(t => t.removed).map(t => t.name.normalize('NFC')).sort()
  assert.deepEqual(await removed(false), ['오래됨'])
  assert.deepEqual(await removed(true), ['고치는 중', '방금 씀'])
  holder.kill()
  assert.ok(slotExists('작업 중'))
})

test('여러 프로세스가 동시에 잠가도 하나만 가진다', async () => {
  await fake('경합')
  // 각 프로세스가 잠글 때마다 다른 프로세스가 안에 있는지 본다
  const code = `
    import { existsSync, rmSync, writeFileSync } from 'node:fs'
    const { slotDir, tryLockSlot } = await import(${JSON.stringify(new URL('../src/slot.ts', import.meta.url).href)})
    const inside = slotDir('경합') + '/inside'; let held = 0, broken = 0
    for (const end = Date.now() + 1500; Date.now() < end;) {
      const unlock = await tryLockSlot('경합'); if (!unlock) continue
      held++; if (existsSync(inside)) broken++
      writeFileSync(inside, ''); await new Promise(r => setTimeout(r, 1)); rmSync(inside, { force: true }); unlock()
    }
    console.log(JSON.stringify({ held, broken })) // rt.ts`
  const results = await Promise.all([1, 2, 3].map(() => new Promise<{ held: number, broken: number }>((ok, fail) => {
    let text = '', error = ''
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], { env: process.env })
    child.stdout.on('data', d => text += d)
    child.stderr.on('data', d => error += d)
    child.on('close', c => c === 0 ? ok(JSON.parse(text)) : fail(new Error(error)))
  })))
  assert.equal(results.reduce((n, r) => n + r.broken, 0), 0)
  assert.ok(results.every(r => r.held > 0))
})

test('슬롯을 지운 뒤 푸는 잠금은 새 슬롯의 잠금을 건드리지 않는다', async () => {
  await fake('잠금')
  const unlock = (await tryLockSlot('잠금'))!
  await removeSlot('잠금')
  await fake('잠금')
  write(join(slotDir('잠금'), 'rt.lock'), '다른 rt')
  unlock()
  assert.equal(read(join(slotDir('잠금'), 'rt.lock')), '다른 rt')
})
