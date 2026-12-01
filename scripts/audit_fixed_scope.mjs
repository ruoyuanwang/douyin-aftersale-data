import {readFile, readdir} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import {validateScope} from './init_run.mjs';

export function completeRecord(record, row) {
  return Boolean(record && row && record.after_sale_id === row.after_sale_id &&
    record.order_id === row.order_id &&
    record.aftersale && Array.isArray(record.aftersale.goods) &&
    record.profile && typeof record.profile.nickname === 'string' && record.profile.nickname.trim().length > 0 &&
    Number.isSafeInteger(record.profile.store_purchase_count) && record.profile.store_purchase_count >= 0 &&
    Array.isArray(record.messages) && record.messages.every(message =>
      message && typeof message.id === 'string' && typeof message.content === 'string' &&
      Number.isFinite(Number(message.time))) &&
    Array.isArray(record.chat_pages) && record.chat_pages.length > 0 &&
    record.chat_pages.every((page, index) => page &&
      page.has_more === (index < record.chat_pages.length - 1)));
}

export async function audit(output) {
  const read = async name => JSON.parse(await readFile(join(output, name), 'utf8'));
  const scope = await read('范围.json');
  const list = await read('售后清单.json');
  let binding;
  try {binding=await read('运行绑定.json');} catch(e) {if(e.code!=='ENOENT')throw e;}
  const scopeMatches = !binding || binding.scope_sha256 === createHash('sha256')
    .update(JSON.stringify(validateScope(scope))).digest('hex');
  const listScopeMatches = !list.scope_sha256 || (binding && list.scope_sha256===binding.scope_sha256);
  const expected = new Map(list.rows.map(row => [row.after_sale_id, row]));
  const completed = [], invalid = [], unexpected = [], warnings = [], buyerConflicts = [];
  const buyerByOrder = new Map();
  const files = await readdir(join(output, '售后检查点'));
  for (const file of files.filter(name => name.endsWith('.json'))) {
    let record;
    try { record = await read(join('售后检查点', file)); }
    catch { invalid.push(file); continue; }
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      invalid.push(file); continue;
    }
    const row = expected.get(record.after_sale_id);
    if (!row) { unexpected.push(file); continue; }
    if (file !== row.after_sale_id + '.json' || !completeRecord(record, row)) {
      invalid.push(file);
      continue;
    }
    if (record.messages.some(m=>Number(m.time)<=0 || (scope.chatEndTime && Number(m.time)>scope.chatEndTime)) ||
        (record.sources?.messages?.end_time && record.sources.messages.end_time!==scope.chatEndTime)) {
      invalid.push(file); continue;
    }
    if(record.buyer_key){
      const prev=buyerByOrder.get(record.order_id);
      if(prev && prev!==record.buyer_key)buyerConflicts.push(record.order_id);
      buyerByOrder.set(record.order_id,record.buyer_key);
    }
    completed.push(row.after_sale_id);
    if (record.warnings?.length) warnings.push(row.after_sale_id);
  }
  const done = new Set(completed);
  const missing = list.rows.filter(row => !done.has(row.after_sale_id));
  const pages = new Set(list.pages.map(page => page.page));
  const last=list.pages.at(-1), stop=list.result?.stop_reason;
  const targetsFound=!(list.selection?.missing_order_ids?.length || list.selection?.missing_after_sale_ids?.length);
  const mayEndEarly=last && (
    (stop==='list_exhausted' && (last.has_more===false || last.count===0)) ||
    (stop==='record_limit' && list.rows.length===scope.maxRecords) ||
    (stop==='selection_complete' && targetsFound && (scope.afterSaleIds?.length??0)>0));
  const missingPages = [];
  const end=mayEndEarly?last.page+1:scope.filters.page+scope.maxListPages;
  for (let page = scope.filters.page; page < end; page++) {
    if (!pages.has(page)) missingPages.push(page);
  }
  const conflicts = list.order_conflicts ?? [];
  const listCount = list.pages.reduce((count, page) => count + page.count, 0);
  const excluded=list.selection?.excluded_count??0;
  const accountedRows = list.rows.length + (list.duplicates?.length ?? 0) + excluded;
  const listConsistent = Number.isSafeInteger(excluded) && excluded>=0 && Number.isSafeInteger(listCount) && listCount === accountedRows &&
    pages.size===list.pages.length && list.pages.every(p=>Number.isSafeInteger(p.page)&&p.page>=scope.filters.page&&p.page<scope.filters.page+scope.maxListPages);
  const requestedCount = scope.expectedRecords ?? null;
  return {
    list_consistent: listConsistent, scope_binding_matches:Boolean(scopeMatches && listScopeMatches), requested_count: requestedCount,
    expected: expected.size, complete: done.size, missing_ids: missing.map(row => row.after_sale_id),
    missing_pages: missingPages, invalid_files: invalid, unexpected_files: unexpected,
    warning_ids: warnings, order_conflicts: conflicts, order_buyer_conflicts:buyerConflicts,
    missing_order_ids:list.selection?.missing_order_ids??[], missing_after_sale_ids:list.selection?.missing_after_sale_ids??[],
    list_errors:list.result?.errors??[],
    complete_for_saved_scope: Boolean(scopeMatches && listScopeMatches) && listConsistent && targetsFound && !(list.result?.errors?.length) && buyerConflicts.length===0 && warnings.length === 0 &&
      (requestedCount === null || requestedCount === expected.size) && missing.length === 0 && missingPages.length === 0 &&
      invalid.length === 0 && unexpected.length === 0 && conflicts.length === 0 &&
      expected.size === list.rows.length,
    pending_rows: list.rows.filter(row=>!done.has(row.after_sale_id)||warnings.includes(row.after_sale_id))
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const result = await audit(resolve(process.argv[2]));
  const {pending_rows, ...summary} = result;
  console.log(JSON.stringify(summary, null, 2));
  process.exitCode = result.complete_for_saved_scope ? 0 : 2;
}
