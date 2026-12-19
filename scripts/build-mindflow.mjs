import fs from 'node:fs'
import { Script } from 'node:vm'
import { fileURLToPath } from 'node:url'

const root = new URL('../', import.meta.url)
const read = name => fs.readFileSync(new URL('mindflow-ui/' + name, root), 'utf8').trimEnd()
// Bundle markdown-it 15.0.3 from the npm browser distribution for offline Orca frames.
const markdown = '/*! markdown-it 15.0.3\n'+read('vendor/markdown-it.LICENSE')+'\n*/\n' +
  read('vendor/markdown-it.js').replace(/\n\/\/# sourceMappingURL=.*$/, '') + '\n'
// qrcode-generator 2.0.4 (npm dist/qrcode.js), bundled for offline pairing.
const qr = '/*! qrcode-generator 2.0.4\n'+read('vendor/qrcode-generator.LICENSE')+'\n*/\n' +
  read('vendor/mobile-qr.js').replace('/* qrcode-generator */', () => read('vendor/qrcode-generator.js')) + ';\n'
// Google Fonts Latin variable faces. Keep both standalone entry points usable offline.
function fontFace(file,family,axes) {
  const base = 'vendor/fonts/google-sans-'+file
  const data = fs.readFileSync(new URL('mindflow-ui/'+base+'.woff2',root)).toString('base64')
  return `/*! ${read(base+'.LICENSE')} */
@font-face {font-family:"${family}";${axes}font-display:swap;src:url(data:font/woff2;base64,${data}) format("woff2");}`
}
const styles = [
  fontFace('flex','Google Sans Flex','font-weight:400 700;font-stretch:92% 100%;'),
  fontFace('code','Google Sans Code','font-weight:300 800;'),
  ...['theme','styles','workspace','chat','turn-files','plan','dispatch','dialogs','client','welcome','deploy'].map(name=>read(name+'.css'))
].join('\n')
const context = fs.readFileSync(new URL('../mindflow-hub/context.mjs',import.meta.url),'utf8').split('export function workerPrompt')[0].replaceAll('export function ','function ')
const parts = ['runtime', 'desk', 'navigation', 'workspace', 'tasks', 'sessions', 'projects', 'deploy', 'bots', 'file-references', 'resources', 'hzpj', 'endpoints', 'overview', 'edges', 'canvas', 'messages', 'chat-images', 'questions', 'browser-draft', 'deliverables', 'turn-files', 'chat', 'plan-map','sequence','dispatch','plans','plan-inspector','dialogs','client','welcome','actions']
for (const name of ['mobile','commands']) {
  if (fs.existsSync(new URL('mindflow-ui/'+name+'.js', root))) parts.splice(parts.indexOf('actions'),0,name)
}
const html = read('shell.html')
  .replace('<head>', '<head>\n<!-- Generated from mindflow-ui by scripts/build-mindflow.mjs. -->')
  .replace('/* styles */', () => styles)
  .replace('/* modules */', () => markdown + qr + context + parts.map(p => read(p + '.js')).join('\n\n')) + '\n'
// Parse the final inline bundles before writing either target, including on --check.
// Script rejects top-level return, while strict mode catches invalid module bindings.
const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)]
if (!scripts.some(m=>m[1].includes('startMindFlow()'))) throw Error('Missing MindFlow entry script')
for (const match of scripts) {
  new Script('"use strict";\n'+match[1], {
    filename:'mindflow.html', lineOffset:html.slice(0,match.index).split('\n').length-2
  })
}
for (const name of ['context-dock-plugin/src/editor.html', 'mindflow-hub/public/index.html']) {
  const file = fileURLToPath(new URL(name, root))
  if (process.argv.includes('--check')) {
    if (fs.readFileSync(file, 'utf8') !== html) throw Error('Rebuild ' + name)
  } else fs.writeFileSync(file, html)
}

// Share the browser's envelope decoder with the MCP chat reader, without markdown-it.
const decoder = read('messages.js').split('  const markdown =')[0] + 'export { unpackPrompt }\n'
for (const name of ['context-dock-plugin/src/prompt-decoder.mjs','mindflow-hub/prompt-decoder.mjs']) {
  const decoderFile = new URL(name, root)
  if (process.argv.includes('--check')) {
    if (fs.readFileSync(decoderFile,'utf8') !== decoder) throw Error('Rebuild '+name)
  } else fs.writeFileSync(decoderFile,decoder)
}

const directModules = fs.readdirSync(new URL('../mindflow-hub/', import.meta.url))
  .filter(file => file.startsWith('direct-') && file.endsWith('.mjs')).sort()
for (const file of [...directModules,'mindflow-lock.mjs','delivery.mjs','parents.mjs','merge-page.mjs','handoff.mjs','question-relay.mjs','codex-native.mjs','stop.mjs','feishu-bot.mjs','layout.mjs','queue.mjs','team.mjs','labels.mjs','context.mjs','history.mjs','images.mjs','workflows.mjs','plan-graph.mjs','subagent.mjs','attachments-local.mjs']) {
  const source = fs.readFileSync(new URL('../mindflow-hub/'+file, import.meta.url), 'utf8')
  const dest = new URL('context-dock-plugin/src/'+file, root)
  if (process.argv.includes('--check')) {
    if (fs.readFileSync(dest,'utf8') !== source) throw Error('Rebuild '+file)
  } else fs.writeFileSync(dest, source)
}
