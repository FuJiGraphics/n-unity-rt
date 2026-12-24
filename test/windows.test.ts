// Windows 에서만 쓰는 코드: 프로세스 목록, 뒤에서 실행, 폴더 복사와 반영, 전용 홈, 실행 파일, 기기 ID 라이브러리
import assert from 'node:assert/strict'
import { type ChildProcess, execFileSync, spawn, spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { after, test } from 'node:test'
import { pathToFileURL } from 'node:url'

const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'unity-rt-windows-')))
process.env.UNITY_RT_HOME = join(base, '도구')
const { removePath, TRASH, WINDOWS } = await import('../src/files.ts')
const { homeDir, isolatedCommand } = await import('../src/home.ts')
const { lastUsed, loadSlot, markUsed, slotDir, syncSlot } = await import('../src/slot.ts')
const { childrenOf, isAlive, processGroup, run, sleep, startDetached, terminate } = await import('../src/sys.ts')
const { discardCopy, emptyTrash, makeCopy } = await import('../src/tidy.ts')
const { copyTree, processes, tree } = await import('../src/windows.ts')

const started: ChildProcess[] = []
after(async () => {
  for (const c of started) c.kill()
  await sleep(200)
  removePath(base)
})

const windows = (name: string, work: () => Promise<void>) => test(name, { skip: !WINDOWS && 'Windows 전용', timeout: 120_000 }, work)
const write = (file: string, text: string | Buffer) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text) }
const read = (file: string) => readFileSync(file, 'utf8')
const here = (path: string) => join(import.meta.dirname, '..', path)
// 다른 스크립트의 import 에 넣을 주소
const url = (path: string) => JSON.stringify(pathToFileURL(here(path)).href)
const csc = () => join(process.env.SystemRoot!, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')
// 멈춘 명령이 테스트 전체를 붙잡지 않게 한다
const LIMIT = { encoding: 'utf8', timeout: 30_000 } as const

/** PowerShell 스크립트를 켜 두고, '준비' 를 출력할 때까지 기다린다 */
async function hold(script: string, cwd = base): Promise<ChildProcess> {
  const child = spawn('powershell', ['-NoProfile', '-Command', `$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [Text.Encoding]::UTF8; ${script}; '준비'; Start-Sleep 60`], { cwd, stdio: ['ignore', 'pipe', 'inherit'] })
  started.push(child)
  await new Promise<void>((ok, fail) => {
    child.stdout!.on('data', d => { if (String(d).includes('준비')) ok() })
    child.once('exit', code => fail(new Error(`종료 코드 ${code}`)))
  })
  return child
}

async function release(child: ChildProcess): Promise<void> {
  child.kill()
  await new Promise(r => child.once('exit', r))
}

const FILES = {
  'Assets/A.cs': 'a', 'Packages/manifest.json': '{"dependencies":{"com.unity.pipeline":"1.1.0"}}',
  'ProjectSettings/ProjectVersion.txt': 'm_EditorVersion: 6000.3.15f1\n', 'ProjectSettings/ProjectSettings.asset': '  companyName: 회사\n  productName: 게임\n',
}

/** 원본과, 그 원본을 방금 복사한 슬롯을 만든다 */
async function fake(name: string, prepare?: (source: string) => void): Promise<{ source: string, project: string }> {
  const source = join(base, '원본', name), project = join(slotDir(name), 'project')
  for (const [p, text] of Object.entries(FILES)) write(join(source, p), text)
  prepare?.(source)
  write(join(slotDir(name), 'slot.json'), JSON.stringify({ name, source, project, editorVersion: 'v', created: false }))
  await makeCopy(name)
  await sleep(20)
  return { source, project }
}

// ---------------- 프로세스 ----------------

windows('처음 쓸 때 여러 프로세스가 동시에 불러도 된다', async () => {
  const ask = `const { processes } = await import(${url('src/windows.ts')}); console.log((await Promise.all([processes(), processes()])).every(all => all.some(p => p.pid === process.pid)))`
  const replies = await Promise.all(Array.from({ length: 4 }, () => run(process.execPath, ['--input-type=module', '-e', ask], { env: { ...process.env, UNITY_RT_HOME: join(base, '처음') } })))
  assert.deepEqual(replies.map(r => r.stdout.trim() || r.stderr), ['true', 'true', 'true', 'true'])
})

windows('프로세스 목록에 부모, 시작 시각, 인자가 그대로 나온다', async () => {
  const args = ['-e', 'setTimeout(() => {}, 60000)', '한글 "인용" 인자', `${base}\\끝\\`]
  const child = spawn(process.execPath, args, { stdio: 'ignore' })
  started.push(child)
  const mine = (await processes()).find(p => p.pid === child.pid)!
  assert.deepEqual([mine.ppid, mine.exe, mine.command], [process.pid, 'node.exe', [process.execPath, ...args].join(' ')])
  assert.ok(Math.abs(mine.started - Date.now()) < 10_000)
  // Unity 는 자식에게 경로를 '/' 로 바꿔 넘긴다
  assert.equal(await isAlive(child.pid, `${base.replaceAll('\\', '/').toUpperCase()}/끝/`), true)
  child.kill()
  await sleep(300)
  assert.equal(await isAlive(child.pid, base), false)
})

windows('켜 둔 프로그램과 그 자식까지 한 묶음으로 찾는다', async () => {
  const project = join(base, '묶음')
  const child = spawn(process.execPath, ['-e', `require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)', '손자']); setTimeout(() => {}, 60000)`, '--', '-projectPath', project], { stdio: 'ignore' })
  started.push(child)
  let below: number[] = []
  for (let i = 0; i < 50 && below.length === 0; i++) { await sleep(100); below = await childrenOf(child.pid!, /손자$/) }
  assert.equal(below.length, 1)
  assert.deepEqual((await processGroup(undefined, project)).sort(), [child.pid!, ...below].sort())
  for (const pid of [child.pid!, ...below]) terminate(pid)
})

windows('뒤에서 실행한 것은 이 명령의 자식으로 보이지 않고 출력을 남긴다', async () => {
  const log = join(base, '로그.txt')
  const pid = await startDetached(process.execPath, ['-e', 'console.log("한글", process.cwd()); setTimeout(() => {}, 60000)', '뒤에서 "실행"'], { log })
  try {
    const all = await processes(), mine = all.find(p => p.pid === pid)!
    assert.ok(mine.command.endsWith('뒤에서 "실행"'))
    assert.equal(all.some(p => p.pid === mine.ppid), false)
    for (let i = 0; i < 50 && !read(log); i++) await sleep(100)
    // 켠 곳의 폴더를 물려받으면 그 폴더를 지울 수 없다
    assert.equal(read(log).trim(), `한글 ${process.env.UNITY_RT_HOME}`)
  } finally { terminate(pid) }
  await assert.rejects(startDetached(join(base, '없음.exe'), []), /실행하지 못함/)
})

windows('Git Bash, cmd, PowerShell 어디서 실행해도 부른 AI 세션을 찾고 인자를 그대로 받는다', async () => {
  const bin = join(base, '플러그인 1', 'bin'), slash = bin.replaceAll('\\', '/'), cmd = `${bin}\\unity-rt.cmd`
  for (const f of ['unity-rt', 'unity-rt.cmd']) write(join(bin, f), readFileSync(here(`bin/${f}`)))
  write(join(bin, 'rt.ts'), `import { findSession } from ${url('src/sys.ts')}
    console.log(JSON.stringify({ session: await findSession(), args: process.argv.slice(3), left: process.env.UNITY_RT_PARENT ?? '' }))`)
  const bash = resolve(execFileSync('git', ['--exec-path'], LIMIT).trim(), '../../../bin/bash.exe')
  const commands = [
    { want: 'List<int>("a b")', line: [bash, ['-c', `cd / && A=1; '${slash}/unity-rt' tap '구매 확인' 'List<int>("a b")'`]] },
    { want: 'List<int>', line: [bash, ['-c', `echo | bash -c "'${slash}/unity-rt' tap '구매 확인' 'List<int>'"`]] },
    { want: 'Find("a b") < 1', line: [`"${cmd}" tap "구매 확인" "Find(\\"a b\\") < 1"`, [], true] },
    { want: 'Find("a") < 1', line: ['powershell', ['-NoProfile', '-Command', `[Console]::OutputEncoding = [Text.Encoding]::UTF8; & '${cmd}' tap '구매 확인' 'Find(\\"a\\") < 1'`]] },
  ]
  const script = join(base, 'node_modules/@anthropic-ai/claude-code/cli.js')
  write(script, `const { spawnSync } = require('child_process')
    const run = ([cmd, args, shell]) => { const r = spawnSync(cmd, args, { shell, encoding: 'utf8', timeout: 10000 }); return r.stdout.trim() || r.stderr || String(r.error) }
    console.log(JSON.stringify({ pid: process.pid, replies: JSON.parse(process.argv[2]).map(run) }))`)
  copyFileSync(process.execPath, join(base, 'claude.exe'))
  // 실행 파일이 claude.exe 인 것과, npm 으로 설치해 node 로 도는 것
  for (const session of [join(base, 'claude.exe'), process.execPath]) {
    const r = spawnSync(session, [script, JSON.stringify(commands.map(c => c.line))], { ...LIMIT, timeout: 50_000 })
    assert.equal(r.status, 0, r.stderr)
    const { pid, replies } = JSON.parse(r.stdout) as { pid: number, replies: string[] }
    for (const [i, reply] of replies.entries()) {
      assert.match(reply, /^\{/)
      const { session, args, left } = JSON.parse(reply)
      assert.deepEqual([session?.pid, session?.name, args, left], [pid, 'claude', ['구매 확인', commands[i].want], ''], reply)
    }
  }
})

windows('지원하지 않는 Node 버전이면 실행하지 않고 알린다', async () => {
  const dir = join(base, '가짜 node'), command = (version: string) => {
    write(join(dir, 'node.cmd'), `@if "%1"=="--version" (echo ${version}) else (echo ran %2 %3)\r\n`)
    return spawnSync('cmd', ['/c', here('bin/unity-rt.cmd'), 'tap', 'a b'], { ...LIMIT, env: { ...process.env, Path: `${dir};${process.env.SystemRoot}\\System32`, PATH: `${dir};${process.env.SystemRoot}\\System32` } })
  }
  for (const v of ['v18.20.4', 'v22.9.0', 'v22.17.1']) { const r = command(v); assert.deepEqual([r.status, r.stderr.trim()], [1, '[rt] Node.js 22.18 or later is required'], v) }
  for (const v of ['v22.18.0', 'v23.0.0', 'v26.3.0']) assert.equal(command(v).stdout.trim(), 'ran tap "a b"', v)
})

// ---------------- 폴더 ----------------

windows('폴더 목록에 크기, 시각, 읽기 전용이 나오고, 링크는 고른 대로 다룬다', async () => {
  const root = join(base, '목록'), deep = `깊은/${'가'.repeat(100)}/${'나'.repeat(100)}/${'다'.repeat(100)}`
  write(join(root, 'a b.txt'), '12345'); write(join(root, `${deep}/끝.txt`), 'x'); mkdirSync(join(root, '빈 폴더'))
  write(join(root, '읽기 전용.txt'), 'r'); chmodSync(join(root, '읽기 전용.txt'), 0o444)
  write(join(base, '바깥/b.txt'), 'b'); mkdirSync(join(base, '바깥/안'))
  symlinkSync(join(base, '바깥'), join(root, '링크'), 'junction')
  symlinkSync(root, join(base, '바깥/안/되돌아옴'), 'junction')
  symlinkSync(join(base, '없는 곳'), join(root, '끊긴 링크'), 'junction')
  const all = await tree(root, [''], true), find = (path: string) => all.find(e => e.path === path)
  assert.deepEqual(find('a b.txt'), { path: 'a b.txt', kind: 'file', readonly: false, size: 5, time: Math.round(statSync(join(root, 'a b.txt')).mtimeMs) })
  assert.equal(find('읽기 전용.txt')!.readonly, true)
  assert.ok(find(`${deep}/끝.txt`))
  assert.deepEqual([find('빈 폴더')!.kind, find('링크')!.kind, find('링크/b.txt')!.kind, find('끊긴 링크')], ['folder', 'folder', 'file', undefined])
  assert.equal(all.some(e => e.path.startsWith('링크/안/되돌아옴')), false)
  assert.deepEqual((await tree(root, [''], false)).filter(e => e.kind === 'link').map(e => e.path).sort(), ['끊긴 링크', '링크'])
  assert.deepEqual((await tree(base, ['바깥'], false)).map(e => e.path).sort(), ['바깥/b.txt', '바깥/안', '바깥/안/되돌아옴'])
  await assert.rejects(tree(root, ['없는 폴더'], true), /없는 폴더/)
})

windows('원본 Unity 가 열고 있는 Library 도 복사하고, 읽을 수 없는 파일은 알려 준다', async () => {
  const from = join(base, 'Library'), open = (path: string, share: string) => `$f${share} = [IO.File]::Open('${join(from, path)}', 'Open', 'ReadWrite', '${share}')`
  write(join(from, 'ArtifactDB'), Buffer.alloc(200_000, 'a')); write(join(from, 'ArtifactDB-lock'), 'x'); write(join(from, 'Artifacts/00/a'), 'a'); write(join(from, 'Bee/잠김'), 'x')
  // LMDB 는 다른 프로그램의 읽기를 막지 않고, 파일을 메모리에 연결해 둔다
  const unity = await hold(`${open('ArtifactDB', 'ReadWrite')}; $m = [IO.MemoryMappedFiles.MemoryMappedFile]::CreateFromFile($fReadWrite, [NullString]::Value, 0, 'ReadWrite', $null, 'None', $true); $v = $m.CreateViewAccessor(); ${open('Bee/잠김', 'None')}`)
  const r = await copyTree(from, join(base, 'Library 복사'), true)
  assert.deepEqual([r.locked, r.long], [['Bee/잠김'], []])
  assert.equal(readFileSync(join(base, 'Library 복사/ArtifactDB')).equals(readFileSync(join(from, 'ArtifactDB'))), true)
  assert.deepEqual(readdirSync(join(base, 'Library 복사'), { recursive: true }).sort(), ['ArtifactDB', 'Artifacts', 'Artifacts\\00', 'Artifacts\\00\\a', 'Bee'])
  // 코드와 에셋은 빠뜨리지 않고 실패해야 한다
  await assert.rejects(copyTree(from, join(base, '에셋 복사'), false), /EBUSY|EPERM|EACCES/)
  await release(unity)
})

windows('복사하는 사이 바뀐 데이터베이스는 다시 복사한다', async () => {
  const from = join(base, '바뀌는 Library'), file = join(from, 'SourceAssetDB'), size = 40_000_000
  write(file, Buffer.alloc(size, 0))
  // LMDB 처럼 뒷부분에 내용을 쓴 다음 앞부분의 번호를 바꾸는 것을 되풀이한다
  const writer = spawn(process.execPath, ['-e', `const fs = require('fs'), f = fs.openSync(process.argv[1], 'r+'), end = Date.now() + 1500
    for (let n = 1; Date.now() < end; n = n % 250 + 1) { fs.writeSync(f, Buffer.alloc(16, n), 0, 16, ${size - 16}); fs.writeSync(f, Buffer.alloc(16, n), 0, 16, 0) }`, file], { stdio: 'ignore' })
  started.push(writer)
  await sleep(300)
  await copyTree(from, join(base, '바뀌는 복사'), true)
  // 번호를 바꾸기 전에 복사했으면 뒷부분만 하나 앞선다. 그 번호로는 읽지 않는 자리다
  const copy = readFileSync(join(base, '바뀌는 복사/SourceAssetDB')), number = copy[0]
  assert.ok([number, number % 250 + 1].includes(copy[size - 1]), `번호 ${number}, 내용 ${copy[size - 1]}`)
})

windows('링크로 넣은 폴더는 내용을 복사하므로 포크에서 고쳐도 원본이 바뀌지 않는다', async () => {
  const shared = join(base, '공용')
  write(join(shared, 'Boot.cs'), '공용 코드'); write(join(shared, 'Util.cs'), '공용')
  const { source, project } = await fake('링크', source => symlinkSync(shared, join(source, 'Assets/Shared'), 'junction'))
  write(join(project, 'Assets/Shared/Boot.cs'), '우회')
  assert.equal(read(join(shared, 'Boot.cs')), '공용 코드')
  write(join(shared, 'Util.cs'), '새 공용 코드'); write(join(shared, '안/New.cs'), '새 파일')
  const r = await syncSlot(loadSlot('링크'), true)
  assert.deepEqual([r.kept, r.changed.sort()], [['Assets/Shared/Boot.cs'], ['Assets/Shared/Util.cs', 'Assets/Shared/안/New.cs']])
  // 포크에 링크를 만들었으면 링크만 지운다
  const outside = join(base, '바깥 에셋')
  write(join(outside, 'x.txt'), 'x')
  symlinkSync(outside, join(project, 'Assets/포크 링크'), 'junction')
  await syncSlot(loadSlot('링크'), false)
  assert.deepEqual([existsSync(join(project, 'Assets/포크 링크')), read(join(outside, 'x.txt')), read(join(project, 'Assets/Shared/Boot.cs'))], [false, 'x', '공용 코드'])
  removePath(join(source, 'Assets/Shared'))
  await syncSlot(loadSlot('링크'), false)
  assert.equal(existsSync(join(project, 'Assets/Shared')), false)
  assert.deepEqual(readdirSync(shared).sort(), ['Boot.cs', 'Util.cs', '안'])
})

windows('대소문자만 바꾼 이름은 바뀐 것으로 보지 않고, 파일과 폴더가 뒤바뀐 것은 반영한다', async () => {
  const { source, project } = await fake('이름', source => { write(join(source, 'Assets/Foo.txt'), 'foo'); write(join(source, 'Assets/B/c.txt'), 'c'); write(join(source, 'Assets/D'), 'd') })
  write(join(project, 'Assets/B/c.txt.meta'), 'guid')
  const { renameSync } = await import('node:fs')
  renameSync(join(source, 'Assets/Foo.txt'), join(source, 'Assets/foo.txt'))
  assert.deepEqual((await syncSlot(loadSlot('이름'), false)).touched, [])
  removePath(join(source, 'Assets/B')); write(join(source, 'Assets/B'), '이제 파일')
  removePath(join(source, 'Assets/D')); write(join(source, 'Assets/D/e.txt'), '이제 폴더')
  await syncSlot(loadSlot('이름'), false)
  assert.deepEqual([read(join(project, 'Assets/B')), read(join(project, 'Assets/D/e.txt'))], ['이제 파일', '이제 폴더'])
  assert.deepEqual((await syncSlot(loadSlot('이름'), false)).touched, [])
})

windows('포크 Unity 가 불러온 플러그인도 바꾼다', async () => {
  const dll = readFileSync(here('agent/device-id.dll'))
  const { source, project } = await fake('플러그인', source => write(join(source, 'Assets/Plugins/a.dll'), dll))
  const unity = await hold(`Add-Type -Namespace N -Name K -MemberDefinition '[DllImport("kernel32", CharSet = CharSet.Unicode)] public static extern IntPtr LoadLibraryW(string path);'; if ([N.K]::LoadLibraryW('${join(project, 'Assets/Plugins/a.dll')}') -eq 0) { exit 1 }`)
  write(join(source, 'Assets/Plugins/a.dll'), Buffer.concat([dll, Buffer.from('새 버전')]))
  assert.deepEqual((await syncSlot(loadSlot('플러그인'), false)).changed, ['Assets/Plugins/a.dll'])
  assert.equal(readFileSync(join(project, 'Assets/Plugins/a.dll')).length, dll.length + Buffer.byteLength('새 버전'))
  removePath(join(source, 'Assets/Plugins'))
  await syncSlot(loadSlot('플러그인'), false)
  assert.equal(existsSync(join(project, 'Assets/Plugins')), false)
  await release(unity)
})

windows('다른 프로그램이 쓰는 포크는 지우지 않고 그대로 둔다', async () => {
  const { project } = await fake('사용 중')
  const user = await hold('$null', join(project, 'Assets'))
  await assert.rejects(discardCopy('사용 중'), /다른 프로그램이 쓰고 있어/)
  assert.equal(loadSlot('사용 중').created, true)
  await release(user)
  await discardCopy('사용 중')
  assert.equal(loadSlot('사용 중').created, false)
})

windows('지운 포크의 읽기 전용 파일까지 뒤에서 지우고, 쓰는 중인 것과 링크가 가리키는 곳은 두고 간다', async () => {
  const outside = join(base, '지우면 안 됨'), left = async (count: number) => { for (let i = 0; i < 100 && readdirSync(TRASH).length > count; i++) await sleep(100); return readdirSync(TRASH) }
  write(join(outside, 'x.txt'), 'x')
  write(join(TRASH, '1/a.txt'), 'a')
  const user = await hold('$null', join(TRASH, '1'))
  write(join(TRASH, '2/안/읽기 전용.txt'), 'r'); chmodSync(join(TRASH, '2/안/읽기 전용.txt'), 0o444)
  symlinkSync(outside, join(TRASH, '2/링크'), 'junction')
  await emptyTrash()
  assert.deepEqual(await left(1), ['1'])
  await release(user)
  await emptyTrash()
  assert.deepEqual([await left(0), read(join(outside, 'x.txt'))], [[], 'x'])
})

windows('쓴 시각은 다시 쓸 때마다 바뀐다', async () => {
  await fake('시각')
  markUsed('시각')
  const first = lastUsed('시각')
  await sleep(50)
  markUsed('시각')
  assert.ok(lastUsed('시각') > first)
})

// ---------------- 전용 홈 ----------------

windows('홈은 포크마다 다르고, 라이선스와 패키지 폴더만 실제 홈과 같다', async () => {
  process.env.NODE_COMPILE_CACHE = base
  const { cmd, args, env } = await isolatedCommand('하나', base, base, 'powershell', ['-NoProfile', '-Command', `[Console]::OutputEncoding = [Text.Encoding]::UTF8; foreach ($f in 'UserProfile', 'LocalApplicationData', 'ApplicationData', 'MyDocuments', 'Desktop') { [Environment]::GetFolderPath($f) }`])
  delete process.env.NODE_COMPILE_CACHE
  assert.deepEqual([args[0], env.NODE_COMPILE_CACHE, env.USERPROFILE], ['-useTestPrefs', undefined, homeDir('하나')])
  const folders = spawnSync(cmd, args.slice(1), { ...LIMIT, env }).stdout.trim().split(/\r?\n/)
  assert.deepEqual(folders.slice(1, 3), ['AppData\\Local', 'AppData\\Roaming'].map(d => join(homeDir('하나'), d)))
  for (const f of folders.slice(1)) assert.ok(existsSync(f), f)
  assert.equal(realpathSync.native(join(homeDir('하나'), 'AppData/Local/Unity')), realpathSync.native(join(homedir(), 'AppData/Local/Unity')))
  assert.deepEqual(readdirSync(join(homeDir('하나'), 'AppData/Local')).filter(f => f === 'Unity'), ['Unity'])
  assert.notEqual((await isolatedCommand('둘', base, base, 'x', [])).env.USERPROFILE, env.USERPROFILE)
})

windows('Git 은 사용자 설정을 쓰되 인증은 조회만 하고, 패키지 관리자의 설정은 켤 때마다 따라간다', async () => {
  const user = join(base, '사용자 홈'), log = join(user, 'log').replaceAll('\\', '/'), before = { ...process.env }
  write(join(user, '.gitconfig'), `[credential]\n\thelper = "!f() { echo $1 >> '${log}'; echo username=u; echo password=p-$(basename \\"$USERPROFILE\\"); }; f"\n`)
  write(join(user, '.upmconfig.toml'), '첫 설정')
  Object.assign(process.env, { USERPROFILE: user, HOME: user })
  try {
    const { env } = await isolatedCommand('셋', base, base, 'x', [])
    const ask = (what: string) => execFileSync('git', ['credential', what], { ...LIMIT, env: { ...env, GIT_TERMINAL_PROMPT: '0' }, input: 'protocol=https\nhost=example.com\n' + (what === 'fill' ? '' : 'username=u\npassword=p\n') })
    assert.match(ask('fill'), /password=p-사용자 홈/)
    ask('approve'); ask('reject')
    assert.equal(read(log), 'get\n')
    const config = join(homeDir('셋'), '.upmconfig.toml')
    assert.equal(read(config), '첫 설정')
    removePath(join(user, '.upmconfig.toml'))
    await isolatedCommand('셋', base, base, 'x', [])
    assert.equal(existsSync(config), false)
  } finally { Object.assign(process.env, { USERPROFILE: before.USERPROFILE }); if (before.HOME) process.env.HOME = before.HOME; else delete process.env.HOME }
})

// ---------------- 기기 ID ----------------

windows('기기 ID 라이브러리는 형식을 유지한 채 슬롯마다 다른 값을 만든다', async () => {
  const source = join(base, 'device.cs'), exe = join(base, 'device.exe')
  write(source, `using System; using System.Runtime.InteropServices;
    static class T {
      struct Span { public IntPtr Begin; public int Length; }
      [UnmanagedFunctionPointer(CallingConvention.Cdecl)] delegate void Get(ref Span span);
      [UnmanagedFunctionPointer(CallingConvention.Cdecl)] delegate IntPtr Lookup(IntPtr method);
      [UnmanagedFunctionPointer(CallingConvention.Cdecl)] delegate void Add(string name, IntPtr function);
      [DllImport("device-id.dll", CallingConvention = CallingConvention.Cdecl)] static extern IntPtr rt_separate(IntPtr method, string slot, Lookup lookup, Add add);
      [DllImport("device-id.dll", CallingConvention = CallingConvention.Cdecl)] static extern int rt_calls();
      static void Main(string[] args) {
        Console.OutputEncoding = new System.Text.UTF8Encoding(false);
        string name = null; IntPtr replaced = IntPtr.Zero;
        Get original = (ref Span s) => { s.Begin = Marshal.StringToHGlobalUni(args[1]); s.Length = args[1].Length; };
        Lookup lookup = m => m == (IntPtr)7 ? Marshal.GetFunctionPointerForDelegate(original) : IntPtr.Zero;
        Add add = (n, f) => { name = n; replaced = f; };
        IntPtr error = rt_separate((IntPtr)7, args[0], lookup, add);
        var span = new Span();
        ((Get)Marshal.GetDelegateForFunctionPointer(replaced, typeof(Get)))(ref span);
        Console.WriteLine(error + "|" + name + "|" + rt_calls() + "|" + Marshal.PtrToStringUni(span.Begin, span.Length));
      }
    }`)
  copyFileSync(here('agent/device-id.dll'), join(base, 'device-id.dll'))
  execFileSync(csc(), ['/nologo', '/codepage:65001', '/platform:x64', `/out:${exe}`, source], LIMIT)
  const id = 'b1946ac92492d2347c6235b4d2611184deadbeef', make = (slot: string, from = id) => execFileSync(exe, [slot, from], LIMIT).trim().split('|')
  const [error, name, calls, first] = make('Game')
  assert.deepEqual([error, name, calls], ['0', 'UnityEngine.SystemInfo::GetDeviceUniqueIdentifier_Injected', '1'])
  assert.match(first, /^[0-9a-f]{40}$/)
  assert.match(make('Game', 'ACDC11EE-34AA-끝')[3], /^[0-9A-F]{8}-[0-9A-F]{4}-끝$/)
  assert.equal(make('Game')[3], first)
  assert.equal(new Set([id, first, make('Game-2')[3], make('Game', id.replace('b', 'c'))[3]]).size, 4)
})
