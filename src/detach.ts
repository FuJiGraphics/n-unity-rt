// 프로그램을 켜고 pid 를 출력한 뒤 바로 끝난다 (sys.ts startDetached). 사용법: detach.ts <출력을 덧붙일 파일, 없으면 ''> <명령> [인자...]
import { spawn } from 'node:child_process'
import { openSync } from 'node:fs'

const [log, cmd, ...args] = process.argv.slice(2)
const out = log ? openSync(log, 'a') : 'ignore'
const child = spawn(cmd, args, { detached: true, stdio: ['ignore', out, out], windowsHide: true })
child.once('spawn', () => { child.unref(); console.log(child.pid) })
child.once('error', e => { console.error(e.message); process.exitCode = 1 })
