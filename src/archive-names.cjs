'use strict'

function archiveName(value, fallback = '访谈', suffix = '') {
  const clean = (typeof value === 'string' ? value : '').normalize('NFC')
    .replace(/[\/\\:*?"<>|\x00-\x1f\x7f-\x9f]/g,'-')
    .replace(/[^\p{L}\p{M}\p{N} ._-]+/gu,' ')
    .replace(/ +/g,' ').replace(/^[ .]+|[ .]+$/g,'')
  const portable = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(clean) ? '_'+clean : clean
  let name = '', bytes = Buffer.byteLength(suffix)
  for (const char of [...portable].slice(0,64-suffix.length)) {
    bytes += Buffer.byteLength(char)
    if (bytes > 232) break
    name += char
  }
  return (name.replace(/[ .]+$/g,'') || fallback)+suffix
}

function archiveFolderName(count,title,roomName,date = new Date()) {
  if (count === 1) return archiveName(title)
  const localDate = [date.getFullYear(),date.getMonth()+1,date.getDate()]
    .map((n,index) => String(n).padStart(index === 0 ? 4 : 2,'0')).join('-')
  return archiveName(roomName,roomName ? '访谈' : '访谈归档','-'+localDate)
}

function availableName(used, stem, version = false) {
  let name = stem, n = 1
  const key = value => value.normalize('NFC').toLowerCase()
  while (used.has(key(name))) name = stem+' ('+(version ? 'v' : '')+(++n)+')'
  used.add(key(name))
  return name
}

module.exports = {archiveName,archiveFolderName,availableName}
