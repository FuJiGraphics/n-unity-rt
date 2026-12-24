// 사본을 지우고 다시 만들 때 고친 파일이 남고 원본이 그대로인지. Unity 없이 가짜 프로젝트로 시험한다
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { cp } from 'node:fs/promises' // cpSync 는 Windows 의 Node 22.18 에서 한글 경로를 주면 프로세스가 죽는다 (실측)
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { after, test } from 'node:test'

const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'unity-rt-tidy-')))
process.env.UNITY_RT_HOME = join(home, '도구')
const { removePath, WINDOWS } = await import('../src/files.ts')
const { chooseSlot, markBusy, oldEditor, stopReason } = await import('../src/life.ts')
const { readMemo, writeMemo } = await import('../src/memo.ts')
const { currentProcess } = await import('../src/sys.ts')
const { assertSource, copyEdits, EDITS, editsHint, loadSlot, isStale, registerSlot, setProtected, setStale, slotDir, slotExists, slotsToReuse, syncSlot, tryLockSlot } = await import('../src/slot.ts')
const { discardCopy, editedRecently, emptyTrash, makeCopy, removeSlot, tidy } = await import('../src/tidy.ts')
after(() => removePath(home))

const write = (file: string, text: string) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text) }
const read = (file: string) => readFileSync(file, 'utf8')
const later = () => new Promise(r => setTimeout(r, 20))
const mac = { skip: WINDOWS && 'macOS 전용' }
const FILES = {
  'Assets/A.cs': 'a', 'Assets/A.cs.meta': 'guid: a', 'Assets/한글 폴더/나 [1].cs': 'b',
  'Packages/manifest.json': '{"dependencies":{"com.unity.pipeline":"1.1.0"}}', 'Packages/packages-lock.json': '{}',
  'ProjectSettings/ProjectVersion.txt': 'm_EditorVersion: 6000.3.15f1\n', 'ProjectSettings/ProjectSettings.asset': '  companyName: 회사\n  productName: 게임\n',
}

/** 원본과, 그 원본을 방금 복사한 슬롯을 만든다 */
async function fake(name: string, prepare?: (source: string) => void): Promise<{ source: string, project: string }> {
  const source = join(home, '원본', name), project = join(slotDir(name), 'project')
  removePath(source)
  for (const [p, text] of Object.entries(FILES)) write(join(source, p), text)
  prepare?.(source)
  write(join(slotDir(name), 'slot.json'), JSON.stringify({ name, source, project, editorVersion: 'v', created: false }))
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
  removePath(join(project, 'Assets/Data'))
  write(join(project, 'Assets/Data/x.txt'), '폴더로 바꿈')
  write(join(project, 'Assets/Tmp'), '새 파일')
  await discardCopy('종류')
  write(join(source, 'Assets/Tmp/y.txt'), '원본은 폴더')
  assert.deepEqual((await rebuild('종류')).leftOut, ['Assets/Data/x.txt', 'Assets/Tmp'])
})

test('심볼릭 링크가 있는 프로젝트에서 원본을 바꾸지 않는다', mac, async () => {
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
      removePath(join(source, f))
      symlinkSync(join(shared, f.split('/')[1]), join(source, f))
    }
  })
  assert.deepEqual(await copyEdits(loadSlot('링크')), [])
  // 링크를 실제 파일로 바꿔 고친 경우
  removePath(join(project, 'Assets/Shared'))
  await cp(join(shared, '폴더'), join(project, 'Assets/Shared'), { recursive: true })
  write(join(project, 'Assets/Shared/Boot.cs'), '우회')
  write(join(project, 'Assets/Shared/New.cs'), '새 파일')
  removePath(join(project, 'Assets/One.cs'))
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
  removePath(join(source, 'Assets/한글 폴더'))
  assert.deepEqual(await copyEdits(loadSlot('폴더 이동')), ['Assets/EditorBypass/Skip.cs'])
  assert.equal(read(join((await removeSlot('폴더 이동'))!, 'Assets/EditorBypass/Skip.cs')), '우회')
})

