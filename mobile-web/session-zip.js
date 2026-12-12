// Stored ZIP (UTF-8 names) and SHA-256 for plain HTTP LAN origins, where
// Web Crypto's digest API is unavailable. All offsets are little-endian.
;(function () {
  const utf8 = new TextEncoder()
  const crcTable = Uint32Array.from({length:256},(_,v) => {
    for (let bit=0;bit<8;bit++) v = (v >>> 1) ^ ((v & 1) ? 0xedb88320 : 0)
    return v >>> 0
  })
  function crc32(bytes) {
    let crc = 0xffffffff
    for (const byte of bytes) crc = crcTable[(crc^byte)&255] ^ (crc>>>8)
    return ~crc >>> 0
  }
  const initial = [], constants = []
  for (let p=2;constants.length<64;p++) {
    let prime=true
    for (let d=2;d*d<=p;d++) if (p%d===0) { prime=false; break }
    if (!prime) continue
    const fraction = n => ((n-Math.floor(n))*0x100000000) >>> 0
    if (initial.length<8) initial.push(fraction(Math.sqrt(p)))
    constants.push(fraction(Math.cbrt(p)))
  }
  const rotate = (x,n) => (x>>>n) | (x<<(32-n))
  function sha256(bytes) {
    const data = new Uint8Array(Math.ceil((bytes.length+9)/64)*64)
    data.set(bytes); data[bytes.length]=128
    const view = new DataView(data.buffer), hash = initial.slice(), w = new Uint32Array(64)
    view.setUint32(data.length-8, Math.floor(bytes.length/0x20000000))
    view.setUint32(data.length-4,bytes.length*8)
    for (let pos=0;pos<data.length;pos+=64) {
      for (let j=0;j<16;j++) w[j]=view.getUint32(pos+j*4)
      for (let j=16;j<64;j++) {
        const x=w[j-15], y=w[j-2]
        w[j]=w[j-16]+(rotate(x,7)^rotate(x,18)^(x>>>3))+w[j-7]+(rotate(y,17)^rotate(y,19)^(y>>>10))
      }
      let [a,b,c,d,e,f,g,h]=hash
      for (let j=0;j<64;j++) {
        const t=h+(rotate(e,6)^rotate(e,11)^rotate(e,25))+((e&f)^(~e&g))+constants[j]+w[j]
        const u=(rotate(a,2)^rotate(a,13)^rotate(a,22))+((a&b)^(a&c)^(b&c))
        h=g; g=f; f=e; e=(d+t)|0; d=c; c=b; b=a; a=(t+u)|0
      }
      ;[a,b,c,d,e,f,g,h].forEach((v,i)=>{hash[i]=(hash[i]+v)>>>0})
    }
    return hash.map(v=>v.toString(16).padStart(8,'0')).join('')
  }
  function zip(files) {
    const locals=[], directory=[]
    let offset=0, directorySize=0
    for (const [filename,data] of files) {
      const name=utf8.encode(filename), crc=crc32(data)
      function header(central) {
        const length=central?46:30, bytes=new Uint8Array(length+name.length), v=new DataView(bytes.buffer)
        const u16=(i,n)=>v.setUint16(i,n,true), u32=(i,n)=>v.setUint32(i,n,true)
        u32(0,central?0x02014b50:0x04034b50)
        if (central) { u16(4,20); u32(42,offset) }
        const shift=central?2:0
        u16(4+shift,20); u16(6+shift,0x800); u32(14+shift,crc)
        u32(18+shift,data.length); u32(22+shift,data.length); u16(26+shift,name.length)
        bytes.set(name,length)
        return bytes
      }
      const local=header(false), central=header(true)
      locals.push(local,data); directory.push(central)
      offset+=local.length+data.length; directorySize+=central.length
    }
    const end=new Uint8Array(22), v=new DataView(end.buffer)
    v.setUint32(0,0x06054b50,true); v.setUint16(8,files.length,true); v.setUint16(10,files.length,true)
    v.setUint32(12,directorySize,true); v.setUint32(16,offset,true)
    return new Blob([...locals,...directory,end],{type:'application/zip'})
  }
  function sessionZip(meta,rows,interruptions,endedAt) {
    const build = typeof module !== 'undefined' ? require('./session-format.js').sessionDocuments : globalThis.sessionDocuments
    const {report,trace}=build(meta,rows,interruptions,endedAt)
    const json = value => utf8.encode(JSON.stringify(value))
    // This is a transfer to the researcher's Mac. The desktop's public export
    // strips sample inputs and any reference images which could contain them.
    const session=json(report), track=json(trace)
    const item={id:meta.sessionId,folder:'recording',title:meta.title,roomId:meta.roomId,
      provenance:'recorded',demos:meta.demos,digest:sha256(session),traceDigest:sha256(track)}
    const manifest={format:'demo-recorder-studio',version:1,mobileExtensionVersion:1,versions:[],
      rooms:meta.room?[{...meta.room,demos:meta.demos}]:[],sessions:[item]}
    return zip([['studio-archive.json',json(manifest)],['sessions/recording/session.json',session],['sessions/recording/mobile-trace.json',track]])
  }
  if (typeof module !== 'undefined') module.exports={sessionZip,sha256}
  else globalThis.sessionZip=sessionZip
})()
