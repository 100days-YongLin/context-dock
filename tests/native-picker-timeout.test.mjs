import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

const runtime=readFileSync(new URL('../mindflow-ui/runtime.js',import.meta.url),'utf8')
const request=runtime.slice(runtime.indexOf('  async function requestHub'),runtime.indexOf('  /* ================= 全局状态'))

for (const isOrcaFrame of [false,true]) {
  test(`${isOrcaFrame?'Orca':'Dashboard'} gives both native pickers 125 seconds without changing snapshot timeouts`,async()=>{
    const timeouts=[]
    const cancelled={cancelled:true,path:''}
    const context=vm.createContext({
      isOrcaFrame,ui:{snap:{}},
      AbortSignal:{timeout:ms=>timeouts.push(ms)},
      fetch:async()=>({ok:true,json:async()=>({ok:true,output:cancelled})}),
      window:{orca:{plugin:{request:async(_,args,{timeoutMs})=>{
        timeouts.push(timeoutMs)
        return cancelled
      }}}}
    })
    vm.runInContext(request,context)
    assert.equal(await context.requestHub('vault.pickFolder',{mode:'folder'}),cancelled)
    assert.equal(await context.requestHub('vault.pickFiles',{}),cancelled)
    await context.requestHub('mindflow.getSnapshot',{})
    assert.deepEqual(timeouts,[125000,125000,isOrcaFrame?45000:16000])
  })
}
