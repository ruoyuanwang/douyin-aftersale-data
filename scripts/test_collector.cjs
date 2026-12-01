'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {collect, estimateReturns} = require('./collector.js');
const sale = (id='101', order='201') => ({after_sale_info:{after_sale_id:id,related_id:order},
  order_info:{related_order_info:[{product_name:'测试商品',pay_amount:10000}]},text_part:{status:'测试状态'}});
const msg = (id, type='text', content='测试文字', time=1, extra={}) => ({server_message_id:id,
  message_body:{create_time:time,content,ext:{type,talk_id:'301','s:sender_biz_role':'user',...extra}}});
const buyer = order => ({contact_search_result:{user_search_data_list:[{user_search_data_ext:{order_id:order},
  user_search_info:{security_user_id:'fake-user',user_name:'测试买家'}}]}});
const profile = {shop_trade_info:{shop_deal_count:1,shop_deal_sum:32900,shop_per_price:32900,refund_rate:50},
  shop_member_info:{is_member:false},repeat_come_count:2,use_draw_list_data:{total:0}};
const config = {scopeDescription:'虚构数据离线测试',filters:{page:1,pageSize:10},retries:0,requestIntervalMs:0};
function harness(queue) {
  let tick=0; const calls=[],saved=[];
  return {calls,saved,deps:{now:()=>tick,wall:()=>1800000000000,sleep:async()=>{tick+=500;},
    save:async data=>{saved.push(JSON.parse(JSON.stringify(data)));tick+=2;},
    fetch:async(url,options)=>{
      tick+=10; calls.push({url,body:options.body?JSON.parse(options.body):undefined});
      assert.ok(queue.length,'unexpected extra request'); const q=queue.shift();
      return {ok:!q.http,status:q.http||200,json:async()=>q.code!==undefined?q:{code:0,data:q}};
    }}};
}
test('three groups, cursor paging, dedup, card text, no media and final save timing',async()=>{
  const first=msg('m1');
  const h=harness([{items:[sale()],has_more:false},buyer('201'),
    {chats:[first,msg('m2','file_image'),msg('m3','allocated_service')],has_more:true,cursor:'next'},
    {chats:[first,msg('m4','card','卡片',4,{talk_id:'latest',static_data:JSON.stringify({textContent:'卡片中的回复'})})],has_more:false},profile]);
  const {data,runtime}=await collect(config,h.deps);
  assert.equal(data.status,'collected'); assert.equal(data.list_exhausted,true);
  const r=data.records[0];
  assert.equal(r.aftersale.goods[0].pay_amount,10000);
  assert.equal(r.profile.store_spend_yuan,329);
  assert.equal(r.profile.return_count_estimated,1);
  assert.equal(r.messages.length,2);assert.equal(r.messages[1].card_text,'卡片中的回复');
  assert.deepEqual(r.excluded,{media:1,events:1,duplicates:1});
  assert.equal(r.chat_pages.length,2);assert.equal(h.calls[3].body.cursor,'next');
  assert.match(h.calls[4].url,/talk_id=latest/);
  assert.equal(runtime.total_ms,54);assert.equal(runtime.save_ms,4);
  assert.equal(h.saved.at(-1).status,'collected');
  assert.equal('positive_review_rate' in r.profile,false);
});
test('list paging retains explicit filters and record limit',async()=>{
  const h=harness([{items:[sale()],has_more:true},buyer('201'),{chats:[msg('m')],has_more:false},profile,
    {items:[sale(),sale('102','202')],has_more:false},buyer('202'),{chats:[msg('n')],has_more:false},profile]);
  const {data}=await collect({...config,filters:{...config.filters,after_sale_type:'observed-value'},maxListPages:2,maxRecords:2},h.deps);
  assert.equal(data.records.length,2);assert.equal(data.stop_reason,'record_limit');
  assert.equal(h.calls[4].body.page,2);assert.equal(h.calls[4].body.after_sale_type,'observed-value');
});
test('list checkpoints freeze the page rows before enrichment and retain overlapping IDs',async()=>{
  const list = harness([{items:[sale()],has_more:true},{items:[sale(),sale('102','202')],has_more:true}]);
  const captured = [];
  const {data} = await collect({...config,maxListPages:2},{
    ...list.deps,listOnly:true,saveListPage:async (page,rows)=>captured.push({page,rows})
  });
  assert.equal(data.stop_reason,'page_limit');
  assert.deepEqual(list.calls.map(call=>call.body.page),[1,2]);
  assert.deepEqual(captured.map(result=>result.rows.map(row=>row.after_sale_id)),[['101'],['101','102']]);
  const h = harness([buyer('202'),{chats:[msg('m')],has_more:false},{http:429}]);
  const enriched = await collect(config,{...h.deps,fixedRows:captured[1].rows.slice(1),chatEndTime:1790000000000});
  assert.equal(h.calls.length,3);
  assert.equal(h.calls[1].body.end_time,1790000000000);
  assert.equal(enriched.data.partial_record.source_page,2);
  assert.equal(enriched.data.partial_record.chat_pages.at(-1).has_more,false);
  assert.equal(enriched.data.errors[0].stage,'profile');
});
test('missing target never broadens scope',async()=>{
  const h=harness([{items:[sale()],has_more:false}]);
  const {data}=await collect({...config,orderIds:['999']},h.deps);
  assert.equal(data.status,'needs_review');assert.deepEqual(data.missing_order_ids,['999']);
  assert.equal(h.calls.length,1);
});
test('429 stops with checkpoint and identifies failed stage',async()=>{
  const h=harness([{items:[sale()],has_more:false},{http:429}]);
  const {data}=await collect({...config,retries:2},h.deps);
  assert.equal(h.calls.length,2);assert.equal(data.status,'partial');
  assert.equal(data.errors[0].stage,'buyer');assert.equal(data.errors[0].order_id,'201');
  assert.equal(h.saved.at(-1).status,'partial');
});
test('repeated chat cursor is not complete',async()=>{
  const h=harness([{items:[sale()],has_more:false},buyer('201'),
    {chats:[msg('m')],has_more:true,cursor:'same'}, {chats:[msg('m')],has_more:true,cursor:'same'}]);
  const {data}=await collect(config,h.deps);
  assert.equal(data.status,'partial');assert.equal(data.records.length,0);
  assert.match(data.errors[0].message,/游标重复/);assert.equal(data.errors[0].stage,'chat');
});
test('unparseable card is flagged for review',async()=>{
  const h=harness([{items:[sale()],has_more:false},buyer('201'),
    {chats:[msg('m','card','保留正文',1,{static_data:'{bad'})],has_more:false},profile]);
  const {data}=await collect(config,h.deps);
  assert.equal(data.status,'needs_review');assert.equal(data.records[0].messages[0].content,'保留正文');
});
test('invalid inputs fail before network; no implicit unbounded collection',async()=>{
  const h=harness([]);
  await assert.rejects(collect({scopeDescription:'missing filters'},h.deps),/filters/);
  await assert.rejects(collect({...config,maxRecords:0},h.deps),/maxRecords/);
  assert.equal(h.calls.length,0);
});
test('return estimation handles missing, invalid and singular rates',()=>{
  for(const [c,p,n] of [[1,50,1],[5,'16.67%',1],[4,20,1],[1,'-',null],[1,100,null],
    [0,50,null],[1,true,null],[null,50,null],[4,'0%',0],[1,' 50% ',1]])
    assert.equal(estimateReturns(c,p).return_count_estimated,n,`${c}/${p}`);
});
test('transport diagnostic retains safe endpoint and bounded attempts', async () => {
  const h = harness([]);
  h.deps.fetch = async () => { throw new TypeError('Failed to fetch'); };
  const {data, runtime} = await collect({...config, retries:1}, h.deps);
  assert.equal(runtime.request_count, 2);
  assert.equal(data.errors[0].request.category, 'transport');
  assert.equal(data.errors[0].request.attempt, 2);
  assert.equal(data.errors[0].request.path, '/after_sale/pc/list');
  assert.equal(data.errors[0].request.http_status, null);
});
test('incomplete or mismatched checkpoint remains eligible for collection', async () => {
  const {completeRecord} = await import('./audit_fixed_scope.mjs');
  const row = {after_sale_id:'101', order_id:'201'};
  const valid = {...row, aftersale:{goods:[]}, profile:{nickname:'测试', store_purchase_count:0},
    messages:[], chat_pages:[{has_more:false}]};
  assert.ok(completeRecord(valid,row));
  assert.ok(!completeRecord({...valid,order_id:'999'},row));
  assert.ok(!completeRecord({...valid,profile:null},row));
  assert.ok(!completeRecord({...valid,chat_pages:[{has_more:true}]},row));
});
test('buyer schema changes stop distinctly from unmatched orders', async () => {
  const h = harness([{items:[sale()]}, {contact_search_result:{}}]);
  const {data} = await collect(config, h.deps);
  assert.match(data.errors[0].message, /响应结构变化/);
  assert.equal(data.records.length, 0);
});
test('system notifications and comment invitations are excluded', () => {
  const {normalizeMessages} = require('./collector.js');
  const result = normalizeMessages([
    msg('a','system_notify'), msg('b','invite_comment'), msg('c','customer_enter_from_close'),
    msg('d','text','邀请你发评价，测试'), msg('e','text','我的普通留言')
  ]);
  assert.equal(result.excluded.events, 4);
  assert.deepEqual(result.messages.map(m=>m.id), ['e']);
});
test('audit rejects malformed message and early chat termination', async () => {
  const {completeRecord} = await import('./audit_fixed_scope.mjs');
  const row = {after_sale_id:'1',order_id:'2'};
  const record = {...row,aftersale:{goods:[]},profile:{nickname:'测试',store_purchase_count:0},
    messages:[],chat_pages:[{has_more:false}]};
  assert.ok(!completeRecord({...record,messages:[null]},row));
  assert.ok(!completeRecord({...record,chat_pages:[{has_more:false},{has_more:false}]},row));
});

