// 슬롯: 원본 프로젝트의 APFS clone 사본 + 그 사본을 연 batchmode 에디터
// 원본 프로젝트는 읽기만 한다. pipeline 패키지는 사본에만 설치한다.
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { editorAppPath, editorBinary, projectEditorVersion, unity } from './unity.ts'

export const RT_HOME = process.env.UNITY_RT_HOME ?? join(homedir(), '.unity-rt')
const SLOTS = join(RT_HOME, 'slots')

// 사본에 가져갈 폴더. Temp, Logs, .git 은 가져가지 않는다
const CLONE_DIRS = ['Assets', 'Packages', 'ProjectSettings', 'Library', 'UserSettings']
// 원본 에디터의 실행 흔적. 남아 있으면 사본 에디터가 원본 에디터와 포트, 잠금을 다툰다
const STALE_FILES = ['Library/EditorInstance.json', 'Library/ilpp.pid', 'Library/Pipeline/.unity-pipeline-port']

export type Slot = {
  name: string
  source: string
  project: string
  editorVersion: string
  editorPid?: number
  agentPort?: number
}

export function slotDir(name: string): string {
  return join(SLOTS, name)
}

export function loadSlot(name: string): Slot {
  const file = join(slotDir(name), 'slot.json')
  if (!existsSync(file)) throw new Error(`슬롯 없음: ${name}`)
  return JSON.parse(readFileSync(file, 'utf8'))
}

export function saveSlot(slot: Slot): void {
  writeFileSync(join(slotDir(slot.name), 'slot.json'), JSON.stringify(slot, null, 2))
}

/**
 * [슬롯 사본 만들기]
 * - 이미 있으면 그대로 쓴다 (다시 만들려면 down --rm)
 * - 원본과 같은 볼륨이어야 한다. 다른 볼륨이면 clone 이 아니라 전체 복사가 되어 수 GB 를 쓰므로 거부
 */
export function createSlot(sourcePath: string, name?: string): Slot {
  const source = resolve(sourcePath)
  const editorVersion = projectEditorVersion(source)
  const slotName = name ?? basename(source)
  const dir = slotDir(slotName)
  const project = join(dir, 'project')

  if (existsSync(join(dir, 'slot.json'))) {
    const existing = loadSlot(slotName)
    if (existing.source !== source) throw new Error(`슬롯 ${slotName} 은 다른 원본(${existing.source})의 사본`)
    return existing
  }

  mkdirSync(project, { recursive: true })
  if (statSync(source).dev !== statSync(dir).dev)
    throw new Error(`원본과 슬롯 폴더(${RT_HOME})가 다른 볼륨. UNITY_RT_HOME 을 원본과 같은 볼륨으로 지정`)

  for (const d of CLONE_DIRS) {
    if (!existsSync(join(source, d))) continue
    execFileSync('cp', ['-c', '-R', join(source, d), join(project, d)])
  }
  for (const f of STALE_FILES) rmSync(join(project, f), { force: true })

  const manifest = readFileSync(join(project, 'Packages', 'manifest.json'), 'utf8')
  if (!manifest.includes('"com.unity.pipeline"')) {
    const r = unity(['pipeline', 'install', '--project-path', project], 120_000)
    if (!r.ok) throw new Error(`pipeline 설치 실패: ${(r.stderr || r.stdout).trim()}`)
  }

  const slot: Slot = { name: slotName, source, project, editorVersion }
  saveSlot(slot)
  return slot
}

export function isAlive(pid: number | undefined, project: string): boolean {
  if (!pid) return false
  const r = spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' })
  // pid 재사용 대비: 명령줄에 이 슬롯 경로가 있어야 우리 에디터
  return r.status === 0 && r.stdout.includes(project)
}

/**
 * [슬롯 에디터 실행]
 * - 창 없는 batchmode, -quit 없이 상주. -nographics 는 쓰지 않는다 (카메라 렌더에서 에디터가 죽음, 실측)
 * - Pipeline 서버가 ready 가 될 때까지 기다린다
 */
export function startEditor(slot: Slot): Slot {
  if (isAlive(slot.editorPid, slot.project)) return slot
  const bin = editorBinary(editorAppPath(slot.editorVersion))
  const log = join(slotDir(slot.name), 'editor.log')
  const child = spawn(bin, ['-batchmode', '-projectPath', slot.project, '-logFile', log], { detached: true, stdio: 'ignore' })
  child.unref()
  slot.editorPid = child.pid
  saveSlot(slot)

  const r = unity(['status', '--until-ready', '--project-path', slot.project, '--format', 'json'], 600_000)
  if (!r.ok) throw new Error(`에디터 준비 실패 (exit ${r.code}). 로그: ${log}\n${(r.stderr || r.stdout).trim()}`)
  return slot
}

/**
 * [슬롯 에디터 종료, 사본 삭제]
 * - 이 슬롯이 띄운 에디터만 종료한다
 */
export function stopSlot(name: string, remove: boolean): void {
  const slot = loadSlot(name)
  if (isAlive(slot.editorPid, slot.project)) process.kill(slot.editorPid!, 'SIGTERM')
  slot.editorPid = undefined
  slot.agentPort = undefined
  if (remove) rmSync(slotDir(name), { recursive: true, force: true })
  else saveSlot(slot)
}
