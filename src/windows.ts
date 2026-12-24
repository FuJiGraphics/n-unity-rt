// Windows 에서 macOS 명령(ps, lsof, clone-tree, find, grep, rsync)이 하던 일
// - 경로는 모두 기준 폴더에서부터 '/' 로 나눈 것이다
import { createHash } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmdirSync, statfsSync, statSync, unlinkSync } from 'node:fs'
import { chmod, copyFile, readFile } from 'node:fs/promises'
import { release } from 'node:os'
import { dirname, join } from 'node:path'
import { isInUse, moveToTrash, removePath, rename, ROOT, RT_HOME } from './files.ts'
import { type ListenSocket, run, sleep } from './sys.ts'

const WINDIR = process.env.SystemRoot!

// 한 프로세스가 동시에 여러 번 불러도 한 번만 컴파일한다
let compiling: Promise<void> | undefined

/**
 * [도우미 프로그램 실행]
 * - native/windows.cs 를 Windows 에 들어 있는 C# 컴파일러로 컴파일해 쓴다. 처음 한 번 2초에서 4초 걸린다 (실측)
 */
async function helper(args: string[]): Promise<string> {
  const source = join(ROOT, 'native', 'windows.cs')
  const exe = join(RT_HOME, 'bin', `windows-${createHash('sha256').update(readFileSync(source)).digest('hex').slice(0, 12)}.exe`)
  if (!existsSync(exe)) await (compiling ??= compile(source, exe).finally(() => { compiling = undefined }))
  const r = await run(exe, args)
  if (!r.ok) throw new Error((r.stderr || r.error || `종료 코드 ${r.code}`).trim().split('\n').slice(0, 5).join('\n'))
  return r.stdout
}

