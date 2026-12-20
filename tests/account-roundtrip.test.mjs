import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import https from 'node:https'
import {once} from 'node:events'
import {pathToFileURL} from 'node:url'
import {setTimeout as delay} from 'node:timers/promises'
import {createServer as createRelayServer} from '../mindflow-relay/server.mjs'
import {androidTLS} from '../context-dock-plugin/src/mobile-tls.mjs'
import {fixtureCatalog} from './direct-device-fixture.mjs'

const MiB = 1024 * 1024
const UUID_V4 = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/

async function waitUntil(predicate, message = 'timed out waiting for condition', timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await delay(15)
  }
  assert.fail(message)
}

// Mirrors mindflow-relay/gateway.conf: TLS termination, /mindflow 404,
// /mindflow/ prefix stripping, 1 MiB / 48 MiB body ceilings, header allowlist.
// Drains incoming TLS body to 'end' before replying 302/404/413 so loopback TLS never races EPIPE.
async function startLocalRelayIngress(rootDir, timing = {}) {
  const relayDir = path.join(rootDir, 'relay-data')
  fs.mkdirSync(relayDir, {mode: 0o700})

  const relay = createRelayServer({dir: relayDir, pollMs: 120, requestMs: 1500, offlineMs: 1800, ...timing})
  relay.listen(0, '127.0.0.1')
  await once(relay, 'listening')
  const relayPort = relay.address().port

  const {config: tls} = await androidTLS('127.0.0.1')
  let redirectNext = false
  const observed = []

  const respondJson = (res, status, obj) => {
    if (res.destroyed || res.writableEnded) return
    const payload = Buffer.from(JSON.stringify(obj), 'utf8')
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Length': payload.length
    })
    res.end(payload)
  }

  const drainRequest = async req => {
    req.resume()
    await once(req, 'end')
  }

  const ingress = https.createServer(tls, async (req, res) => {
    if (redirectNext) {
      redirectNext = false
      await drainRequest(req)
      if (!res.destroyed && !res.writableEnded) {
        res.writeHead(302, {Location: 'https://127.0.0.1/mindflow/login', 'Cache-Control': 'no-store'})
        res.end()
      }
      return
    }
    const url = req.url || '/'
    if (url === '/mindflow' || !url.startsWith('/mindflow/')) {
      await drainRequest(req)
      return respondJson(res, 404, {ok: false, error: '无此接口'})
    }
    const stripped = url.slice('/mindflow'.length)
    const ceiling = stripped === '/result' ? 48 * MiB : MiB
    const declared = Number(req.headers['content-length'] || 0)
    if (declared > ceiling) {
      await drainRequest(req)
      return respondJson(res, 413, {ok: false, error: '请求内容过大'})
    }

    const chunks = []
    let received = 0
    for await (const chunk of req) {
      received += chunk.length
      if (received <= ceiling) chunks.push(chunk)
    }
    if (req.aborted || res.destroyed) return
    if (received > ceiling) return respondJson(res, 413, {ok: false, error: '请求内容过大'})

    const body = Buffer.concat(chunks, received)
    let sample = null
    if (body.length > 0 && body.length <= 4096) {
      try { sample = JSON.parse(body.toString('utf8')) } catch {}
    }
    observed.push({method: req.method, route: stripped, auth: req.headers.authorization || '', sample})

    const headers = {'Content-Length': body.length}
    if (req.headers.host) headers.host = req.headers.host
    if (req.headers.authorization) headers.authorization = req.headers.authorization
    if (req.headers['content-type']) headers['content-type'] = req.headers['content-type']

    const upstream = http.request(
      {hostname: '127.0.0.1', port: relayPort, method: req.method, path: stripped, headers, agent: false},
      upRes => {
        if (res.destroyed || res.writableEnded) { upRes.resume(); return }
        res.writeHead(upRes.statusCode || 502, {...upRes.headers, 'cache-control': 'no-store'})
        upRes.pipe(res)
      }
    )
    const onClose = () => upstream.destroy()
    res.once('close', onClose)
    upstream.once('response', () => res.removeListener('close', onClose))
    upstream.once('error', () => respondJson(res, 502, {ok: false, error: '网关连接异常'}))
    upstream.end(body)
  })

  ingress.listen(0, '127.0.0.1')
  await once(ingress, 'listening')
  const ingressPort = ingress.address().port

  function httpsCall(pathname, {method = 'POST', token = '', body, headers = {}, maxBytes = 48 * MiB + 4096, signal} = {}) {
    const payload = body === undefined
      ? undefined
      : Buffer.isBuffer(body)
        ? body
        : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8')
    return new Promise((resolve, reject) => {
      const reqHeaders = {
        Accept: 'application/json',
        'Accept-Encoding': 'identity',
        'Cache-Control': 'no-store',
        ...(payload !== undefined && {'Content-Type': 'application/json; charset=utf-8', 'Content-Length': payload.length}),
        ...(token && {Authorization: 'Bearer ' + token}),
        ...headers
      }
      const req = https.request(
        {
          hostname: '127.0.0.1',
          port: ingressPort,
          path: pathname,
          method,
          headers: reqHeaders,
          ca: tls.cert,
          rejectUnauthorized: true,
          agent: false
        },
        res => {
          if (res.statusCode >= 300 && res.statusCode < 400) {
            res.resume()
            reject(Object.assign(Error('账号服务地址异常，已拒绝跳转'), {code: 'REDIRECT_REJECTED', status: res.statusCode}))
            return
          }
          const parts = []
          let total = 0
          res.on('data', chunk => {
            total += chunk.length
            if (total > maxBytes) {
              req.destroy(Error('响应超过大小上限'))
              return
            }
            parts.push(chunk)
          })
          res.on('end', () => {
            const raw = Buffer.concat(parts).toString('utf8')
            let json = null
            try { json = JSON.parse(raw) } catch {}
            resolve({status: res.statusCode, headers: res.headers, raw, json})
          })
          res.once('error', reject)
        }
      )
      const onAbort = () => {
        const reason = signal?.reason instanceof Error ? signal.reason : Object.assign(Error('Aborted'), {name: 'AbortError'})
        req.destroy(reason)
        reject(reason)
      }
      if (signal) {
        if (signal.aborted) return onAbort()
        signal.addEventListener('abort', onAbort, {once: true})
      }
      req.once('close', () => signal?.removeEventListener('abort', onAbort))
      req.once('error', reject)
      if (payload !== undefined) req.end(payload)
      else req.end()
    })
  }

  function createAndroidClient() {
    let session = null
    let selectedDevice = ''
    return {
      get token() { return session?.token || '' },
      async register() { throw Error('请在 Mac 的 MindFlow 界面注册账号') },
      async login(username, password) {
        const res = await httpsCall('/mindflow/login', {body: {username, password}, maxBytes: MiB})
        if (res.status < 200 || res.status >= 300 || !res.json?.ok) {
          throw Object.assign(Error(res.json?.error || '登录失败'), {status: res.status})
        }
        session = {token: res.json.token, username: res.json.username, expiresAt: res.json.expiresAt}
        selectedDevice = ''
        return {ok: true, username: session.username, expiresAt: session.expiresAt}
      },
      select(deviceId) { selectedDevice = deviceId },
      async devices() {
        const res = await httpsCall('/mindflow/devices', {token: session?.token || '', body: {}, maxBytes: MiB})
        return {status: res.status, ...res.json}
      },
      async request(name, input = {}, {deviceId = selectedDevice, signal} = {}) {
        const op = name.startsWith('mindflow.') ? name : 'mindflow.' + name
        const res = await httpsCall('/mindflow/request', {
          token: session?.token || '',
          body: {deviceId, body: {name: op, input}},
          maxBytes: 48 * MiB + 4096,
          signal
        })
        if (res.status === 401) session = null
        return {status: res.status, ...res.json}
      },
      async download(input = {}, {deviceId = selectedDevice} = {}) {
        const res = await this.request('mindflow.claimDelivery', input, {deviceId})
        if (res.status !== 200 || !res.ok || typeof res.base64 !== 'string') {
          throw Object.assign(Error(res.error || '下载失败'), {status: res.status})
        }
        return Buffer.from(res.base64, 'base64')
      },
      async logout() {
        const prior = session
        session = null
        selectedDevice = ''
        if (prior) await httpsCall('/mindflow/logout', {token: prior.token, body: {}, maxBytes: MiB})
      }
    }
  }

  async function close() {
    ingress.closeAllConnections()
    relay.closeAllConnections()
    await Promise.all([
      new Promise(resolve => ingress.close(resolve)),
      new Promise(resolve => relay.close(resolve))
    ])
  }

  return {
    relayDir,
    httpsCall,
    observed,
    createAndroidClient,
    armRedirectOnce() { redirectNext = true },
    close
  }
}

