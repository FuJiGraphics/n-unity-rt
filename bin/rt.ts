#!/usr/bin/env node
// unity-rt CLI
import { agentState, freePort, injectAgent } from '../src/agent.ts'
import { createSlot, isAlive, loadSlot, startEditor, stopSlot } from '../src/slot.ts'
import { serveViewer } from '../src/view.ts'

const [cmd, ...rest] = process.argv.slice(2)
const flag = (name: string) => {
  const i = rest.indexOf(`--${name}`)
  return i >= 0 ? rest[i + 1] : undefined
}
const positional = rest.filter((a, i) => !a.startsWith('--') && !(i > 0 && rest[i - 1].startsWith('--')))

const USAGE = `사용법
  rt up <project> [--name <slot>]   사본 만들기, 에디터 실행, 에이전트 주입
  rt view <slot> [--port <n>]       웹 뷰어 실행 (에이전트 자동 재주입)
  rt inject <slot>                  에이전트 다시 주입
  rt status <slot>                  슬롯, 에디터, 에이전트 상태
  rt down <slot> [--rm]             에디터 종료 (--rm: 사본 삭제)`

async function main(): Promise<void> {
  switch (cmd) {
    case 'up': {
      if (!positional[0]) throw new Error(USAGE)
      let t = Date.now()
      const slot = createSlot(positional[0], flag('name'))
      console.log(`[rt] 사본: ${slot.project} (${Date.now() - t}ms)`)
      t = Date.now()
      startEditor(slot)
      console.log(`[rt] 에디터 ready: pid ${slot.editorPid} (${Date.now() - t}ms)`)
      t = Date.now()
      console.log(`[rt] 에이전트: ${await injectAgent(slot)} (${Date.now() - t}ms)`)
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
      console.log(JSON.stringify({ ...slot, editorAlive: isAlive(slot.editorPid, slot.project), agent: await agentState(slot) ?? null }, null, 2))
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
