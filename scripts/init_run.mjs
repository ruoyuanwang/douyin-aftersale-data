import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import collector from './collector.js';

export function validateScope(input) {
  const scope = collector.validateConfig({buyerSource:'precheck_uid', retries:0,
    requestIntervalMs:1000, maxRecords:3, maxListPages:1, maxMessagePages:500,
    timeoutMs:15000, ...input});
  if (typeof scope.store !== 'string' || !scope.store.trim()) throw new Error('需填写核实后的店铺 store');
  if (!Number.isSafeInteger(scope.chatEndTime) || scope.chatEndTime <= 0)
    throw new Error('需提供固定聊天截止时间 chatEndTime（毫秒）');
  if (scope.expectedRecords != null && (!Number.isSafeInteger(scope.expectedRecords) ||
      scope.expectedRecords < 0 || scope.expectedRecords > scope.maxRecords))
    throw new Error('expectedRecords 应在 0 与 maxRecords 之间');
  if (scope.afterSaleIds.length > scope.maxRecords)
    throw new Error('指定售后编号数量超过 maxRecords');
  // Save query conditions, never exported request headers or authentication material.
  const inspect = value => {
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      if (/^(cookie|authorization|headers|access_token|refresh_token|token|msToken|a_bogus|signature|x-bogus|password|fileHandle)$/i.test(key))
        throw new Error('范围配置含认证或临时字段，请从实际查询中剔除：'+key);
      inspect(child);
    }
  };
  inspect(scope);
  return scope;
}

export async function initRun(input, output) {
  const scope = validateScope(input);
  await mkdir(output, {recursive:true, mode:0o700});
  // Exclusive create: a new scope must never overwrite a resume directory.
  await writeFile(join(output,'范围.json'),JSON.stringify(scope,null,2)+'\n',{flag:'wx',mode:0o600});
  return {output:resolve(output),store:scope.store,maxRecords:scope.maxRecords,
    maxListPages:scope.maxListPages,chatEndTime:scope.chatEndTime};
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv.length !== 4) throw new Error('用法：node init_run.mjs 已核实配置.json 新输出目录');
  console.log(JSON.stringify(await initRun(JSON.parse(await readFile(process.argv[2],'utf8')),
    resolve(process.argv[3])),null,2));
}
