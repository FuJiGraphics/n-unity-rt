// 도구가 쓰는 폴더, 버전, 파일 쓰기
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const WINDOWS = process.platform === 'win32'

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
export const RT_HOME = process.env.UNITY_RT_HOME ?? join(homedir(), '.unity-rt')

// 폴더를 통째로 복제하는 프로그램 (native/clone_tree.c)
export const CLONE_TREE = join(ROOT, 'native', 'clone-tree')

// 플러그인 버전. 실행 중인 뷰어, 에디터가 다른 버전으로 켜졌는지 비교한다
export const VERSION = (JSON.parse(readFileSync(join(ROOT, '.claude-plugin', 'plugin.json'), 'utf8')) as { version: string }).version

export function isNewer(a: string, b = '0.0.0'): boolean {
  return a.localeCompare(b, undefined, { numeric: true }) > 0
}

// Windows 에서 다른 프로그램이 파일이나 폴더를 열고 있어 나는 오류
export const isInUse = (e: unknown) => WINDOWS && ['EPERM', 'EACCES', 'EBUSY'].includes((e as NodeJS.ErrnoException).code!)

/**
 * [잠깐 막힌 파일이면 다시 하기]
 * - Windows 에서는 누가 읽고 있는 파일을 바꿀 수 없고, 지워지는 중인 파일을 읽을 수 없고, 안쪽 파일을 연 프로그램이 있는 폴더를 옮길 수 없다.
 *   다른 rt 나 백신이 잠깐 쓰는 것이면 곧 된다. 2초까지 다시 해 본다
 */
function untilFree<T>(work: () => T): T {
  for (const deadline = Date.now() + 2000; ;) {
    try { return work() } catch (e) {
      if (!isInUse(e) || Date.now() > deadline) throw e
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5)
    }
  }
}

/**
 * [파일 읽기, 없으면 undefined]
 * - 다른 rt 가 언제든 지울 수 있는 파일에 쓴다. 있는지 먼저 확인해도 읽기 전에 지워질 수 있다
 */
export function readIfExists(file: string): string | undefined {
  try { return untilFree(() => readFileSync(file, 'utf8')) } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw e
  }
}

/**
 * [파일 통째로 바꾸기]
 * - 읽는 쪽이 반쯤 쓰인 파일을 보지 않게 임시 파일에 쓰고 이름을 바꾼다
 */
export function writeAtomic(file: string, text: string): void {
  writeFileSync(`${file}.${process.pid}.tmp`, text)
  rename(`${file}.${process.pid}.tmp`, file)
}

export function rename(from: string, to: string): void {
  untilFree(() => renameSync(from, to))
}

/**
 * [파일이나 폴더 지우기]
 * - 없으면 넘어간다. 폴더면 안쪽까지, 링크면 링크만 지운다
 * - rmSync 를 직접 쓰지 않는다. Windows 의 Node 23.11 ~ 24.10 과 25.0 은 경로에 한글이 있으면 지우지 않고도 오류를 내지 않는다 (실측).
 *   하나씩 지우는 함수와 promises.rm 은 된다
 */
export function removePath(path: string): void {
  if (!WINDOWS) return rmSync(path, { recursive: true, force: true })
  try {
    const folder = untilFree(() => lstatSync(path)).isDirectory()
    if (folder) for (const f of readdirSync(path)) removePath(join(path, f))
    untilFree(() => folder ? rmdirSync(path) : unlinkSync(path))
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
}

// 큰 폴더는 지우는 데 오래 걸린다. 여기로 옮긴 뒤 뒤에서 지운다 (tidy.ts emptyTrash)
export const TRASH = join(RT_HOME, 'trash')

export function moveToTrash(path: string): void {
  mkdirSync(TRASH, { recursive: true })
  try { rename(path, join(TRASH, `${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`)) } catch (e) {
    if (isInUse(e)) throw new Error(`다른 프로그램이 쓰고 있어 지울 수 없음: ${path}\n이 폴더를 연 터미널, 탐색기, 편집기를 닫은 뒤 다시 실행`)
    throw e
  }
}
