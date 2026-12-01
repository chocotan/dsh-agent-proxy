import { useTerminalI18n } from './locales.js'

/** Native child tree footer: open the exact execution transcript in DSH's viewer. */
export function registerPiChildRecords(ctx, React) {
 const h=React.createElement
 function Records({sessionId}){
  const t=useTerminalI18n(React,ctx)
  const [children,setChildren]=React.useState([]),[error,setError]=React.useState(''),[busy,setBusy]=React.useState('')
  React.useEffect(()=>{
   let active=true,timer,controller
   const poll=async()=>{
    controller=new AbortController()
    try{
     const r=await fetch('/api/agent-proxy/acp-state',{method:'POST',credentials:'same-origin',signal:controller.signal,headers:{'content-type':'application/json'},body:JSON.stringify({sessionId,action:'children'})})
     if(!r.ok)return
     const value=await r.json();if(active)setChildren(value.children??[])
    }catch{}finally{if(active)timer=setTimeout(poll,2500)}
   }
   void poll();return()=>{active=false;clearTimeout(timer);controller?.abort()}
  },[sessionId])
  const open=async child=>{
   setBusy(child.id);setError('')
   try{
    const r=await fetch('/api/agent-proxy/acp-state',{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify({sessionId,action:'child-transcript',childId:child.id})})
    if(!r.ok)throw new Error(t('child.openFailed'))
    const value=await r.json()
    ctx.sidebarRight.openResource(value.address,{kind:'text',preferNewPane:true})
   }catch(e){setError(e.message)}finally{setBusy('')}
  }
  if(!children.length)return null
  return h('div',{style:{display:'flex',flexDirection:'column',gap:4,padding:'6px 8px'}},
   h('span',{style:{fontSize:12,color:'var(--dsw-alias-label-secondary)'}},t('child.records')),
   ...children.map(child=>h('button',{key:child.id,type:'button',disabled:!child.available||!!busy,onClick:()=>void open(child),style:{border:0,borderRadius:6,background:'transparent',color:'var(--dsw-alias-label-primary)',font:'inherit',fontSize:12,padding:'6px 8px',textAlign:'left',cursor:'pointer'},'aria-label':t('child.open',{name:child.title})},busy===child.id?t('state.loading'):child.title)),
   error&&h('span',{role:'alert',style:{color:'var(--dsw-alias-state-error-primary)',fontSize:12}},error))
 }
 function GoalRecord({sessionId,useProjection}){
  const t=useTerminalI18n(React,ctx)
  const projected=useProjection('goal')
  const [error,setError]=React.useState('')
  const current=ctx.modelDirectories.directoryFor(sessionId).store.getSnapshot().current
  if(!projected?.goal||current?.provider!=='agent-proxy')return null
  const open=async()=>{
   setError('')
   try{
    const r=await fetch('/api/agent-proxy/acp-state',{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify({sessionId,action:'goal-record'})})
    if(!r.ok)throw new Error(t('goal.openFailed'))
    const value=await r.json();ctx.sidebarRight.openResource(value.address,{kind:'text',preferNewPane:true})
   }catch(e){setError(e.message)}
  }
  return h('span',null,h('button',{type:'button',onClick:()=>void open(),className:'apx-agent-trigger','aria-label':t('goal.open')},t('goal.record')),error&&h('span',{role:'alert'},error))
 }
 ctx.slots.inject('conversation.session.header.actions',()=>ctx.slots.register({name:'conversation.session.header.actions',id:'agent-proxy-goal-record',order:25},GoalRecord))
 ctx.slots.inject('conversation.session.header.actions.subagent.footer',()=>ctx.slots.register({name:'conversation.session.header.actions.subagent.footer',id:'agent-proxy-child-records',order:10},Records))
}
