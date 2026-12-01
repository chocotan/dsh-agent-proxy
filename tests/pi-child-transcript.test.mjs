import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { listPiChildTranscripts,readPiChildTranscript,materializePiChildTranscript,piChildTranscriptAddress } from '../src/pi-child-transcript.js'

test('a real parent-owned child transcript opens with messages, tool calls and output',()=>{
 const root=mkdtempSync(join(tmpdir(),'dsh-child-record-')),native='11111111-1111-4111-8111-111111111111',child='22222222-2222-4222-8222-222222222222'
 const dir=join(root,'subagents',native);mkdirSync(dir,{recursive:true});const file=join(dir,`date_${child}.jsonl`)
 writeFileSync(file,[{type:'session',id:child,cwd:root},{type:'message',message:{role:'user',content:[{type:'text',text:'Read project'}]}},{type:'message',message:{role:'assistant',content:[{type:'toolCall',name:'read',arguments:{path:'README.md'}}]}},{type:'message',message:{role:'toolResult',toolName:'read',content:[{type:'text',text:'File contents'}]}}].map(JSON.stringify).join('\n'))
 const record={['piChildren:'+native]:[{id:'external-child',description:'Inspect project',sessionFile:file}]}
 const bridge={sessionId:'parent',cwd:root,acp:{sessionId:native},store:{file:join(root,'bindings.json'),get:()=>record}}
 try{
  assert.equal(listPiChildTranscripts(bridge)[0].available,true)
  const result=readPiChildTranscript(bridge,'external-child');assert.match(result.markdown,/## User/);assert.match(result.markdown,/### Tool: read/);assert.match(result.markdown,/File contents/)
  const cache=materializePiChildTranscript(bridge,'external-child');assert.equal(readFileSync(cache.path,'utf8'),result.markdown)
  assert.match(piChildTranscriptAddress('parent',cache.path),/^dsh-resource:\/\/file\/session\/parent\//)
  assert.throws(()=>readPiChildTranscript(bridge,'unrelated-child'),/not published/)
  writeFileSync(file,JSON.stringify({type:'session',id:child,cwd:'/different-project'}))
  assert.throws(()=>readPiChildTranscript(bridge,'external-child'),/does not match/)
 }finally{rmSync(root,{recursive:true,force:true})}
})
