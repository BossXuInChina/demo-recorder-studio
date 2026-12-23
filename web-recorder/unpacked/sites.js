// Host rules live only in the extension's current session. Browser grants
// ignore ports, so never use a Chrome match pattern as the recording scope.
import {parse} from './tldts.js'

export const acrossTabs=scope=>scope==='site' || scope==='mixed' || scope==='auto'
export const automaticBuild=manifest=>manifest.permissions.includes('webNavigation') &&
  manifest.host_permissions?.includes('<all_urls>') && !manifest.permissions.includes('debugger')
function registrable(host) {
  const info=parse(host,{allowPrivateDomains:true})
  return info.isIcann || info.isPrivate || info.publicSuffix==='test' ? info.domain : null
}
export function suggestedSite(origin) {
  const u=new URL(origin)
  const domain=registrable(u.hostname)
  if (!domain) return u.origin
  return u.protocol+'//*.'+domain+(u.port ? ':'+u.port : '')
}
// Chromium percent-escapes '*' in a URL hostname, while Node preserves it.
// Parse just the literal host as a URL, and keep wildcard syntax separate.
function splitRule(input,protocol) {
  const invalid=()=>{throw Error('请填有效的业务域名，例如 *.example.com 或 https://shop.example.cn')}
  const match=/^(?:(https?):\/\/)?(\*\.)?([^\s\/*\\@?#%]+)(?:\/\*?)?$/i.exec(input)
  if (!match) invalid()
  const [,scheme,wild,host]=match
  let u
  try {u=new URL((scheme ? scheme+':' : protocol)+'//'+host)} catch {invalid()}
  if (u.hostname.endsWith('.') || u.hostname.startsWith('.') || u.hostname.includes('..') ||
      u.hostname.includes('%') || wild && protocol && !registrable(u.hostname)) invalid()
  return {protocol:u.protocol,hostname:(wild || '')+u.hostname,port:u.port}
}
function normalize(input,protocol) {
  const rule=splitRule(input,protocol)
  return rule.protocol+'//'+rule.hostname+(rule.port ? ':'+rule.port : '')
}
function coversHost(rule,host) {
  return rule===host || rule.startsWith('*.') && (host===rule.slice(2) || host.endsWith(rule.slice(1)))
}
export function matchesSite(rules,origin) {
  if (!origin) return false
  const target=new URL(origin)
  for (const value of rules) {
    const rule=splitRule(value)
    if (rule.protocol===target.protocol && rule.port===target.port && coversHost(rule.hostname,target.hostname)) return true
  }
  return false
}
export function recordingSites(origin,extra='') {
  const source=new URL(origin)
  const entries=extra.split(/[\s,，;；]+/u).filter(Boolean).map(v=>normalize(v,source.protocol))
  const rules=new Set(entries)
  if (!matchesSite(rules,source.origin)) rules.add(source.origin)
  return [...rules]
}
// Compare only complete host permissions. A narrower pre-existing grant
// never substitutes for a requested wildcard.
function granted(pattern,permissions) {
  const target=splitRule(pattern)
  return permissions.some(p=>{
    if (p==='<all_urls>') return true
    const match=/^(https?|\*):\/\/([^/]+)\/\*$/.exec(p)
    return match && (match[1]==='*' || match[1]+':'===target.protocol) &&
      (match[2]==='*' || coversHost(match[2],target.hostname))
  })
}
export function permissionsFor(rules,existing=[]) {
  const all=[...new Set(rules.map(value=>{
    const rule=splitRule(value)
    return rule.protocol+'//'+rule.hostname+'/*'
  }))]
  return all.filter(pattern=>!granted(pattern,existing) && !granted(pattern,all.filter(p=>p!==pattern)))
}
