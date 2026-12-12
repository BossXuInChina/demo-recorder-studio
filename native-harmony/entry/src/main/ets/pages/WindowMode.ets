import { window } from '@kit.ArkUI';
import { lifecycle } from '../entryability/Lifecycle';
export class WindowMode {
  private bar?: window.SystemBarProperties;
  private initial?: window.WindowProperties;
  private back: boolean=true;
  private tail: Promise<void>=Promise.resolve();
  apply(hide: boolean): Promise<boolean> {
    const job=this.tail.then(() => this.enter(hide));
    this.tail=job.then(() => {},() => {});
    return job;
  }
  restore(): Promise<void> {
    const job=this.tail.then(() => this.leave());
    this.tail=job.catch(() => {});
    return job;
  }
  private async enter(hide: boolean): Promise<boolean> {
    const win=lifecycle.stage!.getMainWindowSync();
    if (!this.initial) {
      this.initial=win.getWindowProperties();
      this.bar=win.getWindowSystemBarProperties();
      try { this.back=win.isGestureBackEnabled(); } catch (_) { this.back=true; }
    }
    await win.setWindowLayoutFullScreen(true);
    await win.setWindowSystemBarProperties({statusBarColor:'#00000000'});
    await win.setSpecificSystemBarEnabled('status',!hide);
    await win.setSpecificSystemBarEnabled('navigationIndicator',false);
    await win.setWindowKeepScreenOn(true);
    try { await win.setGestureBackEnabled(false); return true; } catch (_) { return false; }
  }
  private async leave(): Promise<void> {
    if (!this.initial) return;
    const win=lifecycle.stage!.getMainWindowSync();
    try { await win.setGestureBackEnabled(this.back); } catch (_) { /* Unsupported window mode. */ }
    await win.setWindowKeepScreenOn(this.initial.isKeepScreenOn);
    await win.setSpecificSystemBarEnabled('status',!this.initial.isFullScreen);
    await win.setSpecificSystemBarEnabled('navigationIndicator',true);
    if (this.bar) await win.setWindowSystemBarProperties(this.bar);
    await win.setWindowLayoutFullScreen(this.initial.isLayoutFullScreen);
    this.initial=undefined;
  }
}
