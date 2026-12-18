#!/usr/bin/env node
// unity-rt CLI
import { agentState, injectAgent } from '../src/agent.ts'
import { freePort } from '../src/net.ts'
import { basename, resolve } from 'node:path'
import { createSlot, isAlive, loadSlot, lockSlot, startEditor, stopSlot, syncSlot, verifySlotPorts, viewerMarker } from '../src/slot.ts'
import { unity } from '../src/unity.ts'
import { serveViewer, spawnViewer } from '../src/view.ts'

const [cmd, ...rest] = process.argv.slice(2)
const flag = (name: string) => {
  const i = rest.indexOf(`--${name}`)
  return i >= 0 ? rest[i + 1] : undefined
}
const positional = rest.filter((a, i) => !a.startsWith('--') && !(i > 0 && rest[i - 1].startsWith('--')))

const USAGE = `사용법
  rt up <project> [--name <slot>]   사본 만들기, 에디터 실행, 에이전트 주입, 뷰어 실행
  rt sync <slot>                    원본 변경을 사본에 반영하고 컴파일 완료까지 대기
  rt status <slot>                  슬롯, 에디터, 에이전트, 뷰어 상태
  rt down <slot> [--rm]             에디터, 뷰어 종료 (--rm: 사본 삭제)
  rt view <slot> [--port <n>]       뷰어 서버를 이 프로세스로 실행 (up 이 백그라운드로 띄움)
  rt inject <slot>                  에이전트 다시 주입`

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

// 슬롯을 바꾸는 명령은 잠금 안에서 실행한다
const LOCKED = new Set(['up', 'sync', 'down', 'inject'])

async function main(): Promise<void> {
  if (LOCKED.has(cmd) && positional[0]) {
    const name = cmd === 'up' ? flag('name') ?? basename(resolve(positional[0])) : positional[0]
    const unlock = lockSlot(name)
    try { await run() } finally { unlock() }
    return
  }
  await run()
}

async function run(): Promise<void> {
  switch (cmd) {
    case 'up': {
      if (!positional[0]) throw new Error(USAGE)
      let t = Date.now()
      const slot = createSlot(positional[0], flag('name'))
      console.log(`[rt] 사본: ${slot.project} (${Date.now() - t}ms)`)
      t = Date.now()
      if (isAlive(slot.editorPid, slot.project))
        console.log(`[rt] 주의: 슬롯 ${slot.name} 에디터가 이미 실행 중이라 그대로 씀. 다른 세션이 쓰는 중일 수 있음 (따로 쓰려면 --name 으로 다른 슬롯)`)
      await startEditor(slot)
      console.log(`[rt] 에디터 ready: pid ${slot.editorPid} (${Date.now() - t}ms)`)
      t = Date.now()
      console.log(`[rt] 에이전트: ${await injectAgent(slot)} (${Date.now() - t}ms)`)
      console.log(`[rt] 뷰어: ${await spawnViewer(slot)}`)
      // 패키지가 ready 뒤에 띄우는 프로세스(relay 등)까지 보려고 잠시 기다렸다가 한 번 더 검사한다. 이후는 뷰어가 주기적으로 검사
      await sleep(5000)
      verifySlotPorts(slot)
      console.log(`[rt] 사본 경로 (unity command --project-path 에 사용): ${slot.project}`)
      break
    }
    case 'sync': {
      const slot = loadSlot(positional[0])
      if (!isAlive(slot.editorPid, slot.project)) throw new Error(`에디터가 꺼져 있음. rt up ${slot.source} --name ${slot.name}`)
      if ((await agentState(slot))?.isPlaying) throw new Error('Play 중. 정지한 뒤 다시 실행 (뷰어의 Play 정지, 또는 unity command editor.playmode stop)')
      const changed = syncSlot(slot)
      if (changed.length === 0) { console.log('[rt] 변경 없음'); break }
      console.log(`[rt] 반영 ${changed.length}개${changed.length <= 20 ? `: ${changed.join(', ')}` : ''}`)
      const r = unity(['command', '--project-path', slot.project, '--result-only', '--format', 'json', 'asset', 'refresh'], 600_000)
      if (!r.ok) throw new Error(`asset refresh 실패: ${(r.stderr || r.stdout).trim()}`)
      if ((JSON.parse(r.stdout) as { compiling: boolean }).compiling) {
        await waitCompile(slot.project)
        console.log('[rt] 컴파일 완료')
      }
      // 도메인 리로드로 에이전트가 내려갔으면 다시 올린다 (뷰어가 떠 있으면 뷰어도 2초 안에 올린다. 늦게 올린 쪽이 이전 것을 내린다)
      if (!await agentState(slot)) console.log(`[rt] 에이전트: ${await injectAgent(slot)}`)
      verifySlotPorts(slot)
      break
    }
    case 'view': {
      if (!positional[0]) throw new Error(USAGE)
      serveViewer(positional[0], Number(flag('port') ?? await freePort()))
      break
    }
    case 'inject': {
      console.log(await injectAgent(loadSlot(positional[0])))
      break
    }
    case 'status': {
      const slot = loadSlot(positional[0])
      console.log(JSON.stringify({
        ...slot,
        editorAlive: isAlive(slot.editorPid, slot.project),
        viewerAlive: isAlive(slot.viewerPid, viewerMarker(slot.name)),
        viewerUrl: slot.viewerPort ? `http://127.0.0.1:${slot.viewerPort}/` : null,
        agent: await agentState(slot) ?? null,
      }, null, 2))
      break
    }
    case 'down': {
      stopSlot(positional[0], rest.includes('--rm'))
      console.log('[rt] 종료')
      break
    }
    default:
      console.log(USAGE)
  }
}

main().catch(e => {
  console.error(`[rt] ${(e as Error).message}`)
  process.exit(1)
})
