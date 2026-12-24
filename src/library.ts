// 새 사본의 Library(임포트와 컴파일 결과)를 가져올 곳. 처음부터 만들면 큰 프로젝트에서 수십 분이 걸린다
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { askAgent, isCalm } from './agent.ts'
import { markReading } from './life.ts'
import { lastUsed, loadSlot, type Slot, slotNames, syncedAt, tryLockSlot } from './slot.ts'
import { isAlive, sleep } from './sys.ts'
import { projectEditorVersion } from './unity.ts'
import { siblingProjects } from './worktree.ts'

// copy: 다른 사본인지. 사본이면 패키지 설정도 같이 가져온다. done: 다 가져온 뒤에 부른다
export type LibrarySource = { project: string, copy: boolean, done: () => void }

// 이보다 오래전에 원본과 맞춘 사본이면 원본에서 가져온다. 그사이 바뀐 에셋을 다시 임포트하는 시간이 컴파일을 아끼는 시간보다 길 수 있다
const FRESH_MS = 24 * 3600_000

const hasLibrary = (project: string) => existsSync(join(project, 'Library', 'ArtifactDB'))
// 다른 작업 폴더는 이 도구가 지원하지 않는 버전일 수도 있어, 버전을 해석하지 않고 내용만 비교한다
const versionFile = (project: string) => readFileSync(join(project, 'ProjectSettings', 'ProjectVersion.txt'), 'utf8')

/**
 * [빌드 설정이 같은지]
 * - 고른 플랫폼(Android 등)이 다르면 컴파일과 텍스처가 모두 달라진다. 플랫폼은 Library 의 이 파일에만 있다
 */
function sameBuildSettings(a: string, b: string): boolean {
  const [x, y] = [a, b].map(p => join(p, 'Library', 'EditorUserBuildSettings.asset')).map(f => existsSync(f) ? readFileSync(f) : Buffer.alloc(0))
  return x.equals(y)
}

/**
 * [Library 를 가져올 곳 고르기]
 * 1. 같은 프로젝트를 연 다른 사본. 사본에 맞게 이미 컴파일돼 있어 다시 컴파일하지 않는다.
 *    맞춘 지 오래됐거나 그사이 원본의 빌드 설정이 바뀌었으면, 원본에 Library 가 없을 때만 쓴다
 * 2. 원본
 * 3. 원본에 없으면(git worktree 로 막 만든 폴더 등) 같은 저장소의 다른 작업 폴더. 그 폴더를 연 사본이 먼저다.
 *    파일 시각이 달라도 내용이 같으면 Unity 는 다시 임포트하지 않는다 (실측)
 * - 1, 3 은 Unity 버전이 같을 때만 쓴다. 다르면 모두 다시 임포트해야 한다
 * - 반환값: 어디에도 없으면 undefined. Unity 가 처음부터 만든다
 */
export async function findLibrary(slot: Slot): Promise<LibrarySource | undefined> {
  const version = projectEditorVersion(slot.source)
  const own = await readyCopy(slot.name, version, s => s.source === slot.source)
  if (own) return own
  const original = { project: slot.source, copy: false, done: () => {} }
  if (hasLibrary(slot.source)) return original
  const siblings = siblingProjects(slot.source).filter(p => versionFile(p) === versionFile(slot.source))
  const sibling = await readyCopy(slot.name, version, s => siblings.includes(s.source))
  if (sibling) return sibling
  const newest = siblings.filter(hasLibrary).sort((a, b) => statSync(join(b, 'Library', 'ArtifactDB')).mtimeMs - statSync(join(a, 'Library', 'ArtifactDB')).mtimeMs)[0]
  if (newest) return { ...original, project: newest }
  return existsSync(join(slot.source, 'Library')) ? original : undefined
}

/**
 * [처음 켜기가 끝난 다른 사본]
 * - 마지막으로 켜지 못한 것(Library 가 깨졌을 수 있다)과, 임포트나 컴파일 중인 것은 뺀다. 버전은 Library 를 만든 Unity 의 것을 본다. 프로젝트 파일의 버전은 반영만 해도 바뀐다
 * - 가져오는 동안 지워지거나 바뀌지 않게, 그 사본의 잠금 안에서 확인하고 읽는 중으로 표시한다
 */
async function readyCopy(name: string, version: string, from: (s: Slot) => boolean): Promise<LibrarySource | undefined> {
  const current = (s: Slot) => !hasLibrary(s.source) || (Date.now() - syncedAt(s) < FRESH_MS && sameBuildSettings(s.project, s.source))
  const usable = (s: Slot) => s.name !== name && s.created && !!s.imported && !s.starting && !s.failed && s.editorVersion === version && hasLibrary(s.project) && from(s) && current(s)
  for (const name of slotNames().filter(n => usable(loadSlot(n))).sort((a, b) => lastUsed(b) - lastUsed(a))) {
    const unlock = await lockSoon(name)
    if (!unlock) continue
    try {
      const copy = loadSlot(name)
      if (!usable(copy)) continue
      if (await isAlive(copy.editorPid, copy.project)) { const r = await askAgent(copy); if (r.kind !== 'ok' || !isCalm(r.state)) continue }
      return { project: copy.project, copy: true, done: await markReading(name) }
    } finally { unlock() }
  }
  return undefined
}

// 2초 안에 잠그지 못하면 켜거나 지우는 중이다. 그사이 지워졌으면 tryLockSlot 이 실패한다
async function lockSoon(name: string): Promise<(() => void) | undefined> {
  for (let i = 0; i < 20; i++) {
    const unlock = await tryLockSlot(name).catch(() => undefined)
    if (unlock) return unlock
    await sleep(100)
  }
  return undefined
}
