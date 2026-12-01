import test from 'node:test'
import assert from 'node:assert/strict'
import { createAdapter } from '../src/adapter.js'
import { AgentTypes, normalizeTypes } from '../src/agent-types.js'

test('both picker rows and selected models identify their ACP owner even when model names match', async () => {
 const types=new AgentTypes(normalizeTypes())
 const snapshot={currentModelId:'shared/model',models:[{id:'shared/model',name:'Shared model'}]}
 const catalog={get:()=>snapshot,efforts:()=>[]}
 const adapter=createAdapter({ctx:{},provider:'agent-proxy',types,registry:{},catalog,log(){}})
 const models=await adapter.listModels('agent-proxy')
 for(const [id,label] of [['pi','pi'],['pie','pie'],['codex','Codex'],['claude','Claude']]){
  assert.equal(models.find(m=>m.id===id+'::shared/model').name,label+' ACP · Shared model')
  assert.equal(models.find(m=>m.id===id).badge.text,'ACP')
  assert.equal((await adapter.resolveModel('agent-proxy',id+'::shared/model')).name,label+' ACP · Shared model')
 }
})
