#!/usr/bin/env bash
# Real production page: fixed assistant project lead, collaboration rail, system events,
# approval provenance and narrow layout on an isolated SQLite database.
set -euo pipefail
cd "$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
export NO_PROXY='*' no_proxy='*'
if ! node -e "const { chromium } = require('playwright'); process.exit(require('node:fs').existsSync(chromium.executablePath()) ? 0 : 1)"; then
  echo '[skip: Playwright Chromium unavailable]' >&2
  exit 77
fi
mkdir -p .verify/project-lead-collab-ui
node scripts/verify/prepare.mjs server
node --input-type=module <<'JS'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { closeSync, mkdirSync, mkdtempSync, openSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { networkInterfaces } from 'node:os'
import net from 'node:net'

const root = resolve('.verify/project-lead-collab-ui')
mkdirSync(root, { recursive: true })
const directory = mkdtempSync(resolve(root, 'run.'))
const host = Object.values(networkInterfaces()).flat().find(address => address?.family === 'IPv4' && !address.internal)?.address
assert(host, 'LAN IPv4 address required for verification server')
const port = await new Promise((done, reject) => {
  const probe = net.createServer()
  probe.once('error', reject)
  probe.listen(0, '0.0.0.0', () => {
    const port = probe.address().port
    probe.close(() => done(port))
  })
})
const base = `http://${host}:${port}`
const env = {
  ...process.env, BASE_URL: base, APP_ORIGIN: base, PORT: String(port), NITRO_PORT: String(port),
  HOST: '0.0.0.0', NITRO_HOST: '0.0.0.0', NODE_ENV: 'production',
  DATABASE_URL: join(directory, 'project-lead.sqlite'), SPROUT_UI_EVIDENCE_DIR: join(directory, 'evidence'),
  BETTER_AUTH_SECRET: randomBytes(32).toString('base64url'), SPROUT_PI_ENABLED: 'false',
  SPROUT_PI_DATA_DIR: join(directory, 'pi'), SPROUT_REPO_DIR: join(directory, 'repos'),
  SPROUT_ENVIRONMENT_ROOT: join(directory, 'environments'),
}
const fd = openSync(join(directory, 'server.log'), 'w')
const server = spawn(process.execPath, ['.output/server/index.mjs'], { env, stdio: ['ignore', fd, fd] })
closeSync(fd)
const exited = new Promise(resolve => server.once('exit', resolve))
try {
  const deadline = Date.now() + 60_000
  let ready = false
  while (Date.now() < deadline && server.exitCode === null) {
    try {
      const response = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(2000) })
      if (response.ok && (await response.json()).ok) { ready = true; break }
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  assert(ready, `production server not ready: ${directory}/server.log`)
  const flow = spawn(process.execPath, ['--import', 'tsx', 'scripts/browser/project-lead-collab-flow.mjs'], { env, stdio: 'inherit' })
  const timer = setTimeout(() => flow.kill('SIGKILL'), 300_000)
  try {
    const code = await new Promise((resolve, reject) => {
      flow.once('error', reject)
      flow.once('exit', resolve)
    })
    assert.equal(code, 0, 'project assistant lead collab browser flow')
  } finally { clearTimeout(timer) }
  console.log(`Project assistant lead collab browser evidence: ${directory}`)
} finally {
  server.kill('SIGTERM')
  const timer = setTimeout(() => server.kill('SIGKILL'), 15_000)
  try { await exited } finally { clearTimeout(timer) }
}
JS
