// 슬롯: 원본 프로젝트의 APFS clone 사본 + 그 사본을 연 batchmode 에디터
// 원본 프로젝트는 읽기만 한다. pipeline 패키지는 사본에만 설치한다.
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { freePort, listeners } from './net.ts'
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
  viewerPid?: number
  viewerPort?: number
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
 * [슬롯 잠금]
 * - 같은 슬롯에 up, sync, down, inject 가 동시에 돌지 않게 한다 (여러 AI 세션이 같은 슬롯을 쓰는 경우)
 * - 잠금 파일에 pid 를 쓴다. 그 pid 가 살아 있는 rt 가 아니면 남은 잠금으로 보고 가져온다
 * - 반환값: 잠금 해제 함수
 */
export function lockSlot(name: string): () => void {
  const dir = slotDir(name)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'rt.lock')
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(file, String(process.pid), { flag: 'wx' })
      return () => rmSync(file, { force: true })
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
      const owner = Number(readFileSync(file, 'utf8'))
      if (isAlive(owner, 'rt.ts')) throw new Error(`슬롯 ${name} 을 다른 rt 가 사용 중 (pid ${owner}). 끝난 뒤 다시 실행`)
      rmSync(file, { force: true })
    }
  }
  throw new Error(`슬롯 ${name} 잠금 실패`)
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
  isolateProduct(slot)
  saveSlot(slot)
  return slot
}

/**
 * [우리가 띄운 프로세스인지]
 * - pid 재사용 대비: 명령줄에 marker(슬롯 경로, 뷰어 인자)가 있어야 우리 프로세스
 */
export function isAlive(pid: number | undefined, marker: string): boolean {
  if (!pid) return false
  const r = spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' })
  return r.status === 0 && r.stdout.includes(marker)
}

export function viewerMarker(name: string): string {
  return `rt.ts view ${name} --port`
}

const PIPELINE_CONFIG = 'UserSettings/Packages/com.unity.pipeline/EditorPipelineConfig.json'
const PIPELINE_PORT_FILE = 'Library/Pipeline/.unity-pipeline-port'

/**
 * [사본 Pipeline 서버 포트 고정]
 * - 자동 배정(7800-7849)을 쓰면 사용자 에디터의 포트를 가릴 수 있다
 *   (예: 사용자 에디터가 *:7800, 사본이 127.0.0.1:7800 을 열면 127.0.0.1:7800 접속이 사본으로 간다. 2026-12-18 실제 발생)
 * - 그래서 OS 가 준 임시 포트를 m_Port 로 지정한다. 다른 설정 값은 유지한다
 */
async function pinPipelinePort(project: string): Promise<number> {
  const file = join(project, PIPELINE_CONFIG)
  const config = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {}
  config.m_Port = await freePort()
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(config, null, 4))
  return config.m_Port
}

/**
 * [사본 Pipeline 포트를 사본 에디터 혼자 쓰는지 확인]
 * - 포트 파일의 pid 가 사본 에디터이고, 그 포트를 LISTEN 하는 다른 프로세스가 없어야 한다
 * - 어기면 사본 에디터를 끄고 실패. 사용자 에디터 연결을 가리는 상태로 두지 않는다
 */
export function verifyPipelinePort(slot: Slot): number {
  const info = JSON.parse(readFileSync(join(slot.project, PIPELINE_PORT_FILE), 'utf8')) as { pid: number, port: number }
  const others = listeners(info.port).filter(p => p !== slot.editorPid)
  if (info.pid === slot.editorPid && others.length === 0) return info.port
  if (isAlive(slot.editorPid, slot.project)) process.kill(slot.editorPid!, 'SIGTERM')
  throw new Error(`사본 Pipeline 포트 ${info.port} 충돌 (포트 파일 pid ${info.pid}, 같은 포트를 연 다른 pid ${others.join(', ') || '없음'}). 다른 에디터 연결을 가릴 수 있어 사본 에디터를 종료함`)
}

/**
 * [슬롯 에디터 실행]
 * - 창 없는 batchmode, -quit 없이 상주. -nographics 는 쓰지 않는다 (카메라 렌더에서 에디터가 죽음, 실측)
 * - Pipeline 포트를 임시 포트로 고정하고, ready 후 혼자 쓰는지 확인한다
 */
export async function startEditor(slot: Slot): Promise<Slot> {
  if (isAlive(slot.editorPid, slot.project)) {
    verifyPipelinePort(slot)
    return slot
  }
  // 이 기능 전에 만든 사본도 에디터를 띄우기 전에 분리한다
  isolateProduct(slot)
  const port = await pinPipelinePort(slot.project)
  rmSync(join(slot.project, PIPELINE_PORT_FILE), { force: true })
  const bin = editorBinary(editorAppPath(slot.editorVersion))
  const log = join(slotDir(slot.name), 'editor.log')
  const child = spawn(bin, ['-batchmode', '-projectPath', slot.project, '-logFile', log], { detached: true, stdio: 'ignore' })
  child.unref()
  slot.editorPid = child.pid
  saveSlot(slot)

  const r = unity(['status', '--until-ready', '--project-path', slot.project, '--format', 'json'], 600_000)
  if (!r.ok) throw new Error(`에디터 준비 실패 (exit ${r.code}). 로그: ${log}\n${(r.stderr || r.stdout).trim()}`)
  const actual = verifyPipelinePort(slot)
  // 지정한 포트를 읽지 않는 pipeline 버전이면 자동 배정 포트로 뜬다. 혼자 쓰는 것은 위에서 확인했으므로 알리기만 한다
  if (actual !== port) console.log(`[rt] 주의: 이 pipeline 버전은 지정 포트(${port})를 쓰지 않고 ${actual} 을 씀`)
  return slot
}