test('request pacing waits between starts and rate limiting stops without retry', async () => {
  const h = harness([{items:[sale()]},{code:11001}]);
  const {data,runtime} = await collect({...config,requestIntervalMs:500,retries:2},h.deps);
  assert.equal(h.calls.length,2);
  assert.equal(runtime.retry_count,0);
  assert.equal(runtime.request_wait_ms,490);
  assert.equal(data.errors[0].request.category,'rate_limit');
  assert.equal(data.errors[0].request.business_code,11001);
  assert.equal(data.records.length,0);
});
test('direct session transport scopes credentials and prevents redirects', async () => {
  const {createSessionFetch} = await import('./session_fetch.mjs');
  const calls = [];
  const fetch = createSessionFetch(async () => [{name:'test_session',value:'fictional',path:'/'}], {
    minimumIntervalMs:0,
    fetch:async (url, init) => { calls.push({url, init}); return {ok:true}; }
  });
  await assert.rejects(fetch('https://example.com/collect',{method:'POST'}),/非授权/);
  await fetch('https://fxg.jinritemai.com/after_sale/pc/list',{method:'POST'});
  assert.equal(calls.length,1);
  assert.equal(calls[0].init.headers.get('cookie'),'test_session=fictional');
  assert.equal(calls[0].init.redirect,'error');
});
test('missing session stops before a network request', async () => {
  const {createSessionFetch} = await import('./session_fetch.mjs');
  const fetch = createSessionFetch(async () => [],{
    minimumIntervalMs:0,fetch:async()=>assert.fail('should not request')
  });
  await assert.rejects(fetch('https://fxg.jinritemai.com/after_sale/pc/list',{method:'POST'}),/缺少/);
});

