import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { allowedPackageFiles } from '../scripts/check-artifact.mjs'

test(
  'the distributable contains only the SDK, CLI, docs and original example',
  {
    skip: !process.env.npm_execpath && 'Run through npm test',
  },
  () => {
    const [pack] = JSON.parse(
      execFileSync(
        process.execPath,
        [process.env.npm_execpath, 'pack', '--dry-run', '--ignore-scripts', '--json'],
        { encoding: 'utf8', windowsHide: true }
      )
    )
    const names = pack.files.map((file) => file.path)
    assert.deepEqual(names.sort(), allowedPackageFiles().sort())
    assert.ok(readFileSync('dist/cli.js', 'utf8').startsWith('#!/usr/bin/env node'))
  }
)
