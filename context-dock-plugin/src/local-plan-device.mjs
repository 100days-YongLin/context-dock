import {deviceForChoice} from './direct-device.mjs'

// workflows validates all steps synchronously before it calls the dispatcher.
// Join a cold probe before that boundary, including timer-driven restart ticks.
export async function planDevice(engine,device,input={}) {
  if (['pause','cancel'].includes(input.op)) return
  const cold=agent=>device.directEngines?.[agent] && device.directStatus?.[agent]==='unknown' &&
    !device.directModels?.[agent]?.length
  if (!cold('codex') && !cold('antigravity')) return
  const choices=[]
  if (input.op==='generate') {
    const steps=Array.isArray(input.plan?.steps)?input.plan.steps:[]
    choices.push(...steps,{runtime:input.implementRuntime ?? steps[0]?.runtime,model:input.implementModel,effort:input.implementEffort})
  }
  for (const plan of engine.list()) {
    if (plan.id!==input.id && plan.state!=='running') continue
    const saved=await engine.action({op:'get',id:plan.id})
    choices.push(...saved.steps)
  }
  for (const step of choices) {
    if (step?.runtime!=='direct' || typeof step.model!=='string') continue
    const [agent,model]=step.model.split('::')
    // One probe refreshes both engines. Defaults need no model-directory lookup.
    if (cold(agent) && ((model && model!=='default') || step.effort))
      return deviceForChoice({agent,model,effort:step.effort})
  }
}
