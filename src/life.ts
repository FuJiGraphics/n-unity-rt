// 슬롯 수명 관리. 사용자가 켜고 끄지 않는다
// - 켜기: rt 명령이 슬롯을 쓰려는데 꺼져 있으면 켠다 (ensureSlot). 뷰어를 먼저 띄워 켜는 과정도 화면에 보인다
// - 끄기: 뷰어 서버가 판단한다 (stopReason)
//   1. 20분 동안 쓰지 않거나, 슬롯을 쓴 AI 세션이 모두 끝남: 에디터를 끈다. 뷰어는 남아 꺼진 이유와 다시 켜기를 보여 준다
//   2. 마지막으로 쓰고 2시간이 지남: 남겨 둘 사본이 아니면 지운다 (copyLife, tidy.ts). 쓰던 세션도 끝났으면 뷰어도 끝난다
// - 뷰어가 비정상 종료되면 에디터 안 에이전트가 요청이 끊긴 것을 보고 에디터를 스스로 끈다 (agent/RtAgent.cs)
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { askAgent, isCalm } from './agent.ts'
import { isNewer, readIfExists, VERSION } from './files.ts'
import { begin } from './recent.ts'
import { baseName, editorExitReason, isProtected, lastUsed, launchEditor, loadSlot, lockSlot, markUsed, pipelineReady, sameSource, type Slot, slotDir, slotExists, slotNames, slotsToReuse, stopEditor, stopHelpers, updateSlot, verifySlotPorts } from './slot.ts'
import { currentProcess, findSession, isAlive, isSameProcess, type ProcessId, run, sleep } from './sys.ts'
import { makeCopy, tidyInBackground } from './tidy.ts'
import { spawnViewer, viewerInfo } from './view.ts'
import { isLinkedWorktree } from './worktree.ts'

const IDLE_MIN = Number(process.env.UNITY_RT_IDLE_MIN ?? 20)
if (!(IDLE_MIN > 0)) throw new Error(`UNITY_RT_IDLE_MIN 은 0 보다 큰 분 단위 숫자여야 함: ${process.env.UNITY_RT_IDLE_MIN}`)
export const IDLE_MS = IDLE_MIN * 60_000
// 두 번째부터의 사본은 잠시 쉬었다 이어 할 때는 남아 있고, 하루 작업이 끝난 뒤에는 남지 않을 만큼만 둔다
export const COPY_MS = Number(process.env.UNITY_RT_COPY_MIN ?? 120) * 60_000
// 다음에 열 때 쓸 사본. 새로 만들면 큰 프로젝트에서 몇 분이 걸린다 (실측: 남아 있으면 20초, 새로 만들면 80초부터)
const NEXT_COPY_MS = 14 * 24 * 3600_000
// 앱을 다시 시작하면 같은 대화라도 세션 프로세스가 바뀐다. 이 시간 안에 다시 쓰면 이어진다
export const OWNER_GRACE_MS = Number(process.env.UNITY_RT_GRACE_SEC ?? 180) * 1000

// ---------------- 프로세스 기록 (owners, busy, readers) ----------------

type ProcKind = 'owners' | 'busy' | 'readers'

function procDir(name: string, kind: ProcKind): string {
  return join(slotDir(name), kind)
}

// 파일 이름은 pid, 내용은 시작 시각. pid 가 재사용되면 같은 파일을 덮어쓴다 (이전 프로세스는 이미 끝났으므로)
function writeProc(name: string, kind: ProcKind, p: ProcessId): string {
  mkdirSync(procDir(name, kind), { recursive: true })
  const file = join(procDir(name, kind), String(p.pid))
  writeFileSync(file, String(p.started))
  return file
}

function readProcs(name: string, kind: ProcKind): Array<ProcessId & { file: string }> {
  const dir = procDir(name, kind)
  if (!existsSync(dir)) return []
  return readdirSync(dir).flatMap(f => {
    const text = readIfExists(join(dir, f))
    // 목록을 읽은 뒤에 그 명령이 끝나 표시를 지웠다
    if (text === undefined) return []
    // 0.1.7 이하는 ps 의 현지 시각 문자열을 썼다
    return { pid: Number(f), started: /^\d+$/.test(text) ? Number(text) : Date.parse(text), file: join(dir, f) }
  })
}

