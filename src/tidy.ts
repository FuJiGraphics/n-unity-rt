// 안 쓰는 사본 지우기. 사용자가 정리하지 않는다
// - 두는 시간은 life.ts 의 copyLife 가 정한다. 다음에 쓸 사본은 프로젝트마다 하나를 남기고, 삭제 방지를 켠 것은 지우지 않는다
// - 시간이 지나면 화면 서버가 지운다 (view.ts 의 tend)
//   1. 쓰던 세션이 살아 있음: 사본만 지운다 (discardCopy). 다시 쓰면 고친 파일까지 넣어 새로 만든다
//   2. 쓰던 세션이 모두 끝남: 슬롯을 통째로 지운다 (removeSlot)
// - 화면 서버가 이미 끝난 것은 다음에 Unity 를 켤 때 지운다 (tidy)
// - 사본에서 고친 파일은 지우기 전에 항상 보관한다
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { moveToTrash, removePath, ROOT, RT_HOME, TRASH, WINDOWS, writeAtomic } from './files.ts'
import { COPY_MS, copyExpired, copyLife, isBusy, liveOwners, waitReaders } from './life.ts'
import { findLibrary } from './library.ts'
import { backupFiles, copyEdits, copyFiles, createCopy, EDITS, isProtected, loadSlot, notFolderAbove, setKept, type Slot, slotDir, slotExists, slotNames, sourceChanges, tryLockSlot, updateSlot } from './slot.ts'
import { cacheFolder } from './home.ts'
import { findSession, isAlive, startDetached } from './sys.ts'
import { stopViewer, viewerAlive, viewerLog } from './view.ts'

const EDITS_KEEP_MS = 14 * 24 * 3600_000

// ---------------- 지우기 ----------------

/**
 * [옮겨 둔 폴더 지우기]
 * - 별도 프로세스가 지운다. 이 프로세스가 끝나도 이어진다. 중간에 끊겼거나 다른 프로그램이 쓰고 있어 못 지운 것은 다음에 지운다
 */
export async function emptyTrash(): Promise<void> {
  const left = existsSync(TRASH) ? readdirSync(TRASH).map(d => join(TRASH, d)) : []
  if (left.length === 0) return
  if (WINDOWS) await startDetached(process.execPath, ['-e', 'Promise.allSettled(process.argv.slice(1).map(d => require("fs").promises.rm(d, { recursive: true, force: true, maxRetries: 5 })))', ...left])
  // 읽기 전용 폴더 안의 것은 권한을 더한 뒤에 지워진다
  else await startDetached('sh', ['-c', 'rm -rf "$@" || { chmod -R u+w "$@"; rm -rf "$@"; }', 'sh', ...left])
}

// 사본을 지우는 동안 고친 파일을 두는 곳
// - original: 지울 때의 원본 내용 해시. 원본에 없던 파일이면 null, 그때 이미 원본이 바뀌어 있었으면 'changed'
type Saved = { path: string, original: string | null }
const savedDir = (name: string) => join(slotDir(name), 'saved')
const savedFile = (name: string) => join(slotDir(name), 'saved.json')

function readSaved(name: string): Saved[] {
  return existsSync(savedFile(name)) ? JSON.parse(readFileSync(savedFile(name), 'utf8')) as Saved[] : []
}

function originalHash(slot: Slot, path: string): string | null {
  const file = join(slot.source, path)
  return existsSync(file) && statSync(file).isFile() ? createHash('sha1').update(readFileSync(file)).digest('hex') : null
}

/**
 * [사본만 지우기]
 * - 잠금 안에서, 에디터가 꺼진 뒤에 부른다. 슬롯은 남아 다음 명령이나 화면의 다시 켜기로 이어진다
 * - 사본이 있던 자리에 안내 파일을 둔다. 사본 경로를 기억하는 AI 가 없는 폴더를 새로 만들어 파일을 쓰면,
 *   사본을 다시 만들 때 그 파일이 사라진다
 */
