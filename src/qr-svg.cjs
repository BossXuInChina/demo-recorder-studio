'use strict'

const {QrCode,QrSegment} = require('./vendor/qrcodegen.cjs')

function qrMatrix(text) {
  const bytes = Array.from(Buffer.from(text, 'utf8'))
  const code = QrCode.encodeSegments([QrSegment.makeBytes(bytes)], QrCode.Ecc.MEDIUM, 1, 40, -1, false)
  return Array.from({length:code.size}, (_,y) =>
    Array.from({length:code.size}, (_,x) => code.getModule(x,y)))
}

function qrSvg(text) {
  const matrix = qrMatrix(text)
  const size = matrix.length + 8
  const cells = []
  matrix.forEach((row,y) => row.forEach((dark,x) => {
    if (dark) cells.push('M'+(x+4)+' '+(y+4)+'h1v1h-1z')
  }))
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 '+size+' '+size+'" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="white"/><path fill="#22231f" d="'+cells.join('')+'"/></svg>'
}
module.exports = {qrMatrix,qrSvg}
