import { common } from '@kit.AbilityKit';
import { scanBarcode, scanCore } from '@kit.ScanKit';
import { ensure } from '../archive/Binary';
import { LanClient } from './LanClient';
import { Pairing } from './Protocol';
interface PairRequest { token:string; platform:string; existingSecret?:string; }
interface PairResult { paired:boolean; deviceCode:string; secret:string; macId:string; controlOrigin:string; }
export async function scanPair(ctx:common.UIAbilityContext,prior?:Pairing):Promise<Pairing> {
  const code=await scanBarcode.startScanForResult(ctx,{scanTypes:[scanCore.ScanType.QR_CODE],enableMultiMode:false});
  const m=/^http:\/\/((?:\d{1,3}\.){3}\d{1,3}):([1-9]\d{0,4})\/pair\?t=([a-zA-Z0-9_-]+)$/.exec(code.originalValue);
  ensure(!!m,'请扫描原型行为分析 Mac 端的局域网配对码。');
  const parts=m![1].split('.'), ip=parts.map(p=>Number(p));
  ensure(parts.every((p,i)=>String(ip[i])===p && ip[i]<=255) && Number(m![2])<=65535 &&
    (ip[0]===10 || ip[0]===172 && ip[1]>=16 && ip[1]<=31 || ip[0]===192 && ip[1]===168 || ip[0]===169 && ip[1]===254),'二维码不是有效的局域网地址。');
  const origin='http://'+m![1]+':'+m![2], client=new LanClient(origin);
  try {
    const result=await client.json<PairResult>('/api/native/pair',{token:m![3],platform:'HarmonyOS',
      existingSecret:prior?.controlOrigin===origin?prior.secret:undefined} as PairRequest);
    ensure(result.paired && result.controlOrigin===origin && /^M[1-9]\d*$/.test(result.deviceCode) &&
      /^[a-f0-9-]{36}$/.test(result.macId) && /^[a-zA-Z0-9_-]{32}$/.test(result.secret),'Mac 配对响应无效。');
    return {controlOrigin:origin,macId:result.macId,deviceCode:result.deviceCode,secret:result.secret,pairedAt:Date.now()};
  } finally { client.close(); }
}
