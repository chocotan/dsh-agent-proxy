/** Hydrate native pi/pie state when viewing history, without sending a model prompt. */
import { materializePiGoalRecord } from './pi-goal-record.js'
import { decodeModelId } from './catalog.js'
import { listPiChildTranscripts, materializePiChildTranscript, piChildTranscriptAddress } from './pi-child-transcript.js'
import { acpTransport } from './transports/acp.js'
export function registerPiActivityApi(ctx, { registry, types, provider, log }) {
 return ctx.inject(['connection','webServer','sessionController'], api => {
  const pending = new Map()
  api.effect(() => api.webServer.register({kind:'exact',path:'/api/agent-proxy/acp-state',async handler(req,res){
   const send=(status,value)=>{res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(value))}
   const admission=api.connection.admit(req)
   if('rejection' in admission)return send(admission.rejection,{error:'Authentication required'})
   if(admission.peer.principal.kind!=='owner')return send(403,{error:'Owner access required'})
   try{
    if(req.method!=='POST')return send(405,{error:'Unsupported method'})
    let text='';for await(const chunk of req){text+=chunk.toString();if(text.length>4096)return send(413,{error:'Request too large'})}
    const {sessionId,action,childId}=JSON.parse(text)
    if(typeof sessionId!=='string'||sessionId.length>200)return send(400,{error:'Invalid session'})
    if(api.get('workspaceRegistry')?.archivedSessionIds.includes(sessionId))return send(409,{error:'Archived session'})
    if(!pending.has(sessionId))pending.set(sessionId,(async()=>{
     const result=await api.sessionController.resolveAgent(sessionId)
     if(!result.agent)throw new Error(result.error?.message??'Session unavailable')
     const selected=result.agent.model.current()
     if(selected?.provider!==provider)return
     const type=types.get(decodeModelId(selected.model).typeId)
     if(!['pi','pie'].includes(type?.id)||type.transport!=='acp')return
     const bridge=registry.bridgeFor(sessionId,type)
     registry.ensureTools?.(sessionId)
     await acpTransport.prepare({bridge,type,cwd:bridge.cwd,log:bridge.log,store:bridge.store})
     await bridge.piActivity?.poll()
    })().finally(()=>pending.delete(sessionId)))
    await pending.get(sessionId)
    if(action==='goal-record'){
      const bridge=registry.bridges?.get(sessionId)
      if(!bridge)return send(404,{error:'Session unavailable'})
      return send(200,{sessionId,...materializePiGoalRecord(bridge)})
    }
    if(action==='children'){
      const bridge=registry.bridges?.get(sessionId)
      return send(200,{sessionId,children:bridge?listPiChildTranscripts(bridge):[]})
    }
    if(action==='child-transcript'){
      const bridge=registry.bridges?.get(sessionId)
      if(!bridge)return send(404,{error:'Child session unavailable'})
      const transcript=materializePiChildTranscript(bridge,childId)
      return send(200,{sessionId,title:transcript.title,address:piChildTranscriptAddress(sessionId,transcript.path),truncated:transcript.truncated})
    }
    return send(200,{sessionId,synchronized:true})
   }catch(error){log(`ACP state hydration: ${String(error)}`);return send(500,{error:error.message??String(error)})}
  }}),'agent-proxy.acp-state-api')
 })
}
