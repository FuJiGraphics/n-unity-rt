#!/usr/bin/env node
// unity-rt CLI
import { spawnSync } from 'node:child_process'
import { basename, resolve } from 'node:path'
import { agentState, injectAgent } from '../src/agent.ts'
import { ensureSlot, IDLE_MS, lastUsed, liveOwners, markBusy, markUsed, recordAsyncWait, warnIfNoViewer } from '../src/life.ts'
import { freePort } from '../src/net.ts'
import { createSlot, isAlive, loadSlot, lockSlot, type Slot, stopSlot, syncSlot, verifySlotPorts, viewerMarker } from '../src/slot.ts'
import { unity } from '../src/unity.ts'
import { serveViewer } from '../src/view.ts'

const [cmd, ...rest] = process.argv.slice(2)
const flag = (name: string) => {
  const i = rest.indexOf(`--${name}`)
  return i >= 0 ? rest[i + 1] : undefined
}
const positional = rest.filter((a, i) => !a.startsWith('--') && !(i > 0 && rest[i - 1].startsWith('--')))

const USAGE = `사용법
  rt up <project> [--name <slot>]     사본 만들기(처음만), 슬롯 켜기. 출력에 뷰어 URL, 사본 경로
  rt unity <slot> <command 인자...>    슬롯 에디터에 unity command 실행 (--project-path 자동). 꺼져 있으면 켬
  rt api <slot> <동작>                 play, stop, pause, resume, step, state. 꺼져 있으면 켬
  rt sync <slot>                      원본 변경을 사본에 반영하고 컴파일 완료까지 대기. 꺼져 있으면 켬
  rt status <slot>                    슬롯, 에디터, 에이전트, 뷰어, 수명 상태
  rt down <slot> [--rm]               슬롯 끄기 (--rm: 사본 삭제). 보통은 자동으로 꺼지므로 필요 없음
  rt view <slot> [--port <n>]         뷰어 서버를 이 프로세스로 실행 (rt 가 백그라운드로 띄움)
  rt inject <slot>                    에이전트 다시 주입

자동 수명: 슬롯은 쓰려는 순간 켜지고, 쓴 AI 세션이 모두 끝나거나 UNITY_RT_IDLE_MIN(기본 20)분 동안 안 쓰면 꺼진다`

const API_ACTIONS: Record<string, 'GET' | 'POST'> = { play: 'POST', stop: 'POST', pause: 'POST', resume: 'POST', step: 'POST', state: 'GET' }
const out = (s: string) => console.log(s)
// rt unity, rt api 는 stdout 을 응답 전용으로 쓰므로 진행 메시지는 stderr
const err = (s: string) => console.error(s)
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

/**
 * [슬롯 에디터의 컴파일, 도메인 리로드 완료 대기]
 * - asset refresh 가 컴파일을 시작했을 때만 부른다. 리로드 중에는 CLI 연결이 실패하므로 실패는 재시도한다
 * - 컴파일 오류면 오류 목록과 함께 실패
 */
async function waitCompile(project: string): Promise<void> {
  const deadline = Date.now() + 600_000
  while (Date.now() < deadline) {
    const r = unity(['command', '--project-path', project, '--result-only', '--format', 'json', 'script', 'recompile_status'], 15_000)
    if (r.ok) {
      const s = JSON.parse(r.stdout) as { status: string, failed: boolean, errors: unknown[] }
      if (s.failed) throw new Error(`컴파일 실패:\n${JSON.stringify(s.errors, null, 2)}`)
      if (s.status === 'completed' || s.status === 'up_to_date') break
    }
    await sleep(1000)
  }
  const ready = unity(['status', '--until-ready', '--project-path', project, '--format', 'json'], 600_000)
  if (!ready.ok) throw new Error(`컴파일 후 에디터 준비 실패: ${(ready.stderr || ready.stdout).trim()}`)
}

/**
 * [원본 변경을 사본에 반영]
 * - 잠금 안에서 부른다. Play 중이면 거부
 * - 변경이 있으면 asset refresh, 컴파일이 시작되면 완료까지 기다린 뒤 에이전트가 내려갔으면 다시 올린다
 */
async function syncCommand(slot: Slot): Promise<void> {
  if ((await agentState(slot))?.isPlaying) throw new Error(`Play 중. 정지한 뒤 다시 실행 (rt api ${slot.name} stop)`)
  const changed = syncSlot(slot)
  if (changed.length === 0) { out('[rt] 변경 없음'); return }
  out(`[rt] 반영 ${changed.length}개${changed.length <= 20 ? `: ${changed.join(', ')}` : ''}`)
  const r = unity(['command', '--project-path', slot.project, '--result-only', '--format', 'json', 'asset', 'refresh'], 600_000)
  if (!r.ok) throw new Error(`asset refresh 실패: ${(r.stderr || r.stdout).trim()}`)
  if ((JSON.parse(r.stdout) as { compiling: boolean }).compiling) {
    await waitCompile(slot.project)
    out('[rt] 컴파일 완료')
  }
  // 도메인 리로드로 에이전트가 내려갔으면 다시 올린다 (뷰어도 2초 안에 올린다. 늦게 올린 쪽이 이전 것을 내린다)
  if (!await agentState(slot)) out(`[rt] 에이전트: ${await injectAgent(slot)}`)
  verifySlotPorts(slot)
}

