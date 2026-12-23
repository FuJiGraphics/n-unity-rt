// 커밋한 device-id.dylib 가 지금 소스로 만든 것인지. 소스만 고치고 다시 만들지 않으면 사본에는 이전 동작이 들어간다
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

const agent = join(import.meta.dirname, '../agent')

test('device-id.dylib 는 지금 소스로 만든 것이다 (아니면 npm run build:device-id)', () => {
  const hash = createHash('sha256').update(readFileSync(join(agent, 'device_id.c'))).digest('hex')
  assert.ok(readFileSync(join(agent, 'device-id.dylib')).includes(`source:${hash}`))
})
