import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'

const guard = path.resolve('.github/actions/runner-guard/guard.sh')
const run = promisify(execFile)

// Answers a GET from answers.json through the real jq, and writes down every write.
const fakeGh = `#!/usr/bin/env node
const { execFileSync } = require('node:child_process')
const { appendFileSync, readFileSync } = require('node:fs')
const [, url, ...options] = process.argv.slice(2)
const route = url.replace('repos/acme/app/', '')
if (options.some((option) => option === '-f' || option === '-X')) {
  const body = options.find((option) => option.startsWith('body='))
  appendFileSync(process.env.WRITES, [route, body].filter(Boolean).join(' ') + '\\n')
  process.exit(0)
}
const answer = JSON.parse(readFileSync(process.env.ANSWERS, 'utf8'))[route]
if (answer === undefined) throw new Error('unexpected read: ' + route)
const query = options[options.indexOf('--jq') + 1]
process.stdout.write(execFileSync('jq', ['-rc', query], { input: JSON.stringify(answer) }))
`

const fakeCurl = `#!/usr/bin/env node
const { readFileSync } = require('node:fs')
const job = process.argv.at(-1).match(/jobs\\/(\\d+)\\/logs$/)[1]
process.stdout.write(JSON.parse(readFileSync(process.env.ANSWERS, 'utf8')).logs?.[job] ?? '')
`

const shutdown = '\u001b[31m##[error]The runner has received a shutdown signal.\u001b[0m\n'
const failure = (id, name, runner_name) => ({ id, name, runner_name, conclusion: 'failure' })
const idle = {
  'actions/runs?status=queued&per_page=100': { workflow_runs: [] },
  'actions/runs?status=in_progress&per_page=100': { workflow_runs: [] },
  'issues?state=open&labels=ci-runners&per_page=1': [],
}

async function writes(answers, runId = '') {
  const directory = await mkdtemp(path.join(tmpdir(), 'runner-guard-'))
  try {
    const files = {
      gh: fakeGh,
      curl: fakeCurl,
      answers: JSON.stringify({ ...idle, ...answers }),
      writes: '',
    }
    for (const [name, content] of Object.entries(files)) {
      await writeFile(path.join(directory, name), content)
    }
    await chmod(path.join(directory, 'gh'), 0o755)
    await chmod(path.join(directory, 'curl'), 0o755)
    await run(guard, [], {
      env: {
        PATH: `${directory}:${process.env.PATH}`,
        ANSWERS: path.join(directory, 'answers'),
        WRITES: path.join(directory, 'writes'),
        GH_TOKEN: 'none',
        REPO: 'acme/app',
        RUN_ID: runId,
        WORKFLOWS: '["CI"]',
        VERDICTS: '["verdict"]',
      },
    })
    return (await readFile(path.join(directory, 'writes'), 'utf8')).split('\n').filter(Boolean)
  } finally {
    await rm(directory, { recursive: true })
  }
}

const failed = (attempt, jobs, rest) => ({
  'actions/runs/7': { run_attempt: attempt, status: 'completed' },
  [`actions/runs/7/attempts/${attempt}/jobs?per_page=100`]: { jobs },
  'check-runs/1/annotations': [{ message: 'The operation was canceled.' }],
  ...rest,
})
const lost = failure(1, 'test', 'azure-x64-spot-1')
const verdict = failure(2, 'verdict', 'GitHub Actions 3')

test('a machine lost mid-job is retried, whatever the verdict says', async () => {
  const answers = failed(1, [lost, verdict], { logs: { 1: shutdown } })
  assert.deepEqual(await writes(answers, '7'), ['actions/runs/7/rerun-failed-jobs'])
})

test('GitHub may say itself that the machine is lost', async () => {
  const message = 'The self-hosted runner lost communication with the server.'
  const answers = failed(1, [lost], { 'check-runs/1/annotations': [{ message }] })
  assert.deepEqual(await writes(answers, '7'), ['actions/runs/7/rerun-failed-jobs'])
})

test('a real failure is never retried', async () => {
  assert.deepEqual(await writes(failed(1, [lost, verdict]), '7'), [])
  const other = failure(3, 'lint', 'GitHub Actions 4')
  assert.deepEqual(await writes(failed(1, [lost, other], { logs: { 1: shutdown } }), '7'), [])
})

test('leaving Azure alerts, and the last attempt only alerts', async () => {
  const second = await writes(failed(2, [lost], { logs: { 1: shutdown } }), '7')
  assert.equal(second[0], 'actions/runs/7/rerun-failed-jobs')
  assert.match(second.at(-1), /^issues body=@madavic .*relancé sur une machine GitHub/)

  const third = await writes(
    failed(3, [lost], {
      logs: { 1: shutdown },
      'issues?state=open&labels=ci-runners&per_page=1': [{ number: 12 }],
    }),
    '7',
  )
  assert.equal(third.length, 1)
  assert.match(third[0], /^issues\/12\/comments .*plus de repli possible/)
})

test('a sweep retries the watched runs that wait too long for a machine', async () => {
  const queued = (minutes) => ({
    labels: ['azure-x64-spot'],
    status: 'queued',
    created_at: new Date(Date.now() - minutes * 60_000).toISOString().replace(/\.\d+Z/, 'Z'),
  })
  const workflow = (id, name = 'CI', event = 'pull_request') => ({
    id,
    name,
    event,
    run_attempt: 1,
  })
  const answers = {
    'actions/runs?status=queued&per_page=100': {
      workflow_runs: [
        workflow(7),
        workflow(8),
        workflow(9, 'Release'),
        workflow(10, 'CI', 'merge_group'),
      ],
    },
    'actions/runs/7': { status: 'completed' },
    'actions/runs/7/attempts/1/jobs?per_page=100': { jobs: [queued(11)] },
    'actions/runs/8/attempts/1/jobs?per_page=100': { jobs: [queued(2)] },
  }
  assert.deepEqual(await writes(answers), [
    'actions/runs/7/cancel',
    'actions/runs/7/rerun-failed-jobs',
  ])
})