async function alive(name: string, kind: ProcKind): Promise<Array<ProcessId & { file: string }>> {
  const all = readProcs(name, kind)
  const same = await Promise.all(all.map(isSameProcess))
  return all.filter((_, i) => same[i])
}

export async function liveOwners(name: string): Promise<ProcessId[]> {
  return alive(name, 'owners')
}

/**
 * [다른 세션이 쓰는 중인지]
 */
export async function usedByOthers(name: string): Promise<boolean> {
  const me = await findSession()
  return (await liveOwners(name)).some(o => o.pid !== me?.pid)
}

/**
 * [사용 시각과 소유 세션 기록]
 * - 이 명령을 실행한 AI 세션(claude, codex 프로세스)을 더하고, 끝난 세션 기록은 지운다
 * - 세션 밖(사용자 터미널)에서 실행했으면 등록하지 않는다. 그때는 유휴 시간으로만 꺼진다
 */
export async function claim(name: string): Promise<void> {
  markUsed(name)
  const live = new Set((await alive(name, 'owners')).map(o => o.file))
  for (const o of readProcs(name, 'owners')) if (!live.has(o.file)) rmSync(o.file, { force: true })
  const session = await findSession()
  if (!session) return
  // 새로 쓰기 시작한 세션에는 화면을 열라는 안내를 다시 한다 (offerViewer)
  if (!live.has(join(procDir(name, 'owners'), String(session.pid)))) rmSync(join(slotDir(name), 'hinted'), { force: true })
  writeProc(name, 'owners', session)
}

/**
 * [쓰는 세션에서 빼기]
 * - 사본을 남기고 끌 때 부른다. 빼지 않으면 이 세션이 끝날 때까지 다른 세션이 남은 사본을 쓰지 못하고 새로 만든다
 */
export async function release(name: string): Promise<void> {
  const session = await findSession()
  if (session) rmSync(join(procDir(name, 'owners'), String(session.pid)), { force: true })
}

/**
 * [실행 중 표시]
 * - 오래 걸릴 수 있는 명령이 도는 동안 슬롯을 사용 중으로 둔다
 * - 반환값: 표시 해제 함수. rt 가 강제 종료돼 파일이 남아도 프로세스가 없으므로 사용 중으로 보지 않는다
 */
export async function markBusy(name: string): Promise<() => void> {
  const file = writeProc(name, 'busy', await currentProcess())
  return () => rmSync(file, { force: true })
}

export async function isBusy(name: string): Promise<boolean> {
  return (await alive(name, 'busy')).length > 0
}

/**
 * [읽는 중 표시]
 * - 이 사본의 Library 로 다른 사본을 만드는 동안 지워지거나 바뀌지 않게 한다. 이 사본의 잠금 안에서 부른다
 * - 반환값: 표시 해제 함수
 */
export async function markReading(name: string): Promise<() => void> {
  const file = writeProc(name, 'readers', await currentProcess())
  return () => rmSync(file, { force: true })
}

// 사본을 지우거나, 원본을 반영하거나, Unity 를 켜기 전에 잠금 안에서 부른다. 잠금이 있는 동안에는 새로 읽기 시작하지 못한다
export async function waitReaders(name: string): Promise<void> {
  while ((await alive(name, 'readers')).length > 0) await sleep(200)
}

// ---------------- 켜기 ----------------

/**
 * [지금 켜는 중인지]
 * - 켜던 rt 가 강제 종료되면 slot.starting 이 남는다. 그 프로세스가 살아 있을 때만 켜는 중이다
 */
export async function isOpening(slot: Slot): Promise<boolean> {
  return !!slot.starting && await isAlive(slot.starting.pid, 'rt.ts')
}

/**
 * [이전 버전 rt 로 켠 에디터인지]
 * - 에이전트는 에디터를 켤 때만 바꿀 수 있어 다시 켜야 한다. 다른 세션이 쓰는 중이면 실패한다
 * - claim 보다 먼저 부른다. 쓰지 못하는데 쓰는 세션으로 등록되면 그 세션이 자기 사본을 끄지 못한다
 */
export async function oldEditor(slot: Slot): Promise<boolean> {
  if (slot.editorRt && !isNewer(VERSION, slot.editorRt)) return false
  if (!await isAlive(slot.editorPid, slot.project)) return false
  if (await usedByOthers(slot.name)) throw new Error(`${slot.name} 은 이전 버전 rt 로 켠 다른 세션이 쓰는 중. 그 세션이 끝난 뒤 다시 실행하거나 --name 으로 다른 슬롯을 지정`)
  return true
}

