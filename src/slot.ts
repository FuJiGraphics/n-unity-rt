// 슬롯: 원본 프로젝트의 APFS clone 사본 + 그 사본을 연 batchmode 에디터
// 원본 프로젝트는 읽기만 한다. pipeline 패키지는 사본에만 설치한다.
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { freePort, listenSockets, processGroup } from './net.ts'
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

// 슬롯 폴더 안의 수명 관리 파일 (src/life.ts). 슬롯을 끄면 owners, waits 는 비운다
export const LIFE_DIRS = { owners: 'owners', busy: 'busy', waits: 'waits' }
export const USED_FILE = 'used'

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
 * [슬롯 잠금 시도]
 * - 같은 슬롯에 rt 명령과 뷰어의 자동 종료가 동시에 돌지 않게 한다 (여러 AI 세션이 같은 슬롯을 쓰는 경우)
 * - 잠금 파일에 pid 를 쓴다. 그 pid 가 살아 있는 rt 가 아니면 남은 잠금으로 보고 가져온다
 * - 반환값: 잠금 해제 함수. 다른 rt 가 잡고 있으면 undefined
 */
export function tryLockSlot(name: string): (() => void) | undefined {
  const dir = slotDir(name)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'rt.lock')
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(file, String(process.pid), { flag: 'wx' })
      return () => rmSync(file, { force: true })
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
      if (isAlive(Number(readFileSync(file, 'utf8')), 'rt.ts')) return undefined
      rmSync(file, { force: true })
    }
  }
  return undefined
}

/**
 * [슬롯 잠금 대기]
 * - 다른 rt 가 잡고 있으면 풀릴 때까지 기다린다 (첫 에디터 실행은 수 분 걸릴 수 있다)
 * - 반환값: 잠금 해제 함수
 */
