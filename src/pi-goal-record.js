import { mkdirSync, writeFileSync, renameSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { createHash } from 'node:crypto'
import { piChildTranscriptAddress } from './pi-child-transcript.js'

/** Keep completed native goals inspectable through DSH's Markdown viewer. */
export function materializePiGoalRecord(bridge) {
 const agent=bridge.ctx.agents.get(bridge.sessionId)
 const goal=agent&&bridge.ctx.get('goals')?.get(agent)
 if(!goal)throw new Error('No goal is available for this session')
 const record=bridge.store?.get(bridge.sessionId)??{}
 const native=record['pieNativeGoal:'+bridge.acp?.sessionId]
 const root=join(bridge.store?.file?dirname(bridge.store.file):join(homedir(),'.dsh','agent-proxy'),'goal-records')
 mkdirSync(root,{recursive:true,mode:0o700})
 const path=join(root,createHash('sha256').update(bridge.sessionId).digest('hex').slice(0,24)+'.md')
 const text=String(goal.objective).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g,'')
 const fence='`'.repeat(Math.max(2,...[...text.matchAll(/`+/g)].map(m=>m[0].length))+1)
 const content=`# Goal\n\nStatus: ${goal.phase}\n\n${fence}\n${text}\n${fence}\n\n${native?`Native rounds: ${native.nativeRounds} / ${native.nativeMaxRounds}\n`:''}`
 const temp=path+'.tmp-'+process.pid
 writeFileSync(temp,content,{encoding:'utf8',mode:0o600});renameSync(temp,path)
 return {address:piChildTranscriptAddress(bridge.sessionId,path),phase:goal.phase}
}