test('successful sources survive a later chat failure without being marked complete', async () => {
  const h = harness([{items:[sale()]},buyer('201'),
    {chats:[msg('first')],has_more:true,cursor:'next'},{http:429}]);
  const saved = [];
  const {data} = await collect(config,{...h.deps,buyerKey:async()=> 'test-buyer-key',
    savePartial:async record=>saved.push(structuredClone(record))});
  assert.equal(data.records.length,0);
  assert.equal(saved.length,2);
  assert.equal(saved[0].buyer_key,'test-buyer-key');
  assert.equal(saved[1].messages[0].id,'first');
  assert.equal(saved[1].chat_pages.at(-1).has_more,true);
  assert.equal(saved[1].sources.messages.pagination_finished,false);
  assert.equal(saved[1].sources.messages.end_time,1800000000000);
  assert.equal(data.errors[0].stage,'chat');
});

const reportConfig = {...config,buyerSource:'history_report',
  historyReportFilters:{startTime:0,endTime:1800000000000,size:1,content:'must-be-overridden'}};
const reportRow = (conversationId, security_userId='fake-user', order='201') => ({
  conversationId, security_userId, order_id_list:[order], userName:'测试买家',conversationEndTime:1
});
const reportPage = (data,page,total) => ({code:0,data,page,size:1,total});
test('report maps exact order across pages, joins separate chat/profile and retains provenance', async () => {
  const h = harness([{items:[sale()]},reportPage([reportRow('c1')],1,2),
    reportPage([reportRow('c2')],2,2),{chats:[msg('m')],has_more:false},profile]);
  const {data} = await collect(reportConfig,h.deps);
  assert.equal(data.status,'collected');
  assert.equal(data.records[0].sources.buyer_mapping.exact_conversations,2);
  assert.equal(data.records[0].sources.buyer_mapping.pages.length,2);
  assert.equal(data.records[0].profile.nickname,'测试买家');
  assert.equal(h.calls[1].body.content,'201');
  assert.equal(h.calls[2].body.page,2);
  assert.ok(!h.calls.some(call=>call.url.includes('user_fuzzy_search')));
});
test('report ambiguity on a later page and fuzzy nonmatches never select a buyer', async () => {
  for (const reports of [
    [reportPage([reportRow('c1')],1,2),reportPage([reportRow('c2','different-user')],2,2)],
    [reportPage([reportRow('c1','fake-user','999')],1,1)],
    [reportPage([{conversationId:'no-order-link',security_userId:'fake-user'}],1,1)]
  ]) {
    const h = harness([{items:[sale()]},...reports]);
    const {data} = await collect(reportConfig,h.deps);
    assert.equal(data.records.length,0);
    assert.match(data.errors[0].message,/匹配非唯一/);
  }
});
test('report cannot silently accept pagination truncation or a changing total', async () => {
  for (const [reports,extra] of [
    [[reportPage([reportRow('c1')],1,2)],{maxHistoryReportPages:1}],
    [[reportPage([reportRow('c1')],1,2),reportPage([reportRow('c2')],2,3)],{}]
  ]) {
    const h = harness([{items:[sale()]},...reports]);
    const {data} = await collect({...reportConfig,...extra},h.deps);
    assert.equal(data.records.length,0);
    assert.match(data.errors[0].message,/分页上限|总数变化/);
  }
});

