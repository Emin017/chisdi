import { test, describe } from 'node:test'
import * as assert from 'node:assert/strict'
import { SourceResolver } from '../sourceResolver'

const files = new Set([
  '/home/u/chisdi/fangshan/fangshan/src/FangShanALU.scala',
  '/home/u/chisdi/fangshan/build.sc',
  '/nix/store/abc-source/src/main/scala/chisel3/FixedIOModule.scala',
  '/elsewhere/Lib.scala',
])
const exists = (p: string) => files.has(p)

describe('SourceResolver', () => {
  const roots = ['/home/u/chisdi/fangshan']

  test('finds sandbox paths by their trailing components under a root', () => {
    const r = new SourceResolver({ roots, exists })
    assert.deepEqual(r.resolve('/build/fangshan/src/FangShanALU.scala'), {
      file: '/home/u/chisdi/fangshan/fangshan/src/FangShanALU.scala',
      inRoots: true,
    })
  })

  test('resolves paths relative to the firtool working directory', () => {
    const r = new SourceResolver({ roots, exists })
    assert.equal(r.resolve('fangshan/src/FangShanALU.scala')?.file, '/home/u/chisdi/fangshan/fangshan/src/FangShanALU.scala')
  })

  test('explicit mappings win and existing absolute paths are kept', () => {
    const r = new SourceResolver({
      roots,
      exists,
      mappings: { '/build/nix/store': '/nix/store' },
    })
    assert.deepEqual(r.resolve('/build/nix/store/abc-source/src/main/scala/chisel3/FixedIOModule.scala'), {
      file: '/nix/store/abc-source/src/main/scala/chisel3/FixedIOModule.scala',
      inRoots: false,
    })
    assert.deepEqual(r.resolve('/elsewhere/Lib.scala'), { file: '/elsewhere/Lib.scala', inRoots: false })
  })

  test('gives up rather than guessing across parent-directory hops', () => {
    const r = new SourceResolver({ roots, exists })
    assert.equal(r.resolve('../../nowhere/Missing.scala'), undefined)
    assert.equal(r.resolve('/build/fangshan/src/Missing.scala'), undefined)
  })

  test('a mapping prefix must end on a path boundary', () => {
    const r = new SourceResolver({ roots, exists, mappings: { '/bui': '/home/u/chisdi/fangshan' } })
    // Falls through to the suffix search instead of producing /home/u/chisdi/fangshanld/...
    assert.equal(r.resolve('/build/fangshan/src/FangShanALU.scala')?.file, '/home/u/chisdi/fangshan/fangshan/src/FangShanALU.scala')
  })
})
