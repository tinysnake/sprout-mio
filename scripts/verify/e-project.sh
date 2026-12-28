#!/usr/bin/env bash
set -euo pipefail
cd "$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
export no_proxy=localhost,127.0.0.1
export NO_PROXY="$no_proxy"
node --import tsx --input-type=module <<'JS'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import net from 'node:net'
import { seedTestAccount, writeCurlCookieJar } from './scripts/verify/lib/test-account.mjs'

const directory = resolve('.verify/e-project')
mkdirSync(directory, { recursive: true })
const port = Number(process.env.SPROUT_VERIFY_PROJECT_PORT ?? 3141)
const databaseUrl = join(directory, 'project.sqlite')
const base = `http://localhost:${port}`
const environment = {
  ...process.env,
  DATABASE_URL: databaseUrl,
  APP_ORIGIN: base,
  PORT: String(port),
  NITRO_PORT: String(port),
  NODE_ENV: 'production',
  BETTER_AUTH_SECRET: randomBytes(32).toString('base64url'),
}
const evidence = []
const children = new Set()
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function pass(check, output) {
  evidence.push({ check, output })
  writeFileSync(join(directory, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n')
  console.log(`PASS ${check} ${JSON.stringify(output)}`)
}
function kill(child, signal = 'SIGTERM') {
  if (!child?.pid) return
  try { process.kill(-child.pid, signal) } catch (error) { if (error.code !== 'ESRCH') throw error }
}
function launch(command, args, name, env = environment) {
  const fd = openSync(join(directory, name), 'w')
  const child = spawn(command, args, { env, detached: true, stdio: ['ignore', fd, fd] })
  closeSync(fd)
  child.completion = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code, signal) => resolve({ code, signal }))
  })
  children.add(child)
  return child
}
async function bounded(child, milliseconds) {
  let timedOut = false
  const timer = setTimeout(() => { timedOut = true; kill(child, 'SIGKILL') }, milliseconds)
  try {
    const result = await child.completion
    assert(!timedOut, `process ${child.pid} exceeded ${milliseconds}ms`)
    children.delete(child)
    return result
  } finally { clearTimeout(timer) }
}
async function command(command, args, name, env = environment) {
  const result = await bounded(launch(command, args, name, env), 600000)
  assert.equal(result.code, 0, `${command} ${args.join(' ')} failed; see ${name}`)
}
async function freePort(value) {
  await new Promise((resolve, reject) => {
    const socket = net.connect(value, 'localhost')
    socket.setTimeout(2000, () => { socket.destroy(); reject(new Error('port check timed out')) })
    socket.once('connect', () => { socket.destroy(); reject(new Error(`port ${value} occupied`)) })
    socket.once('error', (error) => error.code === 'ECONNREFUSED' ? resolve() : reject(error))
  })
}
/** server function 的请求体是 Seroval CrossJSON，客户端与 curl 走同一协议。 */
function cross(value, state) {
  if (typeof value === 'string') return { t: 1, s: value }
  if (typeof value === 'number') return { t: 0, s: value }
  if (typeof value === 'boolean') return { t: 2, s: value ? 1 : 0 }
  const i = state.next++
  const k = Object.keys(value)
  return { t: 10, i, p: { k, v: k.map((key) => cross(value[key], state)) }, o: 0 }
}
function serverFnBody(data) {
  return JSON.stringify({ t: cross({ data }, { next: 0 }), f: 127, m: [] })
}
function serverFnIds() {
  const ids = {}
  const walk = (directory) => readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? walk(join(directory, entry.name)) : entry.name.endsWith('.mjs') ? [join(directory, entry.name)] : [],
  )
  const source = walk(join('.output', 'server')).map((file) => readFileSync(file, 'utf8')).join('\n')
  for (const match of source.matchAll(/id: "([0-9a-f]{64})",\s*\n\s*name: "(\w+)"/g)) ids[match[2]] = match[1]
  return ids
}
async function curl(url, name, { body, cookie = false, header, json = true } = {}) {
  const target = join(directory, `${name}.body`)
  const headers = join(directory, `${name}.headers`)
  const args = ['--noproxy', '*', '--connect-timeout', '2', '--max-time', '20', '-sS', '-o', target, '-D', headers, '-w', '%{http_code}', url]
  for (const value of header ?? []) args.push('-H', value)
  if (body) args.push('-H', 'content-type: application/json', '-H', `Origin: ${new URL(url).origin}`, '--data', body)
  if (cookie) args.push('-b', join(directory, 'cookies.txt'), '-c', join(directory, 'cookies.txt'))
  const child = spawn('curl', args, { stdio: ['ignore', 'pipe', 'pipe'], env: environment })
  let output = '', errors = ''
  child.stdout.on('data', (data) => { output += data })
  child.stderr.on('data', (data) => { errors += data })
  await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code) => code === 0 ? resolve() : reject(new Error(errors)))
  })
  const text = readFileSync(target, 'utf8')
  const headerText = readFileSync(headers, 'utf8')
  const requestId = headerText.split('\n').map((line) => line.trim()).find((line) => line.toLowerCase().startsWith('x-sprout-request-id:'))?.split(':')[1]?.trim()
  return { status: Number(output), text, headers: headerText, requestId, body: json && text.trim() ? JSON.parse(text) : undefined }
}
async function waitForHealth(child) {
  for (let attempt = 0; attempt < 160; attempt++) {
    if (child.exitCode !== null || child.signalCode !== null) break
    try {
      const result = await curl(`${base}/api/health`, 'health')
      if (result.status === 200 && result.body.ok) return result
    } catch {}
    await delay(250)
  }
  throw new Error('生产服务器未就绪；检查 server.log')
}
async function stop(child) {
  kill(child)
  const result = await bounded(child, 15000)
  for (let attempt = 0; attempt < 100; attempt++) {
    try { process.kill(-child.pid, 0) } catch (error) {
      if (error.code === 'ESRCH') return result
      throw error
    }
    await delay(100)
  }
  throw new Error(`进程组 ${child.pid} 未退出`)
}

