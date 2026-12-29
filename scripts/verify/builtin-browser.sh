#!/usr/bin/env bash
# Real production UI and environment-owned BrowserHost/Chromium flow.
set -euo pipefail
cd "$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
export NO_PROXY='*' no_proxy='*'
if ! node -e "const { chromium } = require('playwright'); process.exit(require('node:fs').existsSync(chromium.executablePath()) ? 0 : 1)"; then
  echo '[skip: Playwright Chromium unavailable]' >&2
  exit 77
fi
mkdir -p .verify/builtin-browser
node scripts/verify/prepare.mjs server
node --input-type=module <<'JS'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync } from 'node:fs'
import { join, resolve } from 'node:path'
import net from 'node:net'
import { chromium } from 'playwright'

const root = resolve('.verify/builtin-browser')
mkdirSync(root, { recursive: true })
const directory = mkdtempSync(resolve(root, 'run.'))
const hostEntry = resolve('dist/browser-host/main.js')
assert(existsSync(hostEntry), 'browser host entry missing after server preparation')
const port = await new Promise((done, reject) => {
  const probe = net.createServer()
  probe.once('error', reject)
  probe.listen(0, '127.0.0.1', () => {
    const port = probe.address().port
    probe.close(() => done(port))
  })
})
const base = `http://127.0.0.1:${port}`
const env = {
  ...process.env,
  BASE_URL: base,
  APP_ORIGIN: base,
  PORT: String(port),
  NITRO_PORT: String(port),
  HOST: '127.0.0.1',
  NITRO_HOST: '127.0.0.1',
  NODE_ENV: 'production',
  DATABASE_URL: join(directory, 'browser.sqlite'),
  SPROUT_UI_EVIDENCE_DIR: join(directory, 'evidence'),
  BETTER_AUTH_SECRET: randomBytes(32).toString('base64url'),
  SPROUT_PI_ENABLED: 'false',
  SPROUT_PI_DATA_DIR: join(directory, 'pi'),
  SPROUT_REPO_DIR: join(directory, 'repos'),
  SPROUT_ENVIRONMENT_ROOT: join(directory, 'environments'),
  SPROUT_BROWSER_HOST_EXECUTABLE: chromium.executablePath(),
  SPROUT_BROWSER_SANDBOX: '0',
}
const fd = openSync(join(directory, 'server.log'), 'w')
const server = spawn(process.execPath, ['.output/server/index.mjs'], { env, stdio: ['ignore', fd, fd] })
closeSync(fd)
const exited = new Promise((resolve) => server.once('exit', resolve))
try {
  const deadline = Date.now() + 60_000
  let ready = false
  while (Date.now() < deadline && server.exitCode === null) {
    try {
      const response = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(2000) })
      if (response.ok && (await response.json()).ok) { ready = true; break }
    } catch {}
    await new Promise((done) => setTimeout(done, 250))
  }
  assert(ready, `production server not ready: ${directory}/server.log`)
  const manifestResponse = await fetch(`${base}/api/browser-host/manifest`)
  assert.equal(manifestResponse.status, 200, 'production browser host manifest endpoint')
  const manifest = await manifestResponse.json()
  assert(manifest.hostPackage?.version, 'manifest missing host package version')
  const hostResponse = await fetch(`${base}/api/browser-host/host`)
  assert.equal(hostResponse.status, 200, 'production browser host artifact endpoint')
  const hostBytes = Buffer.from(await hostResponse.arrayBuffer())
  assert(hostBytes.subarray(0, 2).toString() === 'PK' && hostBytes.length > 1_000_000, 'browser host artifact bytes')
  const flow = spawn(process.execPath, ['scripts/browser/browser-panel-flow.mjs'], { env, stdio: 'inherit' })
  const timer = setTimeout(() => flow.kill('SIGKILL'), 180_000)
  try {
    const code = await new Promise((done, reject) => {
      flow.once('error', reject)
      flow.once('exit', done)
    })
    assert.equal(code, 0, 'browser panel browser flow')
  } finally { clearTimeout(timer) }
  console.log(`Builtin browser evidence: ${directory}`)
} finally {
  server.kill('SIGTERM')
  const timer = setTimeout(() => server.kill('SIGKILL'), 15_000)
  try { await exited } finally { clearTimeout(timer) }
}
JS
