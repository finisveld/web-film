import assert from 'node:assert/strict'
import test from 'node:test'
import { codecConfig, idr, Incompatible } from '../dist/media.js'

test('an AVC extension byte cannot stand in for an empty PPS', () => {
  const header = '00000000: 0142 c00a ffe1 0001 6701 '
  assert.throws(() => codecConfig(header + '0000 68'), Incompatible)
  const { pps } = codecConfig(header + '0001 68')
  assert.deepEqual(pps, Buffer.from([0x68]))
})

test('independent samples need a complete sequence of length-prefixed NAL units', () => {
  const valid = '0000000209f0 000000026501 000000026502'
  const sample = (tail) => Buffer.from((valid + tail).replaceAll(' ', ''), 'hex')
  assert.ok(idr(sample('')))
  assert.ok(idr(sample('000000010a')))
  for (const tail of ['00', '00000000', '0000000006', '0000000206', '0000000141']) {
    assert.equal(idr(sample(tail)), false, tail)
  }
  assert.equal(idr(Buffer.from('0000000106', 'hex')), false)
})
