'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const {launchHidden} = require('./fixtures/launch-hidden.cjs')
const {createArchive} = require('../src/archive.cjs')

test('异常退出后可查看原始记录，导出支持取消、失败重试，录制中延后查看后台报告', {timeout:45000}, async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'studio-desktop-capture-')))
  const profile = path.join(root,'profile')
  const store = createArchive(path.join(profile,'访谈会话'))
  let app, page
  async function quit() {
    if (!app) return
    const exited = new Promise(resolve => app.process().once('exit',resolve))
    await app.evaluate(({app}) => {setImmediate(() => app.exit(0))})
    await exited
    app = null
  }
  t.after(async () => {try {await quit()} finally {await fs.rm(root,{recursive:true,force:true})}})
  async function launch() {
    app = await launchHidden(profile)
    page = await app.firstWindow()
    page.setDefaultTimeout(8000)
    await app.evaluate(({dialog},file) => {
      dialog.showOpenDialog = async () => ({canceled:false,filePaths:[file]})
      dialog.showMessageBoxSync = () => 1
    },path.resolve(__dirname,'../examples/trail.html'))
  }
  async function start() {
    await page.locator('button[data-import=file]').filter({visible:true}).first().click()
    await page.locator('#preview-host').waitFor()
    await page.locator('#record').click()
    await page.locator('body[data-phase=recording]').waitFor()
  }
  async function saveTo(filePath) {
    await app.evaluate(({dialog},filePath) => {
      dialog.showSaveDialog = async () => ({canceled:!filePath,filePath})
    },filePath)
  }
  await launch()
  await start()
  const guest = app.context().pages().find(p => p.url().startsWith('demofile:'))
  await guest.locator('#favorite').click()
  await page.locator('#timeline li').first().waitFor()
  await page.waitForFunction(() => document.querySelector('#count').textContent === '1')
  // Wait for the independent capture writer, without stopping the recording.
  const lib = path.join(profile,'访谈会话')
  const id = (await fs.readdir(lib)).find(s => /^[a-f0-9-]{36}$/.test(s))
  const frame = path.join(lib,id,'frames','0.png')
  const until = Date.now()+5000
  while (!require('node:fs').existsSync(frame) && Date.now()<until) await require('node:timers/promises').setTimeout(40)
  const bytes = await fs.readFile(frame)
  assert.deepEqual(await store.list(),[])
  await quit()
  await launch()
  await page.locator('#notice-text').filter({hasText:'找回 1 步'}).waitFor()
  await page.locator('#dismiss-error').click()
  await page.locator('#open-library').click()
  await page.locator('#library-rows .session-recovered').waitFor()
  assert.deepEqual(await fs.readFile(frame),bytes)
  assert.equal((await store.open(id)).report.endedAt,null)
  await page.locator('#library-rows .session-open').click()
  await page.locator('#entry-description').filter({hasText:'中断恢复'}).waitFor()
  for (const format of ['json','md']) {
    const button = page.locator('#export-'+format)
    await saveTo('')
    await button.click()
    await page.locator('#export-'+format+':enabled').waitFor()
    assert.equal(await page.locator('#notice').isVisible(),false)
    assert.equal(await page.locator('#export-result').isVisible(),false)
    await saveTo(path.join(root,'missing','report.'+format))
    await button.click()
    await page.locator('#notice-text').filter({hasText:'写入失败'}).waitFor()
    const dest = path.join(root,'report.'+format)
    await saveTo(dest)
    await page.locator('#retry').click()
    await page.locator('#export-result').filter({hasText:'报告已导出'}).waitFor()
    assert.ok((await fs.stat(dest)).size > 0)
    assert.equal(await page.locator('#notice').isVisible(),false)
  }
  await page.locator('#back-to-preview').click()
  await page.getByRole('button',{name:'返回首页',exact:true}).click()
  // Delay an already-requested report until after the next capture starts.
  const prior = await page.evaluate(id => window.studio.openSession(id),id)
  await app.evaluate(({BrowserWindow,ipcMain},prior) => {
    ipcMain.removeHandler('studio:openSession')
    let requested
    global.reportRequested = new Promise(resolve => {requested = resolve})
    const delayed = new Promise(resolve => {global.releaseReport = () => resolve(prior)})
    ipcMain.handle('studio:openSession',() => {requested();return delayed})
    BrowserWindow.getAllWindows()[0].webContents.send('studio:batch-progress',
      {id:prior.archiveId,task:'rebuild',state:'done',automatic:true})
  },prior)
  await page.locator('#job-open:enabled').click()
  await app.evaluate(() => global.reportRequested)
  await start()
  await app.evaluate(({BrowserWindow}) => {
    const wc = BrowserWindow.getAllWindows()[0].webContents
    global.releaseReport()
    wc.send('studio:show-library')
  })
  await page.locator('#job-open:disabled').waitFor()
  await page.locator('#job-open').dispatchEvent('click')
  assert.equal(await page.locator('body').getAttribute('data-phase'),'recording')
  assert.equal(await page.locator('#record').isVisible(),true)
  // Send a correction to a switch and then a gap. The renderer must fetch
  // the authoritative (still empty) recording, not fabricate missing steps.
  const base = await page.evaluate(() => window.studio.getState())
  const send = packet => app.evaluate(({BrowserWindow},s) => BrowserWindow.getAllWindows()[0].webContents.send('studio:state',s),{...base,...packet})
  const change = {type:'switch',view:'切换前',target:'演示',at:Date.parse(base.startedAt)}
  await send({events:[change],eventOffset:0,eventCount:1})
  await page.locator('#timeline li').waitFor()
  await send({events:[{...change,target:'切换后',demoName:'切换后'}],eventOffset:0,eventCount:1})
  await page.locator('#timeline').filter({hasText:'切换后'}).waitFor()
  await send({events:[change],eventOffset:9,eventCount:10})
  await page.locator('#timeline-empty').waitFor()
  assert.equal(await page.locator('#count').innerText(),'0')
  await page.locator('#record').click()
  await page.locator('body[data-phase=stopped]').waitFor()
  await page.locator('#job-open:enabled').click()
  await page.locator('body[data-phase=review]').waitFor()
  assert.equal(await app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows().some(w => w.isVisible())),false)
})