test('page transport routes business reads without forwarding credentials or permitting mutations', async () => {
  const {createPageFetch} = await import('./page_transport.mjs');
  const calls = [];
  const page = name => ({evaluate:async (_fn,args)=>{
    calls.push({name,args});
    return {ok:true,status:200,body:JSON.stringify({code:0,data:{}})};
  }});
  const fetch = createPageFetch({merchant:page('merchant'),flypigeon:page('flypigeon')});
  await fetch('https://fxg.jinritemai.com/shopuser/aftersale/operationPreCheck',{
    method:'POST',headers:{Cookie:'must-not-forward'},body:JSON.stringify({after_sale_operation:'im_contact_user'})
  });
  await fetch('https://pigeon.jinritemai.com/backstage/queryOriginUid');
  assert.deepEqual(calls.map(x=>x.name),['merchant','flypigeon']);
  assert.equal(calls[0].args.expectedOrigin,'https://fxg.jinritemai.com');
  assert.equal(Object.hasOwn(calls[0].args,'headers'),false);
  await assert.rejects(fetch('https://fxg.jinritemai.com/shopuser/aftersale/operationPreCheck',{
    method:'POST',body:JSON.stringify({after_sale_operation:'refund'})
  }),/只允许/);
  await assert.rejects(fetch('https://example.com/steal'),/非授权/);
  assert.equal(calls.length,2);
});

