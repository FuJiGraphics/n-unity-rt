#!/usr/bin/env node
// unity-rt CLI
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { askAgent } from '../src/agent.ts'
import { CompileError, describe, evalCode, pause, play, requireCli, resize, shot, step, stop, syncRunning, waitCalm, waitCondition } from '../src/game.ts'
import { ensureSlot, IDLE_MS, isOpening, lastUsed, liveOwners, markBusy, markUsed, offerViewer, usedByOthers, viewerUrl } from '../src/life.ts'
import { begin, type Kind } from '../src/recent.ts'
import { checkName, copyEdits, loadSlot, lockSlot, projectRoot, registerSlot, sameSource, type Slot, slotDir, slotExists, slotNames, stopEditor, type SyncResult, syncSlot } from '../src/slot.ts'
import { findSession, freePort, isAlive, UTF8_ENV } from '../src/sys.ts'
import { command } from '../src/unity.ts'
import { serveViewer, stopViewer, viewerInfo } from '../src/view.ts'

const USAGE = `사용법: unity-rt <명령> [슬롯] [인자]
  up [프로젝트 폴더] [--name 이름]     열기. 사본이 없으면 만들고, 있으면 원본의 최신 코드를 반영
  play [--scene 경로] [--until '식']   게임 시작. 실행될 때까지 대기 (--until: C# 식이 참이 될 때까지 더 대기)
  stop, pause, resume, step [횟수]     정지, 일시정지, 계속, 다음 프레임
  sync [--play] [--keep]               원본 코드 반영, 컴파일 결과까지 대기 (--play: 정지 후 반영하고 다시 시작, --keep: 사본에서 고친 파일 유지)
  eval '코드' | --file 경로            에디터에서 C# 실행 (return 값 출력)
  wait '식' [--pause] [--timeout 초]   C# 식이 참이 될 때까지 대기 (--pause: 그 프레임에서 멈춤)
  shot [파일.png]                      UI 를 포함한 게임 화면 저장
  logs [--level log|warn|error] [--grep 정규식] [--since-play] [--full]
  size 1080x1920 | auto                게임 해상도
  unity <인자...>                      공식 Unity CLI 의 unity command 실행
  status, list                         상태, 모든 슬롯
  down [--rm]                          끄기 (--rm: 사본 삭제). 보통은 자동으로 꺼짐
공통: --note '무엇을 확인하는지' 를 붙이면 화면의 최근 작업에 표시됨. 슬롯은 이 세션이 쓰는 것이 하나면 생략 가능`

// 값을 받는 옵션과 받지 않는 옵션
const OPTIONS: Record<string, { values?: string[], flags?: string[], args: [min: number, max: number] }> = {
  up: { values: ['name'], args: [0, 1] },
  play: { values: ['scene', 'until', 'timeout'], args: [0, 0] },
  stop: { args: [0, 0] }, pause: { args: [0, 0] }, resume: { args: [0, 0] }, step: { args: [0, 1] },
  sync: { flags: ['play', 'keep'], args: [0, 0] },
  eval: { values: ['file', 'timeout'], args: [0, 1] },
  wait: { values: ['timeout'], flags: ['pause'], args: [1, 1] },
  shot: { args: [0, 1] },
  logs: { values: ['level', 'grep', 'tail'], flags: ['since-play', 'full'], args: [0, 0] },
  size: { args: [1, 1] },
  status: { flags: ['json'], args: [0, 0] }, list: { args: [0, 0] },
  down: { flags: ['rm'], args: [0, 0] },
  // 내부용: 뷰어 서버, 화면의 다시 켜기 버튼
  view: { values: ['port'], args: [0, 0] }, open: { args: [0, 0] },
}

const out = (s: string) => console.log(s)
// 진행 메시지. stdout 은 결과 전용
const info = (s: string) => console.error(s)

type Parsed = { args: string[], opt: Record<string, string | undefined>, flag: Set<string> }

function parse(cmd: string, argv: string[]): Parsed {
  const spec = OPTIONS[cmd]
  const values = [...spec.values ?? [], 'note']
  const p: Parsed = { args: [], opt: {}, flag: new Set() }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) { p.args.push(a); continue }
    const name = a.slice(2)
    if (values.includes(name)) {
      if (argv[i + 1] === undefined) throw new Error(`${a} 뒤에 값이 필요함`)
      p.opt[name] = argv[++i]
    } else if (spec.flags?.includes(name)) p.flag.add(name)
    else throw new Error(`${cmd} 에 없는 옵션: ${a}. 쓸 수 있는 옵션: ${[...values, ...spec.flags ?? []].map(o => `--${o}`).join(' ')}`)
  }
  return p
}

