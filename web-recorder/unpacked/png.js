// Re-encode the opaque, already masked canvas. PNG filters are reversible and
// operate on the original 8-bit samples. Never quantize colours or downsample.
const table=Uint32Array.from({length:256},(_,n)=>{
  for (let k=0;k<8;k++) n=n&1 ? 0xedb88320 ^ (n>>>1) : n>>>1
  return n>>>0
})
export function updateCRC(bytes,value=-1) {
  for (let i=0;i<bytes.length;i++) value=table[(value^bytes[i])&255] ^ (value>>>8)
  return value
}
const be=n=>new Uint8Array([n>>>24,n>>>16,n>>>8,n])
function chunk(name,data) {
  const type=new TextEncoder().encode(name)
  return [be(data.length),type,data,be(~updateCRC(data,updateCRC(type)))]
}
function paeth(a,b,c) {
  const pa=Math.abs(b-c),pb=Math.abs(a-c),pc=Math.abs(a+b-2*c)
  return pa<=pb && pa<=pc ? a : pb<=pc ? b : c
}
const distance=n=>Math.min(n,256-n)
function filtered(rgb,w,h) {
  const stride=w*3, rows=new Uint8Array((stride+1)*h)
  const sub=new Uint8Array(stride),up=new Uint8Array(stride),predict=new Uint8Array(stride)
  let dst=0
  for (let y=0;y<h;y++) {
    let leftCost=0,aboveCost=0,predictCost=0
    for (let i=0;i<stride;i++) {
      const at=y*stride+i, p=rgb[at]
      const a=i>=3?rgb[at-3]:0,b=y?rgb[at-stride]:0,c=y&&i>=3?rgb[at-stride-3]:0
      sub[i]=p-a;up[i]=p-b;predict[i]=p-paeth(a,b,c)
      leftCost+=distance(sub[i]);aboveCost+=distance(up[i]);predictCost+=distance(predict[i])
    }
    const type=aboveCost<=leftCost && aboveCost<=predictCost ? 2 : leftCost<=predictCost ? 1 : 4
    rows[dst++]=type
    rows.set(type===2 ? up : type===1 ? sub : predict,dst)
    dst+=stride
  }
  return rows
}
export async function encodePNG(rgba,w,h) {
  if (!w || !h || rgba.length!==w*h*4) throw Error('无效画面')
  const rgb=new Uint8Array(w*h*3)
  for (let i=0,j=0;i<rgba.length;i+=4) {
    if (rgba[i+3]!==255) throw Error('保留透明原图')
    rgb[j++]=rgba[i];rgb[j++]=rgba[i+1];rgb[j++]=rgba[i+2]
  }
  const data=filtered(rgb,w,h)
  const stream=new Blob([data]).stream().pipeThrough(new CompressionStream('deflate'))
  const compressed=new Uint8Array(await new Response(stream).arrayBuffer())
  const ihdr=new Uint8Array([...be(w),...be(h),8,2,0,0,0])
  return new Blob([new Uint8Array([137,80,78,71,13,10,26,10]),
    ...chunk('IHDR',ihdr),...chunk('sRGB',new Uint8Array([0])),
    ...chunk('pHYs',new Uint8Array([...be(3780),...be(3780),1])),
    ...chunk('IDAT',compressed),...chunk('IEND',new Uint8Array())],{type:'image/png'})
}
