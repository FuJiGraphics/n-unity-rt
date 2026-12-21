// 슬롯 수명 관리
// - 켜기: rt 명령이 슬롯을 쓰려는데 꺼져 있으면 켠다 (ensureSlot)
// - 끄기: 뷰어가 2초마다 판단한다 (stopReason)
//   1. 슬롯을 쓴 AI 세션이 모두 끝남 (정상 종료, 비정상 종료 모두)
//   2. 정해진 시간(기본 20분) 동안 쓰지 않음
// - 뷰어가 죽으면 에디터 안 에이전트가 heartbeat 끊김을 보고 에디터를 스스로 끈다 (agent/RtAgent.cs)
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { agentState, injectAgent } from './agent.ts'
import { currentProcess, findSessionProcess, isSameProcess, type ProcessId } from './net.ts'
import { isAlive, LIFE_DIRS, loadSlot, lockSlot, type Slot, slotDir, startEditor, USED_FILE, verifySlotPorts, viewerMarker } from './slot.ts'
import { unity } from './unity.ts'
import { spawnViewer } from './view.ts'

const IDLE_MIN = Number(process.env.UNITY_RT_IDLE_MIN ?? 20)
if (!(IDLE_MIN > 0)) throw new Error(`UNITY_RT_IDLE_MIN 은 0 보다 큰 분 단위 숫자여야 함: ${process.env.UNITY_RT_IDLE_MIN}`)
export const IDLE_MS = IDLE_MIN * 60_000

// ---------------- 프로세스 기록 (owners, busy) ----------------

function procDir(name: string, kind: string): string {
  return join(slotDir(name), kind)
}

// 파일 이름은 pid, 내용은 시작 시각. pid 가 재사용되면 같은 파일을 덮어쓴다 (이전 프로세스는 이미 끝났으므로)
function writeProc(name: string, kind: string, p: ProcessId): string {
  const dir = procDir(name, kind)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, String(p.pid))
  writeFileSync(file, p.started)
  return file
}

function readProcs(name: string, kind: string): Array<ProcessId & { file: string }> {
  const dir = procDir(name, kind)
  if (!existsSync(dir)) return []
  return readdirSync(dir).map(f => ({ pid: Number(f), started: readFileSync(join(dir, f), 'utf8'), file: join(dir, f) }))
}

/**
 * [슬롯 소유 세션 등록]
 * - 이 명령을 실행한 AI 세션(claude, codex 프로세스)을 owners 에 더한다. 이미 끝난 소유자 기록은 지운다
 * - 반환값: 등록한 세션. 세션 밖(사용자 터미널)에서 실행했으면 undefined. 그때는 유휴 시간으로만 꺼진다
 */
export function registerOwner(name: string): (ProcessId & { name: string }) | undefined {
  for (const o of readProcs(name, LIFE_DIRS.owners)) if (!isSameProcess(o)) rmSync(o.file, { force: true })
  const session = findSessionProcess()
  if (session) writeProc(name, LIFE_DIRS.owners, session)
  return session
}

/**
 * [소유 세션이 모두 끝났는지]
 * - 기록이 없으면(세션 밖에서만 쓴 슬롯) false
 */
export function ownersGone(name: string): boolean {
  const owners = readProcs(name, LIFE_DIRS.owners)
  return owners.length > 0 && !owners.some(isSameProcess)
}

export function liveOwners(name: string): ProcessId[] {
  return readProcs(name, LIFE_DIRS.owners).filter(isSameProcess)
}

/**
 * [실행 중 표시]
 * - rt unity 처럼 오래 걸릴 수 있는 명령이 도는 동안 슬롯을 사용 중으로 둔다
 * - 반환값: 표시 해제 함수. rt 가 강제 종료돼 파일이 남아도 pid 가 죽었으므로 사용 중으로 보지 않는다
 */
export function markBusy(name: string): () => void {
  const file = writeProc(name, LIFE_DIRS.busy, currentProcess())
  return () => rmSync(file, { force: true })
}

// ---------------- 마지막 사용 시각 ----------------

export function markUsed(name: string): void {
  writeFileSync(join(slotDir(name), USED_FILE), String(Date.now()))
}

export function lastUsed(name: string): number {
  const file = join(slotDir(name), USED_FILE)
  return existsSync(file) ? statSync(file).mtimeMs : 0
}

// ---------------- 비동기 job wait ----------------

/**
 * [비동기 job wait 기록]
 * - job wait --async true 는 rt 가 끝난 뒤에도 에디터 안에서 조건을 기다린다. 그동안은 사용 중이다
 * - 응답에서 wait id 를 찾아 waits/ 에 남긴다
 */
export function recordAsyncWait(name: string, stdout: string): void {
  // 응답 예: {"waitId":"46a5...","state":"pending",...} (pipeline 1.1.0 실측)
  const id = (JSON.parse(stdout) as { waitId?: string }).waitId
  if (!id) throw new Error(`job wait 응답에 waitId 가 없음: ${stdout.slice(0, 200)}`)
  const dir = procDir(name, LIFE_DIRS.waits)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, id), '')
}

/**
 * [끝나지 않은 비동기 job wait 가 있는지]
 * - job wait_status 로 묻고, 끝났거나 없어진 기록은 지운다
 */
