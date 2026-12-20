import {readAccessMode} from './direct-access.mjs'
import {directCapabilities} from './direct-runtime.mjs'
import {directCatalog,refreshDirectCatalog} from './direct-catalog.mjs'
import {modelCatalog} from './direct-models.mjs'

export const catalogEvents=new EventTarget()
const cold=(device,agent)=>device.directEngines[agent] && device.directStatus[agent]==='unknown' &&
  !device.directModels[agent].length
let priming
export function directDevice() {
  const directEngines=directCapabilities()
  const catalog=directCatalog()
  const device={mobileReceiptProbe:true,accessMode:readAccessMode(),accessLimit:true,directEngines,...modelCatalog(catalog)}
  if (!priming && Object.keys(directEngines).some(k=>cold(device,k))) {
    // Join the initial background probe, without delaying the first snapshot.
    priming=refreshDirectCatalog().then(next=>{
      if (JSON.stringify(next)!==JSON.stringify(catalog)) catalogEvents.dispatchEvent(new Event('ready'))
    }).catch(()=>{})
  }
  return device
}

// A short-lived MCP host has no preceding Dashboard snapshot. For an
// explicit choice join its first probe before entering any graph transaction.
export async function deviceForChoice({agent,model,modelQuery,effort}={}) {
  const current=directDevice()
  if (!(modelQuery || (model && model!=='default') || effort)) return current
  const candidates=agent && !modelQuery ? [agent] : Object.keys(current.directEngines)
  // The first notification may belong to a previous CLI installation. Join
  // the current cache's pending probe, or retry an empty unknown directory.
  return candidates.some(k=>cold(current,k)) ? refreshDevice() : current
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
