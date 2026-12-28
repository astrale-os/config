import assert from 'node:assert/strict'
import { it } from 'node:test'

import { classify, contradictions, isAllowed } from './licenses.ts'

const cases = {
  ok: [
    'MIT',
    'MIT/Apache-2.0',
    '(MPL-2.0 OR Apache-2.0)',
    'BSD-3-Clause OR GPL-2.0',
    'Apache-2.0 WITH LLVM-exception',
  ],
  review: [
    'MPL-2.0',
    'MIT AND LGPL-2.1-or-later',
    'EPL-2.0 OR GPL-3.0-or-later',
    'GPL-2.0 WITH Classpath-exception-2.0',
  ],
  forbidden: [
    'AGPL-3.0-only',
    'MIT AND GPL-3.0-only',
    'BUSL-1.1',
    'Elastic-2.0',
    'CC-BY-NC-4.0',
    'UNLICENSED',
  ],
  unknown: ['', 'SEE LICENSE IN LICENSE.md', '(MIT', 'MIT AND', 'Custom'],
}

for (const [verdict, licenses] of Object.entries(cases))
  for (const license of licenses)
    it(`holds ${JSON.stringify(license)} as ${verdict}`, () => {
      assert.equal(classify(license), verdict)
    })

it('reports terms a license file holds and the declaration does not', () => {
  assert.deepEqual(contradictions('MIT', ['Business Source License 1.1']), ['BUSL'])
  assert.deepEqual(contradictions('AGPL-3.0-only', ['GNU AFFERO GENERAL PUBLIC LICENSE']), [])
})

it('clears a named package and its platform builds, nothing that only starts alike', () => {
  const allow = ['@scope/tool']
  assert.equal(isAllowed('@scope/tool', allow), true)
  assert.equal(isAllowed('@scope/tool-linux-x64-musl', allow), true)
  assert.equal(isAllowed('@scope/tool-extra', allow), false)
  assert.equal(isAllowed('@scope/toolbox', allow), false)
})
