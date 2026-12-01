/* Runs in the logged-in merchant page. Loading this file makes no requests. */
(function (root) {
  'use strict';
  const PIGEON = 'https://pigeon.jinritemai.com';
  const QUERY = '?biz_type=4&PIGEON_BIZ_TYPE=2&_pms=1&device_platform=web&FUSION=true';
  const BASE_LIST = 'https://fxg.jinritemai.com/after_sale/pc/list';
  const PRECHECK = 'https://fxg.jinritemai.com/shopuser/aftersale/operationPreCheck';
  const PATH = {
    buyer: '/backstage/conversation_search/user_fuzzy_search',
    history: '/backstage/fuzzySearchConversation',
    uid: '/backstage/queryOriginUid',
    nickname: '/backstage/getuserinfo',
    chat: '/backstage/conversation_search/message_fuzzy_search',
    profile: '/backstage/workstation/get_user_card'
  };
  function estimateReturns(count, displayedRate) {
    const result = (value, reason) => ({return_count_estimated: value, return_count_status: reason});
    if (displayedRate == null || ['', '-', '－', '—'].includes(String(displayedRate).trim()))
      return result(null, '无法推算：退货率未提供');
    const countText = String(count ?? '').trim(), rateText = String(displayedRate).trim().replace(/%$/, '').trim();
    const numeric = /^\+?(?:\d+(?:\.\d*)?|\.\d+)$/;
    const c = Number(countText), p = Number(rateText);
    if (!numeric.test(countText) || !numeric.test(rateText) ||
        !Number.isSafeInteger(c) || c < 0 || !Number.isFinite(p) || p < 0 || p > 100)
      return result(null, '无法推算：输入无效');
    if (p === 100) return result(null, '无法推算：退货率为100%');
    if (c === 0 && p > 0) return result(null, '无法推算：消费次数与退货率口径不一致');
    const value = Math.round(c * p / (100 - p));
    if (!Number.isSafeInteger(value)) return result(null, '无法推算：结果超出安全整数范围');
    return result(value, '公式推算并四舍五入，非平台直接统计值');
  }
  function profileData(user, p) {
    const t = p.shop_trade_info, m = p.shop_member_info;
    if (!t || !m || !Number.isSafeInteger(t.shop_deal_count) || t.shop_deal_count < 0)
      throw new Error('资料响应结构变化或消费次数缺失');
    const money = v => typeof v === 'number' && Number.isFinite(v) ? v / 100 : null;
    const profile = {
      nickname: user.user_name, membership: m.is_member ? '会员' : '非会员',
      membership_level: m.member_name ?? null,
      customer_group: t.is_new_customer === 1 ? '新客' : '未显示新客标签',
      source: p.user_channel_desc ? `${p.user_channel_desc}-${p.user_from_desc || ''}` : '其他来访渠道',
      store_spend_yuan: money(t.shop_deal_sum), store_purchase_count: t.shop_deal_count,
      average_order_value_yuan: t.shop_deal_count ? money(t.shop_per_price) : null,
      revisit_72h: p.repeat_come_count ? `${p.repeat_come_count}次` : '-',
      return_rate: t.refund_rate ? `${t.refund_rate}%` : '-',
      lucky_bag_count: p.use_draw_list_data?.total ?? null, note: p.user_description || '',
      member_spend_yuan: m.is_member ? money(m.deal_sum) : null,
      member_purchase_count: m.is_member ? m.deal_count : null,
      member_average_yuan: m.is_member ? money(m.member_per_price) : null
    };
    return Object.assign(profile, estimateReturns(profile.store_purchase_count, profile.return_rate));
  }
  function cardText(raw) {
    if (!raw) return '';
    const obj = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const keys = new Set(['b_title','b_sub_title','c_title','c_sub_title','text_content',
      'textContent','text','content','question','product_name','sell_num_desc']);
    const text = [];
    function walk(x) {
      if (Array.isArray(x)) x.forEach(walk);
      else if (x && typeof x === 'object') Object.entries(x).forEach(([k,v]) => {
        if (keys.has(k) && typeof v === 'string' && v && !/^(https?:|sslocal:)/.test(v) && !text.includes(v)) text.push(v);
        if (v && typeof v === 'object') walk(v);
      });
    }
    walk(obj); return text.join('\n');
  }
  function normalizeMessages(chats) {
    const messages = [], warnings = [], seen = new Set();
    const excluded = {media: 0, events: 0, duplicates: 0};
    for (const x of chats) {
      if (!x.server_message_id || !x.message_body) throw new Error('聊天响应结构变化');
      if (seen.has(x.server_message_id)) { excluded.duplicates++; continue; }
      seen.add(x.server_message_id);
      const m = x.message_body, e = m.ext || {}, type = e.type;
      if (['file_image','video','audio','file_audio'].includes(type)) { excluded.media++; continue; }
      if (['allocated_service','close_conversation','user_enter_from_goods','user_enter_from_order','customer_enter_from_close','invite_comment','system_notify'].includes(type) ||
          /^邀请你发评价[，,]/.test(String(m.content ?? '').replaceAll('\u0000','')) ||
          ['用户正在查看商品','[用户正在浏览订单卡片]','您超时未回复，系统关闭会话'].includes(m.content)) {
        excluded.events++; continue;
      }
      let card = '';
      try { card = cardText(e.static_data); }
      catch (_) { warnings.push({message_id: x.server_message_id, reason: '卡片文字解析失败，需补核'}); }
      messages.push({id: x.server_message_id, time: m.create_time, role: e['s:sender_biz_role'],
        type, content: m.content, card_text: card});
    }
    messages.sort((a,b) => Number(a.time) - Number(b.time));
    return {messages, excluded, warnings};
  }
  function saleData(item) {
    const a = item.after_sale_info, goods = item.order_info?.related_order_info;
    if (!a?.after_sale_id || !a.related_id || !Array.isArray(goods) || !item.text_part)
      throw new Error('售后响应结构变化');
    return {...item.text_part, apply_time: a.apply_time, refund_amount: a.refund_amount,
      quantity: a.after_sale_quantity, refund_post_amount: a.refund_post_amount,
      buyer_masked_nickname: a.encrypted_buyer_info?.nickname ?? null,
      status_deadline: a.status_deadline, deadline_text: a.deadline_text,
      tags: (a.after_sale_tags || []).map(t => t.text),
      goods: goods.map(g => ({name: g.product_name, spec: g.sku_spec, merchant_code: g.shop_spec_code,
        pay_amount: g.pay_amount, quantity: g.quantity, tags: (g.tags || []).map(t => t.text)}))};
  }
  function validateConfig(input) {
    const c = {...input};
    if (!c.filters || typeof c.filters !== 'object' || Array.isArray(c.filters)) throw new Error('需提供页面实际查询参数 filters');
    if (!c.scopeDescription?.trim()) throw new Error('需说明采集范围 scopeDescription');
    c.maxRecords ??= 3; c.maxListPages ??= 1; c.maxMessagePages ??= 100;
    c.timeoutMs ??= 15000; c.retries ??= 1; c.requestIntervalMs ??= 1000;
    c.buyerSource ??= 'user_search';
    if (!['user_search', 'history_report', 'precheck_uid'].includes(c.buyerSource)) throw new Error('未知买家映射来源');
    if (c.buyerSource === 'history_report') {
      const h = c.historyReportFilters;
      if (!h || !Number.isSafeInteger(h.startTime) || !Number.isSafeInteger(h.endTime) ||
          h.startTime < 0 || h.startTime > h.endTime || !Number.isSafeInteger(h.size) || h.size < 1)
        throw new Error('需提供实际历史会话查询参数 historyReportFilters');
      c.maxHistoryReportPages ??= 20;
      if (!Number.isSafeInteger(c.maxHistoryReportPages) || c.maxHistoryReportPages < 1)
        throw new Error('无效配置 maxHistoryReportPages');
    }
    if (!Number.isSafeInteger(c.requestIntervalMs) || c.requestIntervalMs < 0)
      throw new Error('无效配置 requestIntervalMs');
    for (const k of ['maxRecords','maxListPages','maxMessagePages','timeoutMs'])
      if (!Number.isSafeInteger(c[k]) || c[k] < 1) throw new Error(`无效配置 ${k}`);
    if (!Number.isInteger(c.retries) || c.retries < 0 || c.retries > 2) throw new Error('retries只能为0至2');
    if (!Number.isSafeInteger(c.filters.page) || c.filters.page < 1 ||
        !Number.isSafeInteger(c.filters.pageSize) || c.filters.pageSize < 1) throw new Error('需明确列表页码和页大小');
    c.listUrl ??= BASE_LIST;
    const u = new URL(c.listUrl);
    if (u.origin !== 'https://fxg.jinritemai.com' || u.pathname !== '/after_sale/pc/list') throw new Error('非预期售后查询地址');
    for (const key of ['orderIds','afterSaleIds']) {
      c[key] ??= [];
      if (!Array.isArray(c[key]) || c[key].some(x => typeof x !== 'string' || !/^\d+$/.test(x)))
        throw new Error(`${key} 必须是字符串编号数组`);
    }
    return c;
  }
  async function collect(config, deps = {}) {
    const c = validateConfig(config);
    const request = deps.fetch || root.fetch?.bind(root);
    const now = deps.now || (() => performance.now());
    const wall = deps.wall || (() => Date.now());
    const pause = deps.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
    // The single-file sink is injected. File selection is outside the timed run.
    const save = deps.save || (c.fileHandle && (async value => {
      const w = await c.fileHandle.createWritable();
      try { await w.write(JSON.stringify(value, null, 2)); await w.close(); }
      catch (e) { try { await w.abort(); } catch (_) {} throw e; }
    }));
    if (!request || !save) throw new Error('需提供 fetch 和保存函数或文件句柄');
    const start = now(), epoch = deps.chatEndTime ?? wall();
    const data = {schema_version: 1, captured_at: new Date(epoch).toISOString(),
      scope: {description: c.scopeDescription, filters: c.filters, order_ids: c.orderIds,
        after_sale_ids: c.afterSaleIds, max_records: c.maxRecords, max_list_pages: c.maxListPages},
      chat_scope: '对应买家跨订单历史；start_time=0，截止本次采集开始时刻；受平台历史保留范围限制',
      records: [], errors: [], warnings: [], list_pages: [], status: 'running',
      stop_reason: null, list_exhausted: false, selection_complete: false};
    const runtime = {list_ms: 0, save_ms: 0, request_count: 0, retry_count: 0, request_wait_ms: 0, total_ms: 0};
    async function checkpoint() {
      data.runtime = {...runtime, elapsed_before_save_ms: now() - start};
      const t = now(); await save(data); runtime.save_ms += now() - t;
    }
    let lastRequestStart = null;
    async function json(url, body) {
      const endpoint = new URL(url);
      for (let attempt = 0; ; attempt++) {
        let httpStatus = null;
        const wait = lastRequestStart === null ? 0 : Math.max(0, c.requestIntervalMs - (now() - lastRequestStart));
        if (wait > 0) { await pause(wait); runtime.request_wait_ms += wait; }
        lastRequestStart = now();
        const controller = new AbortController(), timer = setTimeout(() => controller.abort(), c.timeoutMs);
        try {
          runtime.request_count++;
          const response = await request(url, {method: body === undefined ? 'GET' : 'POST',
            credentials: 'include', signal: controller.signal,
            ...(body === undefined ? {} : {headers: {'Content-Type':'application/json'}, body: JSON.stringify(body)})});
          httpStatus = response.status;
          if (!response.ok) {
            const e = new Error(`HTTP ${response.status} ${new URL(url).pathname}`);
            e.retryable = response.status >= 500; throw e;
          }
          const j = await response.json();
          if (j.code !== 0 || !j.data) {
            const error = new Error(`接口返回异常 ${String(j.code)} ${new URL(url).pathname}`);
            error.businessCode = j.code;
            throw error;
          }
          return j;
        } catch (e) {
          e.request = {origin: endpoint.origin, path: endpoint.pathname,
            page_origin: root.location?.origin ?? null, http_status: httpStatus,
            attempt: attempt + 1, timeout: controller.signal.aborted,
            business_code: e.businessCode ?? null,
            category: e.businessCode === 11001 ? 'rate_limit' : controller.signal.aborted ? 'timeout' : httpStatus === null ? 'transport'
              : httpStatus >= 400 ? 'http' : 'response', error_name: e.name};
          const transient = e.retryable || e.name === 'AbortError' ||
            (httpStatus === null && e instanceof TypeError);
          if (!transient || attempt >= c.retries) throw e;
          runtime.retry_count++; await pause(500 * (attempt + 1));
        } finally { clearTimeout(timer); }
      }
    }
    const seenSales = new Set(), foundOrders = new Set(), foundSales = new Set();
    let activeOrder = null, activeSale = null, activeStage = 'list';
    let partial = null;
    const observed = (endpoint, extra = {}) => ({endpoint, observed_at: new Date(wall()).toISOString(), ...extra});
    async function savePartial() {
      if (partial && deps.savePartial) {
        const t = now();
        await deps.savePartial(partial);
        runtime.save_ms += now() - t;
      }
    }
    async function resolveBuyer(order, afterSaleId) {
      if (c.buyerSource === 'precheck_uid') {
        activeStage = 'buyer_precheck';
        const checked = await json(PRECHECK, {after_sale_operation:'im_contact_user',
          order_id:order, after_sale_id:afterSaleId});
        const hit = checked.data.hit_data;
        if (hit?.hit_action !== 'jump' || typeof hit.jump_url !== 'string') throw new Error('售后预检查未提供买家关联');
        const link = new URL(hit.jump_url);
        const identity = {
          target_origin_matches:link.origin === 'https://im.jinritemai.com',
          target_path_matches:link.pathname === '/pc_seller_v2/main/workspace',
          order_matches:link.searchParams.get('fromOrder') === order,
          order_id_present:Boolean(link.searchParams.get('fromOrder')),
          order_parameter_count:link.searchParams.getAll('fromOrder').length,
          buyer_parameter_count:link.searchParams.getAll('otherSideId').length,
          buyer_id_present:Boolean(link.searchParams.get('otherSideId'))
        };
        const validTarget = identity.target_origin_matches && identity.target_path_matches &&
          identity.order_parameter_count === 1 && identity.order_id_present &&
          identity.buyer_parameter_count === 1 && identity.buyer_id_present;
        let lookupOrder = order, relation;
        if (validTarget && !identity.order_matches) {
          activeStage = 'buyer_order_relation';
          const proof = await json(c.listUrl, {...c.filters, page:1, search_id:afterSaleId});
          if (!Array.isArray(proof.data.items)) throw new Error('订单关系查询响应结构变化');
          const exact = proof.data.items.filter(item => item.after_sale_info?.after_sale_id === afterSaleId);
          const raw = exact[0];
          identity.exact_after_sale_rows = exact.length;
          identity.saved_order_matches_live = exact.length === 1 && raw.after_sale_info.related_id === order;
          identity.shop_order_matches_link = exact.length === 1 &&
            typeof raw.order_info?.shop_order_id === 'string' &&
            raw.order_info.shop_order_id === link.searchParams.get('fromOrder');
          if (identity.saved_order_matches_live && identity.shop_order_matches_link) {
            lookupOrder = raw.order_info.shop_order_id;
            relation = observed(BASE_LIST, {after_sale_id:afterSaleId, order_id:order,
              lookup_order_id:lookupOrder, requested_order_field:'after_sale_info.related_id',
              lookup_order_field:'order_info.shop_order_id', exact_after_sale_rows:1});
          }
        }
        if (!validTarget || (!identity.order_matches && !relation)) {
          const error = new Error('售后预检查关联与目标订单不符');
          error.responseShape = identity;
          error.recordSpecific = Boolean(validTarget && !identity.order_matches);
          throw error;
        }
        // Read the identifier only. Never navigate the link or invoke contact/createConversation.
        const precheckSource = observed(PRECHECK, {order_id:order, after_sale_id:afterSaleId});
        activeStage = 'buyer_uid';
        const converted = await json(PIGEON + PATH.uid + QUERY +
          '&user_id=' + encodeURIComponent(link.searchParams.get('otherSideId')) + '&from_order=' + encodeURIComponent(lookupOrder));
        if (typeof converted.data.security_user_id !== 'string' || !converted.data.security_user_id)
          throw new Error('买家标识转换响应结构变化');
        return {user:{security_user_id:converted.data.security_user_id},
          source:observed(PATH.uid, {order_id:order, precheck:precheckSource,
            ...(relation ? {order_relation:relation} : {})})};
      }
      if (c.buyerSource === 'user_search') {
        const search = await json(PIGEON + PATH.buyer + QUERY,
          {keyword: order, user_search_type: 3, online_after_key:'', offline_after_key:''});
        const candidates = search.data.contact_search_result?.user_search_data_list;
        if (!Array.isArray(candidates)) throw new Error('买家搜索响应结构变化：user_search_data_list缺失');
        const matches = candidates.filter(x => x.user_search_data_ext?.order_id === order);
        if (matches.length !== 1) throw new Error(`订单买家匹配非唯一：${order}`);
        return {user: matches[0].user_search_info, source: observed(PATH.buyer, {order_id: order})};
      }
      const matches = [], seen = new Set(), pages = [];
      let total;
      for (let page = 1; page <= c.maxHistoryReportPages; page++) {
        const size = c.historyReportFilters.size;
        const report = await json(PIGEON + PATH.history + '?PIGEON_BIZ_TYPE=2&_pms=1',
          {...c.historyReportFilters, page, content: order});
        if (!Array.isArray(report.data) || !Number.isSafeInteger(report.total) || report.total < 0 ||
            report.page !== page || report.size !== size)
          throw new Error('历史会话报表响应结构变化');
        if (total !== undefined && total !== report.total) throw new Error('历史会话报表总数变化，需重新核验');
        total = report.total;
        if (report.data.length !== Math.min(size, Math.max(0, total - (page - 1) * size)))
          throw new Error('历史会话报表分页数量不一致');
        for (const record of report.data) {
          if (!record?.conversationId || (record.order_id_list != null && !Array.isArray(record.order_id_list)))
            throw new Error('历史会话报表关联字段缺失');
          if (seen.has(record.conversationId)) throw new Error('历史会话报表分页重复');
          seen.add(record.conversationId);
          if (record.order_id_list?.includes(order)) matches.push(record);
        }
        pages.push({page, count: report.data.length, total});
        if (page * size >= total) break;
        if (page === c.maxHistoryReportPages) throw new Error('历史会话报表达到分页上限');
      }
      const ids = new Set(matches.map(record => record.security_userId));
      if (matches.some(record => !record.security_userId)) throw new Error('历史会话报表买家标识缺失');
      if (ids.size !== 1) throw new Error(`订单买家匹配非唯一：${order}（历史会话报表）`);
      matches.sort((a,b) => Number(b.conversationEndTime) - Number(a.conversationEndTime));
      const match = matches[0];
      const source = observed(PATH.history, {order_id: order,
        start_time: c.historyReportFilters.startTime, end_time: c.historyReportFilters.endTime,
        pages, exact_conversations: matches.length, pagination_finished: true});
      if (deps.buyerKey) source.conversation_keys = await Promise.all(matches.map(record => deps.buyerKey(record.conversationId)));
      return {user: {security_user_id: match.security_userId, user_name: match.userName}, source};
    }
    try {
      outer: for (let offset = 0; offset < (deps.fixedRows ? 1 : c.maxListPages); offset++) {
        activeStage = 'list'; activeOrder = null; activeSale = null;
        const page = c.filters.page + offset, t = now();
        let items = deps.fixedRows, hasMore;
        if (!items) {
          const j = await json(c.listUrl, {...c.filters, page});
          runtime.list_ms += now() - t;
          if (!Array.isArray(j.data.items)) throw new Error('售后列表items缺失');
          hasMore = j.data.has_more;
          const stamp = {page, count: j.data.items.length, total_at_query: j.total ?? j.data.total ?? null,
            has_more: hasMore ?? null, captured_at: new Date(wall()).toISOString()};
          data.list_pages.push(stamp);
          items = j.data.items.map(item => ({
            after_sale_id: String(item.after_sale_info?.after_sale_id || ''),
            order_id: String(item.after_sale_info?.related_id || ''),
            aftersale: saleData(item), page
          }));
          if (deps.saveListPage) {
            const saveStart = now();
            await deps.saveListPage(stamp, items);
            runtime.save_ms += now() - saveStart;
          }
          if (deps.listOnly) {
            if (hasMore === false || !items.length) {
              data.list_exhausted = true; data.stop_reason = 'list_exhausted'; break;
            }
            continue;
          }
        }
        let newRows = 0;
        for (const item of items) {
          const {after_sale_id: id, order_id: order} = item;
          if (!id || !order) throw new Error('售后编号或订单编号缺失');
          if (seenSales.has(id)) continue;
          seenSales.add(id); newRows++;
          if (c.orderIds.length && !c.orderIds.includes(order)) continue;
          if (c.afterSaleIds.length && !c.afterSaleIds.includes(id)) continue;
          activeOrder = order; activeSale = id; activeStage = 'buyer';
          partial = {order_id: order, after_sale_id: id, source_page: item.page, aftersale: item.aftersale,
            sources: {aftersale: item.sources?.aftersale ?? {
              endpoint: BASE_LIST, saved_scope: Boolean(deps.fixedRows), source_page: item.page
            }}};
          const begin = now(), timing = {};
          let step = now();
          const {user, source: mappingSource} = await resolveBuyer(order, id);
          if (!user?.security_user_id || (c.buyerSource !== 'precheck_uid' && !user.user_name))
            throw new Error(`买家资料缺失：${order}`);
          if (deps.buyerKey) partial.buyer_key = await deps.buyerKey(user.security_user_id);
          partial.sources.buyer_mapping = mappingSource;
          timing.buyer_ms = now() - step;
          await savePartial();
          activeStage = 'chat';
          step = now();
          const all = [], pages = [], cursors = new Set(); let cursor, more = true;
          for (let n = 0; more && n < c.maxMessagePages; n++) {
            const body = {keyword:'', start_time:0, end_time:epoch, limit:50,
              message_search_type:1, searchFrom:'history', security_user_id:user.security_user_id};
            if (cursor !== undefined) body.cursor = cursor;
            const pt = now(), chat = await json(PIGEON + PATH.chat + QUERY, body);
            // Observed platform representation of a terminal empty page. Missing
            // fields or null on a nonterminal page remain errors.
            const terminalNull = chat.data.chats === null && chat.data.has_more === false;
            const pageChats = terminalNull ? [] : chat.data.chats;
            if (!Array.isArray(pageChats) || typeof chat.data.has_more !== 'boolean') {
              const error = new Error('聊天分页结构变化');
              const type = value => value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
              error.responseShape = {chats:type(chat.data.chats),has_more:type(chat.data.has_more),cursor:type(chat.data.cursor)};
              throw error;
            }
            all.push(...pageChats);
            pages.push({count: pageChats.length, ms: now()-pt, has_more: chat.data.has_more,
              ...(terminalNull ? {terminal_null:true} : {})});
            more = chat.data.has_more;
            const progress = normalizeMessages(all);
            Object.assign(partial, {messages: progress.messages, chat_pages: pages.slice(),
              raw_message_count: all.length, excluded: progress.excluded, warnings: progress.warnings});
            partial.sources.messages = observed(PATH.chat, {start_time: 0, end_time: epoch,
              pages: pages.length, pagination_finished: !more, empty_for_query: !more && all.length === 0});
            await savePartial();
            if (more) {
              if (chat.data.cursor == null || chat.data.cursor === '') throw new Error('聊天缺少下一页游标');
              const key = JSON.stringify(chat.data.cursor);
              if (cursors.has(key)) throw new Error('聊天游标重复');
              cursors.add(key); cursor = chat.data.cursor;
            }
          }
          if (more) throw new Error('聊天达到分页上限，不能标记完整');
          timing.chat_ms = now() - step; step = now();
          const normalized = normalizeMessages(all);
          const chatNormalizeMs = now() - step; step = now();
          Object.assign(partial, {messages: normalized.messages, chat_pages: pages,
            raw_message_count: all.length, excluded: normalized.excluded, warnings: normalized.warnings});
          activeStage = 'profile';
          const latest = all.slice().sort((a,b) => Number(b.message_body.create_time)-Number(a.message_body.create_time))
            .find(x => x.message_body.ext?.talk_id && x.message_body.ext.talk_id !== '0');
          const talk = latest?.message_body.ext.talk_id;
          const profile = await json(PIGEON + PATH.profile + QUERY + '&security_user_id=' + encodeURIComponent(user.security_user_id)
            + (talk ? '&talk_id=' + encodeURIComponent(talk) : ''));
          timing.profile_ms = now() - step; step = now();
          partial.profile = profileData(user, profile.data);
          partial.sources.profile = observed(PATH.profile, {has_latest_talk_id: Boolean(talk),
            talk_context:talk ? 'latest_message' : all.length === 0 ? 'no_messages_in_query' : 'unavailable'});
          await savePartial();
          if (!user.user_name) {
            activeStage = 'nickname';
            const nicknameStart = now();
            const info = await json(PIGEON + PATH.nickname + QUERY + '&security_uids=' + encodeURIComponent(user.security_user_id));
            if (!Array.isArray(info.data)) throw new Error('用户基础资料响应结构变化');
            const exact = info.data.filter(record => record?.security_id === user.security_user_id);
            if (exact.length !== 1 || typeof exact[0].screen_name !== 'string' || !exact[0].screen_name.trim())
              throw new Error('用户昵称缺失或身份不匹配');
            partial.profile.nickname = exact[0].screen_name;
            partial.sources.nickname = observed(PATH.nickname, {identity_field:'security_id'});
            timing.nickname_ms = now() - nicknameStart;
            step = now();
          }
          activeStage = 'normalize';
          const r = {...partial, timing};
          if (!talk && all.length > 0) r.warnings.push({reason:'未取得最近会话参数，来访渠道需核对'});
          timing.normalize_ms = chatNormalizeMs + now() - step; timing.total_ms = now() - begin;
          data.records.push(r); foundOrders.add(order); foundSales.add(id);
          partial = null;
          activeStage = 'save';
          await checkpoint();
          if (data.records.length >= c.maxRecords) { data.stop_reason = 'record_limit'; break outer; }
        }
        if (items.length && !newRows) throw new Error('列表页重复，已停止防止空转');
        if (hasMore === false || !items.length) {
          data.list_exhausted = true; data.stop_reason = 'list_exhausted'; break;
        }
      }
      data.stop_reason ||= 'page_limit';
      data.missing_order_ids = c.orderIds.filter(x => !foundOrders.has(x));
      data.missing_after_sale_ids = c.afterSaleIds.filter(x => !foundSales.has(x));
      data.selection_complete = !data.missing_order_ids.length && !data.missing_after_sale_ids.length;
      data.status = data.records.some(x => x.warnings.length) || !data.selection_complete ? 'needs_review' : 'collected';
    } catch (e) {
      data.status = 'partial'; data.stop_reason = 'error';
      data.errors.push({message: String(e.message), order_id: activeOrder, after_sale_id: activeSale,
        stage: activeStage, completed_records: data.records.length, request: e.request ?? null,
        response_shape:e.responseShape ?? null, record_specific:e.recordSpecific ?? false});
      if (partial) data.partial_record = partial;
    }
    await checkpoint(); runtime.total_ms = now() - start;
    // The last disk file has all data and elapsed_before_save_ms; precise close timing
    // is returned separately because it cannot be known before its own write closes.
    return {data, runtime};
  }
  async function chooseOutput(suggestedName = 'douyin-aftersale.json') {
    return root.showSaveFilePicker({suggestedName, startIn:'downloads',
      types:[{description:'JSON', accept:{'application/json':['.json']}}]});
  }
  const api = {collect, chooseOutput, estimateReturns, normalizeMessages, profileData, validateConfig};
  root.DouyinAfterSale = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(globalThis);
