import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const reference = readFileSync(new URL('../docs/reference.md', import.meta.url), 'utf8')
const deploySection = reference.split('\n## Deploy\n')[1].split('\n## Self-host\n')[0]
const deploy = [...deploySection.matchAll(/```sh\n([\s\S]*?)```/g)].at(-1)[1]
const sha = 'a'.repeat(40)

function runDeploy({ check = 'success', teleproxy = 'success', main = sha, pending = false, apiStatus = 200 } = {}) {
  const setup = `
    import assert from 'node:assert/strict'
    globalThis.setTimeout = callback => queueMicrotask(callback)
    let runs = 0
    globalThis.fetch = async (input) => {
      const { pathname, searchParams } = new URL(input)
      const repo = '/repos/words-with-agents/everyplace'
      assert.equal(pathname.startsWith(repo), true)
      if (${apiStatus} !== 200) return new Response(null, { status: ${apiStatus} })
      if (pathname === repo + '/actions/workflows/ci.yml/runs') {
        assert.equal(searchParams.get('head_sha'), '${sha}')
        assert.equal(searchParams.get('branch'), 'main')
        assert.equal(searchParams.get('event'), 'push')
        if (${pending} && runs++ === 0) return Response.json({ workflow_runs: [] })
        return Response.json({ workflow_runs: [{ id: 123, run_attempt: 2, head_sha: '${sha}', head_branch: 'main', event: 'push', status: 'completed', conclusion: 'failure' }] })
      }
      if (pathname === repo + '/actions/runs/123/attempts/2/jobs') {
        return Response.json({ jobs: [{ name: 'check', conclusion: ${JSON.stringify(check)} }, { name: 'teleproxy', conclusion: ${JSON.stringify(teleproxy)} }] })
      }
      assert.equal(pathname, repo + '/git/ref/heads/main')
      return Response.json({ object: { sha: '${main}' } })
    }
  `
  return spawnSync('sh', ['-c', `
    git() { echo '${sha}'; }
    pnpm() { echo "$*"; }
    ${deploy}
  `], {
    encoding: 'utf8',
    env: { ...process.env, NODE_OPTIONS: `--import=data:text/javascript;base64,${Buffer.from(setup).toString('base64')}` },
    timeout: 5000,
  })
}

test('deploys after both jobs pass on the current main push, even if the old deploy job failed', () => {
  const result = runDeploy({ pending: true })
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(result.stdout.trim().split('\n'), [
    'exec wrangler d1 migrations apply DB --remote -c .output/server/wrangler.json',
    'exec wrangler deploy -c .output/server/wrangler.json --keep-vars',
  ])
})

for (const [label, options, diagnostic] of [
  ['check fails', { check: 'failure' }, /check=failure/],
  ['teleproxy is cancelled', { teleproxy: 'cancelled' }, /teleproxy=cancelled/],
  ['a required job has not passed', { check: null }, /check=null/],
  ['main has advanced', { main: 'b'.repeat(40) }, /main is now at/],
  ['GitHub rejects the request', { apiStatus: 403 }, /GitHub returned 403/],
]) {
  test(`does not migrate or publish when ${label}`, () => {
    const result = runDeploy(options)
    assert.equal(result.status, 1, result.stderr)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, diagnostic)
  })
}
