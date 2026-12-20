import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {createHash,randomBytes} from 'node:crypto'
import {createAuth} from '../mindflow-relay/auth.mjs'

const password='  Fixture密码9  '
const day=86400000
const safe=statusCode=>({statusCode,mobileSafe:true})
function fixture(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mf-auth-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const root=path.join(dir,'auth'),file=path.join(root,'accounts.json')
  const open=()=>createAuth({dir})
  const read=()=>JSON.parse(fs.readFileSync(file,'utf8'))
  return {root,file,open,read}
}

test('case-insensitive accounts have separate scrypt salts and persist only token hashes',async t=>{
  const {root,file,open,read}=fixture(t)
  const auth=open()
  const a=await auth.register('Alice._-9',password)
  const b=await auth.register('__proto__',password)
  assert.equal(a.username,'alice._-9')
  assert.equal(b.username,'__proto__')
  assert.notEqual(a.token,b.token)
  if (process.getuid) {
    assert.equal(fs.statSync(root).mode & 0o777,0o700)
    assert.equal(fs.statSync(file).mode & 0o777,0o600)
  }
  const raw=fs.readFileSync(file,'utf8')
  for (const value of [password,a.token,b.token]) assert.equal(raw.includes(value),false)
  const {users,sessions}=read()
  assert.notEqual(users[0].salt,users[1].salt)
  assert.notEqual(users[0].hash,users[1].hash)
  assert.equal(sessions[0].hash,createHash('sha256').update(a.token).digest('hex'))
  assert.throws(()=>auth.verify(sessions[0].hash),safe(401))
  const restarted=open()
  const phone=await restarted.login('ALICE._-9',password)
  assert.notEqual(phone.token,a.token)
  assert.deepEqual(restarted.verify(phone.token),{username:a.username,expiresAt:phone.expiresAt})
  restarted.logout(a.token)
  const after=open()
  assert.throws(()=>after.verify(a.token),safe(401))
  assert.equal(after.verify(phone.token).username,a.username)
  assert.equal(after.verify(b.token).username,b.username)
  for (const invalid of [null,{},'','f'.repeat(65),[phone.token],phone.token+' '])
    assert.throws(()=>after.verify(invalid),safe(401))
})

test('passwords preserve whitespace, count Unicode characters and hide login mismatch details',async t=>{
  const auth=fixture(t).open()
  for (const name of ['ab','a'.repeat(33),'张三甲','abc ','a/b',[],null])
    await assert.rejects(auth.register(name,password),safe(400))
  for (const pw of ['12345','🐟'.repeat(5),'a'.repeat(129),'🐟'.repeat(129),'a'.repeat(12)+'\ud800',{},null])
    await assert.rejects(auth.register('abc',pw),{...safe(400),message:'密码需为 6 至 128 个字符'})
  await auth.register('abc',password)
  await auth.register('Z'.repeat(32),'🐟'.repeat(128))
  const errors=[]
  for (const name of ['abc','missing']) {
    await assert.rejects(auth.login(name,password.trim()),e=>{
      errors.push(e.message)
      return e.statusCode===401 && e.mobileSafe===true && !e.message.includes(name)
    })
  }
  assert.equal(errors[0],errors[1])
})

test('six consecutive digits and six Unicode characters work alongside existing credentials',async t=>{
  const {open,read}=fixture(t)
  const auth=open()
  const old=await auth.register('legacy',password)
  const [credential]=read().users
  await auth.register('digits','123456')
  await auth.register('unicode',' 🐟🐟🐟🐟 ')
  const restarted=open()
  await assert.rejects(restarted.login('digits','12345'),safe(400))
  assert.equal((await restarted.login('digits','123456')).username,'digits')
  assert.equal((await restarted.login('unicode',' 🐟🐟🐟🐟 ')).username,'unicode')
  assert.equal((await restarted.login('legacy',password)).username,'legacy')
  assert.equal(restarted.verify(old.token).username,'legacy')
  assert.deepEqual(read().users.find(u=>u.username==='legacy'),credential)
})

