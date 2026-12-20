import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// Some tests replace process.env after importing the provider.
const testing=Boolean(process.env.NODE_TEST_CONTEXT)
const system=new Set(['/usr/local/bin','/opt/homebrew/bin','/usr/bin','/bin','/usr/sbin','/sbin'])
const inside=(root,file)=>file.startsWith(root+path.sep)

function fixtureRoot(env) {
  if (env.MINDFLOW_TEST_DIRECT_CATALOG!=='1' && env.MINDFLOW_TEST_CODEX!=='1') return
  try {
    const home=fs.realpathSync(env.HOME)
    if (inside(fs.realpathSync(os.tmpdir()),home)) return home
  } catch {}
}

function candidate(file,root) {
  try {
    if (root && !inside(root,fs.realpathSync(file))) return
    if (!fs.statSync(file).isFile()) return
    fs.accessSync(file,fs.constants.X_OK)
    return file
  } catch {}
}

// Match npm's linked entry, never infer a wrapper's version from a nearby
// installation. Reading metadata avoids launching even a rejected binary.
function npmVersion(file,root) {
  try {
    const entry=fs.realpathSync(file)
    const dir=path.dirname(path.dirname(entry))
    if (!dir.endsWith('/node_modules/@openai/codex')) return
    const manifest=path.join(dir,'package.json')
    if (root && !inside(root,fs.realpathSync(manifest))) return
    const stat=fs.statSync(manifest)
    if (!stat.isFile() || stat.size>128*1024) return
    const pkg=JSON.parse(fs.readFileSync(manifest,'utf8'))
    const bin=typeof pkg.bin==='string'?pkg.bin:pkg.bin?.codex
    if (pkg.name!=='@openai/codex' || path.resolve(dir,bin)!==entry) return
    const match=/^(\d+)\.(\d+)\.(\d+)(?:-([\w.-]+))?(?:\+[\w.-]+)?$/.exec(pkg.version)
    if (match) return match.slice(1)
  } catch {}
}

function newer(a,b) {
  for (let i=0;i<3;i++) if (+a[i]!==+b[i]) return +a[i]>+b[i]
  if (!a[3] || !b[3]) return !a[3] && !!b[3]
  const left=a[3].split('.'),right=b[3].split('.')
  for (let i=0;i<Math.min(left.length,right.length);i++) {
    const x=left[i],y=right[i]
    if (x===y) continue
    const nx=/^\d+$/.test(x),ny=/^\d+$/.test(y)
    return nx!==ny ? ny : nx ? +x>+y : x>y
  }
  return left.length>right.length
}

export function resolveCodexBin(env=process.env) {
  const isolated=testing || process.env.NODE_TEST_CONTEXT || env.NODE_TEST_CONTEXT
  const root=isolated && fixtureRoot(env)
  if (isolated && !root) return
  const home=env.HOME || os.homedir()
  const dirs=(env.PATH || '').split(path.delimiter).filter(d=>path.isAbsolute(d))
  const configured=env.CODEX_BIN
  const allowed=file=>!root || inside(path.resolve(home),file)
  if (configured) {
    if (path.isAbsolute(configured)) return allowed(configured)?candidate(configured,root):undefined
    if (configured.includes(path.sep)) return
    for (const dir of dirs) {
      const file=path.join(dir,configured)
      if (allowed(file) && candidate(file,root)) return file
    }
    return
  }
  if (path.isAbsolute(home)) {
    const bins=[path.join(home,'.npm-global/bin')]
    if (process.platform==='darwin') bins.unshift(path.join(home,'.local/bin'))
    if (process.platform==='darwin' && dirs.every(d=>system.has(d))) dirs.unshift(...bins)
    else dirs.push(...bins)
  }
  let best,version
  for (const dir of new Set(dirs)) {
    const file=path.join(dir,'codex')
    if (!allowed(file) || !candidate(file,root)) continue
    const current=npmVersion(file,root)
    if (!current) {
      if (!best) return file
      continue
    }
    if (!best || newer(current,version)) {
      best=file
      version=current
    }
  }
  return best
}
