import BuildProfile from 'BuildProfile';
import { RecordingDocument } from '../web/RecordingDocument';
import vibrator from '@ohos.vibrator';

@Component
export struct DemoStage {
  doc!: RecordingDocument;
  hide: boolean=true;
  menu: () => void=() => {};
  @State x: number=14;
  @State y: number=64;
  @State holding: boolean=false;
  private startX: number=0;
  private startY: number=0;
  private downX: number=0;
  private downY: number=0;
  private dragging: boolean=false;
  private triggered: boolean=false;
  private holdTimer: number=-1;
  private tapTimes: number[]=[];
  private widthVp: number=360;
  private heightVp: number=700;
  private clearHold(): void {
    if (this.holdTimer !== -1) { clearTimeout(this.holdTimer); this.holdTimer=-1; }
    this.holding=false;
  }
  private openMenu(): void {
    this.clearHold();
    this.triggered=true;
    this.tapTimes=[];
    vibrator.startVibration({type:'time',duration:35},{usage:'touch'}).catch(() => {});
    this.menu();
  }
  aboutToDisappear(): void { this.clearHold(); }
  build() {
    Stack({alignContent:Alignment.TopStart}) {
      Web({src:'',controller:this.doc.controller,incognitoMode:true})
        .fileAccess(false).domStorageAccess(true).javaScriptAccess(true)
        .mixedMode(MixedMode.None).multiWindowAccess(false).allowWindowOpenMethod(false)
        .runJavaScriptOnDocumentStart(this.doc.scripts)
        .onControllerAttached(() => { try { this.doc.attach(); } catch (e) { this.doc.fail((e as Error).message); } })
        .onLoadIntercept(e => !this.doc.server.allows(e.data.getRequestUrl()))
        .onWindowNew(() => {}).onDownloadStart(() => {}).onShowFileSelector(() => true)
        .onPermissionRequest(e => e.request.deny())
        .onNavigationEntryCommitted(e => {
          if (e.isMainFrame && !e.isSameDocument && this.doc.server.allows(e.url)) {
            this.doc.begin();
            this.doc.bind(e.url);
          }
        })
        .onPageVisible(e => { this.doc.bind(e.url); }).onPageEnd(e => { this.doc.bind(e.url); })
        .onErrorReceive(e => {
          if (e.request.isMainFrame() && this.doc.server.allows(e.request.getRequestUrl())) {
            const reason=e.error.getErrorInfo()+' ('+e.error.getErrorCode()+')';
            console.error('DemoStage main error '+reason);
            this.doc.fail('原型入口加载失败，'+reason+'。请重新加载，或返回访谈准备重新导入原包。');
          }
        })
        .onHttpErrorReceive(e => {
          if (e.request.isMainFrame() && this.doc.server.allows(e.request.getRequestUrl())) {
            const code=e.response.getResponseCode();
            console.error('DemoStage main HTTP '+code);
            this.doc.fail('原型入口返回 HTTP '+code+'。请返回访谈准备，检查所选入口并重新导入原包。');
          }
        })
        .onConsole(e => {
          if (BuildProfile.DEBUG && e.message.getMessageLevel() === MessageLevel.Error)
            console.warn('DemoStage console error at line '+e.message.getLineNumber());
          return false;
        })
        .onRenderExited(() => this.doc.fail('原型渲染进程已退出。'))
        .width('100%').height('100%')
        .expandSafeArea([SafeAreaType.SYSTEM,SafeAreaType.CUTOUT],this.hide?[SafeAreaEdge.TOP,SafeAreaEdge.BOTTOM]:[SafeAreaEdge.BOTTOM])
      Stack() {
        Stack() {
          Row().width(10).height(10).borderRadius(5).backgroundColor('#FFF9EE')
        }.width(36).height(36).borderRadius(18)
        .backgroundColor(this.holding?'#E6875037':'#A6736C61')
        .border({width:this.holding?2.5:1,color:this.holding?'#FFF9EE':'#66FFF9EE'})
        .scale({x:this.holding?1.16:1,y:this.holding?1.16:1})
        .animation({duration:140,curve:Curve.EaseOut})
      }.width(48).height(48).zIndex(10).hitTestBehavior(HitTestMode.Block)
      .accessibilityText('研究员菜单，长按一秒或连点三下').position({x:this.x,y:this.y})
      .onTouch(e => {
        if (!e.touches.length) return;
        const t=e.touches[0];
        if (e.type === TouchType.Down) {
          this.clearHold();
          this.downX=t.windowX; this.downY=t.windowY;
          this.startX=this.x; this.startY=this.y;
          this.dragging=false; this.triggered=false; this.holding=true;
          this.holdTimer=setTimeout(() => { if (!this.dragging) this.openMenu(); }, 1000);
        } else if (e.type === TouchType.Move) {
          const dx=t.windowX-this.downX, dy=t.windowY-this.downY;
          if (!this.dragging && Math.hypot(dx,dy) > 18) {
            this.dragging=true;
            this.clearHold();
          }
          if (this.dragging) {
            this.x=Math.max(0,Math.min(this.widthVp-48,this.startX+dx));
            this.y=Math.max(0,Math.min(this.heightVp-48,this.startY+dy));
          }
        } else if (e.type === TouchType.Up || e.type === TouchType.Cancel) {
          const wasTap=e.type === TouchType.Up && !this.dragging && !this.triggered;
          this.clearHold();
          if (wasTap) {
            const now=Date.now();
            this.tapTimes=this.tapTimes.filter(ts => now-ts < 900);
            this.tapTimes.push(now);
            if (this.tapTimes.length >= 3) this.openMenu();
          }
        }
      })
    }.width('100%').height('100%').onAreaChange((_,a) => { this.widthVp=Number(a.width); this.heightVp=Number(a.height); })
    .expandSafeArea([SafeAreaType.SYSTEM,SafeAreaType.CUTOUT],this.hide?[SafeAreaEdge.TOP,SafeAreaEdge.BOTTOM]:[SafeAreaEdge.BOTTOM])
  }
}
