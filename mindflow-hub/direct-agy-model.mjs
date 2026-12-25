import {modelMismatch,validModelId} from './direct-catalog.mjs'

const modelOption=options=>options.find(o=>o.category==='model' || o.id==='model')
const effortOption=options=>options.find(o=>o.category==='thought_level' || o.id==='reasoning_effort' || o.id==='thought_level')
const values=option=>(option?.options || []).flatMap(o=>o.options || [o]).map(o=>o.value)

export async function selectAgyModel(rpc,session,sessionId,model,effort,onModel) {
  let config=session.configOptions || []
  let current=modelOption(config)?.currentValue || session.models?.currentModelId
  let level=effort && effort!=='default'?effort:''
  const models=session.models?.availableModels || []
  const option=modelOption(config)
  const allowed=values(option)
  // Older callers can supply the combined CLI ID. Only split a variant
  // confirmed by both ACP's availableModels and its base-model options.
  const base=allowed.filter(id=>validModelId(id) && model?.startsWith(id+'-') && !allowed.includes(model) &&
    models.some(m=>m.modelId===model)).sort((a,b)=>b.length-a.length)[0]
  if (base) {
    const suffix=model.slice(base.length+1)
    if (level && suffix!==level) throw modelMismatch()
    model=base
    level=suffix
  }
  // Some ACP servers expose only combined IDs. Use the exact advertised
  // value and verify it in the reply, never substitute a similar label.
  const ids=allowed.length?allowed:models.map(m=>m.modelId)
  if (model && level && !ids.includes(model) && ids.includes(model+'-'+level)) {
    model=model+'-'+level
    level=''
  }
  async function select(item,value) {
    const choices=values(item)
    if (!item || (choices.length && !choices.includes(value))) throw modelMismatch()
    const result=await rpc.call('session/set_config_option',{sessionId,configId:item.id,value})
    config=result.configOptions || []
    if (config.find(o=>o.id===item.id)?.currentValue!==value) throw modelMismatch()
  }
  if (model && model!==current) {
    if (option) {
      await select(option,model)
      current=modelOption(config)?.currentValue
    } else {
      if (models.length && !models.some(m=>m.modelId===model)) throw modelMismatch()
      const result=await rpc.call('session/set_model',{sessionId,modelId:model})
      current=result.models?.currentModelId || result.currentModelId || result.modelId
    }
  }
  if (level) {
    const reasoning=effortOption(config)
    if (reasoning?.currentValue!==level) await select(reasoning,level)
    if (option && modelOption(config)?.currentValue!==current) throw modelMismatch()
  }
  if (model && current!==model) throw modelMismatch()
  if (validModelId(current)) await onModel?.(current)
}
