import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPiActivity, reducePiTasks, piAgentNotification } from '../src/pi-activity.js'

test('pie TaskCreate returns a structured task rather than pi extension prose', () => {
 const tasks = reducePiTasks(new Map(), { title: 'TaskCreate', rawInput: { subject:'Repo task' } }, JSON.stringify({ id:'1', subject:'Repo task',status:'pending',blockedBy:[],metadata:{} }))
 assert.deepEqual([...tasks.values()], [{ content:'Repo task',status:'pending' }])
})
test('pie custom_message completion uses details.id, status and output', () => {
 assert.deepEqual(piAgentNotification({type:'custom_message',customType:'pie.subagent-completion',details:{id:'child-1',status:'completed',output:'Actual result',description:'Worker'},content:'native text'}), { id:'child-1',status:'completed',output:'Actual result',description:'Worker' })
})
test('existing pie.tasks and pie.subagent history restores native panels without sending old completions to parent', async () => {
 const cwd=mkdtempSync(join(tmpdir(),'dsh-pie-native-')), file=join(cwd,'native.jsonl'), mapPath=join(cwd,'map.json')
 const id='native-pie-exact', writes=[], admitted=[];let provider
 const events=[{type:'session',id,cwd},
  {type:'custom',customType:'pie.subagent',data:{id:'child-1',agent:'worker',status:'queued',description:'Native worker'}},
  {type:'custom',customType:'pie.subagent',data:{id:'child-1',agent:'worker',status:'completed',description:'Native worker',output:'Done'}},
  {type:'custom_message',customType:'pie.subagent-completion',details:{id:'child-1',status:'completed',output:'Done'}},
  {type:'custom',customType:'pie.tasks',data:{nextId:2,tasks:[{id:'1',subject:'Native task',status:'in_progress'}]}}]
 writeFileSync(file,events.map(e=>JSON.stringify(e)).join('\n')+'\n');writeFileSync(mapPath,JSON.stringify({sessions:{[id]:{sessionId:id,cwd,sessionFile:file}}}))
 const subagents={registerProvider(p){provider=p;return()=>{}},async startActivation(spec){admitted.push(spec);const run=await provider.start(spec);return{childId:run.id,result:run.result,dispose:run.dispose}}}
 const agent={id:'owner',session:{append(type,data){writes.push({type,data})}}}
 const saved={['piCompleted:'+id]:['child-1']}
 const bridge={sessionId:agent.id,cwd,type:{id:'pie'},acp:{sessionId:id},store:{get:()=>saved,set:(_id,patch)=>Object.assign(saved,patch)},ctx:{agents:{get:()=>agent},get:key=>key==='subagents'?subagents:undefined}}
 const observer=createPiActivity(bridge,{mapPath})
 try {
  await observer.poll()
  assert.deepEqual(writes.findLast(entry=>entry.type==='todo/write').data.todos,[{content:'Native task',status:'in_progress'}])
  assert.equal(writes.filter(entry=>entry.type==='subagent/catalog').length,1)
  assert.equal(admitted.length,1);assert.equal(admitted[0].delivery,'caller')
  await observer.poll();assert.equal(admitted.length,1)
 } finally {await observer.dispose();rmSync(cwd,{recursive:true,force:true})}
})
