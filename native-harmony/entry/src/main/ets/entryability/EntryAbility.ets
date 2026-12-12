import BuildProfile from 'BuildProfile';
import { UIAbility, Want } from '@kit.AbilityKit';
import { webview } from '@kit.ArkWeb';
import { window } from '@kit.ArkUI';
import commonEventManager from '@ohos.commonEventManager';
import systemShare from '@hms.collaboration.systemShare';
import { lifecycle } from './Lifecycle';

export default class EntryAbility extends UIAbility {
  private subscriber?: commonEventManager.CommonEventSubscriber;
  private destroyed: boolean=false;
  private async incoming(want: Want): Promise<void> {
    const uris=new Set<string>();
    if (want.uri) uris.add(want.uri);
    if (want.action==='ohos.want.action.viewData' || want.action==='ohos.want.action.sendData' || want.action==='ohos.want.action.sendMultipleData') {
      try {
        const data=await systemShare.getSharedData(want);
        for (const record of data.getRecords()) if (record.uri) uris.add(record.uri);
      } catch (e) { if (!uris.size) throw e as Error; }
    }
    lifecycle.receive(uris);
  }
  private async subscribe(): Promise<void> {
    const off=commonEventManager.Support.COMMON_EVENT_SCREEN_OFF;
    const unlock=commonEventManager.Support.COMMON_EVENT_SCREEN_UNLOCKED;
    const sub=await commonEventManager.createSubscriber({events:[off,unlock]});
    if (this.destroyed) return;
    this.subscriber=sub;
    commonEventManager.subscribe(sub,(err,data) => {
      if (!err && (data.event===off || data.event===unlock)) lifecycle.visibility?.('screen',data.event===off);
    });
  }
  onCreate(want: Want): void {
    webview.WebviewController.initializeWebEngine();
    webview.WebviewController.setWebDebuggingAccess(BuildProfile.DEBUG);
    this.incoming(want).catch((e: Error) => AppStorage.setOrCreate('intakeError',e.message));
    this.subscribe().catch((e: Error) => console.warn('Screen events: '+e.message));
  }
  onNewWant(want: Want): void { this.incoming(want).catch((e: Error) => AppStorage.setOrCreate('intakeError',e.message)); }
  onWindowStageCreate(stage: window.WindowStage): void {
    lifecycle.stage=stage;
    stage.on('windowStageEvent',event => { if (event===window.WindowStageEventType.ACTIVE) lifecycle.focus?.(); });
    stage.loadContent('pages/Index').catch((e: Error) => console.error(e.message));
  }
  onBackground(): void { lifecycle.visibility?.('ability',true); }
  onForeground(): void { lifecycle.visibility?.('ability',false); lifecycle.focus?.(); }
  onDestroy(): void {
    this.destroyed=true;
    if (this.subscriber) commonEventManager.unsubscribe(this.subscriber);
  }
}
