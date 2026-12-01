import test from 'node:test'
import assert from 'node:assert/strict'
import { realpathSync, existsSync } from 'node:fs'
import { dirname, join, delimiter } from 'node:path'
import { pathToFileURL } from 'node:url'
import { reduceNativeGoal, syncNativeGoal } from '../src/pi-native-goals.js'

const goal = (status = 'active', extra = {}) => ({ objective: 'Native completion objective', status,
  rounds: 0, maxRounds: 64, createdAt: 100, updatedAt: 100, ...extra })
const entry = value => ({ type: 'custom', customType: 'pie.goal', data: { goal: value } })
function fixture() {
  const saved = {}, calls = []; let current, sequence = 0
  const snapshot = () => current && { ...current }
  const mutate = (phase, changes = {}) => { current = { ...current, phase, ...changes, revision: current.revision + 1 }; return snapshot() }
  const check = ref => { assert.equal(ref.id, current.id); assert.equal(ref.revision, current.revision) }
  const goals = {
    get: snapshot,
    create(_agent, request) { calls.push('create');current = { id: `dsh-${++sequence}`, revision: 1, objective: request.objective, maxGoalRounds: request.maxGoalRounds, phase: 'active', activation: 'armed' };return snapshot() },
    edit(_agent, ref, request) { check(ref);calls.push('edit');return mutate(current.phase,request) },
    disarm() { calls.push('disarm');if(current) current.activation='disarmed';return snapshot() },
    pause(_agent, ref) { check(ref);calls.push('pause');return mutate('paused',{activation:'disarmed'}) },
    resume(_agent, ref) { check(ref);calls.push('resume');return mutate('active',{activation:'armed'}) },
    complete(_agent, ref) { check(ref);calls.push('complete');return mutate('complete',{activation:'disarmed'}) },
    clear(_agent, ref) { check(ref);calls.push('clear');const result={id:current.id,revision:current.revision+1};current=undefined;return result },
  }
  const agent={id:'dsh-owner',session:{},async runMaintenance(fn){calls.push('maintenance');return await fn()}}
  const bridge={sessionId:agent.id,acp:{sessionId:'native-exact'},store:{get:()=>saved,set:(_id,patch)=>Object.assign(saved,patch)},
    ctx:{agents:{get:id=>id===agent.id?agent:undefined},get:key=>key==='goals'?goals:key==='sessions'?{async flush(){calls.push('flush')}}:undefined}}
  return {bridge,goals,agent,calls,saved,get current(){return snapshot()}}
}