async function compile(source: string, exe: string): Promise<void> {
  const csc = join(WINDIR, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')
  mkdirSync(dirname(exe), { recursive: true })
  const mine = exe.replace(/\.exe$/, `-${process.pid}.exe`)
  const r = await run(csc, ['/nologo', '/utf8output', '/codepage:65001', '/optimize', `/out:${mine}`, source])
  if (!r.ok) throw new Error(`Windows 도우미를 컴파일하지 못함 (${csc}): ${(r.stdout || r.error || '').trim()}`)
  // 다른 rt 가 먼저 만들었으면 그것을 쓴다. 내용은 같고, 실행 중이면 바꿀 수도 없다
  try { if (!existsSync(exe)) rename(mine, exe) } catch (e) { if (!existsSync(exe)) throw e }
  removePath(mine)
}

// ---------------- 프로세스, 포트 ----------------

export type Process = { pid: number, ppid: number, started: number, exe: string, command: string }

/** 모든 프로세스. ppid 는 부모가 살아 있을 때만 있고 아니면 0 이다 */
export async function processes(): Promise<Process[]> {
  return (await helper(['ps'])).split('\n').filter(Boolean).map(line => {
    const [pid, ppid, started, exe, command] = line.split('\t')
    return { pid: Number(pid), ppid: Number(ppid), started: Number(started), exe, command }
  })
}

export async function listening(): Promise<ListenSocket[]> {
  const r = await run(join(WINDIR, 'System32', 'netstat.exe'), ['-ano'])
  if (!r.ok) throw new Error(`열린 포트 목록(netstat)을 읽을 수 없음: ${(r.stderr || r.error || '').trim()}`)
  return parseNetstat(r.stdout)
}

// 상태 글자는 Windows 의 언어마다 다르다. 상대 포트가 0 이면 LISTEN 이다. 모든 주소로 연 것은 lsof 처럼 * 로 적는다
export function parseNetstat(text: string): ListenSocket[] {
  return [...text.matchAll(/^\s*TCP\s+(\S+):(\d+)\s+\S+:0\s+\S+\s+(\d+)\s*$/gm)]
    .map(([, addr, port, pid]) => ({ pid: Number(pid), addr: addr === '0.0.0.0' || addr === '[::]' ? '*' : addr, port: Number(port) }))
}

// ---------------- 폴더 ----------------

export type Entry = { path: string, kind: 'file' | 'folder' | 'link', readonly: boolean, size: number, time: number }

const KINDS = { f: 'file', r: 'file', d: 'folder', l: 'link' } as const

/**
 * [폴더 안의 모든 것]
 * - dirs: root 아래의 볼 폴더. '' 면 root 자체
 * - follow: 링크(심볼릭 링크, junction)를 따라가 가리키는 것을 준다. 아니면 link 로 주고 들어가지 않는다
 */
export async function tree(root: string, dirs: string[], follow: boolean): Promise<Entry[]> {
  return (await helper(['list', root, follow ? 'follow' : 'links', ...dirs])).split('\n').filter(Boolean).map(line => {
    const [kind, size, time, path] = line.split('\t')
    return { path, kind: KINDS[kind as keyof typeof KINDS], readonly: kind === 'r', size: Number(size), time: Number(time) }
  })
}

// 동시에 16개씩 처리한다. 하나라도 실패하면 진행 중인 것까지만 끝내고 실패한다
async function each<T>(items: T[], work: (item: T) => Promise<void>): Promise<void> {
  const errors: unknown[] = []
  let next = 0
  await Promise.all(Array.from({ length: 16 }, async () => {
    while (next < items.length && errors.length === 0) await work(items[next++]).catch(e => { errors.push(e) })
  }))
  if (errors.length > 0) throw errors[0]
}

/**
 * [파일 하나 복사]
 * - 수정 시각은 Windows 가 그대로 옮긴다. 읽기 전용(Perforce 등)도 옮겨지므로 푼다. 포크에서는 Unity 와 AI 가 고칠 수 있어야 한다
 */
export async function copyWritable(from: string, to: string, readonly = true): Promise<void> {
  await copyFile(from, to)
  if (readonly) await chmod(to, 0o666)
}

/**
 * [원본 Unity 가 쓰는 중일 수 있는 데이터베이스 복사]
 * - 복사하는 사이에 쓰면 앞뒤가 맞지 않는 파일이 된다. LMDB 는 새 내용을 빈자리에 먼저 쓰고, 다 쓰면 앞부분의 번호를 바꾼다.
 *   복사하기 전과 뒤의 앞부분이 같으면 그 번호의 내용은 온전하다. 같을 때까지 다시 한다
 */
async function copyDatabase(from: string, to: string): Promise<void> {
  const head = () => {
    const bytes = Buffer.alloc(64 * 1024), file = openSync(from, 'r')
    try { readSync(file, bytes) } finally { closeSync(file) }
    return bytes
  }
  for (const deadline = Date.now() + 60_000; ; await sleep(300)) {
    const before = head()
    await copyWritable(from, to)
    if (head().equals(before)) return
    if (Date.now() > deadline) throw new Error('원본 Unity 가 에셋을 임포트하는 중이라 Library 를 복사할 수 없음. 임포트가 끝난 뒤 다시 실행')
  }
}

const DATABASES = ['ArtifactDB', 'SourceAssetDB']

/**
 * [폴더를 통째로 복사]
 * - NTFS 에서는 내용을 모두 복사한다. Dev Drive(ReFS)면 Windows 11 24H2 부터 Windows 가 복제로 처리해 용량을 쓰지 않는다 (실측)
 * - 링크는 가리키는 내용을 복사한다. 포크에서 고쳐도 원본이 바뀌지 않는다
 * - 폴더에 바로 든 파일부터 한다. Library 의 데이터베이스가 그 파일이고, 거기에 적힌 결과물은 하위 폴더에 있다.
 *   순서가 반대면 복사하는 사이 생긴 결과물이 데이터베이스에만 있게 된다
 * - 복사하는 사이 원본에서 지워진 파일은 넘어간다
 * - library: Unity 가 다시 만들 수 있는 폴더인지. 원본 Unity 가 잡고 있어 읽을 수 없는 파일은 넘어가고, 잠금 파일은 가져가지 않는다
 * - 반환값: locked 잡혀 있어 넘어간 파일, long 포크에서 전체 경로가 260자를 넘는 파일
 */
export async function copyTree(from: string, to: string, library: boolean): Promise<{ locked: string[], long: string[] }> {
  const locked: string[] = []
  const copy = async (path: string, readonly: boolean) => {
    if (library && /^[^/]+-lock$/.test(path)) return
    try {
      if (library && DATABASES.includes(path)) await copyDatabase(join(from, path), join(to, path))
      else await copyWritable(join(from, path), join(to, path), readonly)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return
      if (!library || !isInUse(e)) throw e
      locked.push(path)
    }
  }
  mkdirSync(to, { recursive: true })
  const direct = readdirSync(from, { withFileTypes: true }).filter(e => e.isFile()).map(e => e.name)
  await each(direct, path => copy(path, true))
  const done = new Set(direct), rest = (await tree(from, [''], true)).filter(e => !done.has(e.path))
  for (const e of rest) if (e.kind === 'folder') mkdirSync(join(to, e.path), { recursive: true })
  await each(rest.filter(e => e.kind === 'file'), e => copy(e.path, e.readonly))
  return { locked, long: rest.map(e => join(to, e.path)).filter(p => p.length >= 260) }
}

/**
 * [복사할 공간이 있는지 확인]
 * - 도중에 모자라면 디스크가 가득 찬 채로 실패해 다른 프로그램까지 멈춘다
 * - 같은 Dev Drive(ReFS) 안의 복사는 Windows 11 24H2 부터 복제로 처리돼 공간을 쓰지 않는다. 그때는 보지 않는다
 */
export async function assertSpace(folders: string[], to: string): Promise<void> {
  const { dev } = statSync(to), build = Number(release().split('.')[2])
  if (build >= 26100 && folders.every(f => statSync(f).dev === dev) && (await helper(['format', to])).trim() === 'ReFS') return
  const need = (await Promise.all(folders.map(f => tree(f, [''], true)))).flat().reduce((sum, e) => sum + e.size, 0)
  const { bavail, bsize } = statfsSync(to), free = bavail * bsize, gb = (n: number) => (n / 1e9).toFixed(1)
  if (need > free) throw new Error(`디스크 공간이 모자람. 포크에 ${gb(need)}GB 가 필요한데 ${gb(free)}GB 남음 (${to})\n공간이 있는 드라이브의 폴더를 환경 변수 UNITY_RT_HOME 으로 지정할 수 있음`)
}

export type Change = { path: string, kind: 'copy' | 'delete' }

/**
 * [포크 폴더를 원본과 같게 만들기]
 * - 크기나 수정 시각이 다르면 바뀐 파일로 본다. Node 로 맞춘 시각은 1ms 단위라 그만큼의 차이는 같은 것으로 본다
 * - 이름은 대소문자를 구분하지 않고 비교한다. 대소문자만 바꾼 이름은 포크에 옛 이름으로 남지만 Windows 와 Unity 는 같은 파일로 본다
 * - 원본의 링크는 가리키는 내용을 옮긴다. 포크에 있는 링크는 원본에 없는 것이므로 링크만 지운다
 * - remove: 원본에 없는 것을 지울지. .meta 는 지우지 않는다 (slot.ts rsync)
 * - skip: 보지 않을 경로
 * - 반환값: 바뀐 파일. dryRun 이면 알려 주기만 한다
 */
export async function mirror(source: string, project: string, dir: string, dryRun: boolean, remove: boolean, skip: (path: string) => boolean): Promise<Change[]> {
  const [theirs, ours] = (await Promise.all([tree(source, [dir], true), tree(project, [dir], false)])).map(list => list.filter(e => !skip(e.path)))
  const byName = (list: Entry[]) => { const map = new Map(list.map(e => [e.path.toLowerCase(), e])); return (e: Entry) => map.get(e.path.toLowerCase()) }
  const want = byName(theirs), have = byName(ours)
  // 같은 이름인데 종류가 다르면 자리를 비워야 한다
  const wrong = ours.filter(e => want(e) && want(e)!.kind !== e.kind)
  const inWrong = (path: string) => wrong.some(w => w.kind === 'folder' && path.startsWith(`${w.path}/`))
  const extra = ours.filter(e => !want(e) && (inWrong(e.path) || (remove && !e.path.endsWith('.meta'))))
  const gone = [...wrong, ...extra]
  const changed = theirs.filter(e => {
    const mine = have(e)
    return e.kind === 'file' && (mine?.kind !== 'file' || mine.size !== e.size || Math.abs(mine.time - e.time) > 1)
  })
  if (!dryRun) {
    for (const e of gone) if (e.kind !== 'folder') removeFile(join(project, e.path))
    // 안쪽부터. 지우지 않은 .meta 가 남은 폴더는 그대로 둔다
    for (const e of gone.filter(e => e.kind === 'folder').reverse()) {
      try { rmdirSync(join(project, e.path)) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw error }
    }
    for (const e of theirs) if (e.kind === 'folder' && have(e)?.kind !== 'folder') mkdirSync(join(project, e.path), { recursive: true })
    await each(changed, e => replaceFile(join(source, e.path), join(project, e.path), e.readonly))
  }
  return [...gone.filter(e => e.kind !== 'folder').map(e => ({ path: e.path, kind: 'delete' as const })), ...changed.map(e => ({ path: e.path, kind: 'copy' as const }))]
}

// 포크 Unity 가 불러온 네이티브 플러그인(.dll)은 지우거나 덮어쓸 수 없지만 옮길 수는 있다
function removeFile(path: string): void {
  try { unlinkSync(path) } catch (e) {
    if (isInUse(e)) moveToTrash(path)
    // .meta 는 포크 Unity 가 먼저 지웠을 수 있다
    else if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
}

async function replaceFile(from: string, to: string, readonly: boolean): Promise<void> {
  // 편집기가 저장하는 중이면 잠깐 읽을 수 없다
  for (let i = 0; i < 10; i++) {
    try { return await copyWritable(from, to, readonly) } catch (e) { if (!isInUse(e)) throw e }
    await sleep(100)
  }
  const part = `${to}.${process.pid}.tmp`
  await copyWritable(from, part, readonly)
  if (existsSync(to)) moveToTrash(to)
  rename(part, to)
}

/**
 * [내용으로 파일 찾기]
 * - paths: 찾아볼 폴더나 파일. 링크도 따라간다. 없는 폴더와 읽을 수 없는 파일은 넘어간다 (grep 과 같다)
 * - match: 파일 이름을 받아, 내용이 맞는지 보는 함수를 준다. 볼 필요가 없는 파일이면 undefined
 * - 반환값: 맞는 파일
 */
export async function search(paths: string[], match: (name: string) => ((text: string) => boolean) | undefined): Promise<string[]> {
  const files = (await Promise.all(paths.filter(p => existsSync(p)).map(async p => statSync(p).isFile() ? [p] : (await tree(p, [''], true)).filter(e => e.kind === 'file').map(e => join(p, e.path))))).flat()
  const found: string[] = []
  await each(files.filter(f => match(f)), async f => {
    if (match(f)!(await readFile(f, 'utf8').catch(() => ''))) found.push(f)
  })
  return found
}
