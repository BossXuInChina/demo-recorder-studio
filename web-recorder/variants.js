// captureVisibleTab needs <all_urls> on tabs without an activeTab grant.
// Auto still restricts recording to the selected window's HTTP(S) pages.
export function autoManifest({optional_host_permissions,...manifest}) {
  return {...manifest,name:manifest.name+'（自动跨站）',
    description:'独立测试环境使用。自动跨站，无调试条。登录时停采，回到业务页后自动继续。新页签以低帧率接续。',
    permissions:[...manifest.permissions.filter(p=>p!=='debugger'),'webNavigation'],
    host_permissions:['<all_urls>'],
    action:{...manifest.action,default_title:manifest.action.default_title+'（自动跨站）'}}
}

// Single uses the original activeTab workflow without debugger access.
export function singleTabManifest({optional_host_permissions,...manifest}) {
  return {...manifest,name:manifest.name+'（单页签）',
    description:'在当前业务页签采集操作和现场画面。在本机回放并导出 Studio 访谈。',
    permissions:['activeTab','scripting','tabCapture','offscreen'],
    action:{...manifest.action,default_title:manifest.action.default_title+'（单页签）'}}
}