const precheck = (order='201',origin='https://im.jinritemai.com') => ({hit_data:{hit_action:'jump',
  jump_url:origin+'/pc_seller_v2/main/workspace?fromOrder='+order+'&otherSideId=fake-merchant-user'}});
test('precheck and UID conversion join nickname, card and complete chat independently', async () => {
  const h=harness([{items:[sale()]},precheck(),{security_user_id:'fake-security-user'},
    {chats:[msg('m')],has_more:false},profile,[{security_id:'fake-security-user',screen_name:'测试昵称'}]]);
  const {data}=await collect({...config,buyerSource:'precheck_uid'},h.deps);
  assert.equal(data.status,'collected');
  assert.equal(data.records[0].profile.nickname,'测试昵称');
  assert.equal(data.records[0].sources.buyer_mapping.precheck.order_id,'201');
  assert.equal(data.records[0].sources.nickname.identity_field,'security_id');
  assert.equal(new URL(h.calls[2].url).searchParams.get('from_order'),'201');
  assert.equal(new URL(h.calls[5].url).searchParams.get('security_uids'),'fake-security-user');
  assert.equal(h.calls[1].body.after_sale_operation,'im_contact_user');
});
test('precheck rejects a mismatched order or external target before UID queries', async () => {
  for (const response of [precheck('999'),precheck('201','https://example.com')]) {
    const mismatch=response.hit_data.jump_url.includes('fromOrder=999');
    const h=harness([{items:[sale()]},response,...(mismatch?[{items:[sale()]}]:[])]);
    const {data}=await collect({...config,buyerSource:'precheck_uid'},h.deps);
    assert.equal(h.calls.length,mismatch?3:2);
    assert.equal(data.records.length,0);
    assert.equal(data.errors[0].stage,mismatch?'buyer_order_relation':'buyer_precheck');
    assert.equal(data.errors[0].record_specific,mismatch);
    assert.equal(data.errors[0].response_shape.buyer_id_present,true);
  }
});

test('verified parent order resolves the buyer while preserving the original order and proof', async () => {
  const raw=sale(); raw.order_info.shop_order_id='999';
  const h=harness([{items:[sale()]},precheck('999'),{items:[raw]},
    {security_user_id:'fake-security-user'},{chats:[msg('m')],has_more:false},profile,
    [{security_id:'fake-security-user',screen_name:'测试昵称'}]]);
  const {data}=await collect({...config,buyerSource:'precheck_uid'},h.deps);
  assert.equal(data.status,'collected');
  assert.equal(data.records[0].order_id,'201');
  const proof=data.records[0].sources.buyer_mapping.order_relation;
  assert.equal(proof.lookup_order_id,'999');
  assert.equal(proof.lookup_order_field,'order_info.shop_order_id');
  assert.equal(h.calls[2].body.search_id,'101');
  assert.equal(new URL(h.calls[3].url).searchParams.get('from_order'),'999');
});

test('order alias must belong to the same aftersale and original order', async () => {
  for (const row of [sale('102','201'),sale('101','202')]) {
    row.order_info.shop_order_id='999';
    const h=harness([{items:[sale()]},precheck('999'),{items:[row]}]);
    const {data}=await collect({...config,buyerSource:'precheck_uid'},h.deps);
    assert.equal(data.records.length,0);
    assert.equal(data.errors[0].record_specific,true);
    assert.equal(h.calls.length,3);
  }
});
test('missing nickname preserves card and chat but prevents false completion', async () => {
  const h=harness([{items:[sale()]},precheck(),{security_user_id:'fake-security-user'},
    {chats:[msg('m')],has_more:false},profile,[{security_id:'different-buyer',screen_name:'错误昵称'}]]);
  const saved=[];
  const {data}=await collect({...config,buyerSource:'precheck_uid'}, {...h.deps,
    savePartial:async r=>saved.push(structuredClone(r))});
  assert.equal(data.records.length,0);
  assert.equal(data.errors[0].stage,'nickname');
  assert.equal(saved.at(-1).profile.store_purchase_count,1);
  assert.equal(saved.at(-1).chat_pages.at(-1).has_more,false);
});

