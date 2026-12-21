// 웹 뷰어 서버: 뷰어 페이지를 주고, /api/* 를 슬롯 에이전트로 넘긴다
// 에이전트가 도메인 리로드로 내려가면 다시 주입한다
import { spawn } from 'node:child_process'
import { openSync, readFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { agentState, injectAgent } from './agent.ts'
import { freePort } from './net.ts'
import { markUsed, stopReason } from './life.ts'
import { isAlive, loadSlot, saveSlot, type Slot, slotDir, stopSlot, tryLockSlot, verifySlotPorts, viewerMarker } from './slot.ts'
import { unity } from './unity.ts'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const VIEWER = join(ROOT, 'viewer', 'index.html')

/**
 * [뷰어 서버를 백그라운드로 실행]
 * - rt view 를 detached 로 띄우고 응답할 때까지 기다린다. 이미 떠 있으면 그대로 쓴다
 * - 출력은 슬롯 폴더의 viewer.log
 * - 반환값: 뷰어 URL
 */
export async function spawnViewer(slot: Slot): Promise<string> {
  if (!isAlive(slot.viewerPid, viewerMarker(slot.name))) {
    const port = slot.viewerPort ?? await freePort()
    const log = openSync(join(slotDir(slot.name), 'viewer.log'), 'a')
    const child = spawn(process.execPath, [join(ROOT, 'bin', 'rt.ts'), 'view', slot.name, '--port', String(port)], {
      detached: true, stdio: ['ignore', log, log],
    })
    child.unref()
    slot.viewerPid = child.pid
    slot.viewerPort = port
    saveSlot(slot)
  }
  const url = `http://127.0.0.1:${slot.viewerPort}/`
  for (let i = 0; i < 50; i++) {
    const ok = await fetch(url, { signal: AbortSignal.timeout(500) }).then(r => r.ok, () => false)
    if (ok) return url
    await new Promise(r => setTimeout(r, 100))
  }
  throw new Error(`뷰어가 응답하지 않음. 로그: ${join(slotDir(slot.name), 'viewer.log')}`)
}

export function serveViewer(slotName: string, port: number): void {
  let reinjecting = false
  let ticks = 0
  let ticking = false
  // 이 뷰어로 화면을 보는 연결 수. 브라우저가 끊으면 res close 로 바로 줄어든다
  let watchers = 0

  // 2초마다: 슬롯을 끌지 판단 (src/life.ts), 에이전트가 내려갔으면 다시 주입
  const watch = async () => {
    if (reinjecting || ticking) return
    ticking = true
    try { await tick() } catch (e) {
      // 슬롯이 삭제됐으면(down --rm) 뷰어도 끝낸다
      console.log(`[rt] 감시 오류: ${(e as Error).message}`)
      if ((e as Error).message.startsWith('슬롯 없음')) process.exit(0)
    } finally { ticking = false }
  }
  const tick = async () => {
    const slot = loadSlot(slotName)
    if (stopReason(slot, watchers)) {
      // rt 명령이 잠금을 잡고 있으면 다음 주기에. 잠금 안에서 다시 판단해 그사이 들어온 사용을 놓치지 않는다
      const unlock = tryLockSlot(slotName)
      if (!unlock) return
      const reason = stopReason(loadSlot(slotName), watchers)
      if (reason) {
        console.log(`[rt] ${reason}: 슬롯 종료`)
        stopSlot(slotName, false)
      }
      unlock()
      if (reason) process.exit(0)
      return
    }
    // 10초마다 포트 충돌 검사. 컴파일, Play 뒤에 패키지가 프로세스를 다시 띄울 수 있다
    if (++ticks % 5 === 0) {
      try { verifySlotPorts(slot) } catch (e) { console.log(`[rt] ${(e as Error).message}`); return }
    }
    if (await agentState(slot)) return
    const st = unity(['status', '--project-path', slot.project, '--format', 'json'], 10_000)
    if (!st.ok || !st.stdout.includes('"state": "ready"')) return
    reinjecting = true
    try {
      console.log(`[rt] 에이전트 재주입: ${await injectAgent(slot)}`)
    } catch (e) {
      console.log(`[rt] 재주입 실패: ${(e as Error).message}`)
    } finally {
      reinjecting = false
    }
  }
  setInterval(watch, 2000)

  createServer((req, res) => {
    const url = req.url ?? '/'
    if (url === '/' || url === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(readFileSync(VIEWER).toString().replaceAll('__SLOT__', slotName))
      return
    }
    // rt 가 뷰어를 보는 사람이 있는지 묻는다 (src/life.ts warnIfNoViewer)
    if (url === '/rt/viewers') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ watchers }))
      return
    }
    if (url.startsWith('/api/')) {
      // 사용자가 뷰어에서 누른 조작은 사용으로 본다. 화면 갱신용 상태 조회와 스트림은 제외 (시청자 수는 따로 본다)
      if (req.method === 'POST') markUsed(slotName)
      if (url.startsWith('/api/stream')) {
        watchers++
        res.on('close', () => { watchers--; markUsed(slotName) })
      }
      const slot = loadSlot(slotName)
      if (!slot.agentPort) { res.writeHead(503); res.end('{"error":"agent not injected"}'); return }
      const upstream = request({
        host: '127.0.0.1', port: slot.agentPort, method: req.method, path: url.slice(4),
      }, up => {
        res.writeHead(up.statusCode ?? 502, up.headers)
        up.pipe(res)
      })
      upstream.on('error', () => {
        if (!res.headersSent) res.writeHead(502)
        res.end('{"error":"agent unreachable"}')
      })
      // 뷰어 쪽 연결이 끊기면 (스트림 탭 닫기 등) 에이전트 연결도 닫는다. req 의 close 는 본문을 다 읽으면 바로 발생하므로 res 기준
      res.on('close', () => upstream.destroy())
      req.pipe(upstream)
      return
    }
    res.writeHead(404)
    res.end()
  }).listen(port, '127.0.0.1', () => {
    console.log(`[rt] 뷰어: http://127.0.0.1:${port}/`)
  })
}
