import {encodePNG} from './png.js'

// Only one full-size raw buffer in flight. Queued jobs hold PNG Blobs, so a
// burst of clicks does not block the offscreen compositor or multiply canvases.
async function optimize({id,blob}) {
  let bitmap
  try {
    bitmap=await createImageBitmap(blob)
    const {width:w,height:h}=bitmap
    const canvas=new OffscreenCanvas(w,h)
    const ctx=canvas.getContext('2d',{willReadFrequently:true})
    ctx.drawImage(bitmap,0,0)
    const packed=await encodePNG(ctx.getImageData(0,0,w,h).data,w,h)
    if (packed.size<blob.size) blob=packed
  } catch { /* Keep the original valid PNG on any codec failure. */ }
  finally {bitmap?.close()}
  postMessage({id,blob})
}
let tail=Promise.resolve()
self.onmessage=({data})=>{tail=tail.then(()=>optimize(data))}