export async function lockSlot(name: string, log: (s: string) => void = console.error): Promise<() => void> {
  const deadline = Date.now() + 15 * 60_000
  let told = false
  while (Date.now() < deadline) {
    const unlock = tryLockSlot(name)
    if (unlock) return unlock
    if (!told) { log(`[rt] 슬롯 ${name} 을 다른 rt 가 쓰는 중. 끝날 때까지 대기`); told = true }
    await new Promise(r => setTimeout(r, 500))
  }
  throw new Error(`슬롯 ${name} 잠금 대기 시간 초과 (15분)`)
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
  overrideManifest(slot)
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
 * [사본 포트가 다른 프로세스의 포트를 가리지 않는지 확인]
 * - 사본 프로세스(에디터, 자손, 명령줄에 사본 경로가 든 프로세스)가 LISTEN 하는 모든 포트를 본다
 * - 같은 포트 번호를 사본 밖 프로세스도 열고 있으면 충돌
 *   (macOS 는 한쪽이 *:포트, 다른 쪽이 127.0.0.1:포트 이면 둘 다 열리고 127.0.0.1 접속이 한쪽으로만 간다)
 * - 양쪽 모두 * 인 포트는 Unity 에디터끼리 원래 같이 여는 포트(34999 등)라 제외
 * - Pipeline 포트 파일의 pid 가 사본 에디터인지도 확인
 * - 어기면 사본 에디터와 자손을 끄고 실패. 다른 프로그램 연결을 가리는 상태로 두지 않는다
 * - 반환값: 사본 Pipeline 포트
 */
export function verifySlotPorts(slot: Slot): number {
  const info = JSON.parse(readFileSync(join(slot.project, PIPELINE_PORT_FILE), 'utf8')) as { pid: number, port: number }
  const tree = processGroup(slot.editorPid, slot.project)
  const all = listenSockets()
  const problems: string[] = []
  if (info.pid !== slot.editorPid) problems.push(`Pipeline 포트 파일 pid ${info.pid} 가 사본 에디터(${slot.editorPid})가 아님`)
  for (const mine of all.filter(s => tree.includes(s.pid))) {
    for (const other of all) {
      if (tree.includes(other.pid) || other.port !== mine.port) continue
      if (mine.addr === '*' && other.addr === '*') continue
      problems.push(`포트 ${mine.port}: 사본 pid ${mine.pid} (${mine.addr}), 다른 pid ${other.pid} (${other.addr})`)
    }
  }
  if (problems.length === 0) return info.port
  killGroup(tree)
  throw new Error(`사본이 다른 프로그램의 포트와 충돌해 사본 에디터를 종료함\n${[...new Set(problems)].join('\n')}`)
}

function killGroup(pids: number[]): void {
  for (const pid of pids) {
    try { process.kill(pid, 'SIGTERM') } catch { /* 앞서 끝난 자식 */ }
  }
}

/**
 * [슬롯 에디터 실행]
 * - 창 없는 batchmode, -quit 없이 상주. -nographics 는 쓰지 않는다 (카메라 렌더에서 에디터가 죽음, 실측)
 * - Pipeline 포트를 임시 포트로 고정하고, ready 후 포트 충돌을 확인한다
 */
export async function startEditor(slot: Slot): Promise<Slot> {
  if (isAlive(slot.editorPid, slot.project)) {
    verifySlotPorts(slot)
    return slot
  }
  // 이 기능 전에 만든 사본도 에디터를 띄우기 전에 적용한다
  overrideManifest(slot)
  upgradePipeline(slot)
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
  const actual = verifySlotPorts(slot)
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

// 사본에서 빼는 패키지. batchmode 사본에 필요 없고, 다른 에디터의 포트를 가리는 프로세스를 띄운다
// - com.unity.ai.assistant: relay 가 9001 부터 127.0.0.1 로만 빈 포트를 검사해, 다른 에디터가 *:포트 로 연 MCP 포트를 가린다 (2026-12-18 실측)
const SLOT_EXCLUDED_PACKAGES = ['com.unity.ai.assistant']

/**
 * [사본에서 빼거나 바꿀 패키지를 프로젝트가 쓰는지 검사]
 * - 패키지의 asmdef 이름, rootNamespace, GUID 를 모아 원본 Assets 와 임베디드 패키지의 .cs, .asmdef, .asmref 에서 찾는다
 * - 쓰고 있으면 빼거나 바꿨을 때 사본 컴파일이 깨지므로 실패
 */
function assertNotReferenced(slot: Slot, pkg: string): void {
  const cache = join(slot.project, 'Library', 'PackageCache')
  const dir = existsSync(cache) ? readdirSync(cache).find(d => d.startsWith(`${pkg}@`)) : undefined
  if (!dir) return // 아직 받은 적 없는 패키지면 프로젝트가 컴파일에 쓰고 있을 수 없다
  const asmdefs = execFileSync('find', [join(cache, dir), '-name', '*.asmdef'], { encoding: 'utf8' }).split('\n').filter(Boolean)
  const needles = new Set<string>()
  for (const f of asmdefs) {
    const d = JSON.parse(readFileSync(f, 'utf8')) as { name: string, rootNamespace?: string }
    needles.add(d.name)
    if (d.rootNamespace) needles.add(d.rootNamespace)
    const meta = existsSync(`${f}.meta`) ? readFileSync(`${f}.meta`, 'utf8').match(/^guid: (\w+)/m) : null
    if (meta) needles.add(`GUID:${meta[1]}`)
  }
  const roots = [join(slot.source, 'Assets'), ...readdirSync(join(slot.source, 'Packages'), { withFileTypes: true })
    .filter(e => e.isDirectory()).map(e => join(slot.source, 'Packages', e.name))]
  const r = spawnSync('grep', ['-rlF', '--include=*.cs', '--include=*.asmdef', '--include=*.asmref',
    ...[...needles].flatMap(n => ['-e', n]), ...roots], { encoding: 'utf8' })
  const hits = r.stdout.split('\n').filter(Boolean)
  if (hits.length > 0)
    throw new Error(`사본에서 ${pkg} 를 빼거나 바꿀 수 없음. 프로젝트가 사용 중: ${hits.slice(0, 5).join(', ')}`)
}

// rt 가 쓰는 Unity CLI 명령 형식(script eval --timeout 초 단위, 포트 설정 파일)을 갖춘 최소 pipeline 버전
const PIPELINE_MIN = [1, 1, 0]

function olderThan(version: string, min: number[]): boolean {
  const m = version.match(/^(\d+)\.(\d+)\.(\d+)/)
  if (!m) return false // git URL, 로컬 경로 등은 비교하지 않는다
  for (let i = 0; i < 3; i++) {
    if (Number(m[i + 1]) !== min[i]) return Number(m[i + 1]) < min[i]
  }
  return false
}

/**
 * [사본 pipeline 패키지 올리기]
 * - 원본에 옛 pipeline 이 있으면 사본도 그 버전을 쓴다. 0.7.0 은 script eval --timeout 을 ms 로 읽고 포트 설정 파일도 읽지 않는다 (실측)
 * - 사본에서만 최신으로 올린다. 프로젝트 코드가 pipeline 을 참조하면 올리면 깨질 수 있으므로 실패
 * - 에디터를 띄우기 전에 부른다
 */
function upgradePipeline(slot: Slot): void {
  const manifest = JSON.parse(readFileSync(join(slot.project, 'Packages', 'manifest.json'), 'utf8'))
  const version: string | undefined = manifest.dependencies[PIPELINE]
  if (!version || !olderThan(version, PIPELINE_MIN)) return
  assertNotReferenced(slot, PIPELINE)
  const r = unity(['pipeline', 'upgrade', '--project-path', slot.project], 120_000)
  if (!r.ok) throw new Error(`사본 pipeline 업그레이드 실패 (${version}): ${(r.stderr || r.stdout).trim()}`)
  console.log(`[rt] 사본 pipeline ${version} -> 최신 (원본은 그대로)`)
}

/**
 * [사본 manifest 만들기]
 * - 원본 manifest 에 사본의 pipeline 항목을 더하고 SLOT_EXCLUDED_PACKAGES 를 뺀다
 * - 반환값: 사본 파일을 바꿨으면 true
 */
function overrideManifest(slot: Slot): boolean {
  const slotPath = join(slot.project, 'Packages', 'manifest.json')
  const current = JSON.parse(readFileSync(slotPath, 'utf8'))
  const merged = JSON.parse(readFileSync(join(slot.source, 'Packages', 'manifest.json'), 'utf8'))
  merged.dependencies[PIPELINE] = current.dependencies[PIPELINE]
  for (const pkg of SLOT_EXCLUDED_PACKAGES) {
    if (!(pkg in merged.dependencies)) continue
    assertNotReferenced(slot, pkg)
    delete merged.dependencies[pkg]
  }
  const text = JSON.stringify(merged, null, 2) + '\n'
  if (text === readFileSync(slotPath, 'utf8')) return false
  writeFileSync(slotPath, text)
  return true
}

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

  if (overrideManifest(slot)) changed.push('Packages/manifest.json')
  if (isolateProduct(slot)) changed.push(PROJECT_SETTINGS)
  return changed
}

/**
 * [슬롯 에디터 종료, 사본 삭제]
 * - 뷰어, 사본 에디터, 사본에서 실행된 자식 프로세스만 종료한다
 */
export function stopSlot(name: string, remove: boolean): void {
  const slot = loadSlot(name)
  // 에디터만 끄면 패키지가 띄운 자식(relay 등)이 고아로 남아 포트를 계속 잡는다 (실측: 180초)
  killGroup(processGroup(slot.editorPid, slot.project))
  const viewer = isAlive(slot.viewerPid, viewerMarker(name)) ? slot.viewerPid : undefined
  slot.editorPid = undefined
  slot.agentPort = undefined
  slot.viewerPid = undefined
  for (const d of [LIFE_DIRS.owners, LIFE_DIRS.waits]) rmSync(join(slotDir(name), d), { recursive: true, force: true })
  if (remove) rmSync(slotDir(name), { recursive: true, force: true })
  else saveSlot(slot)
  // 뷰어가 이 함수를 부른 경우 뷰어는 잠금을 푼 뒤 스스로 끝난다
  if (viewer && viewer !== process.pid) process.kill(viewer, 'SIGTERM')
}