const seconds = (text: string | undefined, fallback: number) => {
  const n = Number(text ?? fallback)
  if (!(n > 0)) throw new Error(`시간은 0 보다 큰 초 단위 숫자: ${text}`)
  return n * 1000
}

/**
 * [대상 슬롯 정하기]
 * - 첫 인자가 슬롯 이름이면 그 슬롯. 아니면 이 세션이 쓰는 슬롯이 하나일 때, 또는 현재 폴더의 프로젝트에 빈 슬롯이 하나일 때 그 슬롯
 * - 여러 개면 고르지 않고 실패한다. 다른 세션의 게임을 조작할 수 있다
 */
async function pickSlot(p: Parsed, [min, max]: [number, number]): Promise<string> {
  const named = p.args[0] && /^[^./\\][^/\\]*$/.test(p.args[0]) && slotExists(p.args[0]) ? p.args.shift() : undefined
  if (p.args.length > max) {
    if (!named && p.args.length === max + 1) loadSlot(p.args[0]) // 슬롯 이름을 잘못 쓴 것. 있는 이름을 알려 주며 실패한다
    throw new Error(`필요 없는 인자: ${p.args.slice(max).join(' ')}\n${USAGE}`)
  }
  if (p.args.length < min) throw new Error(`인자가 부족함\n${USAGE}`)
  if (named) return checkName(named)
  const names = slotNames(), me = await findSession()
  const mine = (await Promise.all(names.map(async n => me && (await liveOwners(n)).some(o => o.pid === me.pid) ? n : ''))).filter(Boolean)
  if (mine.length === 1) return mine[0]
  const root = projectRoot(process.cwd())
  const here = mine.length > 0 || !root ? [] : (await Promise.all(names.map(async n => sameSource(loadSlot(n), root) && !await usedByOthers(n) ? n : ''))).filter(Boolean)
  if (here.length === 1) return here[0]
  const some = mine.length > 0 ? mine : here.length > 0 ? here : names
  throw new Error(some.length > 0 ? `어느 슬롯인지 정할 수 없음. 이름을 붙여 다시 실행: ${some.join(', ')}` : '열린 것이 없음. 먼저 실행: unity-rt up <프로젝트 폴더>')
}

/**
 * [up 이 쓸 슬롯]
 * - 이 세션이 쓰던 슬롯, 기본 이름, 비어 있는 다른 슬롯 순. 모두 다른 세션이 쓰는 중이면 번호를 붙여 새로 만든다
 */
async function chooseSlot(source: string): Promise<string> {
  const me = await findSession(), base = checkName(basename(source).replace(/^\.+/, '') || 'project')
  const same = slotNames().filter(n => sameSource(loadSlot(n), source)).sort((a, b) => lastUsed(b) - lastUsed(a))
  for (const n of same) if (me && (await liveOwners(n)).some(o => o.pid === me.pid)) return n
  if (!slotExists(base)) return base
  for (const n of same.includes(base) ? [base, ...same.filter(x => x !== base)] : same) if (!await usedByOthers(n)) return n
  for (let i = 2; ; i++) if (!slotExists(`${base}-${i}`)) return `${base}-${i}`
}

function reportSync(r: SyncResult): void {
  const n = r.changed.length
  out(n === 0 ? '[rt] 원본에서 바뀐 파일 없음' : `[rt] 원본 변경 ${n}개 반영${n <= 10 ? `: ${r.changed.join(', ')}` : ''}`)
  if (r.reverted.length > 0) out(`[rt] 사본에서 바뀐 파일 ${r.reverted.length}개를 원본으로 되돌림: ${r.reverted.slice(0, 10).join(', ')} (바뀐 내용 보관: ${r.backup})`)
  if (r.kept.length > 0) out(`[rt] 사본에서 바뀐 파일 ${r.kept.length}개는 그대로 둠: ${r.kept.slice(0, 10).join(', ')}`)
}

const syncText = (r: SyncResult) => `바뀐 코드 반영${r.changed.length > 0 ? ` (파일 ${r.changed.length}개)` : ''}`

/**
 * [작업 실행]
 * - 도는 동안 슬롯을 사용 중으로 두고, 화면의 최근 작업에 시작과 끝을 남긴다
 */
