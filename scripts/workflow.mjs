// Portable orchestration. Supply supported page.evaluate objects, or a tested fetch adapter.
import {mkdir, readFile, writeFile, rename, open, unlink} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {createHash} from 'node:crypto';
import collector from './collector.js';
import {createPageFetch} from './page_transport.mjs';
import {audit, completeRecord} from './audit_fixed_scope.mjs';
import {validateScope} from './init_run.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const eligible = (row, s) => (!s.orderIds.length || s.orderIds.includes(row.order_id)) &&
  (!s.afterSaleIds.length || s.afterSaleIds.includes(row.after_sale_id));

export async function runWorkflow(config, pages, deps = {}) {
  const {phase, maxPendingRecords, selectedAfterSaleIds, verifiedStore} = config;
  if (!['sample','list','enrich'].includes(phase)) throw new Error('phase 应为 sample、list 或 enrich');
  if (!config.output) throw new Error('需提供输出目录');
  if (maxPendingRecords !== undefined && (!Number.isSafeInteger(maxPendingRecords) || maxPendingRecords < 1))
    throw new Error('maxPendingRecords 无效');
  const output=resolve(config.output);
  const read = async name => JSON.parse(await readFile(join(output,name),'utf8'));
  const scope=validateScope(await read('范围.json'));
  if (verifiedStore !== scope.store) throw new Error('请先核对两个页面属于范围中的店铺，并传入 verifiedStore');
  const scopeHash=hash(scope);
  const lock=await open(join(output,'.collection.lock'),'wx',0o600);
  const started=performance.now(); let saveMs=0;
  const save=async(name,value)=>{
    const t=performance.now(), target=join(output,name);
    await writeFile(target+'.tmp',JSON.stringify(value,null,2)+'\n',{mode:0o600});
    await rename(target+'.tmp',target); saveMs+=performance.now()-t;
  };
  try {
    await lock.writeFile(JSON.stringify({pid:process.pid,phase,started_at:new Date().toISOString()}));
    for (const dir of ['列表检查点','售后检查点','部分检查点'])
      await mkdir(join(output,dir),{recursive:true,mode:0o700});
    let binding;
    try {binding=await read('运行绑定.json');} catch(e) {if(e.code!=='ENOENT')throw e;}
    if (binding && binding.scope_sha256 !== scopeHash) throw new Error('范围已改变；请恢复原范围或使用新目录');
    if (!binding) await save('运行绑定.json',{scope_sha256:scopeHash,store:scope.store,chatEndTime:scope.chatEndTime});
    const rawFetch=deps.fetch ?? createPageFetch(pages,{timeoutMs:scope.timeoutMs});
    let previous=null;
    const fetch=async(url,init)=>{
      if(previous!==null){const wait=scope.requestIntervalMs-(performance.now()-previous);if(wait>0)await new Promise(r=>setTimeout(r,Math.ceil(wait)));}
      previous=performance.now();
      return rawFetch(url,init);
    };
    const requestRuns=[];
    const collect=async(extra,options={})=>{
      const result=await collector.collect({...scope,...extra},{fetch,chatEndTime:scope.chatEndTime,
        buyerKey:async id=>createHash('sha256').update(String(scope.chatEndTime)+id).digest('hex'),
        save:async data=>{for(const r of data.records)await save('售后检查点/'+r.after_sale_id+'.json',r);},
        savePartial:async r=>save('部分检查点/'+r.after_sale_id+'.json',r),...options});
      requestRuns.push({runtime:result.runtime,errors:result.data.errors,stop_reason:result.data.stop_reason});
      await save('最近运行.json',{phase,runs:requestRuns,elapsed_ms:performance.now()-started});
      return result;
    };
    if(phase==='sample'){
      // Read one actual list page; select at most three in-scope records for enrichment.
      let page;
      const listing=await collect({maxListPages:1},{listOnly:true,saveListPage:async(p,rows)=>{page={page:p,rows};}});
      if(listing.data.errors.length) return {phase,status:'failed',errors:listing.data.errors};
      const rows=page.rows.filter(r=>eligible(r,scope)).slice(0,Math.min(3,scope.maxRecords));
      if(!rows.length){
        await save('在线样本.json',{data:{records:[],errors:[]},pages:[page],scope_sha256:scopeHash,
          no_matching_sample:true,empty_scope:page.rows.length===0 && page.page.has_more===false});
        return {phase,status:page.rows.length===0&&page.page.has_more===false?'empty':'no_matching_sample',records:0};
      }
      const result=await collect({maxRecords:rows.length},{fixedRows:rows});
      const sample={...result,pages:[page],scope_sha256:scopeHash};
      await save('在线样本.json',sample);
      return {phase,status:result.data.errors.length||result.data.records.some(r=>!completeRecord(r,r)||r.warnings?.length)?'failed':'verified',
        records:result.data.records.length,errors:result.data.errors,runtime:result.runtime};
    }
    const sample=await read('在线样本.json');
    if(sample.scope_sha256 && sample.scope_sha256!==scopeHash)throw new Error('在线样本范围不匹配');
    if(!sample.pages?.length || sample.data.errors?.length ||
        sample.data.records.some(r=>!completeRecord(r,r)||r.warnings?.length))throw new Error('在线样本未通过');
    if(phase==='list'){
      // The sample may have no selected IDs on its first page. Only list reads are
      // allowed until actual in-scope records can be validated before enrichment.
      const map=new Map(), duplicates=[], conflicts=[], pages=[]; let result={errors:[],stop_reason:'page_limit'};
      let excluded=0;
      const selected=()=>[...map.values()].filter(r=>eligible(r,scope)).slice(0,scope.maxRecords);
      for(let offset=0;offset<scope.maxListPages;offset++){
        const n=scope.filters.page+offset;
        let snapshot;
        if(offset===0){snapshot=sample.pages[0];if(snapshot.page.page!==n)throw new Error('样本起始页不匹配');}
        else {
          try {snapshot=await read('列表检查点/'+n+'.json');}catch(e){if(e.code!=='ENOENT')throw e;}
          if(!snapshot){
            const r=await collect({filters:{...scope.filters,page:n},maxListPages:1},
              {listOnly:true,saveListPage:async(p,rows)=>{snapshot={page:p,rows};}});
            if(r.data.errors.length){result={errors:r.data.errors,stop_reason:'error'};break;}
          }
        }
        await save('列表检查点/'+n+'.json',snapshot); pages.push(snapshot.page);
        const before=map.size;
        for(const row of snapshot.rows){const old=map.get(row.after_sale_id);
          if(old){duplicates.push({after_sale_id:row.after_sale_id,first_page:old.page,repeated_page:row.page});if(old.order_id!==row.order_id)conflicts.push(row.after_sale_id);}
          else map.set(row.after_sale_id,row);
        }
        if(snapshot.rows.length && map.size===before){
          result={stop_reason:'error',errors:[{stage:'list',message:'列表页重复，不能把重复扫描标记为完整'}]};break;
        }
        const rows=selected();
        if(rows.length>=scope.maxRecords){result.stop_reason='record_limit';break;}
        // Order IDs can match several aftersales; only explicit aftersale IDs
        // permit stopping once every target has been seen.
        const target=scope.afterSaleIds.length;
        if(target&&scope.orderIds.every(id=>rows.some(r=>r.order_id===id))&&scope.afterSaleIds.every(id=>rows.some(r=>r.after_sale_id===id))){result.stop_reason='selection_complete';break;}
        if(snapshot.page.has_more===false||snapshot.rows.length===0){result.stop_reason='list_exhausted';break;}
      }
      const rows=selected(); excluded=map.size-rows.length;
      const selection={excluded_count:excluded,
        missing_order_ids:scope.orderIds.filter(id=>!rows.some(r=>r.order_id===id)),
        missing_after_sale_ids:scope.afterSaleIds.filter(id=>!rows.some(r=>r.after_sale_id===id))};
      await save('售后清单.json',{pages,rows,duplicates,order_conflicts:conflicts,selection,result,scope_sha256:scopeHash});
      // Sample records must not create out-of-scope checkpoints on a limited list.
      const summary={phase,status:result.errors.length?'failed':'listed',records:rows.length,
        pages:pages.length,selection,errors:result.errors,elapsed_ms:performance.now()-started,
        local_save_ms:saveMs,request_count:requestRuns.reduce((n,r)=>n+r.runtime.request_count,0),runs:requestRuns};
      await save('最近运行.json',summary);
      return summary;
    }
    const list=await read('售后清单.json');
    if(list.scope_sha256 && list.scope_sha256!==scopeHash)throw new Error('清单范围不匹配');
    const ids=new Set(list.rows.map(r=>r.after_sale_id));
    if(selectedAfterSaleIds!==undefined&&(!Array.isArray(selectedAfterSaleIds)||selectedAfterSaleIds.some(id=>typeof id!=='string'||!ids.has(id))))
      throw new Error('selectedAfterSaleIds 含清单外编号');
    // Never continue after a failed/incomplete list scan.
    if(list.result?.errors?.length||list.selection?.missing_order_ids?.length||list.selection?.missing_after_sale_ids?.length)
      throw new Error('清单查询失败或指定编号未找到，请先核验范围');
    let pending=(await audit(output)).pending_rows;
    if(selectedAfterSaleIds)pending=pending.filter(r=>selectedAfterSaleIds.includes(r.after_sale_id));
    if(maxPendingRecords)pending=pending.slice(0,maxPendingRecords);
    // When the first page did not contain selected IDs, validate three real targets
    // before any larger batch, persisting that proof for a later explicit resume.
    const needsSample=sample.data.records.length===0 && list.rows.length>0;
    const jobs=needsSample?pending.slice(0,3):pending;
    let attempted=0;
    for(let i=0;i<jobs.length;){
      const rows=jobs.slice(i,i+20);
      const r=await collect({maxRecords:rows.length},{fixedRows:rows});
      const error=r.data.errors[0]; attempted+=r.data.records.length+(error?1:0);
      if(error){
        if(!error.record_specific)break;
        const at=rows.findIndex(row=>row.after_sale_id===error.after_sale_id);if(at<0)break;i+=at+1;
      }else i+=rows.length;
      if(r.data.records.some(row=>row.warnings?.length))break;
    }
    if(needsSample){
      const records=[];
      for(const row of jobs){try{const r=await read('售后检查点/'+row.after_sale_id+'.json');if(completeRecord(r,row)&&!r.warnings?.length)records.push(r);}catch(e){if(e.code!=='ENOENT')throw e;}}
      if(records.length===jobs.length&&records.length)await save('在线样本.json',{...sample,data:{records,errors:[]},no_matching_sample:false});
    }
    const {pending_rows,...summary}=await audit(output);
    await save('完整性验收.json',summary);
    const final={phase,attempted,...summary,elapsed_ms:performance.now()-started,local_save_ms:saveMs,
      sample_only:needsSample,runs:requestRuns};
    await save('最近运行.json',final);
    return final;
  } finally {await lock.close();await unlink(join(output,'.collection.lock'));}
}
