// 포트 확인
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:net'

/**
 * [빈 포트 하나 받기]
 * - OS 가 고른 임시 포트. Unity 에디터가 자동으로 고르는 범위(7800-7849)와 겹치지 않는다
 */
export function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createServer()
    s.once('error', rej)
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port
      s.close(() => res(port))
    })
  })
}

/**
 * [포트를 LISTEN 중인 프로세스]
 * - 주소(127.0.0.1, *, ::1)를 가리지 않고 모은다
 * - 반환값: pid 목록 (없으면 빈 배열)
 */
export function listeners(port: number): number[] {
  const r = spawnSync('lsof', ['-nP', '-t', `-iTCP:${port}`, '-sTCP:LISTEN'], { encoding: 'utf8' })
  return [...new Set(r.stdout.split('\n').filter(Boolean).map(Number))]
}
