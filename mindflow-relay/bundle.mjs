// Parse imports without evaluating deployment sources or reading the operator's HOME.
import {readFileSync, lstatSync} from 'node:fs'
import {join} from 'node:path'
import {isBuiltin} from 'node:module'
import {SourceTextModule} from 'node:vm'

const root=process.argv[2]
const files=Object.create(null)
function visit(name, mobile=false) {
  if (!/^[a-zA-Z0-9_-]+\.mjs$/.test(name)) throw Error('Unsupported relay dependency')
  const dest=mobile?'mobile/'+name:name
  if (Object.hasOwn(files,dest)) return
  const dir=mobile?'context-dock-plugin/src':'mindflow-relay'
  let path=root
  for (const part of [...dir.split('/'),name]) {
    path=join(path,part)
    if (lstatSync(path).isSymbolicLink()) throw Error('Symlink in relay source path')
  }
  if (!lstatSync(path).isFile()) throw Error('Invalid relay module')
  const source=readFileSync(path,'utf8')
  files[dest]=source
  const module=new SourceTextModule(source,{identifier:dest})
  const dependencies=module.moduleRequests?.map(d=>d.specifier) ?? module.dependencySpecifiers
  function dependency(specifier) {
    if (specifier.startsWith('node:') && isBuiltin(specifier)) return
    if (!specifier.startsWith('./')) throw Error('Unsupported import in '+dest)
    visit(specifier.slice(2),mobile)
  }
  for (const specifier of dependencies) dependency(specifier)
  for (const match of source.matchAll(/\bimport\s*\(\s*([^)]*)\)/g)) {
    const arg=match[1].trim()
    const projection=/^new URL\(['"](mobile-(?:actions|cloud)\.mjs)['"],\s*projection$/.exec(arg)
    if (dest==='hub-device.mjs' && projection) {
      visit(projection[1],true)
      continue
    }
    const literal=/^(['"])([^'"]+)\1$/.exec(arg)
    if (!literal) throw Error('Review dynamic import in '+dest)
    dependency(literal[2])
  }
}
visit('server.mjs')
process.stdout.write(JSON.stringify(files))
