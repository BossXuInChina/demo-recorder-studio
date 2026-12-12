import { window } from '@kit.ArkUI';

export class Lifecycle {
  stage?: window.WindowStage;
  uris: string[]=[];
  consume?: () => void;
  visibility?: (source:string,hidden:boolean) => void;
  focus?: () => void;
  receive(uris: Set<string>): void {
    uris.forEach(uri => { if (uri.startsWith('file://') && !this.uris.includes(uri)) this.uris.push(uri); });
    this.consume?.();
  }
}
export const lifecycle=new Lifecycle();
