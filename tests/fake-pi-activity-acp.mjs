/** Local deterministic ACP producer for native DSH tasks, external children and jobs. */
import { createInterface } from 'node:readline'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, appendFileSync, openSync, closeSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
const root = mkdtempSync(join(tmpdir(), 'dsh-pi-state-fixture-'))
let nativeId = randomUUID()
const externalId = randomUUID()
const sessionFile = join(root, 'native.jsonl')
writeFileSync(sessionFile, JSON.stringify({ type: 'session', version: 3, id: nativeId, cwd: process.cwd() })+'\n', { mode: 0o600 })
if (process.env.DSH_AGENT_PROXY_PI_SESSION_MAP) {
  const path = process.env.DSH_AGENT_PROXY_PI_SESSION_MAP
  let map = { sessions: {} };try { map = JSON.parse(readFileSync(path,'utf8')) } catch {}
  map.sessions ??= {};map.sessions[nativeId] = { sessionId: nativeId, cwd: process.cwd(), sessionFile }
  mkdirSync(dirname(path), { recursive: true });writeFileSync(path, JSON.stringify(map), { mode: 0o600 })
}
const send = value => process.stdout.write(JSON.stringify(value)+'\n')
const update = value => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: nativeId, update: value } })
const tool = (id, title, rawInput, rawOutput) => {
  update({ sessionUpdate: 'tool_call', toolCallId: id, title, kind: 'other', status: 'in_progress', rawInput })
  update({ sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed', rawOutput })
}
let child, started = false
createInterface({ input: process.stdin }).on('line', line => {
  let m;try { m = JSON.parse(line) } catch { return }
  const result = value => send({ jsonrpc: '2.0', id: m.id, result: value })
  if (m.method === 'initialize') return result({ protocolVersion: 1, agentCapabilities: { loadSession: true } })
  if (m.method === 'session/load' && typeof m.params?.sessionId === 'string') {
    nativeId = m.params.sessionId
    writeFileSync(sessionFile, JSON.stringify({ type: 'session', version: 3, id: nativeId, cwd: process.cwd() })+'\n', { mode: 0o600 })
    if (process.env.DSH_AGENT_PROXY_PI_SESSION_MAP) {
      const path = process.env.DSH_AGENT_PROXY_PI_SESSION_MAP
      let map = { sessions: {} }; try { map = JSON.parse(readFileSync(path, 'utf8')) } catch {}
      map.sessions[nativeId] = { sessionId: nativeId, cwd: process.cwd(), sessionFile }
      writeFileSync(path, JSON.stringify(map), { mode: 0o600 })
    }
  }
  if (m.method === 'session/new' || m.method === 'session/load') return result({ sessionId: nativeId, configOptions: [] })
  if (m.method === 'session/set_config_option') return result({ configOptions: [] })
  if (m.method === 'session/prompt') {
    const input = (m.params.prompt ?? []).map(part=>part.text ?? '').join('\n')
    appendFileSync(join(root,'prompts.jsonl'),JSON.stringify({ input })+'\n')
    if (started) {
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'NATIVE_COMPLETION_RECEIVED' } })
      return result({ stopReason: 'end_turn' })
    }
    started = true
    tool('fixture-task-create','TaskCreate',{ subject: 'ACP_NATIVE_TASK', description: 'A local deterministic task' },{ content: [{ type:'text', text:'Task #fixture-1 created successfully: ACP_NATIVE_TASK' }] })
    tool('fixture-task-progress','TaskUpdate',{ taskId:'fixture-1', status:'in_progress' },{ content: [{ type:'text', text:'Updated task #fixture-1' }] })
    tool('fixture-agent','Agent',{ description:'ACP_NATIVE_CHILD', prompt:'Fixture execution already running' },{ content:[{type:'text',text:'Agent started'}], details:{agentId:externalId,status:'running',description:'ACP_NATIVE_CHILD'} })
    const outputPath=join(root,'output.log'), fd=openSync(outputPath,'w')
    child=spawn(process.execPath,['-e',"console.log('ACP_BACKGROUND_OUTPUT');setTimeout(()=>process.exit(0),6500)"],{stdio:['ignore',fd,fd]});closeSync(fd)
    const task={ id:`bg-${externalId}`,name:'ACP_NATIVE_BACKGROUND',description:'ACP_NATIVE_BACKGROUND',command:'node controlled-fixture',cwd:process.cwd(),status:'running',pid:child.pid,outputPath }
    tool('fixture-bg','bg_run',{command:task.command,name:task.name,description:task.description},{content:[{type:'text',text:JSON.stringify({task})}],details:{task}})
    update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'NATIVE_ACTIVITY_ADMITTED'}})
    setTimeout(()=>{
      appendFileSync(sessionFile,JSON.stringify({type:'message',message:{role:'custom',customType:'task-notification',content:[{type:'text',text:`<task-notification><task-id>${externalId}</task-id><status>completed</status><summary>ACP_NATIVE_CHILD</summary><result>CHILD_RESULT_VERIFIED</result></task-notification>`}]}})+'\n')
    },4000)
    return result({stopReason:'end_turn'})
  }
})
process.on('SIGTERM',()=>{child?.kill('SIGTERM');process.exit(0)})