async function working<T>(name: string, kind: Kind, text: string, work: () => Promise<T>, done?: (r: T) => string): Promise<T> {
  const release = await markBusy(name)
  const end = begin(name, 'ai', kind, text)
  try {
    const r = await work()
    end(false, done?.(r))
    return r
  } catch (e) { end(true); throw e } finally { markUsed(name); release() }
}

async function up(p: Parsed): Promise<void> {
  // 폴더 대신 슬롯 이름을 써도 된다
  const named = p.args[0] && !existsSync(p.args[0]) && slotNames().includes(p.args[0].normalize('NFC')) ? loadSlot(p.args[0]) : undefined
  if (named) p.opt.name ??= named.name
  const source = projectRoot(named?.source ?? p.args[0] ?? process.cwd())
  if (!source) throw new Error(`Unity 프로젝트 폴더가 아님: ${resolve(p.args[0] ?? process.cwd())}`)
  const name = p.opt.name ? checkName(p.opt.name) : await chooseSlot(source)
  if (slotExists(name) && !sameSource(loadSlot(name), source)) throw new Error(`${name} 은 다른 프로젝트(${loadSlot(name).source})의 슬롯. --name 으로 다른 이름을 지정`)
  const fresh = !slotExists(name) && await registerSlot(source, name)
  const me = await findSession()
  const known = (await liveOwners(name)).some(o => o.pid === me?.pid)
  const others = await usedByOthers(name)
  const before = loadSlot(name)
  const now = await isAlive(before.editorPid, before.project) ? await askAgent(before) : undefined
  // 원본을 반영하면 안 되는 이유. 다른 세션의 작업, 실행 중인 게임, 이 세션이 사본에 넣은 코드를 지킨다
  const skip = fresh || !before.created ? undefined
    : others ? '다른 세션도 쓰는 중이라'
      : now?.kind === 'ok' && now.state.isPlaying ? '게임이 실행 중이라'
        : known && (await copyEdits(before)).length > 0 ? '사본에서 바뀐 파일이 있어' : undefined
  if (fresh || !before.created || skip) await ensureSlot(name, info)
  else await sync(name, false, false)
  const slot = loadSlot(name)
  if (skip) out(`[rt] ${skip} 원본 변경은 반영하지 않음. 반영: unity-rt sync ${name}${others ? '. 따로 쓰려면: unity-rt up --name <다른 이름>' : ''}`)
  out(`슬롯: ${name}\n화면: ${viewerUrl(slot)}\n사본: ${slot.project}`)
  const r = await askAgent(slot)
  if (r.kind === 'ok') {
    out(`상태: ${describe(r.state)}`)
    if (r.state.screenError) out(`[rt] 화면을 볼 수 없음: ${r.state.screenError}`)
    if (r.state.compileFailed) { out(`[rt] 컴파일 오류가 있음\n${r.state.compileErrors.join('\n')}`); process.exitCode = 1 }
  }
  await offerViewer(slot, out)
}

/**
 * [원본 코드 반영]
 * - 꺼져 있으면 파일을 먼저 맞추고 켠다. 켠 뒤에 맞추면 임포트와 컴파일을 두 번 한다
 */
async function sync(name: string, keep: boolean, replay: boolean): Promise<void> {
  let result: SyncResult | undefined
  // 꺼졌는지는 잠금 안에서 본다. 기다리는 동안 다른 rt 가 켰으면 켜진 에디터에 반영해야 한다
  const unlock = await lockSlot(name, info)
  try {
    const slot = loadSlot(name)
    if (slot.created && !await isAlive(slot.editorPid, slot.project)) result = await syncSlot(slot, keep)
  } finally { unlock() }
  if (result) {
    const slot = await ensureSlot(name, info)
    const s = await waitCalm(slot)
    begin(name, 'ai', 'sync', syncText(result))(s.compileFailed)
    if (s.compileFailed) throw new CompileError(result, s.compileErrors.join('\n'))
  } else {
    const slot = await ensureSlot(name, info)
    if (replay) await working(name, 'stop', '게임 정지', () => stop(slot))
    result = await working(name, 'sync', '바뀐 코드 반영', async () => {
      const unlock = await lockSlot(name, info)
      try { return await syncRunning(slot, keep) } finally { unlock() }
    }, syncText)
  }
  reportSync(result)
}

