import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {initRun} from './init_run.mjs';
import {runWorkflow} from './workflow.mjs';
import {audit} from './audit_fixed_scope.mjs';
import {exportScope} from './export_fixed_scope.mjs';

const fixture=(id)=>({after_sale_info:{after_sale_id:String(id),related_id:String(id+100)},
  order_info:{related_order_info:[{product_name:'虚构商品',pay_amount:12345}]},text_part:{reason_text:'虚构原因'}});
const base={store:'虚构测试店',scopeDescription:'离线模拟范围',filters:{page:1,pageSize:10},
  maxRecords:10,maxListPages:5,chatEndTime:1800000000000,buyerSource:'user_search',requestIntervalMs:0,retries:0};
function transport(pages){
  const calls=[];let fail=false;
  const fetch=async(url,init)=>{
    const p=new URL(url),body=init.body?JSON.parse(init.body):{};calls.push({path:p.pathname,body});
    let data;
    if(p.pathname.endsWith('/list'))data={items:pages[body.page-1]??[],has_more:body.page<pages.length};
    else if(p.pathname.endsWith('/user_fuzzy_search')){
      if(fail)return {ok:true,status:200,json:async()=>({code:11001,data:null})};
      data={contact_search_result:{user_search_data_list:[{user_search_data_ext:{order_id:body.keyword},
        user_search_info:{security_user_id:'test-'+body.keyword,user_name:'虚构买家'}}]}};
    }else if(p.pathname.endsWith('/message_fuzzy_search'))data={chats:null,has_more:false};
    else if(p.pathname.endsWith('/get_user_card'))data={shop_trade_info:{shop_deal_count:1,shop_deal_sum:100,shop_per_price:100,refund_rate:50},shop_member_info:{is_member:false}};
    else assert.fail('unexpected endpoint '+p.pathname);
    return {ok:true,status:200,json:async()=>({code:0,data})};
  };
  return {fetch,calls,setFail:v=>{fail=v;}};
}
async function context(t,scope,pages){
  const dir=await mkdtemp(join(tmpdir(),'aftersale-fixture-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  await initRun({...base,...scope},dir);const net=transport(pages);
  const run=(phase,extra={})=>runWorkflow({output:dir,verifiedStore:base.store,phase,...extra},null,{fetch:net.fetch});
  return {dir,net,run};
}
test('fresh run limits rows within a page, exports and resumes without requests',async t=>{
  const {dir,net,run}=await context(t,{maxRecords:2,expectedRecords:2},[[fixture(1),fixture(2),fixture(3),fixture(4)]]);
  assert.equal((await run('sample')).status,'verified');
  const list=await run('list');assert.equal(list.records,2);assert.equal(list.selection.excluded_count,2);
  const loggedList=JSON.parse(await readFile(join(dir,'最近运行.json'),'utf8'));
  assert.equal(loggedList.phase,'list');assert.equal(loggedList.request_count,0);
  assert.deepEqual(loggedList.runs,[]);assert.ok(loggedList.elapsed_ms>=0);
  assert.equal((await run('enrich')).complete_for_saved_scope,true);
  const count=net.calls.length;assert.equal((await run('enrich')).attempted,0);assert.equal(net.calls.length,count);
  assert.equal((await exportScope(dir)).counts.aftersales,2);
});
test('exhausted early list and zero results do not create false missing pages',async t=>{
  for(const pages of [[[fixture(1)]],[[]]]){
    const {dir,run}=await context(t,{},pages);
    await run('sample');await run('list');const result=await run('enrich');
    assert.equal(result.complete_for_saved_scope,true);assert.deepEqual((await audit(dir)).missing_pages,[]);
    assert.equal((await exportScope(dir)).counts.aftersales,pages[0].length);
  }
});
test('specific ID on a later page is sampled before bulk enrichment',async t=>{
  const {dir,run}=await context(t,{afterSaleIds:['2']},[[fixture(1)],[fixture(2)]]);
  assert.equal((await run('sample')).status,'no_matching_sample');
  const list=await run('list');assert.equal(list.records,1);assert.equal(list.selection.excluded_count,1);
  const result=await run('enrich');assert.equal(result.sample_only,true);assert.equal(result.complete_for_saved_scope,true);
  const merged=JSON.parse(await readFile((await exportScope(dir)).file,'utf8'));
  assert.deepEqual(merged.records.map(r=>r.after_sale_id),['2']);
});
test('unfound ID and changed store/range cannot trigger out-of-scope enrichment',async t=>{
  const {dir,net,run}=await context(t,{afterSaleIds:['99']},[[fixture(1)]]);
  await run('sample');await run('list');const count=net.calls.length;
  await assert.rejects(run('enrich'),/未找到/);assert.equal(net.calls.length,count);
  await assert.rejects(run('sample',{verifiedStore:'其他店'}),/核对/);
  const p=join(dir,'范围.json'),scope=JSON.parse(await readFile(p,'utf8'));
  scope.chatEndTime++;await writeFile(p,JSON.stringify(scope));
  await assert.rejects(run('enrich'),/范围已改变/);assert.equal(net.calls.length,count);
});
test('rate limit stops, retained records survive, and later resume completes only pending rows',async t=>{
  const {dir,net,run}=await context(t,{maxRecords:4,expectedRecords:4},[[fixture(1),fixture(2),fixture(3),fixture(4)]]);
  await run('sample');await run('list');net.setFail(true);
  const before=net.calls.length,failed=await run('enrich');assert.equal(failed.complete,3);
  assert.equal(net.calls.length-before,1);assert.equal(failed.runs[0].errors[0].request.category,'rate_limit');
  await assert.rejects(exportScope(dir),/未通过/);
  net.setFail(false);const result=await run('enrich');assert.equal(result.complete,4);assert.equal(result.attempted,1);
});
test('initialization refuses credentials and prevents overwriting a saved scope',async t=>{
  const {dir}=await context(t,{},[[]]);
  await assert.rejects(initRun(base,dir),/EEXIST/);
  await assert.rejects(initRun({...base,filters:{...base.filters,token:'fictional'}},dir),/认证/);
});
test('order selection scans later pages for multiple aftersales of the same order',async t=>{
  const a=fixture(1),b=fixture(2);b.after_sale_info.related_id=a.after_sale_info.related_id;
  const {dir,run}=await context(t,{orderIds:['101']},[[a],[b]]);
  await run('sample');assert.equal((await run('list')).records,2);
  assert.equal((await run('enrich')).complete_for_saved_scope,true);
  const path=join(dir,'范围.json'),scope=JSON.parse(await readFile(path,'utf8'));
  scope.chatEndTime++;await writeFile(path,JSON.stringify(scope));
  assert.equal((await audit(dir)).complete_for_saved_scope,false);
  await assert.rejects(exportScope(dir),/未通过/);
});
test('repeated list page cannot silently pass scope acceptance',async t=>{
  const {dir,run}=await context(t,{},[[fixture(1)],[fixture(1)]]);
  await run('sample');assert.equal((await run('list')).status,'failed');
  assert.equal((await audit(dir)).complete_for_saved_scope,false);
  await assert.rejects(run('enrich'),/清单查询失败/);
});