/**
 * [슬롯을 쓸 수 있게 준비]
 * - 잠금 안에서 사용 시각과 소유 세션을 기록하고, 꺼진 것(뷰어, 에디터)만 켠다
 * - 뷰어의 자동 종료도 같은 잠금 안에서 다시 판단하므로, 끄는 도중에 쓰거나 쓰는 도중에 꺼지는 일이 없다
 * - 앞선 rt 가 켜다가 끊겼으면(AI 앱의 명령 시간 제한 등) 켜지던 에디터를 이어서 기다린다
 * - 반환값: 슬롯. AI 가 처음 부르면 다시 넣지 못한 고친 파일(leftOut)이 들어 있다. 한 번 알린 뒤의 다음 명령에서 지운다
 */
export async function ensureSlot(name: string, log: (s: string) => void, who: 'ai' | 'user' = 'ai'): Promise<Slot> {
  loadSlot(name)
  const unlock = await lockSlot(name, log)
  try {
    const old = await oldEditor(loadSlot(name))
    await claim(name)
    let slot = await ensureViewer(name)
    let up = await isAlive(slot.editorPid, slot.project)
    if (up && old) {
      log('[rt] 업데이트된 버전으로 Unity 를 다시 켬')
      await stopEditor(name, '새 버전으로 다시 켜는 중이에요.')
      slot = loadSlot(name)
      up = false
    }
    if (!up || slot.starting) await openEditor(name, up, log, who)
    slot = loadSlot(name)
    if (who === 'user' || !slot.leftOut) return slot
    if (slot.leftOut.told) return updateSlot(name, { leftOut: undefined })
    return updateSlot(name, { leftOut: { ...slot.leftOut, told: true } })
  } finally { unlock() }
}

async function openEditor(name: string, already: boolean, log: (s: string) => void, who: 'ai' | 'user'): Promise<void> {
  const at = (already && loadSlot(name).starting?.at) || Date.now()
  const step = (text: string) => updateSlot(name, { starting: { at, pid: process.pid, step: text }, failed: undefined })
  let slot = step(already ? 'Unity 준비 중' : 'Unity 여는 중')
  const copied = !slot.created
  const end = begin(name, who, 'open', 'Unity 열기')
  rmSync(join(slotDir(name), 'opened'), { force: true })
  tidyInBackground()
  try {
    log(`[rt] ${name} 여는 중${slot.lastStartMs ? ` (지난번 ${Math.round(slot.lastStartMs / 1000)}초)` : ''}. 화면: ${viewerUrl(slot)}`)
    if (!slot.created) {
      step('프로젝트 복사 중')
      const { restored, links } = await makeCopy(name)
      if (restored.length > 0) log(`[rt] 사본을 새로 만들면서 전에 고친 파일 ${restored.length}개를 다시 넣음: ${restored.slice(0, 10).join(', ')}`)
      if (links.length > 0) log(`[rt] 주의: 심볼릭 링크라 원본과 같은 파일이므로 사본에서도 고치면 안 됨: ${links.slice(0, 10).join(', ')}`)
      slot = step('Unity 여는 중')
    }
    if (!already) { await waitReaders(name); slot = await launchEditor(slot, VERSION) }
    await waitReady(slot)
    await verifySlotPorts(slot)
    await stopHelpers(slot)
    updateSlot(name, { starting: undefined, imported: true, ...(already || copied ? {} : { lastStartMs: Date.now() - at }) })
    markUsed(name)
    log(`[rt] 준비됨 (${Math.round((Date.now() - at) / 1000)}초)`)
    end()
  } catch (e) {
    const failed = loadSlot(name).failed ?? { at: Date.now(), title: '열지 못함', hint: '채팅에 아래 내용을 알려 주세요', detail: (e as Error).message }
    await stopEditor(name, '여는 데 실패했어요.')
    updateSlot(name, { failed })
    end(true)
    throw e
  }
}

const HALF_READY_LIMIT_MS = 60_000

