import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {runCodex} from '../mindflow-hub/codex-exec.mjs'
import {unpackPrompt} from '../mindflow-hub/prompt-decoder.mjs'

const choice='【使用 Orca 电脑操控】'
const draft=choice+'\n请使用 orca-computer-use 技能和 orca computer 处理本轮明确的界面操作，遇拒绝停止。\n'
const request=draft+'请在指定测试窗口打开空白标签页'
const roster='【当前节点团队拓扑】\n关联上游输入资料\n\n'

function fixture(t) {
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'exec fixture ')))
  const bin=path.join(home,'local bin'),binary=path.join(home,'mock-codex')
  const id=randomUUID(),sid='codex-native:'+id
  const original=process.env
  t.after(()=>{process.env=original;fs.rmSync(home,{force:true,recursive:true})})
  fs.mkdirSync(bin)
  fs.writeFileSync(path.join(bin,'orca'),'#!/bin/sh\ntouch invoked\nexit 1\n',{mode:0o700})
  process.env={HOME:home,PATH:'/usr/bin:/bin',ORCA_CLI_COMMAND:path.join(bin,'orca'),
    ORCA_PAIRING_CODE:'fixture-private-value',ORCA_PANE_KEY:'fixture-private-value',MINDFLOW_TOKEN:'fixture-private-value',CODEX_THREAD_ID:'fixture-private-value'}
  fs.writeFileSync(binary,`#!${process.execPath}
const fs=require('node:fs')
const args=process.argv.slice(2)
const text=fs.readFileSync(0,'utf8')
fs.writeFileSync('observed',JSON.stringify({text,args,env:process.env}))
console.log(JSON.stringify({type:'thread.started',thread_id:'${id}'}))
console.log(JSON.stringify({type:'turn.completed'}))
`,{mode:0o700})
  const registry={resumeTarget:async s=>{assert.equal(s,sid);return {id,cwd:home}},saveRun(){}}
  async function send(prompt,extra={}) {
    const {promise,resolve}=Promise.withResolvers()
    const node={id:'fixture',title:'测试',agent:'codex-native',prompt,...extra}
    const result=await runCodex({workDir:home,node},{binary,vaultDir:home,registry,notify:resolve})
    assert.equal(result.orcaSessionId,sid)
    await promise
    assert.equal(fs.existsSync(path.join(home,'invoked')),false)
    const seen=JSON.parse(fs.readFileSync(path.join(home,'observed')))
    assert.doesNotMatch(JSON.stringify(seen),/fixture-private-value|ORCA_|MINDFLOW_|CODEX_THREAD_ID/)
    assert.doesNotMatch(seen.args.join(' '),/sandbox|approval|dangerous|bypass/)
    assert.ok(!seen.text.includes(home))
    return seen
  }
  return {home,bin,id,sid,send}
}

test('explicit computer selection supplies local skill discovery only for the current native turn',async t=>{
  const {send,bin,sid,id}=fixture(t)
  const first=await send(request,{inputs:[{title:'fixture',content:'reference'}],teamRoster:roster})
  const resume=await send(roster+'【当前节点指令】\n'+request,{orcaSessionId:sid,teamRoster:''})
  assert.equal(first.args[0],'exec')
  assert.deepEqual(resume.args.slice(0,3),['exec','resume',id])
  for (const {text,env} of [first,resume]) {
    assert.equal(env.PATH.split(':')[0],bin)
    assert.match(text,/【本轮工具选择说明】/)
    assert.match(text,/orca skills get computer-use/)
    assert.match(text,/orca computer capabilities --environment local --json/)
    assert.match(text,/立即停止.*禁止换通道/)
    assert.doesNotMatch(text,/上游\/前序节点接力背景|computer permissions/)
    assert.equal(unpackPrompt(text),request)
  }
  const ordinary=await send('请打开浏览器',{orcaSessionId:sid})
  assert.match(ordinary.text,/本轮未选择/)
  assert.equal(unpackPrompt(ordinary.text),'请打开浏览器')
  assert.ok(!ordinary.env.PATH.includes(bin))
})

test('history, quotes and references cannot opt in and incomplete templates never launch',async t=>{
  const {send,sid,bin,home}=fixture(t)
  for (const prompt of [choice,draft,draft+'> 仅引用上一轮\n> 打开浏览器',draft+'【旧消息】\n操作',draft+'【旧消息】\n> 操作',draft+'引用：打开 Chrome',draft+'“打开 Chrome”',draft+draft.slice(choice.length)+'＞ 打开 Chrome',draft+'\x60\x60\x60demo']) {
    await assert.rejects(send(prompt),/具体操作/)
  }
  await assert.rejects(send(roster+'【当前节点指令】\n'+draft+'> 引用',{orcaSessionId:sid,teamRoster:''}),/具体操作/)
  assert.ok(!fs.existsSync(path.join(home,'observed')))
  for (const prompt of ['> '+request,'解释以下原文\n'+request,'请整理资料']) {
    const {text,env}=await send(prompt,{orcaSessionId:sid,inputs:[{title:'历史',content:request}],title:choice,lastAssistantMessage:request})
    assert.ok(!env.PATH.includes(bin))
    assert.doesNotMatch(text,/本轮工具选择说明|skills get computer-use/)
    assert.equal(unpackPrompt(text),prompt)
  }
  fs.unlinkSync(path.join(bin,'orca'))
  await assert.rejects(send(request),/未找到可用的 Orca CLI/)
})