test('pie native goal state consumes only declared exact-session snapshots, including explicit null', () => {
  assert.equal(reduceNativeGoal([{type:'custom',customType:'pie.tasks',data:{goal:goal()}}]),undefined)
  assert.deepEqual(reduceNativeGoal([entry(goal()),entry(goal('complete',{updatedAt:200}))]),goal('complete',{updatedAt:200}))
  assert.equal(reduceNativeGoal([entry(goal()),entry(null)]),null)
  assert.equal(reduceNativeGoal(entry({...goal(),status:'completed'})),undefined)
  assert.equal(reduceNativeGoal(entry({...goal(),createdAt:0})),undefined)
})
test('GoalSet/Get/Update real JSON view details are recognized, assistant claims are not', () => {
  assert.deepEqual(reduceNativeGoal({type:'message',message:{role:'toolResult',toolName:'GoalGet',details:{goal:goal()},isError:false}}),goal())
  assert.deepEqual(reduceNativeGoal({type:'message',message:{role:'toolResult',toolName:'GoalUpdate',content:[{type:'text',text:JSON.stringify({goal:goal('paused'),armed:false})}]}}),goal('paused'))
  assert.equal(reduceNativeGoal({type:'message',message:{role:'assistant',toolName:'GoalGet',details:{goal:goal()}}}),undefined)
})
test('native lifecycle creates, pauses, resumes, completes and clears while keeping DSH disarmed', async () => {
  const f=fixture()
  await syncNativeGoal(f.bridge,goal());assert.equal(f.current.phase,'active');assert.equal(f.current.activation,'disarmed')
  await syncNativeGoal(f.bridge,goal('paused',{updatedAt:101}));assert.equal(f.current.phase,'paused')
  await syncNativeGoal(f.bridge,goal('active',{updatedAt:102}));assert.equal(f.current.phase,'active');assert.equal(f.current.activation,'disarmed')
  await syncNativeGoal(f.bridge,goal('complete',{updatedAt:103}));assert.equal(f.current.phase,'complete')
  await syncNativeGoal(f.bridge,null);assert.equal(f.current,undefined)
  assert.deepEqual(f.calls.filter(x=>['create','pause','resume','complete','clear'].includes(x)),['create','pause','resume','complete','clear'])
})
test('a running ACP turn uses the public goal API without attempting idle-only maintenance', async () => {
 const f=fixture();f.agent.status='running';f.agent.runMaintenance=async()=>{throw new Error('active work')}
 const result=await syncNativeGoal(f.bridge,goal())
 assert.equal(result.phase,'active');assert.equal(f.current.activation,'disarmed')
})
test('unchanged native state does not append another durable DSH change', async () => {
 const f=fixture();await syncNativeGoal(f.bridge,goal());f.calls.length=0
 const result=await syncNativeGoal(f.bridge,goal())
 assert.equal(result.applied,false);assert.equal(result.reason,'unchanged')
 assert.equal(f.calls.includes('flush'),false)
 assert.equal(f.calls.includes('edit'),false)
})
test('complete history can be hydrated without producing a fake active goal or automatic rounds', async () => {
 const f=fixture();const result=await syncNativeGoal(f.bridge,reduceNativeGoal([entry(goal()),entry(goal('complete',{updatedAt:200}))]))
 assert.equal(result.phase,'complete');assert.equal(f.current.activation,'disarmed')
 assert.equal(f.saved['pieNativeGoal:native-exact'].nativeRounds,0)
})
test('a manually created or edited DSH goal cannot be overwritten or cleared', async () => {
 const f=fixture();f.goals.create(f.agent,{objective:'Manual',maxGoalRounds:12})
 assert.equal((await syncNativeGoal(f.bridge,goal())).reason,'manual');assert.equal(f.current.objective,'Manual')
 const g=fixture();await syncNativeGoal(g.bridge,goal());g.goals.edit(g.agent,g.current,{objective:'User edited'})
 assert.equal((await syncNativeGoal(g.bridge,goal('complete'))).reason,'manual')
 assert.equal((await syncNativeGoal(g.bridge,null)).reason,'manual');assert.equal(g.current.objective,'User edited')
})
test('exact native identity and persisted mapping survive observer recreation; another session cannot claim it', async () => {
 const f=fixture();await syncNativeGoal(f.bridge,goal());const id=f.current.id
 const replacement={...f.bridge};await syncNativeGoal(replacement,goal('paused',{updatedAt:101}));assert.equal(f.current.id,id);assert.equal(f.current.phase,'paused')
 const foreign={...f.bridge,acp:{sessionId:'another-native'}};assert.equal((await syncNativeGoal(foreign,goal())).reason,'manual')
})
test('a new native goal generation may replace only the goal this mapping still owns', async () => {
 const f=fixture();await syncNativeGoal(f.bridge,goal());const id=f.current.id
 await syncNativeGoal(f.bridge,goal('active',{createdAt:300,updatedAt:300,objective:'New native objective'}))
 assert.notEqual(f.current.id,id);assert.equal(f.current.objective,'New native objective');assert.equal(f.current.activation,'disarmed')
})
test('absent or malformed goal is never shown merely because a task exists', async () => {
 const f=fixture();assert.equal((await syncNativeGoal(f.bridge,undefined)).reason,'absent')
 assert.equal((await syncNativeGoal(f.bridge,{goal:goal()})).reason,'invalid');assert.equal(f.current,undefined)
})

let installed
for (const directory of (process.env.PATH ?? '').split(delimiter)) {
 try {
  const candidate=join(dirname(dirname(realpathSync(join(directory,'pie')))),'extensions','goal','index.js')
  if(existsSync(candidate)){installed=candidate;break}
 } catch {}
}
test('installed pie built-in GoalSet and GoalUpdate writer produce the reducer contract without running a model', {skip:!installed||!existsSync(installed)}, async () => {
 const {default:plugin,readGoalState}=await import(pathToFileURL(installed).href)
 const entries=[],tools=new Map()
 const pi={events:{on(){}},on(){},appendEntry(customType,data){entries.push({type:'custom',customType,data})},registerTool(tool){tools.set(tool.name,tool)},registerCommand(){}}
 plugin(pi)
 const ctx={sessionManager:{getBranch:()=>entries}}
 const set=await tools.get('GoalSet').execute('local-set',{objective:'Pure writer probe',maxRounds:8},undefined,undefined,ctx)
 assert.deepEqual(reduceNativeGoal(entries),set.details.goal)
 assert.equal(readGoalState(ctx.sessionManager).status,'active')
 for(const action of ['pause','resume','complete']){
  const output=await tools.get('GoalUpdate').execute('local-update',{action},undefined,undefined,ctx)
  assert.deepEqual(reduceNativeGoal(entries),output.details.goal)
 }
 assert.equal(reduceNativeGoal(entries).status,'complete')
 await tools.get('GoalUpdate').execute('local-clear',{action:'clear'},undefined,undefined,ctx)
 assert.equal(reduceNativeGoal(entries),null)
})
