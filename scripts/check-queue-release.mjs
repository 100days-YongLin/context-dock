// Run from a clean child environment even when invoked outside CI.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {spawnSync} from 'node:child_process'
import {run} from 'node:test'

const root=fileURLToPath(new URL('../',import.meta.url))
const required={
  'hub-steer':[
    'Hub checks the displayed stop lease before pausing and again at Worker pickup',
    'pasteImages alone never authorizes attachment steering, but text steer and ordinary images still work',
    'downgrade before pickup releases the reservation without losing bytes or retrying',
    'unknown steer cannot be replayed as idle sendNow after restart',
    'ordinary queued delivery rejects same-count substituted image after restart',
    'sendNow preserves the item and original session on unknown',
    'sendNow preserves the item and original session on wrongTurn'
  ],
  'hub-queue-drain':[
    'stop and merge keep the FIFO paused until resume authorizes one interrupted head',
    'a later interruption before claim invalidates the previous resume'
  ],
  'queue-restart':['overlapping consumers and a lost receipt leave one protected attempt'],
  'direct-steer':[
    'a mismatched image steer receipt cannot authorize history or replay the upload',
    'a late stop cannot abort a successor on the same SID, even after pickup'
  ],
  'direct-worker':['embedded direct Worker without Orca','standalone direct Worker without Orca'],
  'phone-commands-ui':['PC Escape never stops; only intentional shortcuts and buttons pin the displayed turn'],
  'pc-queue-attachments-steer':[
    'PC queued steer: embedded Mac Worker receives pinned image',
    'PC queued steer: two images with pinned turn',
    'PC queued steer: one image and one file'
  ],
  'pc-queue-now-ui':[
    'continue pins the stopped queue once and refuses pending questions',
    'old Hub or Worker only blocks busy attachment steer, preserving draft and ordinary sending'
  ],
  'paused-queue-ui':[
    'Enter on an idle paused task appends once and only Continue resumes it',
    'Mac Continue pins the interrupted session and latest queue revision'
  ],
  'pc-queue-merge':['PC merge follows all cards, sends one revision-bound operation and waits for the Hub']
}

async function verify() {
  process.exitCode=1
  const files=Object.keys(required).map(name=>path.join(root,'tests',name+'.test.mjs'))
  const missing=new Set(Object.entries(required).flatMap(([name,titles])=>
    titles.map(title=>name+'.test.mjs / '+title)))
  let passed=0,failed=0
  for await (const {type,data} of run({files,concurrency:2,timeout:60000})) {
    if (type!=='test:pass' && type!=='test:fail') continue
    const key=path.basename(data.file || '')+' / '+data.name
    if (type==='test:fail' || data.skip || data.todo) {
      failed++
      console.error('FAIL',key,data.details?.error || data.skip || data.todo)
    } else {
      passed++
      if (missing.delete(key)) console.log('PASS',key)
    }
  }
  for (const key of missing) console.error('MISSING',key)
  console.log(`Queue release: ${passed} passed, ${failed} failed/skipped, ${missing.size} missing`)
  if (!failed && !missing.size) process.exitCode=0
}

function isolated() {
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'mf-queue-'))
  try {
    const home=path.join(tmp,'home'),bin=path.join(tmp,'bin')
    fs.mkdirSync(home)
    fs.mkdirSync(bin)
    fs.symlinkSync(process.execPath,path.join(bin,'node'))
    const env={HOME:home,TMPDIR:tmp,PATH:bin+':/usr/bin:/bin',CI:'true',
      MINDFLOW_DIALOG_TESTS:'1',CONTEXT_DOCK_VAULT:path.join(home,'vault'),
      CODEX_HOME:path.join(home,'.codex'),ORCA_CLI_COMMAND:path.join(home,'no-orca'),
      ORCA_USER_DATA_PATH:path.join(home,'orca')}
    for (const k of ['NODE_PATH','PLAYWRIGHT_BROWSERS_PATH']) if (process.env[k]) env[k]=process.env[k]
    for (const args of [['scripts/build-mindflow.mjs','--check'],['scripts/check-queue-release.mjs','--isolated']]) {
      const result=spawnSync(process.execPath,args,{env,cwd:root,stdio:'inherit'})
      if (result.status!==0) return process.exitCode=1
    }
  } finally { fs.rmSync(tmp,{recursive:true,force:true}) }
}

if (process.argv[2]==='--isolated') await verify()
else isolated()
