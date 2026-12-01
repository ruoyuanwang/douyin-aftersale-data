// Execute each read-only request in its normal logged-in page. No session credentials
// leave the browser: only the business response is returned to the local collector.
const endpoints = new Map([
  ['https://fxg.jinritemai.com/after_sale/pc/list', ['merchant', 'POST']],
  ['https://fxg.jinritemai.com/shopuser/aftersale/operationPreCheck', ['merchant', 'POST']],
  ...[
    ['/backstage/queryOriginUid', 'GET'],
    ['/backstage/getuserinfo', 'GET'],
    ['/backstage/fuzzySearchConversation', 'POST'],
    ['/backstage/conversation_search/user_fuzzy_search', 'POST'],
    ['/backstage/conversation_search/message_fuzzy_search', 'POST'],
    ['/backstage/workstation/get_user_card', 'GET']
  ].map(([path, method]) => ['https://pigeon.jinritemai.com' + path, ['flypigeon', method]])
]);

export function createPageFetch(pages, {timeoutMs = 15000} = {}) {
  return async (url, init = {}) => {
    const target = new URL(url);
    const rule = endpoints.get(target.origin + target.pathname);
    const method = init.method ?? 'GET';
    if (!rule || target.username || target.password || method !== rule[1])
      throw new Error('非授权页面只读请求');
    if (target.pathname.endsWith('/operationPreCheck') &&
        JSON.parse(init.body ?? '{}').after_sale_operation !== 'im_contact_user')
      throw new Error('只允许联系买家预检查，不执行联系动作');
    const page = pages[rule[0]];
    if (!page?.evaluate) throw new Error('缺少已登录的请求来源页面');
    if (init.signal?.aborted) throw new DOMException('请求已取消', 'AbortError');
    const result = await page.evaluate(async ({url, method, body, timeoutMs, expectedOrigin}) => {
      if (location.origin !== expectedOrigin) throw new Error('请求来源页面已改变');
      try {
        const response = await fetch(url, {method, credentials:'include', redirect:'error',
          signal:AbortSignal.timeout(timeoutMs),
          ...(body === undefined ? {} : {headers:{'Content-Type':'application/json'},body})});
        return {status:response.status, ok:response.ok, body:await response.text()};
      } catch (error) {
        return {error_name:['TypeError','TimeoutError','AbortError'].includes(error.name) ? error.name : 'Error'};
      }
    }, {url:target.href, method, body:init.body, timeoutMs,
      expectedOrigin:rule[0] === 'merchant' ? 'https://fxg.jinritemai.com' : 'https://im.jinritemai.com'});
    if (result.error_name) {
      if (result.error_name === 'TypeError') throw new TypeError('页面请求失败');
      if (['TimeoutError','AbortError'].includes(result.error_name)) throw new DOMException('页面请求超时或取消', 'AbortError');
      throw new Error('页面请求失败');
    }
    return {ok:result.ok, status:result.status, json:async () => JSON.parse(result.body)};
  };
}