function localDashboardRequest(dashboardUrl, input, extraHeaders = {}, name = 'mindflow.mobile') {
  const u = new URL(dashboardUrl)
  const payload = Buffer.from(JSON.stringify({name, input}), 'utf8')
  const headers = {
    Host: u.host,
    Origin: u.origin,
    'Sec-Fetch-Site': 'same-origin',
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': payload.length,
    ...extraHeaders
  }
  return new Promise((resolve, reject) => {
    const req = http.request(
      {hostname: '127.0.0.1', port: u.port, path: '/api/request', method: 'POST', headers, agent: false},
      res => {
        let raw = ''
        res.setEncoding('utf8')
        res.on('data', chunk => { raw += chunk })
        res.on('end', () => {
          let json = null
          try { json = JSON.parse(raw) } catch {}
          resolve({status: res.statusCode, body: json, raw})
        })
      }
    )
    req.once('error', reject)
    req.end(payload)
  })
}

async function setupIsolatedMacWorkspace(t, baseDir) {
  const homeA = path.join(baseDir, 'mac-a-home')
  const homeB = path.join(baseDir, 'mac-b-home')
  const vaultA = path.join(baseDir, 'mac-a-vault')
  const workA = path.join(baseDir, 'mac-a-project')
  const srcDir = path.join(baseDir, 'plugin-src')
  for (const dir of [homeA, homeB, vaultA, workA, srcDir]) fs.mkdirSync(dir, {recursive: true, mode: 0o700})

  const pluginRoot = new URL('../context-dock-plugin/src/', import.meta.url)
  for (const file of fs.readdirSync(pluginRoot).filter(f => f.endsWith('.mjs'))) {
    fs.copyFileSync(new URL(file, pluginRoot), path.join(srcDir, file))
  }
  fs.writeFileSync(path.join(srcDir, 'editor.html'), '<!doctype html><html><body>fixture</body></html>')
  fs.writeFileSync(path.join(srcDir, 'mobile.html'), '<!doctype html><html><body>lan-fixture</body></html>')
  fixtureCatalog(srcDir)

  const deliverablePath = path.join(workA, 'delivery-package.pdf')
  const deliverableBytes = Buffer.alloc(MiB + 262144)
  for (let i = 0; i < deliverableBytes.length; i++) deliverableBytes[i] = (i * 31 + 7) & 0xff
  deliverableBytes.subarray(0, 8).write('%PDF-1.7')
  fs.writeFileSync(deliverablePath, deliverableBytes)

  fs.writeFileSync(
    path.join(srcDir, 'direct-provider.mjs'),
    `
    import {recordTaskOutput} from './vault-core.mjs'
    export const providerRuns = []
    export let holdNextTurn = false
    export function setHoldNextTurn(value) { holdNextTurn = value }
    export const directCapabilities = () => ({codex: true, antigravity: true})
    export async function runProvider({sid, cwd, prompt, vaultDir, onSession, onEvent, onQuestion, signal}) {
      providerRuns.push({sid, cwd, prompt})
      await onSession('provider-thread-' + sid.slice(0, 8))
      if (holdNextTurn) {
        holdNextTurn = false
        await new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(Error('已停止')), {once: true})
        })
        return
      }
      if (prompt.includes('请求审批与交付')) {
        recordTaskOutput(vaultDir, {
          tabId: 'structured-agent-session-' + sid,
          cwd,
          title: '跨网交付测试包',
          summary: '已生成离线交付归档包',
          files: [${JSON.stringify(deliverablePath)}]
        })
        const choice = await onQuestion({title: '是否批准归档此次构建？', options: ['拒绝', '允许']})
        onEvent({kind: 'message', role: 'assistant', text: '审批结果：' + choice})
        return
      }
      onEvent({kind: 'message', role: 'assistant', text: '已完成虚构画布任务'})
    }
    `
  )

  fs.writeFileSync(
    path.join(vaultA, 'mindflow.json'),
    JSON.stringify({
      version: 1,
      activePageId: 'page_shared',
      selectedNodeId: 'node_main',
      pages: [
        {
          id: 'page_shared',
          title: '星际画布A',
          workDir: workA,
          projectHost: 'local',
          selectedNodeId: 'node_main',
          nodes: [
            {
              id: 'node_main',
              parentId: null,
              title: '主控研发任务',
              agent: 'codex',
              runtime: 'direct',
              model: 'default',
              host: 'local',
              workDir: workA,
              prompt: 'internal-secret-prompt',
              inputs: [{id: 'in_secret', kind: 'file', title: '内部说明', filePath: '/private/internal.md', content: 'internal-secret-context'}],
              outputs: [],
              orcaSessionId: ''
            },
            {id: 'res_doc', kind: 'resource', resourceType: 'feishu', title: '隐藏资料节点', url: 'https://example.invalid/doc'},
            {id: 'node_legacy', parentId: null, title: '旧版只读历史', agent: 'codex-native', orcaSessionId: 'codex-native:00000000-0000-4000-8000-000000000001'}
          ]
        },
        {
          id: 'page_secret',
          title: '未分享私密画布',
          workDir: workA,
          projectHost: 'local',
          selectedNodeId: 'node_secret',
          nodes: [{id: 'node_secret', parentId: null, title: '绝密未授权任务', agent: 'codex', runtime: 'direct', model: 'default', host: 'local', orcaSessionId: ''}]
        }
      ]
    })
  )

  const savedEnv = {...process.env}
  Object.assign(process.env, {
    HOME: homeA,
    CONTEXT_DOCK_VAULT: vaultA,
    CONTEXT_DOCK_DISABLE_ORCA_DB: '1',
    ORCA_USER_DATA_PATH: homeA,
    ORCA_CLI_COMMAND: path.join(baseDir, 'no-orca-binary'),
    MINDFLOW_MOBILE_TLS_CERT: '',
    MINDFLOW_MOBILE_TLS_KEY: ''
  })

  const lanAddress = '192.168.88.15'
  const origListen = http.Server.prototype.listen
  t.mock.method(os, 'networkInterfaces', () => ({en0: [{address: lanAddress, internal: false}]}))
  t.mock.method(http.Server.prototype, 'listen', function (port, host, ...rest) {
    return origListen.call(this, port, host === lanAddress ? '127.0.0.1' : host, ...rest)
  })

  const dashboardMod = await import(pathToFileURL(path.join(srcDir, 'dashboard-server.mjs')).href)
  const cloudMod = await import(pathToFileURL(path.join(srcDir, 'mobile-cloud.mjs')).href)
  const providerMod = await import(pathToFileURL(path.join(srcDir, 'direct-provider.mjs')).href)
  const bridgeMod = await import(pathToFileURL(path.join(srcDir, 'remote-hub-bridge.mjs')).href)

  async function withHomeB(fn) {
    const prev = process.env.HOME
    process.env.HOME = homeB
    try { return await fn() }
    finally { process.env.HOME = prev }
  }
  const macB = await withHomeB(() =>
    cloudMod.createMobileCloud({
      scope: () => ({vault: path.join(baseDir, 'mac-b-vault'), enabled: false, token: 'mac-b-hub-secret'}),
      dispatch: async name => {
        if (name === 'mindflow.getSnapshot') {
          return {
            activePageId: 'page_beta',
            pages: [{
              id: 'page_beta',
              title: '二号团队画布',
              nodes: [{id: 'node_b1', title: '二号独立任务', agent: 'codex', runtime: 'direct', model: 'default', liveState: 'done', orcaSessionId: ''}]
            }]
          }
        }
        throw Error('unexpected macB action: ' + name)
      }
    })
  )

  return {
    homeA,
    deliverableBytes,
    dashboardMod,
    providerMod,
    macB: {manage: input => withHomeB(() => macB.manage(input)), stop: () => macB.stop()},
    async close() {
      await macB.stop()
      dashboardMod.stopDashboardServer()
      bridgeMod.stopEmbeddedRemoteWorker()
      for (const k of Object.keys(process.env)) {
        if (!(k in savedEnv)) delete process.env[k]
      }
      Object.assign(process.env, savedEnv)
    }
  }
}

