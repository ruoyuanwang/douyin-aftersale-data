import {readFile, writeFile, rename} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {audit} from './audit_fixed_scope.mjs';
import collector from './collector.js';

// Reapply current exclusions to older normalized checkpoints without changing
// the original checkpoint or losing card text already extracted there.
export function cleanRecord(record) {
  const result = collector.normalizeMessages(record.messages.map(message => ({
    server_message_id:message.id,
    message_body:{create_time:message.time,content:message.content,
      ext:{type:message.type,'s:sender_biz_role':message.role}}
  })));
  const first = new Map();
  for (const message of record.messages) if (!first.has(message.id)) first.set(message.id,message);
  return {...record,messages:result.messages.map(message=>first.get(message.id)),
    export_exclusions:result.excluded};
}

export async function exportScope(output) {
  const read = async name => JSON.parse(await readFile(join(output,name),'utf8'));
  const auditResult = await audit(output);
  if (!auditResult.complete_for_saved_scope) throw new Error('固定清单未通过完整验收，不能导出为完整结果');
  const [scope,list] = await Promise.all([read('范围.json'),read('售后清单.json')]);
  const pageTimes = new Map(list.pages.map(page=>[page.page,page.captured_at ?? null]));
  const records = [];
  for (const row of list.rows) {
    const record = cleanRecord(await read(join('售后检查点',row.after_sale_id+'.json')));
    const sources = {...record.sources};
    sources.aftersale = {...sources.aftersale,source_page:row.page,
      observed_at:sources.aftersale?.observed_at ?? pageTimes.get(row.page) ?? null};
    records.push({...record,sources,checkpoint_file:'售后检查点/'+row.after_sale_id+'.json'});
  }
  const {pending_rows,...acceptance} = auditResult;
  const buyers = new Set(records.map(record=>record.buyer_key).filter(Boolean));
  const result = {schema_version:1,exported_at:new Date().toISOString(),scope,
    chat_scope:'固定截止时间内的平台留存买家跨订单历史；不等同于单笔订单聊天或终身历史',
    acceptance,counts:{aftersales:records.length,orders:new Set(records.map(record=>record.order_id)).size,
      buyers_with_verified_keys:buyers.size,
      records_with_empty_chat_query:records.filter(record=>record.raw_message_count === 0).length,
      linked_messages:records.reduce((sum,record)=>sum+record.messages.length,0),
      legacy_events_removed:records.reduce((sum,record)=>sum+record.export_exclusions.events,0)},
    records};
  const target = join(output,'三类数据合并.json');
  await writeFile(target+'.tmp',JSON.stringify(result,null,2)+'\n',{mode:0o600});
  await rename(target+'.tmp',target);
  return {file:target,counts:result.counts,complete_for_saved_scope:true};
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (!process.argv[2]) throw new Error('需提供已验收的输出目录');
  console.log(JSON.stringify(await exportScope(resolve(process.argv[2])),null,2));
}
