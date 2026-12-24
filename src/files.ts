// 도구가 쓰는 폴더, 버전, 파일 쓰기
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
export const RT_HOME = process.env.UNITY_RT_HOME ?? join(homedir(), '.unity-rt')

// 폴더를 통째로 복제하는 프로그램 (native/clone_tree.c)
export const CLONE_TREE = join(ROOT, 'native', 'clone-tree')

// 플러그인 버전. 실행 중인 뷰어, 에디터가 다른 버전으로 켜졌는지 비교한다
export const VERSION = (JSON.parse(readFileSync(join(ROOT, '.claude-plugin', 'plugin.json'), 'utf8')) as { version: string }).version

export function isNewer(a: string, b = '0.0.0'): boolean {
  return a.localeCompare(b, undefined, { numeric: true }) > 0
}

/**
 * [파일 읽기, 없으면 undefined]
 * - 다른 rt 가 언제든 지울 수 있는 파일에 쓴다. 있는지 먼저 확인해도 읽기 전에 지워질 수 있다
 */
export function readIfExists(file: string): string | undefined {
  try { return readFileSync(file, 'utf8') } catch (e) {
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
  renameSync(`${file}.${process.pid}.tmp`, file)
}
