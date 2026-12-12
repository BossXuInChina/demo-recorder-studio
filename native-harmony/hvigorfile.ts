import { appTasks } from '@ohos/hvigor-ohos-plugin';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
execFileSync(process.execPath, [resolve(__dirname, '../scripts/sync-harmony-shared.cjs')]);
export default { system: appTasks, plugins: [] };
