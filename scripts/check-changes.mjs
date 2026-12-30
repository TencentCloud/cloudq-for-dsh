#!/usr/bin/env node
/** Pull request gate: user-facing changes must describe themselves. */
import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { manifestAffectsUsers, missingChange, readChanges, readSkillVersion, skillVersionProblem } from './release-notes.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const base = process.argv[2]
if (!base) throw new Error('用法：node scripts/check-changes.mjs <目标分支>')
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' })
const files = (...args) => git('diff', '--name-only', ...args, `${base}...HEAD`).split('\n').filter(Boolean)

const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
const mergeBase = git('merge-base', base, 'HEAD').trim()
const previous = JSON.parse(git('show', `${mergeBase}:package.json`))
const problem = skillVersionProblem(manifest, await readChanges(root), await readSkillVersion(root))
if (problem) throw new Error(problem)
if (missingChange({
  changed: files(),
  added: files('--diff-filter=A'),
  manifestChanged: manifestAffectsUsers(previous, manifest),
})) throw new Error('改动会影响用户，但缺少更新说明。请按 .changes/README.md 新增一个文件。')
console.log('change files check passed')
