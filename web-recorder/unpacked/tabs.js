// A Chrome tab ID is meaningful only while recording. The exported states
// contain local numbers and the recorded page names.
export class TabHistory {
  numbers=new Map()
  views=new Map()
  created=new Set()
  order=[]
  active=null
  closed=false
  sequence=0
  states=[]

  number(id) {
    if (!this.numbers.has(id)) this.numbers.set(id,++this.sequence)
    return this.numbers.get(id)
  }
  forget(id,closed=true) {
    if (this.active===id) this.closed=closed
    this.created.delete(id)
    this.views.delete(id)
    this.order=this.order.filter(other=>other!==id)
  }
  // Only a verified foreground document gives a tab a page label. No title
  // or DOM data from inactive tabs is collected.
  enter(id,view,ms,returning=false,newVisit=false) {
    const previous=this.active
    const from=this.numbers.get(previous)
    const to=this.number(id)
    let kind
    if (previous!==null && (id!==previous || returning)) {
      if (this.created.has(id)) kind='open'
      else if (returning) kind='return'
      else if (this.closed) kind='close'
      else kind=this.views.has(id) ? 'back' : 'switch'
    }
    this.active=id
    this.closed=false
    this.created.delete(id)
    this.views.set(id,view)
    if (!this.order.includes(id)) this.order.push(id)
    this.snapshot(ms,newVisit)
    return kind && {kind,from,to}
  }
  // A route can initially render the previous route's title. Keep a separate
  // snapshot for its arrival so a late name cannot rename an earlier visit.
  rename(id,view,ms,arrival) {
    if (this.active!==id || this.closed || this.views.get(id)===view) return
    this.views.set(id,view)
    if (arrival===undefined) return this.snapshot(ms)
    const n=this.number(id)
    for (let i=arrival;i<this.states.length;i++) {
      const item=this.states[i].tabs.find(t=>t.n===n)
      if (item) item.view=view
    }
  }
  snapshot(ms,newVisit=false) {
    if (this.active===null || this.closed || !this.order.includes(this.active)) return false
    const active=this.number(this.active)
    const tabs=this.order.map(id=>({n:this.number(id),view:this.views.get(id)}))
    const last=this.states.at(-1)
    if (!newVisit && last?.active===active && last.tabs.length===tabs.length &&
        tabs.every((t,i)=>t.n===last.tabs[i].n && t.view===last.tabs[i].view)) return false
    this.states.push({ms,active,tabs})
    return true
  }
}

export function tabAction({kind,from,to}) {
  if (kind==='close') return '关闭页签 '+from+'，返回页签 '+to
  if (kind==='return') return '返回本站 · 页签 '+to
  return ({open:'新建页签',switch:'切换页签',back:'切回页签'})[kind]+' '+to
}

// At a clip boundary the new document's first step can precede the first
// decodable frame. Never take the next clip's tabs just because times overlap.
export function stateAtTime(states,ms,clip) {
  if (!states?.length || !clip) return
  let lo=0,hi=states.length
  while (lo<hi) {
    const mid=(lo+hi)>>1
    if (states[mid].ms<=ms) lo=mid+1
    else hi=mid
  }
  const start=clip.tabState ?? 0
  const at=Math.max(start,Math.min(lo-1,clip.lastTabState ?? states.length-1))
  return states[at]?.active===states[start]?.active ? at : start
}
