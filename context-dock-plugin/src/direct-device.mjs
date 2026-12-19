import {directCapabilities} from './direct-runtime.mjs'
import {directCatalog,refreshDirectCatalog} from './direct-catalog.mjs'
import {modelCatalog} from './direct-models.mjs'

export const catalogEvents=new EventTarget()
let priming
export function directDevice() {
  const directEngines=directCapabilities()
  const catalog=directCatalog()
  if (!priming && Object.keys(directEngines).some(k=>directEngines[k] && catalog.directStatus[k]==='unknown')) {
    // Join the initial background probe, without delaying the first snapshot.
    priming=refreshDirectCatalog().then(next=>{
      if (JSON.stringify(next)!==JSON.stringify(catalog)) catalogEvents.dispatchEvent(new Event('ready'))
    }).catch(()=>{})
  }
  return {directEngines,...modelCatalog(catalog)}
}

// A short-lived MCP host has no preceding Dashboard snapshot. For an
// explicit choice join its first probe before entering any graph transaction.
export async function deviceForChoice({model,modelQuery,effort}={}) {
  const current=directDevice()
  if (!(modelQuery || (model && model!=='default') || effort) || !priming) return current
  await priming
  return directDevice()
}

export async function refreshDevice() {
  return {directEngines:directCapabilities(),...modelCatalog(await refreshDirectCatalog())}
}

// macOS can delay the first execution beyond a heartbeat. Only retry a
// timed-out, read-only cold probe. Never replay an agent send or launch.
export async function orcaPresence(run,cold) {
  try {
    return await run(['agent','list'],{timeoutMs:5000})
  } catch (err) {
    if (cold && err?.probeTimeout) {
      try { return await run(['agent','list'],{timeoutMs:10000}) } catch {}
    }
    return {agents:[],offline:true}
  }
}