test('이전 버전이 만든 사본에서 고치지 않은 파일을 고친 것으로 보지 않는다', async () => {
  for (const [name, record] of [['0.1.7', undefined], ['0.2.0', '']] as const) {
    const { source, project } = await fake(name)
    const synced = join(slotDir(name), 'synced')
    if (record === undefined) removePath(synced)
    else writeFileSync(synced, record)
    // 원본보다 나중에 만든 사본이다. 복사한 파일은 원본의 수정 시각을 그대로 가진다
    for (const root of [source, project]) for (const f of ['Assets/A.cs', 'Assets/한글 폴더/나 [1].cs']) utimesSync(join(root, f), 1e9, 1e9)
    if (record !== undefined) { await later(); writeFileSync(synced, record) }
    await later()
    write(join(source, 'Assets/A.cs'), '원본의 새 코드')
    removePath(join(source, 'Assets/한글 폴더'))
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
  const hint = editsHint('게임', '/어딘가/게임'), kept = (n: string) => join(EDITS, n, '2')
  assert.ok(hint.includes(kept('게임')) && hint.includes(kept('게임-2')) && !hint.includes(kept('게임-Other')))
  assert.ok(!editsHint('게임').includes(kept('게임-2')))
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
    removePath(join(project, 'Assets/B.cs')) // 남기기로 한 파일을 나중에 지운 경우
    await later()
    write(join(project, 'Assets/A.cs'), '우회')
    write(join(project, 'Packages/manifest.json'), '{"사본":1}')
    if (left === '없음') removePath(source)
    else { removePath(join(source, 'Assets')); write(join(source, 'Library/x'), '') }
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

test('원본에 제품 이름이 없으면 사본마다 다른 폴더 이름을 쓴다', { skip: !existsSync('/Applications/Unity/Hub/Editor') }, async () => {
  const { source } = await fake('제품')
  const version = readdirSync('/Applications/Unity/Hub/Editor').find(v => v.startsWith('6000.'))!
  write(join(source, 'ProjectSettings/ProjectVersion.txt'), `m_EditorVersion: ${version}\n`)
  await registerSlot(source, '제품 있음')
  removePath(join(source, 'ProjectSettings/ProjectSettings.asset'))
  // Unity 가 폴더 이름을 제품 이름으로 쓰고, PlayerPrefs 가 제품 이름으로 나뉜다
  for (const n of ['제품 없음', '제품 없음 2']) await registerSlot(source, n)
  assert.deepEqual(['제품 있음', '제품 없음', '제품 없음 2'].map(n => basename(loadSlot(n).project)), ['project', 'project (unity-rt 제품 없음)', 'project (unity-rt 제품 없음 2)'])
  await makeCopy('제품 없음')
  for (const text of ['시험용 계정', '']) { writeMemo(loadSlot('제품 없음'), text); assert.equal(readMemo(loadSlot('제품 없음'))?.text ?? '', text) }
  assert.equal(existsSync(join(loadSlot('제품 없음').project, 'ProjectSettings/ProjectSettings.asset')), false)
  // 원본을 Unity 로 연 뒤에 반영하면 원본의 설정을 따른다
  write(join(source, 'ProjectSettings/ProjectSettings.asset'), '  companyName: 회사\n  productName: 게임\n')
  await syncSlot(loadSlot('제품 없음'), false)
  assert.match(read(join(loadSlot('제품 없음').project, 'ProjectSettings/ProjectSettings.asset')), /productName: 게임 \(unity-rt 제품 없음\)/)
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

/** 이미 있는 원본으로 슬롯을 하나 더 만든다 */
async function another(name: string, source: string): Promise<void> {
  write(join(slotDir(name), 'slot.json'), JSON.stringify({ name, source, project: join(slotDir(name), 'project'), editorVersion: 'v', created: false }))
  await makeCopy(name)
}
const usedAgo = (name: string, hours: number) => { const f = join(slotDir(name), 'used'), t = Date.now() / 1000 - hours * 3600; write(f, ''); utimesSync(f, t, t) }
const removed = async (now: boolean) => (await tidy(now)).filter(t => t.removed).map(t => t.name.normalize('NFC')).sort()

test('다음에 쓸 사본은 프로젝트마다 하나를 14일 동안 둔다', async () => {
  removePath(join(home, '도구/slots'))
  const { source } = await fake('게임')
  await another('게임-2', source); await another('게임-3', source)
  // 기본 이름은 가장 오래 쓰지 않았어도 남긴다. open 이 그 이름부터 고른다
  usedAgo('게임', 5); usedAgo('게임-2', 3); usedAgo('게임-3', 1)
  assert.deepEqual(slotsToReuse(realpathSync(source)), ['게임', '게임-3', '게임-2'])
  assert.deepEqual(await removed(false), ['게임-2'])
  usedAgo('게임-3', 3)
  assert.deepEqual(await removed(false), ['게임-3'])
  usedAgo('게임', 13 * 24)
  assert.deepEqual(await removed(false), [])
  usedAgo('게임', 15 * 24)
  assert.deepEqual(await removed(false), ['게임'])

  // 기본 이름이 없으면 가장 최근에 쓴 것
  await another('게임-2', source); await another('확인용', source)
  usedAgo('게임-2', 3); usedAgo('확인용', 4)
  assert.deepEqual(await removed(false), ['확인용'])
  // 원본이 없어지면 다시 쓸 일이 없다
  removePath(source)
  assert.deepEqual(await removed(false), ['게임-2'])
})

test('추가 git worktree 의 사본은 2시간만 둔다', async () => {
  removePath(join(home, '도구/slots'))
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.hooksPath=/dev/null', '-c', 'protocol.file.allow=always', ...args], { cwd, stdio: 'pipe' })
  const repo = join(home, '저장소')
  write(join(repo, 'client/a.txt'), 'a')
  git(repo, 'init', '-q'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'a')
  git(repo, 'worktree', 'add', '-q', '--detach', join(repo, '.wt/작업 1'))
  const outer = join(home, '바깥 저장소')
  mkdirSync(outer); git(outer, 'init', '-q'); git(outer, 'submodule', '--quiet', 'add', repo, 'game')
  // Unity 프로젝트가 저장소의 하위 폴더인 경우로 본다
  for (const [name, dir] of [['주 폴더', repo], ['추가 폴더', join(repo, '.wt/작업 1')], ['서브모듈', join(outer, 'game')]]) {
    const { source } = await fake(name)
    await cp(source, join(dir, 'client'), { recursive: true })
    const file = join(slotDir(name), 'slot.json')
    writeFileSync(file, JSON.stringify({ ...JSON.parse(read(file)), source: join(dir, 'client') }))
    usedAgo(name, 3)
  }
  assert.deepEqual(await removed(false), ['추가 폴더'])
  removePath(join(home, '도구/slots'))
})

test('삭제 방지를 켠 사본은 끄기 전까지 지우지 않는다', async () => {
  const { source } = await fake('보호')
  await another('다른 계정', source)
  for (const n of ['보호', '다른 계정']) { usedAgo(n, 24 * 365); await setProtected(n, true) }
  assert.deepEqual([await removed(false), await removed(true)], [[], []])
  await assert.rejects(removeSlot('보호'), /삭제 방지/)
  // 이름을 붙여 따로 보호한 사본은 이름 없이 열 때 고르지 않는다
  assert.deepEqual(slotsToReuse(realpathSync(source)), ['보호'])
  for (const n of ['보호', '다른 계정']) await setProtected(n, false)
  assert.deepEqual(await removed(false), ['다른 계정', '보호'])
})

test('지우는 중에 삭제 방지를 켜도 사본이 남는다', async () => {
  const { source, project } = await fake('겹침')
  write(join(project, 'Assets/A.cs'), '고침')
  for (const work of [() => discardCopy('겹침'), () => removeSlot('겹침')]) {
    const removing = work()
    await setProtected('겹침', true)
    await assert.rejects(removing, /삭제 방지/)
    assert.equal(loadSlot('겹침').created, true)
    assert.equal(read(join(project, 'Assets/A.cs')), '고침')
    await setProtected('겹침', false)
  }
  // 삭제 방지를 모르는 이전 버전은 폴더를 통째로 옮겨 지운다. Windows 에는 그런 버전이 없다
  if (!WINDOWS) {
    await setProtected('겹침', true)
    assert.throws(() => renameSync(slotDir('겹침'), join(home, '옮김')), /EACCES/)
    await setProtected('겹침', false)
  }
  await removeSlot('겹침')
  removePath(source)
})

test('자동으로 붙은 이름은 삭제 방지를 켜도 다음 open 이 다시 쓴다', async () => {
  removePath(join(home, '도구/slots'))
  const { source } = await fake('게임')
  await another('게임-2', source); await another('계정B', source)
  for (const n of ['게임', '게임-2', '계정B']) await setProtected(n, true)
  // 이름을 지어 연 것만 빠진다. 사용자가 따로 쓰는 것이다
  assert.deepEqual(slotsToReuse(realpathSync(source)), ['게임', '게임-2'])
  for (const n of ['게임', '게임-2', '계정B']) await setProtected(n, false)
  removePath(join(home, '도구/slots'))
})

test('켜지 못한 사본은 다음에 쓸 사본으로 남기지 않는다', async () => {
  const { source } = await fake('게임')
  usedAgo('게임', 3)
  assert.deepEqual(await removed(false), [])
  const file = join(slotDir('게임'), 'slot.json')
  writeFileSync(file, JSON.stringify({ ...JSON.parse(read(file)), failed: { at: 0, title: '', hint: '', detail: '' } }))
  assert.deepEqual(await removed(false), ['게임'])
  removePath(source)
})

test('쓰는 중인 슬롯은 정리하지 않는다', async () => {
  removePath(join(home, '도구/slots'))
  const old = (name: string) => utimesSync(join(slotDir(name), 'used'), 1e9, 1e9)
  for (const n of ['방금 씀', '오래됨', '작업 중', '고치는 중']) { await fake(n); write(join(slotDir(n), 'used'), '') }
  for (const n of ['오래됨', '작업 중', '고치는 중']) old(n)
  write(join(slotDir('고치는 중'), 'project/Assets/A.cs'), '우회')
  // 살아 있는 rt 만 잠금을 가진 것으로 보므로, 이름에 rt.ts 가 든 프로세스를 띄운다
  const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)', 'rt.ts'], { stdio: 'ignore' })
  write(join(slotDir('작업 중'), 'rt.lock'), String(holder.pid))
  write(join(EDITS, '.DS_Store'), '') // Finder 로 연 폴더
  assert.deepEqual(await removed(false), ['오래됨'])
  assert.deepEqual(await removed(true), ['고치는 중', '방금 씀'])
  holder.kill()
  assert.ok(slotExists('작업 중'))
})

// 다른 프로세스에서 실행하고, 출력한 값을 돌려준다
const elsewhere = <T>(code: string) => new Promise<T>((ok, fail) => {
  let text = '', error = ''
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { env: process.env })
  child.stdout.on('data', d => text += d)
  child.stderr.on('data', d => error += d)
  child.on('close', c => c === 0 ? ok(JSON.parse(text)) : fail(new Error(error)))
})
const module = (file: string) => JSON.stringify(new URL(`../src/${file}`, import.meta.url).href)

test('다른 프로세스가 슬롯 값을 바꾸는 동안 읽어도 실패하지 않는다', async () => {
  await fake('동시')
  const works = ['updateSlot("동시", { viewerPort: n })', 'updateSlot("동시", { editorPid: n })', 'loadSlot("동시")', 'loadSlot("동시")']
  const counts = await Promise.all(works.map(work => elsewhere<number>(`
    const { loadSlot, updateSlot } = await import(${module('slot.ts')}); let n = 0
    for (const end = Date.now() + 1500; Date.now() < end; n++) ${work}
    console.log(n)`)))
  assert.ok(counts.every(n => n > 0))
})

test('여러 프로세스가 동시에 잠가도 하나만 가진다', async () => {
  await fake('경합')
  // 각 프로세스가 잠글 때마다 다른 프로세스가 안에 있는지 본다. 한 번도 못 잠갔으면 다른 프로세스가 끝난 뒤까지 해 본다
  const code = `
    import { existsSync, writeFileSync } from 'node:fs'
    const { removePath } = await import(${module('files.ts')})
    const { slotDir, tryLockSlot } = await import(${module('slot.ts')})
    const inside = slotDir('경합') + '/inside'; let held = 0, broken = 0
    for (const end = Date.now() + 1500; Date.now() < (held ? end : end + 10_000);) {
      const unlock = await tryLockSlot('경합'); if (!unlock) continue
      held++; if (existsSync(inside)) broken++
      writeFileSync(inside, ''); await new Promise(r => setTimeout(r, 1)); removePath(inside); unlock()
    }
    console.log(JSON.stringify({ held, broken })) // rt.ts`
  const results = await Promise.all([1, 2, 3].map(() => elsewhere<{ held: number, broken: number }>(code)))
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

test('폴더 이름이 같은 다른 프로젝트의 슬롯은 쓰지 않는다', async () => {
  const { source } = await fake('같은 이름')
  assertSource('같은 이름', realpathSync(source))
  const other = join(home, '다른 곳', '같은 이름')
  await cp(source, other, { recursive: true })
  assert.throws(() => assertSource('같은 이름', realpathSync(other)), /다른 프로젝트/)
})

// ---------------- 원본 반영 ----------------

test('원본 설정 파일이 깨져 반영에 실패해도, 고친 뒤에는 최신 코드가 들어간다', async () => {
  const { source, project } = await fake('깨짐')
  const manifest = read(join(source, 'Packages/manifest.json'))
  write(join(source, 'Packages/manifest.json'), '<<<<<<< HEAD')
  write(join(source, 'Assets/A.cs'), '2판')
  await assert.rejects(syncSlot(loadSlot('깨짐'), true))
  write(join(source, 'Packages/manifest.json'), manifest)
  write(join(source, 'Assets/A.cs'), '3판')
  const r = await syncSlot(loadSlot('깨짐'), true)
  assert.deepEqual([r.changed, r.kept, read(join(project, 'Assets/A.cs'))], [['Assets/A.cs'], [], '3판'])
})

test('특수 문자가 든 이름의 고친 파일도 남긴다', async () => {
  // Windows 에서는 뒤의 네 이름을 쓸 수 없다
  const names = ['x] y.cs', 'a[1].cs', ...WINDOWS ? [] : ['back\\slash.cs', 'q?.cs', 's*.cs', 'b\\[1].cs']]
  const { project } = await fake('특수', source => { for (const n of names) write(join(source, 'Assets', n), '원본') })
  for (const n of names) write(join(project, 'Assets', n), '고친 내용')
  const r = await syncSlot(loadSlot('특수'), true)
  assert.deepEqual(r.kept.sort(), names.map(n => `Assets/${n}`).sort())
  for (const n of names) assert.equal(read(join(project, 'Assets', n)), '고친 내용', n)
})

test('읽기 전용 프로젝트도 사본을 만들고 반영한다', async () => {
  const { source, project } = await fake('읽기 전용', source => { for (const p of Object.keys(FILES)) chmodSync(join(source, p), 0o444) })
  assert.match(read(join(project, 'ProjectSettings/ProjectSettings.asset')), /unity-rt 읽기 전용/)
  // Windows 에서는 읽기 전용을 풀어 복사한다
  if (WINDOWS) write(join(project, 'Assets/한글 폴더/나 [1].cs'), '우회')
  removePath(join(source, 'Assets/A.cs'))
  write(join(source, 'Assets/A.cs'), '새 코드')
  await syncSlot(loadSlot('읽기 전용'), false)
  assert.equal(read(join(project, 'Assets/A.cs')), '새 코드')
})

test('원본의 폴더까지 읽기 전용이어도 사본에는 쓰고 지울 수 있다', mac, async () => {
  const folders = ['Assets/잠긴 폴더/안', 'Assets/잠긴 폴더', 'Assets', 'Packages', 'ProjectSettings']
  const lock = (source: string, mode: number) => { for (const f of mode & 0o200 ? folders.toReversed() : folders) chmodSync(join(source, f), mode) }
  const { source, project } = await fake('잠긴 원본', source => { write(join(source, 'Assets/잠긴 폴더/안/C.cs'), 'c'); lock(source, 0o555) })
  const writable = () => { for (const f of folders) { write(join(project, f, '새 파일.meta'), 'x'); removePath(join(project, f, '새 파일.meta')) } }
  try {
    writable()
    lock(source, 0o755)
    write(join(source, 'Assets/잠긴 폴더/안/C.cs'), '새 코드')
    write(join(source, 'Assets/잠긴 폴더/새 폴더/D.cs'), 'd')
    chmodSync(join(source, 'Assets/잠긴 폴더/새 폴더'), 0o555)
    lock(source, 0o555)
    assert.deepEqual((await syncSlot(loadSlot('잠긴 원본'), false)).changed.sort(), ['Assets/잠긴 폴더/새 폴더/D.cs', 'Assets/잠긴 폴더/안/C.cs'])
    // 반영하면 권한까지 원본을 따라간다. 폴더는 다시 쓸 수 있어야 한다
    writable()
    write(join(project, 'Assets/잠긴 폴더/새 폴더/D.cs.meta'), 'x')
    assert.deepEqual((await syncSlot(loadSlot('잠긴 원본'), false)).touched, [])
    await removeSlot('잠긴 원본')
    for (const d of readdirSync(join(process.env.UNITY_RT_HOME!, 'trash'))) removePath(join(process.env.UNITY_RT_HOME!, 'trash', d))
  } finally { chmodSync(join(source, 'Assets/잠긴 폴더/새 폴더'), 0o755); lock(source, 0o755) }
})

// 0.4.2 까지는 원본에서 읽기 전용인 폴더를 사본에도 그대로 만들었다
test('읽기 전용 폴더가 남아 있는 옛 사본에도 반영하고 지울 수 있다', mac, async () => {
  const { source, project } = await fake('옛 사본', source => { for (const f of ['묶음/안/D.cs', '잠긴 폴더/E.cs']) write(join(source, 'Assets', f), 'd') })
  for (const f of ['Assets/묶음/안', 'Assets/묶음', 'Assets/잠긴 폴더']) chmodSync(join(project, f), 0o555)
  removePath(join(source, 'Assets/묶음'))
  // 권한과 상관없는 파일은 처음에 옮겨진다. 두 번에 나눠 옮겨도 모두 한 번씩 나와야 한다
  for (const f of ['Assets/A.cs', 'Assets/잠긴 폴더/E.cs']) write(join(source, f), '바뀜')
  assert.deepEqual((await syncSlot(loadSlot('옛 사본'), false)).changed.sort(), ['Assets/A.cs', 'Assets/묶음/안/D.cs', 'Assets/잠긴 폴더/E.cs'])
  for (const f of ['Assets/A.cs', 'Assets/잠긴 폴더/E.cs']) assert.equal(read(join(project, f)), '바뀜')
  assert.equal(existsSync(join(project, 'Assets/묶음')), false)

  // 링크가 가리키는 바깥 폴더의 권한은 바꾸지 않는다
  const outside = mkdtempSync(join(tmpdir(), 'unity-rt-밖-'))
  chmodSync(outside, 0o555)
  mkdirSync(join(project, 'Library/잠김'), { recursive: true })
  symlinkSync(outside, join(project, 'Library/잠김/링크'))
  write(join(project, 'Library/잠김/파일'), 'x')
  chmodSync(join(project, 'Library/잠김'), 0o555)
  await removeSlot('옛 사본')
  await emptyTrash()
  const trash = join(process.env.UNITY_RT_HOME!, 'trash')
  for (let i = 0; i < 200 && readdirSync(trash).length > 0; i++) await later()
  assert.deepEqual(readdirSync(trash), [])
  assert.equal(statSync(outside).mode & 0o777, 0o555)
  rmdirSync(outside)
})

test('이름이 공백으로 시작하는 폴더와 파일도 반영한다', async () => {
  const { source, project } = await fake('공백')
  write(join(source, 'Assets/ 앞 공백/ a.cs'), 'a')
  assert.deepEqual((await syncSlot(loadSlot('공백'), false)).changed, ['Assets/ 앞 공백/ a.cs'])
  removePath(join(source, 'Assets/ 앞 공백'))
  assert.deepEqual((await syncSlot(loadSlot('공백'), false)).changed, ['Assets/ 앞 공백/ a.cs'])
  assert.equal(existsSync(join(project, 'Assets/ 앞 공백')), false)
})

test('상위 폴더를 가리키는 링크가 여러 개여도 끝난다', { timeout: 20_000 }, async () => {
  const { source, project } = await fake('순환', source => {
    mkdirSync(join(source, 'Packages/도구/Tools~'), { recursive: true })
    for (const n of ['가', '나', '다']) symlinkSync('..', join(source, 'Packages/도구/Tools~', n))
  })
  write(join(project, 'Assets/B.cs'), '새 파일')
  assert.deepEqual((await syncSlot(loadSlot('순환'), true)).kept, ['Assets/B.cs'])
  removePath(source)
  assert.deepEqual(await copyEdits(loadSlot('순환')), ['Assets/B.cs'])
})

// ---------------- 명령 ----------------

/** 명령을 실행하고 출력을 모두 돌려준다. Unity 를 켜기 전에 끝나는 것만 시험한다 */
function rt(...args: string[]): { ok: boolean, text: string } {
  const r = spawnSync(process.execPath, [join(import.meta.dirname, '../bin/rt.ts'), ...args], { encoding: 'utf8', timeout: 20_000 })
  return { ok: r.status === 0, text: r.stdout + r.stderr }
}

test('열다가 끊긴 사본은 원본을 반영하기 전까지 쓰지 못한다', async () => {
  await fake('끊김')
  setStale('끊김', true)
  for (const command of [['play', '끊김'], ['sync', '끊김', '--keep']]) assert.match(rt(...command).text, /먼저 열기: unity-rt open 끊김/)
  await syncSlot(loadSlot('끊김'), false)
  assert.equal(isStale('끊김'), false)
})

test('다른 세션이 이전 버전으로 켠 사본은 쓰는 세션으로 등록하지 않고 실패한다', async () => {
  const { project } = await fake('이전 버전')
  const editor = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)', project], { stdio: 'ignore' }), me = await currentProcess()
  const as = (editorRt?: string) => ({ ...loadSlot('이전 버전'), editorPid: editor.pid, editorRt })
  assert.deepEqual([await oldEditor(as('0.3.0')), await oldEditor(as()), await oldEditor(as('99.0.0'))], [true, true, false])
  write(join(slotDir('이전 버전'), 'owners', String(me.pid)), String(me.started))
  await assert.rejects(oldEditor(as('0.3.0')), /다른 세션이 쓰는 중/)
  assert.equal(await oldEditor(as('99.0.0')), false)
  editor.kill()
})

test('잘못 쓴 옵션은 Unity 를 켜기 전에 알린다', async () => {
  const { source } = await fake('옵션')
  const wrong: [string[], RegExp][] = [
    [['tap', '옵션', '시작', '--pause'], /--until 과 같이 쓴다/],
    [['key', '옵션', 'Space', '--speed', '8'], /--until 과 같이 쓴다/],
    [['play', '옵션', '--speed', 'max'], /--until 과 같이 쓴다.*unity-rt speed 8/],
    [['wait', '옵션', 'true', '--speed', '0'], /배속은/], [['speed', '옵션', '빠르게'], /배속은/], [['speed', '옵션', '-2'], /배속은/],
    [['tap', '옵션', '시작', '--hold', '0'], /0 보다 큰 초/], [['tap', '옵션', '시작', '--timeout', '십'], /0 보다 큰 초/],
    [['drag', '옵션', '시작'], /인자가 부족함/], [['step', '옵션', '0'], /1 에서 1000/], [['size', '옵션', '크게'], /1080x1920/],
    [['eval', '옵션', '--file', join(home, '없음.cs')], /파일 없음/], [['screenshot', '옵션', 'a.jpg'], /\.png/],
    [['logs', '옵션', '--level', 'info'], /log, warn, error/], [['logs', '옵션', '--grep', '['], /Invalid regular expression/],
    [['click', '옵션', '시작'], /대신: unity-rt tap/], [['open', source, '--new', '--name', '둘'], /--name 과 같이 쓰지 않는다/],
  ]
  for (const [args, message] of wrong) {
    const { ok, text } = rt(...args)
    assert.equal(ok, false, args.join(' '))
    assert.match(text, message)
  }
})

test('따로 열 때는 누가 쓰거나 켜져 있는 사본을 고르지 않는다', async () => {
  const source = realpathSync.native((await fake('따로')).source), me = await currentProcess()
  const own = (name: string) => write(join(slotDir(name), 'owners', String(me.pid)), String(me.started))
  assert.equal(await chooseSlot(source, true), '따로')
  own('따로')
  assert.equal(await chooseSlot(source, true), '따로-2')
  // 만들어 둔 것이 비어 있으면 그것을 쓴다
  const project = join(slotDir('따로-2'), 'project'), second = { name: '따로-2', source, project, editorVersion: 'v', created: true }
  write(join(slotDir('따로-2'), 'slot.json'), JSON.stringify(second))
  assert.equal(await chooseSlot(source, true), '따로-2')
  // 터미널에서 연 것은 쓰는 세션이 기록되지 않는다. 여는 중인지와 켜져 있는지로 안다
  const opening = await markBusy('따로-2')
  assert.equal(await chooseSlot(source, true), '따로-3')
  opening()
  assert.equal(await chooseSlot(source, true), '따로-2')
  const editor = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)', project], { stdio: 'ignore' })
  try {
    write(join(slotDir('따로-2'), 'slot.json'), JSON.stringify({ ...second, editorPid: editor.pid }))
    assert.equal(await chooseSlot(source, true), '따로-3')
  } finally { editor.kill() }
})

test('빈 이름으로 지우면 실패하고 아무것도 지우지 않는다', async () => {
  await fake('남길 것')
  assert.deepEqual([rt('clean', '').ok, slotExists('남길 것')], [false, true])
})

test('공식 명령에 다른 프로젝트 경로를 주지 못한다', async () => {
  await fake('경로')
  for (const args of [['--project-path=/원본'], ['--project-path', '/원본']]) assert.match(rt('unity', '경로', 'editor', 'play', ...args).text, /--project-path 는 rt 가 붙임/)
})

test('지운 사본의 메모를 보고 지운다', async () => {
  await fake('메모')
  assert.match(rt('memo', '메모', '시험용 계정 1').text, /시험용 계정 1/)
  await removeSlot('메모')
  assert.match(rt('memo', '메모').text, /시험용 계정 1/)
  assert.match(rt('memo', '메모', '다른 글').text, /지운 사본이라/)
  // 이름이 같은 다른 프로젝트의 메모까지 지우지 않는다
  const other = { name: '메모', product: '다른 회사/게임', source: '/다른 프로젝트' }
  writeMemo(other, '계정 2')
  assert.match(rt('memo', '메모', '').text, /여러 개라 지우지 않음/)
  writeMemo(other, '')
  assert.match(rt('memo', '메모', '').text, /메모 지움: 시험용 계정 1/)
  assert.match(rt('memo').text, /메모 없음/)
})