test('export removes legacy system notices while preserving card text and provenance', async () => {
  const {cleanRecord}=await import('./export_fixed_scope.mjs');
  const original={sources:{profile:{observed_at:'2026-01-01'}},messages:[
    {id:'a',type:'invite_comment',content:'提示',time:1,card_text:''},
    {id:'b',type:'card',content:'卡片',time:2,card_text:'已提取的重要文字'}
  ]};
  const cleaned=cleanRecord(original);
  assert.equal(cleaned.messages.length,1);
  assert.equal(cleaned.messages[0].card_text,'已提取的重要文字');
  assert.equal(cleaned.sources.profile.observed_at,'2026-01-01');
  assert.equal(cleaned.export_exclusions.events,1);
  assert.equal(original.messages.length,2);
});

test('full export refuses missing records and succeeds only after scope acceptance', async () => {
  const fs=await import('node:fs/promises');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const {exportScope}=await import('./export_fixed_scope.mjs');
  const dir=await fs.mkdtemp(join(tmpdir(),'aftersale-export-'));
  const write=(name,value)=>fs.writeFile(join(dir,name),JSON.stringify(value));
  try {
    const row={after_sale_id:'101',order_id:'201',page:1,aftersale:{goods:[]}};
    await fs.mkdir(join(dir,'售后检查点'));
    await write('范围.json',{filters:{page:1},maxListPages:1,expectedRecords:1});
    await write('售后清单.json',{rows:[row],pages:[{page:1,count:1,captured_at:'2026-01-01'}]});
    await assert.rejects(exportScope(dir),/未通过完整验收/);
    await write('售后检查点/101.json',{...row,profile:{nickname:'测试',store_purchase_count:0},
      messages:[],chat_pages:[{has_more:false}]});
    const exported=await exportScope(dir);
    assert.equal(exported.counts.aftersales,1);
    const data=JSON.parse(await fs.readFile(exported.file,'utf8'));
    assert.equal(data.acceptance.complete_for_saved_scope,true);
    assert.equal(data.records[0].sources.aftersale.observed_at,'2026-01-01');
  } finally { await fs.rm(dir,{recursive:true,force:true}); }
});

test('explicit terminal null chat is empty within the fixed query, with independent profile and nickname', async () => {
  const h=harness([{items:[sale()]},precheck(),{security_user_id:'fake-security-user'},
    {chats:null,has_more:false},profile,[{security_id:'fake-security-user',screen_name:'测试昵称'}]]);
  const {data}=await collect({...config,buyerSource:'precheck_uid'},h.deps);
  assert.equal(data.status,'collected');
  const record=data.records[0];
  assert.deepEqual(record.messages,[]);
  assert.equal(record.chat_pages[0].has_more,false);
  assert.equal(record.chat_pages[0].terminal_null,true);
  assert.equal(record.sources.messages.empty_for_query,true);
  assert.equal(record.sources.profile.talk_context,'no_messages_in_query');
  assert.equal(record.profile.nickname,'测试昵称');
  assert.equal(record.warnings.length,0);
});
test('missing chat fields and nonterminal null remain failures with safe schema diagnostics', async () => {
  for (const response of [{has_more:false},{chats:null},{chats:null,has_more:true,cursor:'next'}]) {
    const h=harness([{items:[sale()]},buyer('201'),response]);
    const {data}=await collect(config,h.deps);
    assert.equal(data.records.length,0);
    assert.equal(data.errors[0].stage,'chat');
    assert.ok(data.errors[0].response_shape);
    assert.equal(h.calls.length,3);
  }
});
