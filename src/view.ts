// 웹 뷰어 서버: 뷰어 페이지를 주고, /api/* 를 슬롯 에이전트로 넘긴다
// 에이전트가 도메인 리로드로 내려가면 다시 주입한다
import { spawn } from 'node:child_process'
import { openSync, readFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { agentState, injectAgent } from './agent.ts'
import { freePort } from './net.ts'
import { isAlive, loadSlot, saveSlot, type Slot, slotDir, verifySlotPorts, viewerMarker } from './slot.ts'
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

  // 에이전트 감시: 응답이 없고 에디터가 ready 면 다시 주입
  const watch = async () => {
    const slot = loadSlot(slotName)
    if (reinjecting || !isAlive(slot.editorPid, slot.project)) return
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
    if (url.startsWith('/api/')) {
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
