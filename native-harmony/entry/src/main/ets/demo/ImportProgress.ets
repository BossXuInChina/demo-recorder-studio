import { MiB } from '../archive/Binary';

export type ProgressListener = (percent: number, stage: string, detail: string) => void;

export function yieldToUI(): Promise<void> {
  return new Promise<void>(resolve => setTimeout(resolve, 0));
}

function bytes(done: number, total: number): string {
  const current = (done / MiB).toFixed(1);
  return total > 0 ? current+' / '+(total / MiB).toFixed(1)+' MiB' : current+' MiB';
}

export class ImportProgress {
  private publish: ProgressListener;
  private lastStage: string = '';
  private lastTime: number = 0;

  constructor(listener: ProgressListener) { this.publish = listener; }

  private update(stage: string, percent: number, detail: string, force: boolean = false): boolean {
    const now = Date.now();
    if (!force && this.lastStage === stage && now - this.lastTime < 60) return false;
    this.lastStage = stage;
    this.lastTime = now;
    this.publish(Math.floor(percent), stage, detail);
    return true;
  }

  async reading(done: number, total: number): Promise<void> {
    if (this.update('正在读取原包…', total > 0 ? 20 * Math.min(1, done / total) : 0, bytes(done,total)))
      await yieldToUI();
  }

  async directory(done: number, total: number): Promise<void> {
    if (this.update('正在检查压缩包目录…', 20 + 10 * done / Math.max(total,1), done+' / '+total+' 项'))
      await yieldToUI();
  }

  async extracting(index: number, count: number, done: number, total: number): Promise<void> {
    if (this.update('正在安全解压…', 30 + 52 * (total ? done / total : index / Math.max(count,1)),
      index+' / '+count+' 个文件 · '+bytes(done,total), index === count && done === total))
      await yieldToUI();
  }

  checking(index: number, count: number, path: string): void {
    this.update('正在校验入口与离线资源…', 82 + 15 * index / Math.max(1,count), path);
  }

  async writing(): Promise<void> {
    this.update('正在写入本机原型库…', 98, '');
    await yieldToUI();
  }
}
