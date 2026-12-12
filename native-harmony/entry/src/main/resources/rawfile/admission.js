'use strict'
async function inspect(token) {
  try {
    const files = new Map()
    for (let i = 0;; i += 32) {
      const page = JSON.parse(AdmissionFiles.list(token, i))
      for (const record of page) files.set(record.path, record)
      if (page.length < 32) break
    }
    async function load(record) {
      const parts = [], decoder = new TextDecoder('utf-8', {ignoreBOM:true})
      for (let offset = 0; offset < record.size;) {
        const binary = atob(AdmissionFiles.chunk(token, record.path, offset))
        if (!binary.length) throw Error('文件提前结束。')
        const bytes = Uint8Array.from(binary, c => c.charCodeAt(0))
        parts.push(decoder.decode(bytes, {stream:true}))
        offset += bytes.length
      }
      parts.push(decoder.decode())
      return parts.join('')
    }
    const htmlCount = [...files.keys()].filter(path => /\.html?$/i.test(path)).length
    let checked = 0
    const entries = await StudioDemoDiscovery.discover({files, load}, async path => {
      AdmissionFiles.progressEntry(token, checked, Math.max(checked + 1, htmlCount), path)
      checked++
      return StudioHtmlAdmission.inspectHtmlContent(path, await load(files.get(path)), key => files.has(key))
    })
    for (const entry of entries) AdmissionFiles.entry(token, JSON.stringify(entry))
    AdmissionFiles.done(token, '')
  } catch (error) { AdmissionFiles.done(token, error.message || String(error)) }
}
