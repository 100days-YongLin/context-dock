import fs from 'node:fs'
import path from 'node:path'

// Replace discovery in a disposable source copy. Manual refresh is the
// only way for the second model to appear in this synthetic catalog.
export function fixtureCatalog(dir) {
  const file=path.join(dir,'direct-catalog.mjs')
  fs.renameSync(file,path.join(dir,'direct-catalog-original.mjs'))
  fs.writeFileSync(file,`
    export {validModelId} from './direct-catalog-original.mjs'
    let fresh=false
    export function directCatalog() {
      const codex=[{id:'first',label:'First',efforts:['low'],isDefault:true,token:'never-expose'}]
      if (fresh) codex.push({id:'second',label:'Second',efforts:['ultra'],defaultEffort:'ultra'})
      return {directModels:{codex,antigravity:[{id:'alternate',label:'Alternate',efforts:['high']}]},
        directStatus:{codex:'ready',antigravity:'ready'}}
    }
    export async function refreshDirectCatalog() {fresh=true;return directCatalog()}
  `)
}