/**
 * [에디터 준비 대기]
 * - 에디터가 살아 있는 동안은 기다린다. 큰 프로젝트의 첫 임포트는 수십 분 걸릴 수 있어 시간으로 끊지 않는다
 * - 에디터가 꺼지면 바로 로그에서 이유를 찾아 실패한다
 * - 컴파일 오류가 있으면 pipeline 서버가 뜨지 않으므로 에이전트만 확인한다. 오류를 고쳐 반영하는 데는 충분하다
 * - 에이전트와 pipeline 서버 중 한쪽만 준비된 채로 이어지면 더 기다려도 되지 않으므로 실패한다
 */
async function waitReady(slot: Slot): Promise<void> {
  let calm = 0, halfAt = 0
  while (true) {
    if (!await isAlive(slot.editorPid, slot.project)) {
      const failed = { at: Date.now(), ...editorExitReason(slot) }
      updateSlot(slot.name, { failed })
      throw new Error(`${failed.title}. ${failed.hint}\n${failed.detail}`)
    }
    const r = await askAgent(slot)
    // 첫 임포트 중에는 컴파일과 리로드가 이어진다. 두 번 연속 한가해야 끝난 것으로 본다
    calm = r.kind === 'ok' && isCalm(r.state) ? calm + 1 : 0
    const pipeline = calm >= 2 || r.kind === 'refused' ? await pipelineReady(slot) : false
    if (calm >= 2 && (pipeline || (r.kind === 'ok' && r.state.compileFailed))) return
    if (calm < 2 && !pipeline) halfAt = 0
    else halfAt ||= Date.now()
    if (halfAt && Date.now() - halfAt > HALF_READY_LIMIT_MS)
      throw new Error(`${pipeline ? 'unity-rt 에이전트' : 'Unity pipeline 서버'}가 시작되지 않음. 로그: ${join(slotDir(slot.name), 'editor.log')}`)
    await sleep(300)
  }
}

// ---------------- 화면 ----------------

export function viewerUrl(slot: Slot): string {
  return `http://127.0.0.1:${slot.viewerPort}/`
}

/**
 * [뷰어 준비]
 * - 꺼져 있거나 이 rt 보다 옛 버전이면 (다시) 띄운다. 포트는 그대로라 열려 있던 화면이 스스로 이어진다
 */
async function ensureViewer(name: string): Promise<Slot> {
  const slot = loadSlot(name)
  const info = await viewerInfo(slot)
  if (info && !isNewer(VERSION, info.version)) return slot
  return spawnViewer(slot)
}

/**
 * [화면이 열려 있는지 확인하고 열기]
 * - 사용자와 같이 화면을 보는 것이 이 도구의 기본이다
 * - Claude 데스크톱 앱: 브라우저 패널은 AI 만 열 수 있어 한 줄로 알린다. 10분에 한 번만 출력한다
 * - 그 밖의 앱, 터미널: 기본 브라우저에 뒤에서 연다. Unity 를 켤 때마다 한 번만. UNITY_RT_OPEN=0 이면 열지 않는다
 * - 안내용 확인이라 실패해도 본 명령에는 영향을 주지 않는다
 */
export async function offerViewer(slot: Slot, log: (s: string) => void): Promise<void> {
  let info = await viewerInfo(slot, 1000)
  // 방금 켠 화면 서버면 열려 있던 페이지가 다시 연결될 때까지 잠깐 기다린다
  if (info && info.tabs === 0 && info.uptimeMs < 1500) { await sleep(1500 - info.uptimeMs); info = await viewerInfo(slot, 1000) }
  if (!info || info.tabs > 0) return
  const url = viewerUrl(slot)
  if (process.env.CLAUDE_CODE_ENTRYPOINT === 'claude-desktop') {
    const mark = join(slotDir(slot.name), 'hinted')
    if (existsSync(mark) && Date.now() - statSync(mark).mtimeMs < 10 * 60_000) return
    writeFileSync(mark, '')
    log(`[rt] 화면이 닫혀 있음. 지금 열기: mcp__Claude_Browser__preview_start url=${url}`)
    return
  }
  const mark = join(slotDir(slot.name), 'opened')
  if (process.env.UNITY_RT_OPEN === '0' || existsSync(mark)) return
  writeFileSync(mark, '')
  const r = await run('open', ['-g', url])
  log(r.ok ? `[rt] 브라우저에 화면을 열었음: ${url}` : `[rt] 화면 주소: ${url}`)
}

// ---------------- 끄기 판단 ----------------

export type StopReason = { what: 'editor' | 'copy', why: string }

