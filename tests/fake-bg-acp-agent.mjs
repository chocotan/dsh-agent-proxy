// Deterministic ACP fixture: an already-running, bounded external bg_run.
import { createInterface } from 'node:readline'
import { spawn } from 'node:child_process'
import { mkdtempSync, openSync, closeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const emit = value => process.stdout.write(JSON.stringify(value)+'\n')
let sessionId = 'native-bg-test'
let child
let started = false
createInterface({input:process.stdin}).on('line', line => {
  let m;try{m=JSON.parse(line)}catch{return}
  if(m.method==='initialize')return emit({jsonrpc:'2.0',id:m.id,result:{protocolVersion:1,agentCapabilities:{loadSession:false}}})
  if(m.method==='session/new')return emit({jsonrpc:'2.0',id:m.id,result:{sessionId,configOptions:[]}})
  if(m.method==='session/set_config_option')return emit({jsonrpc:'2.0',id:m.id,result:{configOptions:[]}})
  if(m.method==='session/prompt'){
    if(started){
      emit({jsonrpc:'2.0',method:'session/update',params:{sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'COMPLETION_RECEIVED'}}}})
      return emit({jsonrpc:'2.0',id:m.id,result:{stopReason:'end_turn'}})
    }
    started=true
    const root=mkdtempSync(join(tmpdir(),'dsh-native-bg-'))
    const outputPath=join(root,'output.log');const fd=openSync(outputPath,'w')
    child=spawn(process.execPath,['-e',"console.log('BACKGROUND_OUTPUT_OK');let n=0;const i=setInterval(()=>console.log('tick '+(++n)),500);setTimeout(()=>{clearInterval(i);process.exit(0)},45000)"],{stdio:['ignore',fd,fd]})
    closeSync(fd)
    const task={id:'external-bg-fixture',name:'原生后台任务验证',description:'检查输出及停止操作',command:'node background-fixture',cwd:process.cwd(),status:'running',pid:child.pid,outputPath}
    const update=u=>emit({jsonrpc:'2.0',method:'session/update',params:{sessionId,update:u}})
    update({sessionUpdate:'tool_call',toolCallId:'bg-fixture-call',title:'bg_run',kind:'other',status:'in_progress',rawInput:{command:task.command,name:task.name,description:task.description}})
    update({sessionUpdate:'tool_call_update',toolCallId:'bg-fixture-call',status:'completed',rawOutput:{content:[{type:'text',text:JSON.stringify({task})}],details:{task}},content:[{type:'content',content:{type:'text',text:JSON.stringify({task})}}]})
    update({sessionUpdate:'tool_call',toolCallId:'unknown-fixture-call',title:'Agent',kind:'other',status:'completed',rawInput:{prompt:'Must not create a fallback card'},rawOutput:{content:[{type:'text',text:'unknown result'}]}})
    update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'BG_ADOPTED'}})
    return emit({jsonrpc:'2.0',id:m.id,result:{stopReason:'end_turn'}})
  }
})
process.on('SIGTERM',()=>{child?.kill('SIGTERM');process.exit(0)})