async function status(name: string, asJson: boolean): Promise<void> {
  const slot = loadSlot(name)
  const editorAlive = await isAlive(slot.editorPid, slot.project)
  const [reply, viewer, owners, opening] = await Promise.all([editorAlive ? askAgent(slot) : undefined, viewerInfo(slot), liveOwners(name), isOpening(slot)])
  const idle = Math.round((Date.now() - lastUsed(name)) / 1000)
  if (asJson) {
    out(JSON.stringify({ ...slot, editorAlive, agent: reply?.kind === 'ok' ? reply.state : reply?.kind ?? null, viewer: viewer ? { url: viewerUrl(slot), tabs: viewer.tabs } : null, owners: owners.map(o => o.pid), idleSec: idle, idleLimitSec: IDLE_MS / 1000 }, null, 2))
    return
  }
  const text = opening ? `여는 중 (${slot.starting!.step})`
    : slot.starting ? `여는 작업이 중간에 끊김. 이어서 하기: unity-rt up ${name}`
    : !editorAlive ? `꺼짐${slot.failed ? ` - ${slot.failed.title}\n${slot.failed.detail}` : slot.stopped ? ` - ${slot.stopped.why}` : ''}`
    : reply?.kind !== 'ok' ? (reply?.kind === 'slow' ? '에디터가 바쁨' : '코드를 다시 불러오는 중')
      : reply.state.isCompiling ? '컴파일 중' : reply.state.compileFailed ? `컴파일 오류\n${reply.state.compileErrors.join('\n')}` : describe(reply.state)
  out(`슬롯: ${name} (원본 ${slot.source})\n상태: ${text}\n화면: ${viewer ? `${viewerUrl(slot)} (열린 탭 ${viewer.tabs}개)` : '꺼짐'}\n사본: ${slot.project}`)
  const edits = await copyEdits(slot)
  if (edits.length > 0) out(`사본에서 바뀐 파일: ${edits.slice(0, 20).join(', ')}`)
  out(`마지막 사용: ${ago(idle)}, 쓰는 세션 ${owners.length}개`)
}

const ago = (sec: number) => sec < 60 ? '방금' : sec < 3600 ? `${Math.floor(sec / 60)}분 전` : sec < 86400 ? `${Math.floor(sec / 3600)}시간 전` : `${Math.floor(sec / 86400)}일 전`

async function list(): Promise<void> {
  const names = slotNames()
  if (names.length === 0) { out('슬롯 없음. 먼저 실행: unity-rt up <프로젝트 폴더>'); return }
  const me = await findSession()
  const rows = await Promise.all(names.map(async n => {
    const slot = loadSlot(n)
    const [on, owners, opening] = await Promise.all([isAlive(slot.editorPid, slot.project), liveOwners(n), isOpening(slot)])
    const who = owners.some(o => o.pid === me?.pid) ? '이 세션' : owners.length > 0 ? '다른 세션' : '-'
    return [n, opening ? '여는 중' : on ? '켜짐' : '꺼짐', who, ago((Date.now() - lastUsed(n)) / 1000), slot.source]
  }))
  const table = [['슬롯', '상태', '사용', '마지막 사용', '원본'], ...rows]
  // 한글은 화면에서 두 칸을 차지한다
  const width = (s: string) => [...s].reduce((w, c) => w + (/[ᄀ-ᇿ⺀-꓏가-힣＀-｠]/.test(c) ? 2 : 1), 0)
  const widths = table[0].map((_, i) => Math.max(...table.map(r => width(r[i]))))
  for (const r of table) out(r.map((c, i) => i === r.length - 1 ? c : c + ' '.repeat(widths[i] - width(c) + 2)).join(''))
}

type LogEntry = { timestampUtc: string, level: string, message: string, stackTrace?: string }