async function setupRoundtrip(t) {
  const rootDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mf-account-e2e-')))
  const relayEnv = await startLocalRelayIngress(rootDir)

  // Route outbound HTTPS /mindflow/* calls from unmodified mobile-cloud.mjs
  // through our local TLS ingress without referencing any production domain.
  t.mock.method(globalThis, 'fetch', async (input, init = {}) => {
    const target = new URL(typeof input === 'string' ? input : input.url)
    assert.equal(target.protocol, 'https:', 'mobile-cloud must strictly use HTTPS')
    assert.ok(target.pathname.startsWith('/mindflow/'), 'mobile-cloud must target /mindflow/ prefix')
    assert.equal(init.redirect, 'error', 'mobile-cloud must forbid HTTP redirects')
    assert.equal(init.cache, 'no-store', 'mobile-cloud must disable HTTP cache')
    const hdrs = {}
    for (const [k, v] of Object.entries(init.headers || {})) hdrs[k] = v
    const res = await relayEnv.httpsCall(target.pathname + target.search, {
      method: init.method || 'GET',
      body: init.body,
      headers: hdrs,
      signal: init.signal
    })
    return new Response(res.raw, {
      status: res.status,
      headers: {'Content-Type': res.headers['content-type'] || 'application/json; charset=utf-8', 'Cache-Control': res.headers['cache-control'] || 'no-store'}
    })
  })

  const macEnv = await setupIsolatedMacWorkspace(t, rootDir)
  t.after(async () => {
    await macEnv.close()
    await relayEnv.close()
    fs.rmSync(rootDir, {recursive: true, force: true})
  })

  return {relayEnv, macEnv, graphFile: path.join(rootDir, 'mac-a-vault', 'mindflow.json')}
}