export async function discardCopy(name: string): Promise<void> {
  const slot = loadSlot(name)
  // 기다리는 동안 고친 파일까지 보관하도록 먼저 기다린다
  await waitReaders(name)
  const edits = await copyEdits(slot)
  removePath(savedDir(name))
  await copyFiles(edits, slot.project, savedDir(name))
  const changed = sourceChanges(slot)
  // 보관하는 사이 삭제 방지를 켰을 수 있다. 여기부터 옮길 때까지는 끊기지 않는다
  assertRemovable(name)
  writeAtomic(savedFile(name), JSON.stringify(edits.map((path): Saved => ({ path, original: changed(path) ? 'changed' : originalHash(slot, path) }))))
  // Windows 에서는 다른 프로그램이 사본의 파일을 열고 있으면 실패한다. 그때는 사본이 있는 채로 둔다
  moveToTrash(slot.project)
  updateSlot(name, { created: false, imported: undefined, lastStartMs: undefined })
  writeFileSync(slot.project, `쓰지 않아 지운 사본. 다시 만들기: unity-rt open ${name}\n고친 파일은 그대로 다시 들어감\n`)
}

/**
 * [사본을 만들고 전에 고친 파일 넣기]
 * - 잠금 안에서 부른다. 아래 파일은 넣지 않고 보관한 뒤 slot.leftOut 에 적는다
 *   1. 그사이 원본이 바뀐 파일. 넣으면 원본의 새 코드를 옛 코드로 가린다
 *   2. 심볼릭 링크 폴더 안의 파일. 쓰면 원본이 바뀐다
 *   3. 같은 이름의 파일과 폴더가 바뀐 것
 * - 반환값: 다시 넣은 파일, 알려 줄 주의할 점
 */
export async function makeCopy(name: string): Promise<{ restored: string[], warnings: string[] }> {
  const slot = loadSlot(name), saved = readSaved(name), library = await findLibrary(slot)
  let warnings: string[]
  try { warnings = await createCopy(slot, library) } finally { library?.done() }
  const blocked = (path: string) => notFolderAbove(slot.project, path) || lstatSync(join(slot.project, path), { throwIfNoEntry: false })?.isDirectory()
  const missing = saved.filter(s => blocked(s.path) || originalHash(slot, s.path) !== s.original).map(s => s.path)
  const restored = saved.map(s => s.path).filter(p => !missing.includes(p))
  await copyFiles(restored, savedDir(name), slot.project)
  setKept(name, restored)
  const backup = await backupFiles(name, missing, savedDir(name))
  // 아직 AI 에게 알리지 않은 것이 있으면 합친다. 사용자가 화면에서만 켜고 끄면 여러 번 쌓일 수 있다
  const { paths = [], backups = [] } = slot.leftOut ?? {}
  updateSlot(name, { created: true, imported: undefined, ...backup ? { leftOut: { paths: [...new Set([...paths, ...missing])], backups: [...backups, backup] } } : {} })
  clearSaved(name)
  return { restored, warnings }
}

/**
 * [다시 넣을 파일을 보관 폴더로 옮기기]
 * - 잠금 안에서 부른다. 다른 세션이 고친 파일을 새 세션의 사본에 넣지 않을 때 쓴다
 */
export async function archiveSaved(name: string): Promise<string | undefined> {
  const backup = await backupFiles(name, readSaved(name).map(s => s.path), savedDir(name))
  clearSaved(name)
  return backup
}

function clearSaved(name: string): void {
  removePath(savedFile(name))
  removePath(savedDir(name))
}

export function assertRemovable(name: string): void {
  if (isProtected(name)) throw new Error(`삭제 방지가 켜져 있어 지우지 않음: ${name}. 끄기: unity-rt unprotect ${name}`)
}

/**
 * [슬롯을 통째로 지우기]
 * - 잠금 안에서, 에디터가 꺼진 뒤에 부른다. 로그인 정보와 게임 저장 파일은 이름별로 남는다 (작고, 다시 로그인하지 않아도 된다)
 * - 반환값: 사본에서 고친 파일을 보관한 폴더
 */
export async function removeSlot(name: string): Promise<string | undefined> {
  assertRemovable(name)
  const slot = loadSlot(name)
  await waitReaders(name)
  const backup = slot.created ? await backupFiles(name, await copyEdits(slot), slot.project) : await archiveSaved(name)
  // 0.2.0 은 sync 로 되돌린 파일을 슬롯 폴더 안에 보관했다
  const old = join(slotDir(name), 'edits')
  if (existsSync(old)) {
    mkdirSync(join(EDITS, name), { recursive: true })
    for (const d of readdirSync(old)) renameSync(join(old, d), join(EDITS, name, d))
  }
  // 보관하는 사이 화면에서 삭제 방지를 켰을 수 있다
  assertRemovable(name)
  moveToTrash(slotDir(name))
  removePath(viewerLog(name))
  // 내려받은 에셋 번들 등 다시 만들 수 있고 큰 것만 지운다
  const caches = cacheFolder(slot)
  // Windows 에서는 RT_HOME 과 다른 디스크에 있을 수 있어 옮기지 못한다
  if (WINDOWS) await rm(caches, { recursive: true, force: true, maxRetries: 5 })
  else if (existsSync(caches)) moveToTrash(caches)
  return backup
}

