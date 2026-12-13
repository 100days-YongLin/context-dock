import fs from 'node:fs'
import { fileURLToPath } from 'node:url'

const root = new URL('../', import.meta.url)
const read = name => fs.readFileSync(new URL('mindflow-ui/' + name, root), 'utf8').trimEnd()
// Bundle markdown-it 15.0.3 from the npm browser distribution for offline Orca frames.
const markdown = '/*! markdown-it 15.0.3\n'+read('vendor/markdown-it.LICENSE')+'\n*/\n' +
  read('vendor/markdown-it.js').replace(/\n\/\/# sourceMappingURL=.*$/, '') + '\n'
const parts = ['runtime', 'navigation', 'workspace', 'sessions', 'projects', 'canvas', 'messages', 'chat', 'actions']
const html = read('shell.html')
  .replace('<head>', '<head>\n<!-- Generated from mindflow-ui by scripts/build-mindflow.mjs. -->')
  .replace('/* styles */', () => read('styles.css') + '\n' + read('workspace.css') + '\n' + read('chat.css'))
  .replace('/* modules */', () => markdown + parts.map(p => read(p + '.js')).join('\n\n')) + '\n'
for (const name of ['context-dock-plugin/src/editor.html', 'mindflow-hub/public/index.html']) {
  const file = fileURLToPath(new URL(name, root))
  if (process.argv.includes('--check')) {
    if (fs.readFileSync(file, 'utf8') !== html) throw Error('Rebuild ' + name)
  } else fs.writeFileSync(file, html)
}

const layout = fs.readFileSync(new URL('mindflow-hub/layout.mjs', root), 'utf8')
const dest = new URL('context-dock-plugin/src/layout.mjs', root)
if (process.argv.includes('--check')) {
  if (fs.readFileSync(dest,'utf8') !== layout) throw Error('Rebuild layout module')
} else fs.writeFileSync(dest, layout)
