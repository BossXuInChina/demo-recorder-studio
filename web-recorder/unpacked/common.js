// Match the Studio importer’s step-number and ASCII slug convention.
export const now = () => Math.round(performance.timeOrigin + performance.now())
export const pad = n => String(n).padStart(2,'0')
export const privacyName = mode => mode==='design' ? '设计验证' : '严格保护'
export const stamp = ms => {
  const s = Math.floor(Math.max(0,ms)/1000)
  return (s >= 3600 ? pad(Math.floor(s/3600))+':' : '') + pad(Math.floor(s/60)%60)+':'+pad(s%60)
}
export const screenName = (i,e) => 'step-'+pad(i+1)+'-'+(e.view.replace(/[^A-Za-z0-9_-]+/g,'-').replace(/^-+|-+$/g,'') || 'unknown')+'.png'
export const clipName = i => 'video/part-'+pad(i+1)+'.webm'
// Match patterns cannot restrict ports. The engine separately checks the full
// origin (including the port) and the user-initiated tab relationship.
export function sitePattern(url) {
  const u=new URL(url)
  return u.protocol+'//'+u.hostname+'/*'
}
export function webPage(url) {
  try {
    const u=new URL(url)
    return /^https?:$/.test(u.protocol) && !u.username && !u.password
  } catch {return false}
}
export const sensitive = url => {
  try {
    const u = new URL(url)
    return !webPage(url) ||
      /(?:^|[^a-z0-9])(log[-_]?in|sign[-_]?in|oauth2?|authorize|authorization|sso|saml2?|cas|mfa|otp|passport|password|auth|authentication|登录|认证)(?:$|[^a-z0-9])/i
        .test(decodeURIComponent(u.hostname+u.pathname+u.hash.split('?')[0]))
  } catch { return true }
}
export function fit(w,h,maxW,maxH) {
  const s = Math.min(1,maxW/w,maxH/h)
  return [Math.max(2,Math.round(w*s/2)*2),Math.max(2,Math.round(h*s/2)*2)]
}
export function matches(a,b) {
  return a && b && a.w === b.w && a.h === b.h && a.dpr === b.dpr && a.scale === b.scale && a.revision === b.revision
}
export function ratioFits(w,h,v) {
  return w > 0 && h > 0 && v.w > 0 && v.h > 0 && Math.abs(w/h/(v.w/v.h)-1) < .014
}
export const engine = (op,data={}) => chrome.runtime.sendMessage({dest:'engine',op,...data})
export const worker = (op,data={}) => chrome.runtime.sendMessage({dest:'worker',op,...data})
// Chrome may transmit a fixed-size, centered letterbox even with resizeMode
// "none". Compute the content box from CSS geometry, never from page colors.
export function contentBox(width,height,v) {
  const scale=Math.min(width/v.w,height/v.h)
  const w=Math.round(v.w*scale), h=Math.round(v.h*scale)
  return {x:Math.floor((width-w)/2),y:Math.floor((height-h)/2),w,h}
}