let server
try {
  await freePort(port)
  for (const suffix of ['', '-wal', '-shm']) rmSync(databaseUrl + suffix, { force: true })
  rmSync(join(directory, 'cookies.txt'), { force: true })
  const buildEnvironment = { ...environment }
  delete buildEnvironment.BETTER_AUTH_SECRET
  await command('node', ['scripts/verify/prepare.mjs', 'server'], 'build.log', buildEnvironment)
  const shell = readFileSync('.output/public/_shell.html', 'utf8')
  const clientAssets = readdirSync('.output/public/assets')
  const referenced = [...shell.matchAll(/assets\/([A-Za-z0-9._-]+\.js)/g)].map((match) => match[1])
  assert(referenced.length > 0 && referenced.every((file) => clientAssets.includes(file)), 'SPA shell 必须只引用本次构建的客户端资源')
  pass('node scripts/verify/prepare.mjs server', { shell: '.output/public/_shell.html', referenced, buildLog: 'build.log' })

  server = launch(process.execPath, ['.output/server/index.mjs'], 'server.log')
  const ready = await waitForHealth(server)
  pass('production server ready', { requestId: ready.requestId, bootId: ready.body.bootId, version: ready.body.version })

  const ids = serverFnIds()
  assert(ids.createProjectFn && ids.listProjectsFn && ids.getProjectFn, `缺少 server function id: ${JSON.stringify(ids)}`)
  const origin = `Origin: ${base}`

  const password = randomBytes(24).toString('hex')
  const email = 'project-verifier@example.test'
  const admin = await seedTestAccount(environment, 'project-verifier', { name: 'Project verifier', email, password })
  writeCurlCookieJar(join(directory, 'cookies.txt'), admin.cookie)
  pass('fixture seed 管理员并保存会话 cookie', { cookies: 'cookies.txt' })
  // HTTP 验收会以管理员身份创建 Project；浏览器验收用独立账号，列表才从默认 Project 起步。
  const browserEmail = 'project-flow@example.test'
  const browserPassword = randomBytes(24).toString('hex')
  await seedTestAccount(environment, 'project-flow', { name: 'Project 验收', email: browserEmail, password: browserPassword })
  const unfiltered = await curl(`${base}/api/diagnostics`, 'diagnostics-unfiltered', { cookie: true })
  assert.equal(unfiltered.status, 400, unfiltered.text)
  assert.equal(unfiltered.body.error.code, 'validation_failed')
  pass('diagnostics rejects unfiltered listing', { status: unfiltered.status, code: unfiltered.body.error.code })

  const createArgs = {
    cookie: true,
    header: ['x-tsr-serverfn: true', origin, 'accept: application/x-tss-framed, application/json'],
  }
  const created = await curl(`${base}/_serverFn/${ids.createProjectFn}`, 'create-success', {
    ...createArgs,
    body: serverFnBody({ name: 'curl-验收样例', description: 'curl 创建的分层样例' }),
  })
  assert.equal(created.status, 200, created.text)
  assert.match(created.requestId ?? '', /^req_/, '响应必须带 x-sprout-request-id')
  assert(created.text.includes('curl-验收样例'), '成功载荷必须包含名称')
  const projectId = created.text.match(/prj_[0-9a-f]{8,16}/)?.[0]
  assert(projectId, `成功载荷必须包含 project id: ${created.text.slice(0, 200)}`)

  const events = await curl(`${base}/api/diagnostics?requestId=${created.requestId}`, 'diagnostics', { cookie: true })
  assert.equal(events.status, 200, events.text)
  const diagnostics = events.body.data.filter((row) => row.event === 'project.created')
  assert.equal(diagnostics.length, 1, '同一 requestId 必须查到一条 project.created')
  assert.equal(diagnostics[0].projectId, projectId)
  assert.equal(diagnostics[0].requestId, created.requestId)
  pass('server function 创建成功并写回 project.created', { projectId, requestId: created.requestId, event: diagnostics[0].event, message: diagnostics[0].message })

  const invalid = await curl(`${base}/_serverFn/${ids.createProjectFn}`, 'create-invalid', {
    ...createArgs,
    body: serverFnBody({ name: '   ', description: 'a'.repeat(501) }),
  })
  assert.equal(invalid.status, 200, invalid.text)
  assert.match(invalid.requestId ?? '', /^req_/, '失败响应必须带 x-sprout-request-id')
  assert(invalid.text.includes('validation_failed'), '失败载荷必须是 validation_failed')
  assert(invalid.text.includes('名称不能为空') && invalid.text.includes('描述最多 500 字'), '失败载荷必须带字段级错误')
  assert(!invalid.text.includes('prj_'), '失败请求不能创建 Project')
  pass('server function 校验失败走 HTTP 200 载荷内错误', { status: invalid.status, requestId: invalid.requestId, fields: ['name', 'description'] })

  const anonymous = await curl(`${base}/_serverFn/${ids.createProjectFn}`, 'create-anonymous', {
    header: ['x-tsr-serverfn: true', origin],
    body: serverFnBody({ name: '无会话' }),
  })
  assert.equal(anonymous.status, 200)
  assert(anonymous.text.includes('unauthorized'), '未登录必须返回 unauthorized 载荷')
  pass('未登录调用返回 unauthorized', { status: anonymous.status, requestId: anonymous.requestId })

  const missing = await curl(`${base}/_serverFn/${ids.getProjectFn}`, 'get-not-found', {
    ...createArgs,
    body: serverFnBody({ projectId: 'prj_00000000' }),
  })
  assert.equal(missing.status, 200, missing.text)
  assert(missing.text.includes('not_found'), `不存在的 id 必须返回 not_found: ${missing.text.slice(0, 200)}`)
  assert.match(missing.requestId ?? '', /^req_/)
  pass('不存在的 project id 返回 not_found', { status: missing.status, requestId: missing.requestId })

  assert(statSync(join('.verify', 'e-project', 'project.sqlite')).size > 0, '真实 SQLite 文件必须存在')
  if (process.env.SPROUT_SKIP_BROWSER !== '1') {
    const browser = await bounded(launch(process.execPath, ['scripts/browser/project-flow.mjs'], 'browser.log', { ...environment, BASE_URL: base, SPROUT_TEST_EMAIL: browserEmail, SPROUT_TEST_PASSWORD: browserPassword }), 300000)
    assert.equal(browser.code, 0, `浏览器流程失败；见 browser.log:\n${readFileSync(join(directory, 'browser.log'), 'utf8')}`)
    pass('真实 Chromium 流程', { log: 'browser.log', screenshots: `${process.env.SPROUT_UI_EVIDENCE_DIR ?? '.verify/e-project/evidence'}/*.png` })
  } else {
    pass('真实 Chromium 流程', { skipped: 'SPROUT_SKIP_BROWSER=1' })
  }

  const shutdown = await stop(server)
  assert.equal(shutdown.code, 0, '生产进程必须退出 0')
  pass('生产进程 SIGTERM 退出', shutdown)
} catch (error) {
  console.error(`FAIL ${error instanceof Error ? error.message : String(error)}`)
  if (server?.pid) kill(server, 'SIGKILL')
  process.exitCode = 1
}
JS