async function logs(name: string, p: Parsed): Promise<void> {
  const slot = await ensureSlot(name, info)
  const level = p.opt.level ?? 'log'
  if (!['log', 'warn', 'error'].includes(level)) throw new Error('--level 은 log, warn, error 중 하나')
  // 공식 패키지가 보관하는 최대 줄 수
  const tail = Number(p.opt.tail ?? 2000)
  if (!Number.isInteger(tail) || tail < 1) throw new Error('--tail 은 1 이상의 정수')
  await requireCli(slot)
  const r = await working(name, 'other', p.opt.note ?? '콘솔 로그 확인', () =>
    command<{ entries: LogEntry[] }>(slot.project, ['console', 'get', '--tail', String(tail), '--level', level]))
  if (!p.opt.tail && r.entries.length === tail) info(`[rt] 최근 ${tail}줄만 확인함. 더 앞의 로그는 빠졌을 수 있음`)
  const now = p.flag.has('since-play') ? await waitCalm(slot) : undefined
  if (now?.playedAt === 0) throw new Error('이번에 켠 뒤로 게임을 시작한 적이 없음')
  const since = now?.playedAt ?? 0
  const grep = p.opt.grep ? new RegExp(p.opt.grep, 'i') : undefined
  // 같은 메시지는 묶는다. 처음과 마지막 시각을 남겨 순서를 알 수 있게 한다
  const groups = new Map<string, { first: string, last: string, count: number, e: LogEntry }>()
  for (const e of r.entries) {
    if (Date.parse(e.timestampUtc) < since || (grep && !grep.test(e.message))) continue
    const key = `${e.level}\n${e.message}`, g = groups.get(key)
    if (g) { g.last = e.timestampUtc; g.count++ } else groups.set(key, { first: e.timestampUtc, last: e.timestampUtc, count: 1, e })
  }
  const time = (t: string) => new Date(t).toTimeString().slice(0, 8)
  const full = p.flag.has('full')
  for (const { first, last, count, e } of groups.values()) {
    const lines = e.message.trimEnd().split('\n')
    const text = full ? e.message.trimEnd() : lines[0].slice(0, 400) + (lines.length > 1 ? ` (+${lines.length - 1}줄, --full 로 전체)` : '')
    out(`${time(first)}${count > 1 ? `~${time(last)} ${count}번` : ''} [${e.level}] ${text}`)
    if (full && e.stackTrace) out(e.stackTrace.trimEnd().split('\n').map(l => `    ${l}`).join('\n'))
  }
  if (groups.size === 0) out('해당하는 로그 없음')
}

