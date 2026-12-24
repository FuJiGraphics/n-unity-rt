// 화면 상태 판정. 실제로 잘못 보였던 순서를 그대로 넣어 확인한다
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { AgentState } from '../src/agent.ts'
import { decide, type Inputs } from '../src/phase.ts'
import type { Slot } from '../src/slot.ts'

const slot: Slot = { name: 's', source: '/a', project: '/b', editorVersion: '6000.3.1f1', created: true, editorPid: 1 }
const state = (o: Partial<AgentState> = {}): AgentState => ({
  slot: 's', pid: 1, instance: 'i', unity: '', isPlaying: false, willPlay: false, isPaused: false, isCompiling: false, isUpdating: false,
  isResolving: false, resolveError: null, refreshes: 0, refreshCompiling: false, compileFailed: false, compileErrors: [], activity: 'loaded', activityAgeMs: 9999,
  fast: false, playedAt: 0, frame: 1, scene: '', cameras: 1, muted: true, width: 1, height: 1, screenError: null, commandError: null, deviceIdError: null, tickAgeMs: 10, shownFrame: 1, speed: 1, errors: 0, streams: 0, ...o,
})
const input = (o: Partial<Inputs> = {}): Inputs => ({ slot, editorAlive: true, starterAlive: false, reply: { kind: 'ok', state: state() }, last: state(), syncing: false, wantPlay: false, wantStop: false, refusedMs: 0, ...o })
const ok = (o: Partial<AgentState>) => ({ kind: 'ok' as const, state: state(o) })
const phase = (o: Partial<Inputs>) => decide(input(o)).phase

test('게임 시작 중 연결이 끊겨도 시작하는 중으로 본다', () => {
  assert.equal(phase({ reply: ok({ willPlay: true }) }), 'loading')
  assert.equal(phase({ reply: { kind: 'refused' }, last: state({ willPlay: true }), refusedMs: 5000 }), 'loading')
  assert.equal(phase({ reply: { kind: 'refused' }, wantPlay: true, refusedMs: 5000 }), 'loading')
  assert.equal(phase({ reply: ok({ isPlaying: true, willPlay: true }) }), 'live')
})

test('실행 중 응답이 늦으면 바쁜 것이지 꺼진 것이 아니다', () => {
  assert.equal(phase({ reply: ok({ isPlaying: true, tickAgeMs: 5000 }) }), 'busy')
  assert.equal(phase({ reply: { kind: 'slow' }, last: state({ isPlaying: true }) }), 'busy')
  assert.equal(phase({ reply: ok({ isPlaying: true, tickAgeMs: 800 }) }), 'live')
})

test('컴파일이 끝나고 코드를 다시 불러오기 전에 준비됨으로 바뀌지 않는다', () => {
  assert.equal(phase({ reply: ok({ isCompiling: true }) }), 'syncing')
  assert.equal(phase({ reply: ok({ activity: 'compiled', activityAgeMs: 200 }) }), 'syncing')
  assert.equal(phase({ reply: { kind: 'refused' }, last: state({ activity: 'compiled' }), refusedMs: 1000 }), 'syncing')
  assert.equal(phase({ reply: ok({ activity: 'compiled', activityAgeMs: 3000 }) }), 'live')
})

test('컴파일 오류는 이유와 함께 보여 준다', () => {
  const v = decide(input({ reply: ok({ compileFailed: true, compileErrors: ['A.cs(1,1): error CS1002'], activity: 'compiled', activityAgeMs: 10 }) }))
  assert.equal(v.phase, 'failed')
  assert.match(v.error!, /CS1002/)
})

test('켜는 동안에는 중간 상태를 보여 주지 않는다', () => {
  const starting = { ...slot, starting: { at: 1, pid: 2, step: 'Unity 여는 중' } }
  for (const reply of [ok({}), ok({ isCompiling: true }), ok({ tickAgeMs: 9000 }), { kind: 'refused' as const }])
    assert.equal(phase({ slot: starting, starterAlive: true, reply }), 'starting')
  assert.equal(phase({ slot: starting, starterAlive: true, editorAlive: false }), 'starting')
})

test('꺼졌을 때 이유를 구분한다', () => {
  const off = (s: Partial<Slot>) => decide(input({ slot: { ...slot, ...s }, editorAlive: false }))
  assert.match(off({}).why!, /예상치 못하게/)
  assert.equal(off({ editorPid: undefined, stopped: { at: 1, why: '20분 동안 쓰지 않아 껐어요.' } }).why, '20분 동안 쓰지 않아 껐어요.')
  assert.match(off({ starting: { at: 1, pid: 2, step: '' } }).why!, /끊겼어요/)
  assert.equal(off({ failed: { at: 1, title: 'Unity 가 꺼짐', hint: '', detail: 'x' } }).phase, 'failed')
})

test('오래 연결되지 않으면 응답 없음으로 알린다', () => {
  assert.equal(phase({ reply: { kind: 'refused' }, refusedMs: 200_000 }), 'failed')
})
