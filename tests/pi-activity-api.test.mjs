import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { registerPiActivityApi } from '../src/pi-activity-api.js'

async function request({owner=true,archived=false}={}) {
 let route, resolved=0
 const ctx={connection:{admit:()=>({peer:{principal:{kind:owner?'owner':'shared'}}})},
  webServer:{register(value){route=value;return()=>{}}},
  sessionController:{async resolveAgent(){resolved++;return{agent:{model:{current:()=>({provider:'other',model:'model'})}}}}},
  get:key=>key==='workspaceRegistry'?{archivedSessionIds:archived?['existing']:[]}:undefined,effect:fn=>fn()}
 registerPiActivityApi({inject:(_,fn)=>fn(ctx)},{registry:{},types:{},provider:'agent-proxy',log(){}})
 const req=Readable.from([JSON.stringify({sessionId:'existing'})]);req.method='POST';req.headers={}
 let status,payload
 await route.handler(req,{writeHead(value){status=value},end(value){payload=JSON.parse(value)}})
 return {status,payload,resolved}
}
test('viewing existing state explicitly resolves its owner without submitting a model prompt',async()=>{
 const result=await request();assert.equal(result.status,200);assert.equal(result.resolved,1);assert.equal(result.payload.synchronized,true)
})
test('shared peers and archived sessions never activate ACP history hydration',async()=>{
 const shared=await request({owner:false});assert.equal(shared.status,403);assert.equal(shared.resolved,0)
 const archived=await request({archived:true});assert.equal(archived.status,409);assert.equal(archived.resolved,0)
})
