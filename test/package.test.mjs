import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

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
    const allowed = [
      'package.json',
      'README.md',
      'LICENSE',
      'skills/web-film/SKILL.md',
      'skills/web-film/agents/openai.yaml',
      'examples/clock/index.html',
      'examples/clock/web-film.config.mjs',
    ]
    for (const module of [
      'index',
      'cli',
      'media',
      'cache',
      'page',
      'plan',
      'runtime',
      'story',
      'browser',
      'canvas',
      'compiler',
      'finish',
      'profile',
      'proof',
      'render',
      'report',
      'store',
      'cache-cli',
      'contract',
      'studio',
      'studio-client',
      'studio-theme',
      'scaffold',
    ]) {
      allowed.push('dist/' + module + '.js', 'dist/' + module + '.d.ts')
    }
    assert.deepEqual(names.sort(), allowed.sort())
    assert.ok(readFileSync('dist/cli.js', 'utf8').startsWith('#!/usr/bin/env node'))
  }
)