function saveShot(name: string, target: string | undefined, png: Buffer): string {
  if (target) { const file = resolve(target); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, png); return file }
  const dir = join(slotDir(name), 'shots')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}.png`)
  writeFileSync(file, png)
  // 최근 30장만 남긴다
  for (const old of readdirSync(dir).sort().slice(0, -30)) rmSync(join(dir, old))
  return file
}

/**
 * [공식 Unity CLI 그대로 실행]
 * - --project-path 는 rt 가 붙인다. 사용자 에디터를 가리키지 못하게 막는다
 */
async function passthrough(argv: string[]): Promise<void> {
  const p: Parsed = { args: argv, opt: {}, flag: new Set() }
  const name = await pickSlot(p, [1, Infinity])
  const args = p.args
  if (args.length === 0) throw new Error(USAGE)
  if (args.includes('--project-path')) throw new Error('--project-path 는 rt 가 붙임. 빼고 다시 실행')
  if (args.includes('capture') && args.includes('screen')) throw new Error('--source screen 은 사용자 화면에 Unity 창을 띄움. 대신: unity-rt shot')
  const slot = await ensureSlot(name, info)
  await offerViewer(slot, info)
  await requireCli(slot)
  const code = await working(name, 'other', 'Unity 명령 실행', () => new Promise<number>((ok, fail) => {
    const child = spawn('unity', ['--no-banner', '--non-interactive', 'command', '--project-path', slot.project, ...args], { stdio: 'inherit', env: UTF8_ENV })
    child.on('error', fail)
    child.on('close', c => ok(c ?? 1))
  }))
  process.exitCode = code
}

const CONTROL: Record<string, { text: string, run: (slot: Slot, p: Parsed) => ReturnType<typeof stop> }> = {
  stop: { text: '게임 정지', run: s => stop(s) },
  pause: { text: '일시정지', run: s => pause(s, true) },
  resume: { text: '계속', run: s => pause(s, false) },
  step: { text: '다음 프레임', run: (s, p) => {
    const n = Number(p.args[0] ?? 1)
    if (!Number.isInteger(n) || n < 1 || n > 1000) throw new Error('횟수는 1 에서 1000 사이의 정수')
    return step(s, n)
  } },
}

async function main(): Promise<void> {
  const [cmd, ...argv] = process.argv.slice(2)
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') { out(USAGE); return }
  if (cmd === 'unity') return passthrough(argv)
  if (!Object.hasOwn(OPTIONS, cmd)) throw new Error(`없는 명령: ${cmd}\n${USAGE}`)
  const p = parse(cmd, argv)
  if (cmd === 'up') return up(p)
  if (cmd === 'list') return list()

  const name = await pickSlot(p, OPTIONS[cmd].args)
  if (cmd === 'view') return serveViewer(name, Number(p.opt.port ?? await freePort()))
  if (cmd === 'open') { await ensureSlot(name, info, 'user'); return }
  if (cmd === 'status') return status(name, p.flag.has('json'))
  if (cmd === 'logs') return logs(name, p)
  if (cmd === 'down') {
    const slot = loadSlot(name), remove = p.flag.has('rm')
    if (remove && await usedByOthers(name)) throw new Error(`${name} 은 다른 세션이 쓰는 중이라 지우지 않음`)
    const unlock = await lockSlot(name, info)
    try {
      await stopEditor(name, remove ? '사본을 지웠어요.' : '요청으로 껐어요.')
      await stopViewer(slot)
      for (const d of ['owners', 'busy']) rmSync(join(slotDir(name), d), { recursive: true, force: true })
    } finally { unlock() }
    if (remove) rmSync(slotDir(name), { recursive: true, force: true })
    out(remove ? `[rt] ${name} 을 끄고 사본을 지움` : `[rt] ${name} 을 끔`)
    return
  }
  if (cmd === 'sync') {
    await sync(name, p.flag.has('keep'), p.flag.has('play'))
    if (p.flag.has('play')) out(describe(await working(name, 'play', '게임 시작', () => play(loadSlot(name), undefined, 300_000))))
    await offerViewer(loadSlot(name), info)
    return
  }

  const slot = await ensureSlot(name, info)
  await offerViewer(slot, info)
  const note = p.opt.note
  if (CONTROL[cmd]) out(describe(await working(name, cmd as Kind, note ?? CONTROL[cmd].text, () => CONTROL[cmd].run(slot, p))))
  else if (cmd === 'play') {
    const start = Date.now(), timeout = seconds(p.opt.timeout, 300)
    let s = await working(name, 'play', note ?? '게임 시작', () => play(slot, p.opt.scene, timeout))
    if (p.opt.until) {
      await working(name, 'wait', note ?? '준비될 때까지 대기', () => waitCondition(slot, p.opt.until!, false, Math.max(1000, timeout - (Date.now() - start))))
      s = await waitCalm(slot)
    }
    out(`${describe(s)} (${((Date.now() - start) / 1000).toFixed(1)}초)`)
  } else if (cmd === 'eval') {
    if (!p.opt.file === !p.args[0]) throw new Error("코드나 --file 중 하나를 지정: unity-rt eval 'return Time.frameCount;'")
    await requireCli(slot)
    if (p.opt.file && !existsSync(p.opt.file)) throw new Error(`파일 없음: ${resolve(p.opt.file)}`)
    const r = await working(name, 'other', note ?? '게임 코드 실행', () => evalCode(slot, p.opt.file ? { file: resolve(p.opt.file) } : { code: p.args[0] }, seconds(p.opt.timeout, 30) / 1000))
    out(typeof r === 'string' ? r : JSON.stringify(r, null, 2))
  } else if (cmd === 'wait') {
    const frame = await working(name, 'wait', note ?? (p.flag.has('pause') ? '조건이 맞으면 멈추도록 대기' : '조건 대기'), () => waitCondition(slot, p.args[0], p.flag.has('pause'), seconds(p.opt.timeout, 60)))
    out(`프레임 ${frame} 에서 참이 됨${p.flag.has('pause') ? '. 일시정지함' : ''}`)
  } else if (cmd === 'shot') {
    if (p.args[0] && extname(p.args[0]).toLowerCase() !== '.png') throw new Error(`저장할 파일은 .png 여야 함: ${p.args[0]}`)
    out(saveShot(name, p.args[0], await working(name, 'other', note ?? '화면 저장', () => shot(slot))))
  } else if (cmd === 'size') {
    const m = p.args[0].match(/^(\d+)x(\d+)$/)
    if (!m && p.args[0] !== 'auto') throw new Error('크기는 1080x1920 처럼 쓰거나 auto')
    out(describe(await working(name, 'other', note ?? '게임 해상도 변경', () => resize(slot, Number(m?.[1] ?? 0), Number(m?.[2] ?? 0)))))
  }
}

main().catch(e => {
  if (e instanceof CompileError) reportSync(e.result)
  console.error(`[rt] 오류: ${(e as Error).message}`)
  process.exit(1)
})