/**
 * [지금 끄거나 지워야 하는 것]
 * - 사용 중 신호(실행 중인 rt 명령, 화면을 보고 있음)가 있으면 사용 시각을 갱신한다
 * - editorOn: 에디터가 켜져 있으면 에디터를, 꺼져 있으면 사본을 판단한다
 * - watching: 사용자가 보이는 상태로 화면을 열어 둠. 가려진 탭은 치지 않는다 (잊고 둔 탭 때문에 계속 켜져 있지 않게)
 * - ownersGoneAt: 소유 세션이 모두 끝난 것을 뷰어가 처음 본 시각
 */
export async function stopReason(name: string, editorOn: boolean, watching: boolean, ownersGoneAt: number | undefined): Promise<StopReason | undefined> {
  if (editorOn && ownersGoneAt && Date.now() - ownersGoneAt > OWNER_GRACE_MS) return { what: 'editor', why: '작업하던 AI 세션이 끝나 껐어요.' }
  if ((editorOn && watching) || await isBusy(name)) { markUsed(name); return undefined }
  const idle = Date.now() - lastUsed(name)
  if (editorOn) return idle > IDLE_MS ? { what: 'editor', why: `${IDLE_MIN}분 동안 쓰지 않아 껐어요.` } : undefined
  // 앱을 다시 시작해 세션 프로세스가 바뀐 것일 수 있다
  if (ownersGoneAt && Date.now() - ownersGoneAt <= OWNER_GRACE_MS) return undefined
  return idle > COPY_MS ? { what: 'copy', why: '오래 쓰지 않아 정리했어요.' } : undefined
}

/**
 * [쓰지 않는 사본을 두는 시간]
 * - 삭제 방지를 켰으면 지우지 않는다. 다음 open 이 쓸 사본은 프로젝트마다 하나만 14일 동안 둔다
 * - 나머지는 2시간. 세션마다 따로 연 사본이 쌓이지 않게 한다. 원본 폴더가 없어졌거나 켜지 못한 사본도 여기에 든다
 * - 추가 git worktree 의 사본도 2시간이다. 작업마다 새로 만드는 폴더라, 하나씩 14일을 두면 그 수만큼 쌓인다
 */
export function copyLife(slot: Slot): number {
  if (isProtected(slot.name)) return Infinity
  if (slot.failed || !existsSync(slot.source) || isLinkedWorktree(slot.source)) return COPY_MS
  return slotsToReuse(realpathSync.native(slot.source)).find(n => loadSlot(n).created) === slot.name ? NEXT_COPY_MS : COPY_MS
}

export function copyExpired(slot: Slot): boolean {
  return Date.now() - lastUsed(slot.name) > copyLife(slot)
}

/**
 * [소유 세션이 모두 끝났는지]
 * - 기록이 없으면(세션 밖에서만 쓴 슬롯) false
 */
export async function ownersGone(name: string): Promise<boolean> {
  return readProcs(name, 'owners').length > 0 && (await liveOwners(name)).length === 0
}

/**
 * [open 이 쓸 슬롯]
 * - 이 세션이 쓰던 슬롯, 비어 있는 슬롯(slotsToReuse) 순. 모두 다른 세션이 쓰는 중이면 기본 이름이나 번호로 새로 만든다
 * - separate: 이 세션이 쓰는 것과 켜져 있는 것도 쓰는 중으로 본다. 한 세션의 서브에이전트들은 구분되지 않아, 따로 열겠다고 알려 줘야 한다
 */
export async function chooseSlot(source: string, separate: boolean): Promise<string> {
  const me = await findSession(), base = baseName(source)
  const same = slotNames().filter(n => sameSource(loadSlot(n), source)).sort((a, b) => lastUsed(b) - lastUsed(a))
  for (const n of same) if (!separate && me && (await liveOwners(n)).some(o => o.pid === me.pid)) return n
  const inUse = async (slot: Slot) => (await liveOwners(slot.name)).length > 0 || await isBusy(slot.name) || await isOpening(slot) || await isAlive(slot.editorPid, slot.project)
  for (const n of slotsToReuse(source)) if (!await (separate ? inUse(loadSlot(n)) : usedByOthers(n))) return n
  if (!slotExists(base)) return base
  for (let i = 2; ; i++) if (!slotExists(`${base}-${i}`)) return `${base}-${i}`
}
