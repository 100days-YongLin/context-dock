import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

function fixture(t) {
  const root = new URL('../', import.meta.url)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mindflow-build-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = name => path.join(dir, name)
  const copy = name => fs.cpSync(new URL(name, root), file(name), { recursive: true })
  copy('scripts/build-mindflow.mjs')
  copy('mindflow-ui')
  for (const name of fs.readdirSync(new URL('mindflow-hub/', root))) {
    if (name.endsWith('.mjs')) copy('mindflow-hub/' + name)
  }
  for (const name of ['mindflow-hub/public', 'context-dock-plugin/src']) {
    fs.mkdirSync(file(name), { recursive: true })
  }
  const run = (...args) => execFileSync(process.execPath, ['scripts/build-mindflow.mjs', ...args],
    { cwd: dir, env: { HOME: dir }, stdio: 'pipe' })
  return { file, run, ui: name => file('mindflow-ui/' + name) }
}

test('both entry points include each UI source once in the intended scope and order', t => {
  const { file, run, ui } = fixture(t)
  const optional = ['direct-models.js', 'project-deliveries.js', 'mobile.js', 'commands.js']
  for (const name of optional) {
    if (!fs.existsSync(ui(name))) fs.writeFileSync(ui(name), '/* fixture ' + name + ' */')
  }
  run()
  run('--check')
  const html = fs.readFileSync(file('mindflow-hub/public/index.html'), 'utf8')
  assert.equal(html, fs.readFileSync(file('context-dock-plugin/src/editor.html'), 'utf8'))
  const script = html.match(/<script type="module">([\s\S]*?)<\/script>/)[1]
  const styles = html.match(/<style>([\s\S]*?)<\/style>/)[1]
  execFileSync(process.execPath, ['--input-type=module', '--check'], { input: script, stdio: 'pipe' })
  const positions = new Map()
  for (const name of fs.readdirSync(ui('')).filter(name => /\.(js|css)$/.test(name))) {
    const source = fs.readFileSync(ui(name), 'utf8').trimEnd()
    const bundle = name.endsWith('.js') ? script : styles
    const pos = bundle.indexOf(source)
    assert.ok(pos >= 0, name)
    assert.equal(bundle.lastIndexOf(source), pos, name)
    positions.set(name, pos)
  }
  const order = ['navigation.js', 'direct-models.js', 'workspace.js', 'project-deliveries.js',
    'deliverables.js', 'turn-files.js', 'mobile.js', 'commands.js', 'actions.js']
  for (const [i, name] of order.entries()) {
    if (i) assert.ok(positions.get(order[i - 1]) < positions.get(name), name)
  }
  for (const name of optional) fs.unlinkSync(ui(name))
  assert.throws(() => run('--check'), /Rebuild/)
  run()
  run('--check')
})

test('build and check reject unlisted scripts and styles before writing either target', t => {
  const { file, run, ui } = fixture(t)
  fs.writeFileSync(ui('future.js'), 'void 0')
  fs.writeFileSync(ui('future.css'), '.future {}')
  for (const args of [[], ['--check']]) {
    assert.throws(() => run(...args), /Unlisted MindFlow sources.*future\.css, future\.js/)
  }
  assert.ok(!fs.existsSync(file('context-dock-plugin/src/editor.html')))
  assert.ok(!fs.existsSync(file('mindflow-hub/public/index.html')))
  fs.unlinkSync(ui('runtime.js'))
  assert.throws(() => run(), /Missing or duplicate MindFlow source: runtime\.js/)
})