function hasPendingWait(slot: Slot): boolean {
  const dir = procDir(slot.name, LIFE_DIRS.waits)
  if (!existsSync(dir)) return false
  let pending = false
  for (const id of readdirSync(dir)) {
    const r = unity(['command', '--project-path', slot.project, '--result-only', '--format', 'json', 'job', 'wait_status', '--wait-id', id], 15_000)
    // 응답 예: {"waitId":"...","state":"pending","met":false,"timedOut":false,...} (pipeline 1.1.0 실측)
    if (r.ok && (JSON.parse(r.stdout) as { state?: string }).state === 'pending') pending = true
    else rmSync(join(dir, id), { force: true })
  }
  return pending
}

// ---------------- 켜기, 끄기 판단 ----------------

/**
 * [슬롯을 쓸 수 있게 준비]
 * - 잠금 안에서 사용 시각과 소유 세션을 기록하고, 꺼진 것(에디터, 에이전트, 뷰어)만 켠다
 * - 뷰어의 자동 종료도 같은 잠금 안에서 다시 판단하므로, 끄는 도중에 쓰거나 쓰는 도중에 꺼지는 일이 없다
 * - log: 진행 메시지 출력 (rt unity 는 stdout 을 Unity 응답 전용으로 쓰므로 stderr)
 */
export async function ensureSlot(name: string, log: (s: string) => void): Promise<Slot> {
  const unlock = await lockSlot(name, log)
  try {
    const slot = loadSlot(name)
    markUsed(name)
    const owner = registerOwner(name)
    if (!isAlive(slot.editorPid, slot.project)) {
      log(owner
        ? `[rt] 슬롯 ${name} 켜는 중. 소유 세션 ${owner.name} pid ${owner.pid} 가 끝나거나 ${IDLE_MIN}분 동안 안 쓰면 자동으로 꺼짐`
        : `[rt] 슬롯 ${name} 켜는 중. 세션 밖에서 실행: ${IDLE_MIN}분 동안 안 쓰면 자동으로 꺼짐`)
      const t = Date.now()
      await startEditor(slot)
      log(`[rt] 에디터 ready: pid ${slot.editorPid} (${Date.now() - t}ms)`)
      log(`[rt] 에이전트: ${await injectAgent(slot)}`)
      log(`[rt] 뷰어: ${await spawnViewer(slot)}`)
      // 패키지가 ready 뒤에 띄우는 프로세스(relay 등)까지 보려고 잠시 기다렸다가 한 번 더 검사한다. 이후는 뷰어가 주기적으로 검사
      await new Promise(r => setTimeout(r, 5000))
      verifySlotPorts(slot)
      markUsed(name)
      return slot
    }
    if (!await agentState(slot)) log(`[rt] 에이전트: ${await injectAgent(slot)}`)
    if (!isAlive(slot.viewerPid, viewerMarker(name))) log(`[rt] 뷰어: ${await spawnViewer(slot)}`)
    return slot
  } finally { unlock() }
}

/**
 * [뷰어를 보는 사람이 없으면 알림]
 * - 뷰어는 사용자와 같이 화면을 보는 필수 단계다. AI 가 열기를 빠뜨리면 rt 명령마다 출력에 남겨 바로 열게 한다
 * - 뷰어 페이지가 열려 있으면 화면 스트림 연결이 1개 이상이다
 */
export async function warnIfNoViewer(slot: Slot, log: (s: string) => void): Promise<void> {
  const url = `http://127.0.0.1:${slot.viewerPort}/`
  const r = await fetch(`${url}rt/viewers`, { signal: AbortSignal.timeout(2000) })
  // 이 기능 전 버전 rt 가 띄운 뷰어가 아직 돌고 있으면 확인 주소가 없다 (404)
  if (!r.ok) { log(`[rt] 뷰어 열림 여부를 확인하지 못함 (HTTP ${r.status}, 이전 버전 뷰어). 열려 있지 않으면 브라우저 패널에 연다: ${url}`); return }
  if ((await r.json() as { watchers: number }).watchers > 0) return
  log(`[rt] 뷰어가 열려 있지 않음 (필수). Claude 데스크톱 앱이면 지금 브라우저 패널에 연다: mcp__Claude_Browser__preview_start url=${url} . 브라우저 패널이 없는 앱이면 이 URL 을 사용자에게 전한다`)
}

/**
 * [슬롯을 꺼야 하는 이유]
 * - 사용 중 신호(실행 중인 rt 명령, 뷰어 시청자, 대기 중인 비동기 job wait)가 있으면 사용 시각을 갱신한다
 * - watchers: 뷰어 서버가 세는 화면 스트림 연결 수. 에이전트의 시청자 수는 쓰지 않는다
 *   (새 프레임이 없으면 에이전트가 스트림에 쓰지 않아 끊긴 연결을 알아채지 못한다. 실측: 씬 없는 상태에서 1 로 고정)
 * - 반환값: 꺼야 하면 이유 문자열, 아니면 undefined
 */
export function stopReason(slot: Slot, watchers: number): string | undefined {
  if (!isAlive(slot.editorPid, slot.project)) return '에디터가 꺼짐'
  if (ownersGone(slot.name)) return '소유 세션이 모두 끝남'
  if (readProcs(slot.name, LIFE_DIRS.busy).some(isSameProcess)) { markUsed(slot.name); return undefined }
  if (watchers > 0) { markUsed(slot.name); return undefined }
  if (Date.now() - lastUsed(slot.name) < IDLE_MS) return undefined
  if (hasPendingWait(slot)) { markUsed(slot.name); return undefined }
  return `${IDLE_MIN}분 동안 사용하지 않음`
}