const PROJECT_SETTINGS = 'ProjectSettings/ProjectSettings.asset'
const PRODUCT_SUFFIX = ' (rt)'

/**
 * [사본 로컬 데이터를 원본과 분리]
 * - 에디터의 PlayerPrefs(~/Library/Preferences/unity.<회사>.<제품>.plist)와 persistentDataPath 는
 *   회사 이름, 제품 이름으로 정해진다. 사본도 같은 이름이면 원본 에디터와 로그인 정보, 저장 파일을 같이 쓴다
 * - 원본 ProjectSettings.asset 의 productName 에 PRODUCT_SUFFIX 를 붙여 사본에 쓴다. 다른 줄은 원본 그대로
 * - 반환값: 사본 파일을 바꿨으면 true
 */
function isolateProduct(slot: Slot): boolean {
  const src = readFileSync(join(slot.source, PROJECT_SETTINGS), 'utf8')
  const m = src.match(/^(\s*productName: )(.*)$/m)
  if (!m) throw new Error(`${PROJECT_SETTINGS} 에 productName 없음`)
  const value = m[2].trimEnd()
  const quoted = /^(['"]).*\1$/.test(value)
  const isolated = quoted ? value.slice(0, -1) + PRODUCT_SUFFIX + value.slice(-1) : value + PRODUCT_SUFFIX
  const text = src.replace(m[0], m[1] + isolated)
  const dst = join(slot.project, PROJECT_SETTINGS)
  if (existsSync(dst) && readFileSync(dst, 'utf8') === text) return false
  writeFileSync(dst, text)
  return true
}

// 원본 변경을 사본에 반영할 폴더. Library 는 사본 에디터 것이므로 가져오지 않는다
const SYNC_DIRS = ['Assets', 'Packages', 'ProjectSettings']
const PIPELINE = 'com.unity.pipeline'

/**
 * [원본 변경을 사본에 반영]
 * - rsync -a 로 바뀐 파일만 복사한다. 수정 시각을 그대로 옮겨야 Unity 가 바뀐 파일만 다시 임포트한다
 * - --delete 라서 사본에만 있는 파일(임시 테스트 코드 등)은 지워진다
 * - manifest.json 은 원본 내용에 사본의 pipeline 항목만 더해 쓴다. 통째로 덮으면 pipeline 이 빠져 CLI 연결이 끊긴다
 * - packages-lock.json 은 사본 에디터가 다시 만든다
 * - 반환값: 바뀐 파일 경로 목록 (사본 기준 상대 경로)
 */
export function syncSlot(slot: Slot): string[] {
  const changed: string[] = []
  for (const d of SYNC_DIRS) {
    if (!existsSync(join(slot.source, d))) continue
    // .meta 는 지우지 않는다. 원본 에디터가 아직 안 만든 .meta 를 사본 에디터가 만들었을 수 있고, 지우면 매번 다시 임포트한다
    // 자산이 지워져 남은 .meta 는 Unity 가 refresh 때 지운다
    const args = ['-a', '--delete', '--filter', 'P *.meta', '--itemize-changes']
    if (d === 'Packages') args.push('--exclude', '/manifest.json', '--exclude', '/packages-lock.json')
    if (d === 'ProjectSettings') args.push('--exclude', '/ProjectSettings.asset')
    const out = execFileSync('rsync', [...args, `${join(slot.source, d)}/`, `${join(slot.project, d)}/`], { encoding: 'utf8' })
    for (const line of out.split('\n')) {
      // itemize 형식: "<변경 플래그> <경로>". 디렉터리 시각만 바뀐 줄(.d)은 뺀다
      const m = line.match(/^(\S+)\s+(.+)$/)
      if (m && !m[1].startsWith('.d')) changed.push(join(d, m[2]))
    }
  }

  const slotManifestPath = join(slot.project, 'Packages', 'manifest.json')
  const slotManifest = JSON.parse(readFileSync(slotManifestPath, 'utf8'))
  const merged = JSON.parse(readFileSync(join(slot.source, 'Packages', 'manifest.json'), 'utf8'))
  merged.dependencies[PIPELINE] = slotManifest.dependencies[PIPELINE]
  const text = JSON.stringify(merged, null, 2) + '\n'
  if (text !== readFileSync(slotManifestPath, 'utf8')) {
    writeFileSync(slotManifestPath, text)
    changed.push('Packages/manifest.json')
  }
  if (isolateProduct(slot)) changed.push(PROJECT_SETTINGS)
  return changed
}

/**
 * [슬롯 에디터 종료, 사본 삭제]
 * - 이 슬롯이 띄운 에디터만 종료한다
 */
export function stopSlot(name: string, remove: boolean): void {
  const slot = loadSlot(name)
  if (isAlive(slot.viewerPid, viewerMarker(name))) process.kill(slot.viewerPid!, 'SIGTERM')
  if (isAlive(slot.editorPid, slot.project)) process.kill(slot.editorPid!, 'SIGTERM')
  slot.editorPid = undefined
  slot.agentPort = undefined
  slot.viewerPid = undefined
  if (remove) rmSync(slotDir(name), { recursive: true, force: true })
  else saveSlot(slot)
}
