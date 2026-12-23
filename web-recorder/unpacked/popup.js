import {stamp,worker,privacyName} from './common.js'
import {acrossTabs,automaticBuild,permissionsFor,recordingSites,suggestedSite} from './sites.js'
const $=id=>document.getElementById(id)
let busy=false, state, poll=0
const manifest=chrome.runtime.getManifest(),auto=automaticBuild(manifest),multi=auto || manifest.permissions.includes('debugger')
$('multi').hidden=!multi
const scopes={site:'同站所有页签',auto:'自动跨站',mixed:'混合站点',linked:'关联页签',single:'单个页签'}
if (auto) {
  $('range').querySelector('[value=mixed]').remove()
  $('range').add(new Option('自动跨站（跟随业务跳转）','auto',true,true),0)
  document.querySelector('.eyebrow').textContent='STUDIO  /  AUTO'
}
if (!multi) $('range').value='single'
function error(s) { $('error').textContent=s; $('error').hidden=!s }
async function refresh() {
  if (busy) return
  const ticket=++poll
  const s=await worker('status')
  if (ticket!==poll || busy) return
  if (!s || s.error) return error(s?.error || '无法连接录制器')
  const idle=s.phase==='idle', saved=s.phase==='saved', paused=s.phase==='paused', live=s.phase==='recording'
  if (idle && s.origin!==state?.origin) {
    $('sites').value=s.origin ? suggestedSite(s.origin) : ''
    $('consent').checked=false
  }
  state=s
  const canStart=!!s.host && (!s.login || $('range').value==='auto') && $('consent').checked
  document.body.dataset.phase=s.phase
  const outside=s.phase==='outside'
  $('label').textContent=({idle:'准备录制',saved:'本机已有一场访谈',paused:'已暂停',auth:'等待登录完成',outside:'已离开录制范围',recording:s.ready?(s.sampled?'正在录制 · 低帧采样':'正在录制'):'正在对齐画面',switching:'正在接续页签',waiting:'正在换页',starting:'正在启动',stopping:'正在保存'})[s.phase]
  $('timer').textContent=stamp(s.ms || 0)
  $('count').textContent=idle ? '' : s.count+' 步'
  const scope=idle ? $('range').value : s.scope
  const privacy=idle ? $('privacy').value : s.privacy
  const follow=scope!=='single', canResume=s.related || s.canInclude
  const canAddSite=follow && canResume && s.host && !s.approved
  const mixed=idle && scope==='mixed'
  document.body.toggleAttribute('data-mixed',mixed)
  $('group').hidden=!mixed
  $('site').textContent=saved ? '待查看与导出' : outside && !canAddSite ? '当前页不在录制范围内' : paused && !canResume ? '请回到本次访谈的业务页签' : (s.host || '请在登录后的普通业务页开启')
  $('scope').textContent=['无音频',!saved && scopes[scope],privacyName(privacy)].filter(Boolean).join(' · ')
  $('permission').hidden=!(idle && follow || (paused || outside) && canAddSite)
  $('permission').textContent=canAddSite ? '加入上方网站后将继续采集。也可直接返回本场已录的站点。' :
    scope==='auto' ? '本版可访问所有网站。仅录 HTTP 和 HTTPS 业务页，登录时停采，完成后自动继续。新页签每秒最多采集 2 帧。' :
    auto ? '本版可访问所有网站。本次仅录所选范围，新页签每秒最多采集 2 帧。' :
    mixed ? '开录时合并申请网站权限。同窗口内，范围内的前台页签自动接续。Chrome 可能显示调试提示。' :
    (scope==='site' ? '同一窗口内已打开和新建的本站页签，切到前台就会录制。离站停采，返回自动继续。' : '仅跟随当前页及其业务链接打开的页签。')+'需授权网站访问，切换时 Chrome 会显示调试提示。'
  const notice=privacy==='design' ? '保存页面名，画面不加遮罩。输入内容、嵌入页和隐私标记区会入镜，请使用测试数据。' : '页面仅编号。尽量遮盖普通表单、嵌入页和隐私标记区。正文仍可能入镜，请使用测试数据。'
  $('hint').textContent=s.reason || (idle ? notice :
    saved ? '导出后在回放页删除本机副本，即可开始下一场。' :
    live && !s.ready ? '请等到显示「正在录制」后再操作。' : acrossTabs(scope) ? '同窗口内已授权的业务页签自动接续。离开范围停采，返回自动继续。手动暂停后需确认继续。' : follow ? '仅跟随本次访谈关联的业务页签。切到无关页面会暂停。' : '切换标签页会暂停。遇到敏感信息请提前手动暂停。')
  $('confirm').hidden=!idle
  if (live && s.ready && s.sampled)
    $('hint').textContent='当前页每秒最多采集 2 帧，快速变化可能遗漏。切换后本页流畅录制，其他页签使用低帧采样。'
  $('upgrade').hidden=!(live && s.ready && s.sampled && s.activeId===s.tabId)
  $('options').hidden=!idle
  $('start').hidden=!idle
  $('start').lastChild.textContent=idle && s.login && scope==='auto'?'登录后自动录制':'开始录制'
  $('start').disabled=!canStart
  $('pause').hidden=!(live || outside || s.phase==='switching' || s.phase==='waiting' || s.phase==='auth')
  $('resume').hidden=!(paused || outside && canAddSite)
  $('resume').disabled=!s.host || !canResume || (!follow && !s.approved)
  $('resume').textContent=canAddSite ? '加入此站并继续' : '继续录制'
  $('stop').hidden=!(live || paused || outside || s.phase==='waiting' || s.phase==='switching' || s.phase==='auth')
  $('review').hidden=!saved
}
$('consent').onchange=refresh
$('sites').oninput=$('range').onchange=$('privacy').onchange=()=>{
  error('')
  $('consent').checked=false
  $('start').disabled=true
  refresh()
}
for (const button of document.querySelectorAll('button')) button.onclick=async()=>{
  if (busy) return
  if (button.id==='start' && !$('consent').checked) return
  busy=true;poll++;error('')
  $('sites').disabled=$('privacy').disabled=$('range').disabled=true
  $('label').textContent='正在处理…'
  let leases=[]
  try {
    const scope=button.id==='start' ? $('range').value : state.scope
    const privacy=button.id==='start' ? $('privacy').value : state.privacy
    const extra=scope==='mixed' && button.id==='start' ? $('sites').value : ''
    if (!auto && scope!=='single' && ['start','resume'].includes(button.id)) {
      const origins=permissionsFor(recordingSites(state.origin,extra),state.grantedOrigins)
      if (origins.length) {
        const granted=await chrome.permissions.request({origins})
        if (!granted) throw Error('未获网站许可。可以缩小录制范围，或回到已授权的业务页。')
        leases=origins
      }
    }
    const res=await worker(button.id,{id:state.activeId,withVideo:!$('shotsOnly').checked,scope,privacy,origin:state.origin,leases,extra})
    if (res?.error || !res) throw Error(res?.error || '无法连接录制器')
    if (['start','resume','review','stop','upgrade'].includes(button.id)) window.close()
  } catch (e) {
    if (leases.length) await chrome.permissions.remove({origins:leases}).catch(()=>{})
    error(e.message)
  }
  finally {busy=false;$('sites').disabled=$('privacy').disabled=$('range').disabled=false;refresh()}
}
refresh().catch(e=>error(e.message))
setInterval(()=>refresh().catch(e=>error(e.message)),600)
