const test=require('node:test')
const assert=require('node:assert/strict')
const {qrMatrix,qrSvg}=require('../src/qr-svg.cjs')
test('配对二维码采用 UTF-8 Byte、M 纠错，自动选择版本并保留四模块静区',()=>{
  for (const [input,size] of [['A',21],['https://example.test/pair?t=1234',29],['测'.repeat(40),45]]) {
    const matrix=qrMatrix(input)
    assert.equal(matrix.length,size)
    assert.ok(matrix.every(r=>r.length===size))
    for(const [dx,dy] of [[0,0],[size-7,0],[0,size-7]]) for(let y=0;y<7;y++)for(let x=0;x<7;x++) {
      const ring=Math.max(Math.abs(3-x),Math.abs(3-y))
      assert.equal(matrix[dy+y][dx+x],ring!==2)
    }
    const svg=qrSvg(input)
    assert.ok(svg.includes('viewBox="0 0 '+(size+8)+' '+(size+8)+'"'))
    assert.match(svg,/shape-rendering="crispEdges"/)
    assert.equal([...svg.matchAll(/M(\d+) (\d+)h1v1h-1z/g)].length,matrix.flat().filter(Boolean).length)
    for(const [,x,y] of svg.matchAll(/M(\d+) (\d+)/g)) assert.ok(+x>=4 && +x<size+4 && +y>=4 && +y<size+4)
  }
})