test('dual-account end-to-end cloud roundtrip: auto-connect, restart, pause, legacy login, LAN coexistence, single-canvas read/write/download, shareId re-share isolation and revocation', async t => {
  const {relayEnv, macEnv} = await setupRoundtrip(t)
  const {dashboardMod, providerMod, macB, homeA, deliverableBytes} = macEnv

  // 1. Gateway health, prefix rules and redirect rejection
  const health = await relayEnv.httpsCall('/mindflow/health', {method: 'GET'})
  assert.equal(health.status, 200)
  assert.deepEqual(health.json, {ok: true})
  assert.equal(health.headers['cache-control'], 'no-store')
  assert.equal((await relayEnv.httpsCall('/mindflow', {method: 'GET'})).status, 404)
  assert.equal((await relayEnv.httpsCall('/login', {body: {}})).status, 404)

  const androidA = relayEnv.createAndroidClient()
  const androidA2 = relayEnv.createAndroidClient()
  const androidB = relayEnv.createAndroidClient()
  await assert.rejects(androidA.register('Alpha_User.1', '  虚构口令🚀Alpha1  '), /Mac/)

  relayEnv.armRedirectOnce()
  await assert.rejects(androidA.login('Alpha_User.1', '  虚构口令🚀Alpha1  '), {code: 'REDIRECT_REJECTED'})

  // 2. Start Mac A local Dashboard and verify same-origin loopback protection
  let dash = await dashboardMod.ensureDashboardServer({preferredPort: 0, onMountChange() {}})
  const macCall = async (input, headers) => {
    const res = await localDashboardRequest(dash.url, input, headers)
    assert.equal(res.status, 200, res.body?.error || res.raw)
    assert.equal(res.body?.ok, true)
    return res.body.output
  }

  for (const badHeaders of [{Origin: 'http://localhost:9999'}, {'X-Forwarded-For': '127.0.0.1'}, {'Sec-Fetch-Site': 'cross-site'}]) {
    assert.equal((await localDashboardRequest(dash.url, {op: 'cloudStatus'}, badHeaders)).status, 403)
  }

  const idleShape = {username: '', running: false, online: false, pageId: '', label: '', error: ''}
  assert.deepEqual(await macCall({op: 'cloudStatus'}), idleShape)

  // 3. Mac registration, case-insensitive username, non-trimmed password, 30-day token persistence
  const passA = '  虚构口令🚀Alpha1  '
  const passB = 'Beta_跨网口令#2026 '
  const registered = await macCall({op: 'cloudRegister', username: 'Alpha_User.1', password: passA, pageId: 'page_shared'})
  const sharingA = {...idleShape, username: 'alpha_user.1', running: true, autoConnect: true,
    pageId: 'page_shared', label: '星际画布A'}
  assert.deepEqual(registered, {...sharingA, online: registered.online})
  assert.equal(typeof registered.online, 'boolean')
  assert.deepEqual(Object.keys(relayEnv.observed.find(o => o.route === '/register').sample).sort(), ['password', 'username'])

  const credDirA = path.join(homeA, '.mindflow-cloud-v1')
  const credFileA = path.join(credDirA, 'session.json')
  if (process.getuid) {
    assert.equal(fs.statSync(credDirA).mode & 0o777, 0o700)
    assert.equal(fs.statSync(credFileA).mode & 0o777, 0o600)
  }
  const savedCredA = JSON.parse(fs.readFileSync(credFileA, 'utf8'))
  assert.equal(savedCredA.username, 'alpha_user.1')
  assert.ok(!fs.readFileSync(credFileA, 'utf8').includes(passA))
  const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000
  assert.ok(savedCredA.expiresAt > Date.now() + thirtyDaysMs - 60_000 && savedCredA.expiresAt <= Date.now() + thirtyDaysMs + 5000)

  await assert.rejects(macB.manage({op: 'cloudRegister', username: 'ALPHA_USER.1', password: passB}))
  await assert.rejects(androidA.login('alpha_user.1', passA.trim()), e => e.status === 401)

  assert.equal((await androidA.login('ALPHA_USER.1', passA)).username, 'alpha_user.1')
  await androidA2.login('alpha_user.1', passA)

  assert.deepEqual(await macB.manage({op: 'cloudRegister', username: 'Beta-User_2', password: passB}), {...idleShape, username: 'beta-user_2'})
  assert.deepEqual(await macB.manage({op: 'cloudLogout'}), idleShape)
  assert.deepEqual(await macB.manage({op: 'cloudLogin', username: 'Beta-User_2', password: passB}), {...idleShape, username: 'beta-user_2'})
  await androidB.login('beta-user_2', passB)
  assert.deepEqual((await androidB.devices()).devices, [])

  // 4. Dual-account sharing, discovery isolation, and LAN independent coexistence
  const legacy = await macB.manage({op: 'cloudStart', pageId: 'page_beta', label: '二号团队画布'})
  assert.equal(legacy.running, true)
  assert.equal(legacy.autoConnect, undefined)

  await waitUntil(async () => (await macCall({op: 'cloudStatus'})).online === true, 'Mac A cloud share online')
  await waitUntil(async () => (await macB.manage({op: 'cloudStatus'})).online === true, 'Mac B cloud share online')

  const restartDashboard = async () => {
    dashboardMod.stopDashboardServer()
    await waitUntil(async () => (await androidA2.devices()).devices.length === 0, 'Dashboard shutdown unshares Mac A')
    dash = await dashboardMod.ensureDashboardServer({preferredPort: 0, onMountChange() {}})
  }
  const expectAutomaticRestore = async previousId => {
    await restartDashboard()
    // No Dashboard request (even cloudStatus) should be needed to resume polling.
    await waitUntil(async () => (await androidA.devices()).devices.length === 1, 'Mac A restored without opening panel')
    const [device] = (await androidA.devices()).devices
    assert.notEqual(device.id, previousId)
    const snapshot = await androidA.request('getSnapshot', {}, {deviceId: device.id})
    assert.equal(snapshot.status, 200, snapshot.error)
    assert.deepEqual(snapshot.output.pages.map(p => p.id), ['page_shared'])
    assert.deepEqual(await macCall({op: 'cloudStatus'}), {...sharingA, online: true})
  }
  const initial = (await androidA.devices()).devices
  assert.equal(initial.length, 1)
  const selected = await localDashboardRequest(dash.url, {op: 'selectPage', pageId: 'page_secret'}, {}, 'mindflow.mutate')
  assert.equal(selected.body?.ok, true, selected.body?.error)
  assert.equal(selected.body.output.activePageId, 'page_secret')
  assert.equal((await macCall({op: 'cloudStatus'})).pageId, 'page_shared')
  await expectAutomaticRestore(initial[0].id)

  const listA = await androidA.devices()
  const listB = await androidB.devices()
  assert.equal(listA.devices.length, 1)
  assert.equal(listA.devices[0].label, '星际画布A')
  assert.equal(listB.devices.length, 1)
  assert.equal(listB.devices[0].label, '二号团队画布')
  const deviceA1 = listA.devices[0].id
  const deviceB1 = listB.devices[0].id
  assert.notEqual(deviceA1, deviceB1)

  const crossReq = await androidB.request('getSnapshot', {}, {deviceId: deviceA1})
  assert.equal(crossReq.status, 404)
  assert.equal(crossReq.ok, false)

  assert.equal((await macCall({op: 'start', mode: 'web', pageId: 'page_shared', trustedLan: true})).running, true)
  assert.equal((await macCall({op: 'cloudStatus'})).running, true)
  assert.equal((await macCall({op: 'stop'})).running, false)
  const afterLanStop = await macCall({op: 'cloudStatus'})
  assert.equal(afterLanStop.running, true)
  assert.equal(afterLanStop.online, true)

  // 5. Scoped single-canvas read, write, dedup, approval, delivery download & stop
  androidA.select(deviceA1)
  androidB.select(deviceB1)

  const snapA = await androidA.request('getSnapshot', {})
  assert.equal(snapA.status, 200)
  assert.equal(snapA.output.allPages, undefined)
  assert.equal(snapA.output.canvasIndex, undefined)
  assert.equal(snapA.output.pages.length, 1)
  assert.equal(snapA.output.pages[0].id, 'page_shared')
  assert.deepEqual(snapA.output.pages[0].nodes.map(n => n.id), ['node_main'])
  const rawSnapJson = JSON.stringify(snapA)
  for (const forbidden of ['page_secret', '绝密未授权任务', 'res_doc', 'node_legacy', 'internal-secret-prompt', 'internal-secret-context', savedCredA.token]) {
    assert.equal(rawSnapJson.includes(forbidden), false, 'leaked forbidden field: ' + forbidden)
  }

  for (const [badOp, badInput] of [
    ['mindflow.mutate', {op: 'deleteNode', pageId: 'page_shared', nodeId: 'node_main'}],
    ['mindflow.mobile', {op: 'cloudLogout'}],
    ['mindflow.downloadTaskFile', {pageId: 'page_shared', nodeId: 'node_main'}],
    ['mindflow.getSnapshot', {pageId: 'page_secret'}],
    ['mindflow.runNode', {pageId: 'page_secret', nodeId: 'node_secret', expectedSessionId: '', requestId: 'bad-page', promptOverride: 'hi'}]
  ]) {
    const denied = await androidA.request(badOp, badInput)
    assert.ok(denied.status === 403 || denied.status === 409, 'expected 403/409 for ' + badOp)
    assert.equal(denied.ok, false)
  }

  const oversized = await relayEnv.httpsCall('/mindflow/request', {
    token: androidA.token,
    body: {
      deviceId: deviceA1,
      body: {name: 'mindflow.runNode', input: {pageId: 'page_shared', nodeId: 'node_main', expectedSessionId: '', requestId: 'huge', promptOverride: 'x'.repeat(MiB + 1024)}}
    }
  })
  assert.equal(oversized.status, 413)
  assert.equal(oversized.json?.ok, false)

  const launchReq = {
    pageId: 'page_shared',
    nodeId: 'node_main',
    expectedSessionId: '',
    runtime: 'direct',
    requestId: 'req-launch-1',
    promptOverride: '请执行构建并请求审批与交付'
  }
  const launched = await androidA.request('runNode', launchReq)
  assert.equal(launched.status, 200, launched.error)
  const sid = launched.output.pages[0].nodes[0].orcaSessionId
  assert.ok(sid.length > 10)

  const replay = await androidA.request('runNode', {...launchReq, expectedSessionId: sid})
  assert.equal(replay.status, 409)
  assert.equal(replay.ok, false)
  assert.equal(providerMod.providerRuns.length, 1)

  let chatRes
  await waitUntil(async () => {
    chatRes = await androidA.request('readChat', {pageId: 'page_shared', nodeId: 'node_main', expectedSessionId: sid})
    return chatRes.ok && chatRes.output?.pendingQuestion?.id && chatRes.output?.files?.length === 1
  }, 'pending question and delivery file visible in readChat')

  const questionId = chatRes.output.pendingQuestion.id
  const fileMeta = chatRes.output.files[0]
  assert.equal(fileMeta.name, 'delivery-package.pdf')

  const downloaded = await androidA.download({
    pageId: 'page_shared',
    nodeId: 'node_main',
    expectedSessionId: sid,
    fileId: fileMeta.id
  })
  assert.equal(Buffer.compare(downloaded, deliverableBytes), 0)

  const answered = await androidA.request('runNode', {
    pageId: 'page_shared',
    nodeId: 'node_main',
    expectedSessionId: sid,
    runtime: 'direct',
    requestId: 'req-answer-1',
    answerQuestion: true,
    steer: true,
    questionId,
    promptOverride: '允许'
  })
  assert.equal(answered.status, 200, answered.error)
  assert.equal(answered.output.answerDelivery, 'confirmed')

  await waitUntil(async () => {
    const c = await androidA.request('readChat', {pageId: 'page_shared', nodeId: 'node_main', expectedSessionId: sid})
    return c.ok && c.output.state === 'done' && c.output.entries.some(e => e.text.includes('审批结果：允许'))
  }, 'approval reply completed turn')

  providerMod.setHoldNextTurn(true)
  assert.equal((await androidA.request('runNode', {
    pageId: 'page_shared',
    nodeId: 'node_main',
    expectedSessionId: sid,
    runtime: 'direct',
    requestId: 'req-hold-1',
    promptOverride: '长耗时任务等待停止'
  })).status, 200)
  await waitUntil(async () => {
    const s = await androidA.request('getSnapshot', {})
    return s.output?.pages?.[0]?.nodes?.[0]?.liveState === 'working'
  }, 'held turn entered working state')

  const stopped = await androidA.request('stopNode', {pageId: 'page_shared', nodeId: 'node_main', expectedSessionId: sid})
  assert.equal(stopped.status, 200, stopped.error)
  await waitUntil(async () => {
    const c = await androidA.request('readChat', {pageId: 'page_shared', nodeId: 'node_main', expectedSessionId: sid})
    return c.ok && c.output.state !== 'working'
  }, 'stopped turn settled')
  assert.equal(providerMod.providerRuns.length, 2)

  // 6. P1: Same-account same-label re-share rotates shareId & non-reusable deviceId
  const shareId1 = relayEnv.observed.filter(o => o.route === '/poll' && o.auth === 'Bearer ' + savedCredA.token).at(-1)?.sample?.shareId
  assert.match(shareId1, UUID_V4)

  await macCall({op: 'cloudStop'})
  assert.deepEqual((await androidA.devices()).devices, [])
  await macCall({op: 'cloudStart', pageId: 'page_shared', label: '星际画布A'})
  await waitUntil(async () => (await macCall({op: 'cloudStatus'})).online === true, 're-shared canvas online')

  const shareId2 = relayEnv.observed.filter(o => o.route === '/poll' && o.auth === 'Bearer ' + savedCredA.token).at(-1)?.sample?.shareId
  assert.match(shareId2, UUID_V4)
  assert.notEqual(shareId2, shareId1)

  const resharedDevices = (await androidA.devices()).devices
  assert.equal(resharedDevices.length, 1)
  const deviceA2 = resharedDevices[0].id
  assert.notEqual(deviceA2, deviceA1)

  const runsBeforeOldReq = providerMod.providerRuns.length
  const staleDeviceReq = await androidA.request('runNode', {
    pageId: 'page_shared',
    nodeId: 'node_main',
    expectedSessionId: sid,
    runtime: 'direct',
    requestId: 'req-stale-device',
    promptOverride: '旧deviceId写入绝不可混入新分享'
  }, {deviceId: deviceA1})
  assert.equal(staleDeviceReq.status, 404)
  assert.equal(providerMod.providerRuns.length, runsBeforeOldReq)

  // Delayed old unshare({ shareId: shareId1 }) does not drop new shareId2 / deviceA2
  assert.equal((await relayEnv.httpsCall('/mindflow/unshare', {token: savedCredA.token, body: {shareId: shareId1}})).status, 200)
  assert.deepEqual((await androidA.devices()).devices.map(d => d.id), [deviceA2])

  // Late old poll({ shareId: shareId1 }) cannot revive shareId1 or drop deviceA2
  const stalePoll = await relayEnv.httpsCall('/mindflow/poll', {
    token: savedCredA.token,
    body: {shareId: shareId1, name: 'Stale Mac', label: '星际画布A'}
  })
  assert.equal(stalePoll.status, 409)
  assert.deepEqual((await androidA.devices()).devices.map(d => d.id), [deviceA2])
  androidA.select(deviceA2)
  assert.equal((await androidA.request('getSnapshot', {})).status, 200)

  // 7. Legacy starts are transient. Remembered starts survive until an explicit pause.
  const signedInA = {...idleShape, username: 'alpha_user.1'}
  await restartDashboard()
  assert.deepEqual(await macCall({op: 'cloudStatus'}), signedInA)
  assert.deepEqual((await androidA.devices()).devices, [])

  const rememberA = {op: 'cloudStart', pageId: 'page_shared', remember: true}
  assert.equal((await macCall(rememberA)).autoConnect, true)
  await waitUntil(async () => (await macCall({op: 'cloudStatus'})).online, 'remembered share online')
  await expectAutomaticRestore((await androidA.devices()).devices[0].id)
  assert.deepEqual(await macCall({op: 'cloudStop'}), signedInA)
  const countPollsA = () => relayEnv.observed.filter(o => o.route === '/poll' && o.auth === 'Bearer ' + savedCredA.token).length
  const pausedAt = countPollsA()
  await restartDashboard()
  // Let the other Mac complete two poll cycles before checking for a late restore.
  const countPollsB = () => relayEnv.observed.filter(o => o.route === '/poll' && o.sample?.label === '二号团队画布').length
  const baselineB = countPollsB()
  await waitUntil(() => countPollsB() >= baselineB + 2, 'legacy Mac B continues polling')
  assert.deepEqual(await macCall({op: 'cloudStatus'}), signedInA)
  assert.deepEqual((await androidA.devices()).devices, [])
  assert.equal(countPollsA(), pausedAt, 'a paused Mac must not poll after restart')

  await macCall(rememberA)
  await waitUntil(async () => (await macCall({op: 'cloudStatus'})).online, 'resumed share online')
  const usedTokenA1 = androidA.token
  await androidA.logout()
  assert.equal((await relayEnv.httpsCall('/mindflow/devices', {token: usedTokenA1, body: {}})).status, 401)
  assert.equal((await androidA2.devices()).devices.length, 1)

  assert.deepEqual(await macCall({op: 'cloudLogout'}), idleShape)
  assert.equal(fs.existsSync(credFileA), false)
  assert.equal((await relayEnv.httpsCall('/mindflow/devices', {token: savedCredA.token, body: {}})).status, 401)
  assert.deepEqual((await androidA2.devices()).devices, [])
  await restartDashboard()
  assert.deepEqual(await macCall({op: 'cloudStatus'}), idleShape)
  const loginA = await macCall({op: 'cloudLogin', username: 'alpha_user.1', password: passA, pageId: 'page_shared'})
  assert.equal(loginA.autoConnect, true)
  await waitUntil(async () => (await androidA2.devices()).devices.length === 1, 'login with pageId shares immediately')
  assert.deepEqual(await macCall({op: 'cloudLogout'}), idleShape)
  assert.deepEqual((await androidA2.devices()).devices, [])
  assert.deepEqual((await androidB.devices()).devices.map(d => d.id), [deviceB1])
  await macB.manage({op: 'cloudLogout'})
  assert.deepEqual((await androidB.devices()).devices, [])

  // 8. Relay DATA_DIR zero-retention audit
  const relayFiles = []
  for (const rel of fs.readdirSync(relayEnv.relayDir, {recursive: true})) {
    const full = path.join(relayEnv.relayDir, rel)
    if (fs.statSync(full).isFile()) relayFiles.push(full)
  }
  assert.equal(relayFiles.length, 1)
  assert.equal(path.basename(relayFiles[0]), 'accounts.json')
  const diskText = fs.readFileSync(relayFiles[0], 'utf8')
  for (const secret of [
    passA, passB, savedCredA.token, usedTokenA1, shareId1, shareId2, deviceA1, deviceA2, deviceB1,
    '星际画布A', '二号团队画布', '主控研发任务', '请执行构建并请求审批与交付', '审批结果：允许', '%PDF-1.7'
  ]) {
    assert.equal(diskText.includes(secret), false, 'relay disk must not persist: ' + secret)
  }
})