/**
 * [사본 파일을 고치는 중인지]
 * - AI 가 rt 명령 없이 사본 파일만 고치고 있을 수 있다
 */
export async function editedRecently(slot: Slot): Promise<boolean> {
  return (await copyEdits(slot)).some(p => Date.now() - statSync(join(slot.project, p)).ctimeMs < COPY_MS)
}

// ---------------- 남은 것 모두 정리 ----------------

export type Tidied = { name: string, removed: boolean, why?: string, backup?: string }

/**
 * [슬롯 하나 정리]
 * - 쓰는 세션이 있거나, 켜져 있거나, 명령이 도는 중이면 두고 이유를 돌려준다
 * - now 가 아니면(자동) 화면 서버가 살아 있는 슬롯은 그 서버에 맡기고, 두는 시간(copyLife)이 지난 것만 지운다
 * - 반환값: 다른 프로세스가 먼저 지웠으면 undefined
 */
async function tidySlot(name: string, now: boolean): Promise<Tidied | undefined> {
  let unlock: (() => void) | undefined
  try {
    unlock = await tryLockSlot(name)
    if (!unlock) return { name, removed: false, why: '다른 작업이 진행 중' }
    const slot = loadSlot(name), me = await findSession()
    const [on, viewer, owners, busy] = await Promise.all([isAlive(slot.editorPid, slot.project), viewerAlive(slot), liveOwners(name), isBusy(name)])
    if (on || busy) return { name, removed: false, why: '켜져 있음' }
    if (isProtected(name)) return { name, removed: false, why: '삭제 방지가 켜져 있음' }
    const idle = copyExpired(slot) && !await editedRecently(slot)
    if (owners.length > 0) {
      if (!viewer && idle && slot.created) {
        await discardCopy(name)
        return { name, removed: false, why: '쓰는 세션이 있어 사본만 지움. 다시 쓰면 새로 만듦' }
      }
      return { name, removed: false, why: owners.some(o => o.pid === me?.pid) ? `이 세션이 쓰는 중. 지우기: unity-rt clean ${name}` : '다른 세션이 쓰는 중' }
    }
    if (!now && (viewer || !idle)) return { name, removed: false, why: copyLife(slot) > COPY_MS ? '다음에 쓸 사본이라 남겨 둠' : '곧 자동으로 지워짐' }
    await stopViewer(slot)
    return { name, removed: true, backup: await removeSlot(name) }
  } catch (e) {
    return slotExists(name) ? { name, removed: false, why: (e as Error).message } : undefined
  } finally { unlock?.() }
}

export async function tidy(now: boolean): Promise<Tidied[]> {
  const done: Tidied[] = []
  for (const name of slotNames()) {
    const r = await tidySlot(name, now)
    if (r) done.push(r)
  }
  await emptyTrash()
  clearOldEdits()
  return done
}

/**
 * [오래된 보관 폴더 지우기]
 * - 사용자가 Finder 로 열면 .DS_Store 가 생긴다. 폴더만 본다
 * - 두 프로세스가 같이 지울 수 있어 이미 없는 것은 넘어간다
 */
function clearOldEdits(): void {
  const folders = (dir: string) => existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => join(dir, e.name)) : []
  for (const d of folders(EDITS).flatMap(folders)) if (Date.now() - (statSync(d, { throwIfNoEntry: false })?.ctimeMs ?? Infinity) > EDITS_KEEP_MS) removePath(d)
}

/**
 * [뒤에서 정리]
 * - Unity 를 켤 때마다 부른다. 켜는 것을 늦추지 않게 별도 프로세스로 실행한다
 */
export async function tidyInBackground(): Promise<void> {
  const log = join(RT_HOME, 'tidy.log')
  writeFileSync(log, '')
  await startDetached(process.execPath, [join(ROOT, 'bin', 'rt.ts'), 'tidy'], { log })
}
