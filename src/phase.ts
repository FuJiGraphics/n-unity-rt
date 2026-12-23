// 화면에 보일 상태 판정. 입력만으로 정하는 순수 함수라 에디터 없이 시험한다 (test/phase.test.ts)
import type { AgentReply, AgentState } from './agent.ts'
import type { Slot } from './slot.ts'

export type Phase =
  | 'starting' // 여는 중 (복사, 에디터 시작, 첫 임포트)
  | 'syncing'  // 바뀐 코드 반영, 컴파일, 코드 다시 불러오기
  | 'loading'  // 게임 시작 중
  | 'stopping' // 게임 정지 중
  | 'busy'     // 에디터가 다른 작업을 처리하는 중
  | 'live'     // 조작할 수 있음
  | 'failed'   // 사람이나 AI 가 고쳐야 이어짐
  | 'off'      // 꺼짐

export type Inputs = {
  slot: Slot
  editorAlive: boolean
  // 켜고 있는 rt 가 살아 있는지
  starterAlive: boolean
  reply: AgentReply
  // 마지막으로 받은 정상 상태. 이번에 켠 에디터에서 받은 적이 없으면 undefined
  last?: AgentState
  // 진행 중이거나 방금 요청한 작업
  syncing: boolean
  wantPlay: boolean
  wantStop: boolean
  // 연결이 안 되기 시작한 뒤 지난 시간
  refusedMs: number
}

export type Verdict = { phase: Phase, title?: string, hint?: string, error?: string, why?: string, step?: string }

// 메인 스레드가 이보다 오래 돌지 않으면 바쁜 것으로 본다. 짧은 끊김마다 문구가 바뀌지 않게 한다
const BUSY_MS = 1500
// 컴파일이 끝난 뒤 코드를 다시 불러오기 시작할 때까지의 간격 (실측 0.25초)
const RELOAD_GAP_MS = 2000
// 코드를 다시 불러오는 데 이보다 오래 걸리면 더 기다려도 되는지 알 수 없다
export const REFUSED_LIMIT_MS = 180_000

export function decide(i: Inputs): Verdict {
  const { slot, reply, last } = i
  if (!i.editorAlive && !(slot.starting && i.starterAlive)) {
    if (slot.failed) return { phase: 'failed', title: slot.failed.title, hint: slot.failed.hint, error: slot.failed.detail }
    if (slot.starting) return { phase: 'off', why: '여는 작업이 중간에 끊겼어요.' }
    return { phase: 'off', why: slot.stopped?.why ?? (slot.editorPid ? 'Unity 가 예상치 못하게 꺼졌어요.' : '') }
  }
  // 켜는 동안에는 컴파일, 임포트, 코드 다시 불러오기가 이어진다. 중간 상태를 하나하나 보여 주지 않는다
  if (slot.starting && i.starterAlive) return { phase: 'starting', step: slot.starting.step }
  // 게임 시작, 정지, 반영 중에는 연결이 끊기거나 늦는 것이 정상이다. 이유를 아는 문구를 먼저 쓴다
  const known: Phase | undefined = i.syncing ? 'syncing' : i.wantPlay ? 'loading' : i.wantStop ? 'stopping' : undefined
  if (reply.kind !== 'ok') {
    if (!last) return { phase: 'starting' }
    if (reply.kind === 'refused' && i.refusedMs > REFUSED_LIMIT_MS)
      return { phase: 'failed', title: '응답 없음', hint: '곧 자동으로 꺼져요. 그다음 다시 켤 수 있어요', error: `${Math.round(i.refusedMs / 1000)}초 동안 Unity 에 연결되지 않음` }
    if (known) return { phase: known }
    if (reply.kind === 'slow') return { phase: 'busy' }
    // 연결 거부는 코드를 다시 불러오는 중이라는 뜻이다. 직전에 Play 로 넘어가던 중이었으면 게임 시작이다
    return { phase: last.willPlay && !last.isPlaying ? 'loading' : 'syncing' }
  }
  const s = reply.state
  if (i.syncing || s.isCompiling) return { phase: 'syncing' }
  // 컴파일이 끝나고 코드를 다시 불러오기 전에 잠깐 "준비됨" 이 되는 것을 막는다. 바뀐 어셈블리가 없으면 다시 불러오지 않는다
  if (s.activity === 'compiled' && !s.compileFailed && s.activityAgeMs < RELOAD_GAP_MS) return { phase: 'syncing' }
  if (s.willPlay && !s.isPlaying) return { phase: 'loading' }
  if (s.compileFailed && !s.isPlaying) return { phase: 'failed', title: '코드 오류', hint: 'AI 가 고치면 자동으로 이어져요', error: s.compileErrors.join('\n') }
  if (i.wantPlay && !s.isPlaying) return { phase: 'loading' }
  if (i.wantStop && s.isPlaying) return { phase: 'stopping' }
  if (s.tickAgeMs > BUSY_MS) return { phase: i.wantPlay ? 'loading' : 'busy' }
  return { phase: 'live' }
}