test('expiry is absolute at 30 days, reclaimed on access and restart',async t=>{
  const {open,read}=fixture(t)
  let now=1700000000000
  t.mock.method(Date,'now',()=>now)
  const auth=open()
  const first=await auth.register('abc',password)
  assert.equal(first.expiresAt,now+30*day)
  now+=day
  const second=await auth.login('abc',password)
  now=first.expiresAt-1
  assert.equal(auth.verify(first.token).expiresAt,first.expiresAt)
  now++
  assert.throws(()=>auth.verify(first.token),safe(401))
  assert.equal(read().sessions.length,1)
  now=second.expiresAt
  const restarted=open()
  assert.equal(read().sessions.length,0)
  assert.throws(()=>restarted.verify(second.token),safe(401))
  assert.equal((await restarted.login('abc',password)).username,'abc')
})

test('concurrent work is bounded, duplicate registration and the final account slot commit once',async t=>{
  const {open,read,file}=fixture(t)
  const auth=open()
  const race=Promise.allSettled([auth.register('NEW',password),auth.register('new',password)])
  await assert.rejects(auth.login('new',password),safe(429))
  const results=await race
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1)
  assert.equal(results.find(r=>r.status==='rejected').reason.statusCode,409)
  const data=read()
  assert.equal(data.users.length,1)
  assert.equal(data.sessions.length,1)
  for(let n=1;n<999;n++) data.users.push({username:'bot'+n,salt:randomBytes(16).toString('hex'),hash:randomBytes(32).toString('hex')})
  fs.writeFileSync(file,JSON.stringify(data))
  const full=open()
  const last=await Promise.allSettled([full.register('one',password),full.register('two',password)])
  assert.equal(last.filter(r=>r.status==='fulfilled').length,1)
  assert.equal(last.find(r=>r.status==='rejected').reason.statusCode,503)
  assert.equal(read().users.length,1000)
  assert.equal((await full.login('new',password)).username,'new')
})

test('session limit is per account, preserves existing tokens and frees a slot after logout',async t=>{
  const {open,read,file}=fixture(t)
  const first=await open().register('abc',password)
  const data=read()
  for (let n=1;n<64;n++) data.sessions.push({...data.sessions[0],hash:randomBytes(32).toString('hex')})
  fs.writeFileSync(file,JSON.stringify(data))
  const auth=open()
  await assert.rejects(auth.login('abc',password),safe(429))
  assert.equal(auth.verify(first.token).username,'abc')
  assert.equal((await auth.register('other',password)).username,'other')
  auth.logout(first.token)
  assert.equal((await auth.login('abc',password)).username,'abc')
})

test('failed atomic replacement never publishes a partial registration or logout',async t=>{
  const {open,root,read}=fixture(t)
  const auth=open()
  const a=await auth.register('first',password)
  const before=read()
  const rename=t.mock.method(fs,'renameSync',()=>{throw Error('fixture disk failure')})
  assert.throws(()=>auth.logout(a.token),e=>!e.mobileSafe)
  await assert.rejects(auth.register('second',password),e=>!e.mobileSafe)
  rename.mock.restore()
  assert.deepEqual(read(),before)
  assert.deepEqual(fs.readdirSync(root),['accounts.json'])
  assert.equal(auth.verify(a.token).username,'first')
  assert.equal((await auth.register('second',password)).username,'second')
})

test('corruption, symlinks and unsafe permissions fail closed without rewriting data',t=>{
  const {open,root,file}=fixture(t)
  open()
  fs.writeFileSync(file,'{broken',{mode:0o600})
  assert.throws(open,e=>!e.mobileSafe)
  assert.equal(fs.readFileSync(file,'utf8'),'{broken')
  fs.unlinkSync(file)
  fs.symlinkSync('missing',file)
  assert.throws(open)
  fs.unlinkSync(file)
  if (process.getuid) {
    fs.chmodSync(root,0o755)
    assert.throws(open)
  }
})
