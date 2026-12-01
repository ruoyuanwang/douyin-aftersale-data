const allowedEndpoints = new Map([
  ['https://fxg.jinritemai.com/after_sale/pc/list', 'POST'],
  ['https://pigeon.jinritemai.com/backstage/conversation_search/user_fuzzy_search', 'POST'],
  ['https://pigeon.jinritemai.com/backstage/conversation_search/message_fuzzy_search', 'POST'],
  ['https://pigeon.jinritemai.com/backstage/workstation/get_user_card', 'GET']
]);

export function createSessionFetch(cookieProvider, options = {}) {
  const transport = options.fetch ?? globalThis.fetch;
  const interval = options.minimumIntervalMs ?? 3000;
  if (!Number.isSafeInteger(interval) || interval < 0) throw new Error('无效请求间隔');
  let previousStart = null;
  let queue = Promise.resolve();
  return function sessionFetch(input, init = {}) {
    const execute = async () => {
      const url = new URL(input);
      const method = (init.method ?? 'GET').toUpperCase();
      if (url.username || url.password ||
          allowedEndpoints.get(url.origin + url.pathname) !== method) {
        throw new Error('拒绝非授权只读端点');
      }
      const wait = previousStart === null ? 0 : Math.max(0, interval - (performance.now() - previousStart));
      if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
      init.signal?.throwIfAborted();
      const cookies = await cookieProvider(url.href);
      if (!Array.isArray(cookies) || cookies.length === 0) throw new Error('目标接口缺少可用会话 Cookie');
      const headers = new Headers(init.headers);
      headers.set('Cookie', cookies.slice().sort((a, b) => (b.path?.length ?? 0) - (a.path?.length ?? 0))
        .map(cookie => `${cookie.name}=${cookie.value}`).join('; '));
      previousStart = performance.now();
      return transport(url.href, {...init, headers, redirect: 'error'});
    };
    const result = queue.then(execute);
    queue = result.then(() => undefined, () => undefined);
    return result;
  };
}