async function run(): Promise<void> {
  switch (cmd) {
    case 'up': {
      if (!positional[0]) throw new Error(USAGE)
      const name = flag('name') ?? basename(resolve(positional[0]))
      const unlock = await lockSlot(name)
      try {
        const t = Date.now()
        const created = createSlot(positional[0], flag('name'))
        out(`[rt] 사본: ${created.project} (${Date.now() - t}ms)`)
        if (isAlive(created.editorPid, created.project) && liveOwners(name).length > 0)
          out(`[rt] 주의: 슬롯 ${name} 을 다른 세션도 쓰는 중일 수 있음 (따로 쓰려면 --name 으로 다른 슬롯)`)
      } finally { unlock() }
      const slot = await ensureSlot(name, out)
      out(`[rt] 뷰어: http://127.0.0.1:${slot.viewerPort}/`)
      out(`[rt] 사본 경로: ${slot.project}`)
      await warnIfNoViewer(slot, out)
      break
    }
    case 'unity': {
      // 슬롯 이름 뒤 인자는 그대로 넘긴다 (-- 와 --code 등을 해석하지 않음)
      const [name, ...args] = rest
      if (!name || args.length === 0) throw new Error(USAGE)
      // 다른 프로젝트(사용자 에디터)를 가리키지 못하게 막는다
      if (args.includes('--project-path')) throw new Error('--project-path 는 rt 가 붙인다. 빼고 실행')
      // 비동기 job wait 는 응답의 waitId 를 기록해야 대기 중에 슬롯이 꺼지지 않는다
      const asyncWait = args.includes('job') && args.includes('wait') && args.includes('--async')
      if (asyncWait && !(args.includes('--result-only') && args.join(' ').includes('--format json')))
        throw new Error('비동기 job wait 는 --result-only --format json 을 붙여 실행 (rt 가 waitId 를 읽어야 함)')
      const slot = await ensureSlot(name, err)
      await warnIfNoViewer(slot, err)
      const done = markBusy(name)
      let r
      try {
        r = spawnSync('unity', ['--no-banner', '--non-interactive', 'command', '--project-path', slot.project, ...args],
          { encoding: 'utf8', stdio: ['inherit', 'pipe', 'inherit'], maxBuffer: 256 * 1024 * 1024 })
      } finally {
        markUsed(name)
        done()
      }
      process.stdout.write(r.stdout ?? '')
      if (r.status === 0 && asyncWait) recordAsyncWait(name, r.stdout)
      process.exitCode = r.status ?? 1
      break
    }
    case 'api': {
      const [name, action] = positional
      const method = API_ACTIONS[action]
      if (!name || !method) throw new Error(USAGE)
      const slot = await ensureSlot(name, err)
      await warnIfNoViewer(slot, err)
      markUsed(name)
      const r = await fetch(`http://127.0.0.1:${slot.agentPort}/${action}`, { method, signal: AbortSignal.timeout(30_000) })
      out(await r.text())
      if (!r.ok) process.exitCode = 1
      break
    }
    case 'sync': {
      if (!positional[0]) throw new Error(USAGE)
      await warnIfNoViewer(await ensureSlot(positional[0], out), out)
      const unlock = await lockSlot(positional[0])
      const done = markBusy(positional[0])
      try { await syncCommand(loadSlot(positional[0])) } finally {
        markUsed(positional[0])
        done()
        unlock()
      }
      break
    }
    case 'view': {
      if (!positional[0]) throw new Error(USAGE)
      serveViewer(positional[0], Number(flag('port') ?? await freePort()))
      break
    }
    case 'inject': {
      if (!positional[0]) throw new Error(USAGE)
      const unlock = await lockSlot(positional[0])
      try { out(await injectAgent(loadSlot(positional[0]))) } finally { unlock() }
      break
    }
    case 'status': {
      if (!positional[0]) throw new Error(USAGE)
      const slot = loadSlot(positional[0])
      out(JSON.stringify({
        ...slot,
        editorAlive: isAlive(slot.editorPid, slot.project),
        viewerAlive: isAlive(slot.viewerPid, viewerMarker(slot.name)),
        viewerUrl: slot.viewerPort ? `http://127.0.0.1:${slot.viewerPort}/` : null,
        agent: await agentState(slot) ?? null,
        owners: liveOwners(slot.name),
        idleSec: lastUsed(slot.name) ? Math.round((Date.now() - lastUsed(slot.name)) / 1000) : null,
        idleLimitSec: IDLE_MS / 1000,
      }, null, 2))
      break
    }
    case 'down': {
      if (!positional[0]) throw new Error(USAGE)
      const remove = rest.includes('--rm')
      const unlock = await lockSlot(positional[0])
      try { stopSlot(positional[0], remove) } finally {
        // --rm 이면 잠금 파일도 슬롯 폴더와 함께 지워졌다
        if (!remove) unlock()
      }
      out('[rt] 종료')
      break
    }
    default:
      out(USAGE)
  }
}

run().catch(e => {
  console.error(`[rt] ${(e as Error).message}`)
  process.exit(1)
})