test('all-canvas relay: explicit scope, live directory, repeated node IDs, deleted targets and restart isolation', async t => {
  const {relayEnv, macEnv, graphFile} = await setupRoundtrip(t)
  const {dashboardMod, providerMod, macB} = macEnv
  const graph = JSON.parse(fs.readFileSync(graphFile, 'utf8'))
  const [first, preferred] = graph.pages
  const nodeId = first.nodes[0].id
  preferred.selectedNodeId = nodeId
  preferred.nodes[0].id = nodeId
  // Two ambiguous page IDs must never be treated as a missing (deleted) target.
  const duplicate = {...preferred, id: 'duplicate', title: '重复画布'}
  graph.pages.push(duplicate, {...duplicate, title: '第二张重复画布'})
  fs.writeFileSync(graphFile, JSON.stringify(graph))

  const phone = relayEnv.createAndroidClient()
  const other = relayEnv.createAndroidClient()
  const credentials = {username: 'Canvas_Owner', password: 'fictional pass 01'}
  const second = {username: 'Other_Owner', password: 'fictional pass 02'}
  const all = {pageId: preferred.id, allPages: true}
  const start = () => dashboardMod.ensureDashboardServer({preferredPort: 0, onMountChange() {}})
  let dash = await start()
  const mac = async (input, name) => {
    const res = await localDashboardRequest(dash.url, input, {}, name)
    assert.equal(res.body?.ok, true, res.body?.error)
    return res.body.output
  }
  const restart = async () => {
    dashboardMod.stopDashboardServer()
    await waitUntil(async () => (await phone.devices()).devices.length === 0, 'old sharing session retired')
    dash = await start()
  }
  const selectDevice = async () => {
    await waitUntil(async () => (await phone.devices()).devices.length === 1, 'one active Mac')
    const [device] = (await phone.devices()).devices
    phone.select(device.id)
    return device.id
  }
  const snapshot = async (input = {}) => {
    const res = await phone.request('getSnapshot', input)
    assert.equal(res.status, 200, res.error)
    return res.output
  }
  const denied = async (op, input) => {
    const res = await phone.request(op, input)
    assert.equal(res.status, 409, op + ' must reject the target')
    assert.equal(res.ok, false)
    assert.equal(res.output, undefined)
    assert.equal(res.base64, undefined)
  }

  const registered = await mac({op: 'cloudRegister', ...credentials, ...all})
  assert.equal(registered.allPages, true)
  assert.equal(registered.autoConnect, true)
  await phone.login(credentials.username, credentials.password)
  await macB.manage({op: 'cloudRegister', ...second})
  await other.login(second.username, second.password)
  const originalDevice = await selectDevice()
  assert.deepEqual((await other.devices()).devices, [])
  const foreign = await other.request('getSnapshot', {pageId: first.id}, {deviceId: originalDevice})
  assert.equal(foreign.status, 404)
  assert.equal(foreign.output, undefined)

  const directory = [first, preferred].map(({id, title}) => ({id, title}))
  const connection = (await snapshot()).connectionId
  assert.ok(connection)
  const checkPage = async (input, expected) => {
    const view = await snapshot(input)
    assert.equal(view.allPages, true)
    assert.equal(view.connectionId, connection)
    assert.deepEqual(view.canvasIndex, directory)
    assert.equal(view.activePageId, expected.id)
    assert.deepEqual(view.pages.map(p => p.id), [expected.id])
    return view.pages[0]
  }
  for (const [input, page] of [[{}, preferred], [{pageId: first.id}, first], [{pageId: preferred.id}, preferred]]) {
    const result = await checkPage(input, page)
    assert.deepEqual(result.nodes.map(n => [n.id, n.title]), [[nodeId, page.nodes[0].title]])
  }
  await denied('getSnapshot', {pageId: duplicate.id})
  await restart()
  assert.notEqual(await selectDevice(), originalDevice)
  await checkPage({}, preferred)
  assert.equal((await mac({op: 'cloudStatus'})).allPages, true)

  const added = await mac({op: 'addPage', title: '新建协作画布'}, 'mindflow.mutate')
  const created = added.pages.find(p => p.id === added.activePageId)
  assert.equal(created.title, '新建协作画布')
  directory.push({id: created.id, title: created.title})
  await checkPage({pageId: created.id}, created)
  await checkPage({}, preferred)

  // Give the fallback page a real session and a downloadable fixture. Wrong
  // targets carry otherwise valid identifiers for this same-named node.
  const sent = await phone.request('runNode', {pageId: first.id, nodeId, expectedSessionId: '',
    requestId: 'first-turn', promptOverride: '请求审批与交付', runtime: 'direct'})
  assert.equal(sent.status, 200, sent.error)
  assert.deepEqual(sent.output.pages.map(p => p.id), [first.id])
  const sid = sent.output.pages[0].nodes[0].orcaSessionId
  assert.ok(sid)
  const target = {nodeId, expectedSessionId: sid}
  const valid = {...target, pageId: first.id}
  let chat
  await waitUntil(async () => {
    chat = (await phone.request('readChat', valid)).output
    return chat?.pendingQuestion?.id && chat.files?.length === 1
  }, 'first canvas delivery')
  const fileId = chat.files[0].id
  assert.equal(Buffer.compare(await phone.download({...valid, fileId}), macEnv.deliverableBytes), 0)
  const switched = await checkPage({pageId: preferred.id}, preferred)
  assert.equal(switched.nodes[0].orcaSessionId, '')
  assert.equal(switched.nodes[0].hasPendingQuestion, false)
  assert.equal((await checkPage({pageId: first.id}, first)).nodes[0].orcaSessionId, sid)

  const rejectTarget = async (scope, requestId) => {
    const input = {...target, ...scope}
    await denied('readChat', input)
    await denied('claimDelivery', {...input, fileId})
    await denied('stopNode', input)
    await denied('runNode', {...input, requestId, promptOverride: '允许',
      answerQuestion: true, steer: true, questionId: chat.pendingQuestion.id})
  }
  await rejectTarget({pageId: preferred.id}, 'wrong-session')
  await mac({op: 'removePage', pageId: preferred.id}, 'mindflow.mutate')
  directory.splice(1, 1)
  await checkPage({pageId: preferred.id}, first)
  await checkPage({}, first)
  await rejectTarget({}, 'no-page')
  await rejectTarget({pageId: preferred.id}, 'deleted-page')
  await rejectTarget({pageId: duplicate.id}, 'ambiguous-page')
  assert.equal(providerMod.providerRuns.length, 1)
  assert.equal((await phone.request('readChat', valid)).output.pendingQuestion.id, chat.pendingQuestion.id)
  const answer = await phone.request('runNode', {...valid, requestId: 'approve-first', promptOverride: '允许',
    answerQuestion: true, steer: true, questionId: chat.pendingQuestion.id})
  assert.equal(answer.status, 200, answer.error)
  await waitUntil(async () => (await phone.request('readChat', valid)).output?.state === 'done')

  // The remembered preferred page was removed while sharing.
  await restart()
  await selectDevice()
  await checkPage({}, first)
  await checkPage({pageId: created.id}, created)
  const paused = await mac({op: 'cloudStop'})
  assert.equal(paused.allPages, undefined)
  assert.equal(paused.autoConnect, undefined)
  const polls = () => relayEnv.observed.filter(o => o.route === '/poll').length
  const pausedAt = polls()
  await restart()
  const idle = await mac({op: 'cloudStatus'})
  assert.equal(idle.running, false)
  assert.equal(idle.allPages, undefined)
  assert.equal(idle.autoConnect, undefined)
  assert.deepEqual((await phone.devices()).devices, [])
  assert.equal(polls(), pausedAt)

  // Keep the same account, token and preferred page across the scope change.
  const remember = {op: 'cloudStart', pageId: first.id, remember: true}
  assert.equal((await mac({...remember, allPages: true})).allPages, true)
  const fullDevice = await selectDevice()
  await checkPage({}, first)
  await mac({op: 'cloudStop'})
  assert.equal((await mac(remember)).allPages, undefined)
  await selectDevice()
  await denied('getSnapshot', {pageId: created.id})
  await restart()
  assert.notEqual(await selectDevice(), fullDevice)
  const single = await snapshot()
  assert.ok(single.connectionId)
  assert.notEqual(single.connectionId, connection)
  assert.equal(single.allPages, undefined)
  assert.equal(single.canvasIndex, undefined)
  assert.deepEqual(single.pages.map(p => p.id), [first.id])
  await denied('getSnapshot', {pageId: created.id})
  assert.equal((await phone.request('getSnapshot', {}, {deviceId: fullDevice})).status, 404)
  await mac({op: 'cloudLogout'})
  assert.equal((await mac({op: 'cloudLogin', ...credentials, pageId: first.id, allPages: true})).allPages, true)
  await selectDevice()
  assert.deepEqual((await snapshot({pageId: created.id})).canvasIndex, directory)
  await mac({op: 'cloudLogout'})
  await macB.manage({op: 'cloudLogout'})
  for (const {route, sample} of relayEnv.observed) {
    if (route === '/register' || route === '/login') assert.deepEqual(Object.keys(sample).sort(), ['password', 'username'])
    if (route === '/poll') assert.deepEqual(Object.keys(sample).sort(), ['label', 'name', 'shareId'])
  }
})
