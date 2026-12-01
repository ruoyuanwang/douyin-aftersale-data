# 可迁移执行流程

所有命令都相对于本 skill 根目录；实际运行使用当前绝对路径。采集需要 Node.js 20+ 和受支持的已登录页面执行能力；离线 Excel 只需要 Python 3.9+。不依赖额外 npm/pip 包。

## 1. 创建本次范围

先按 [onboarding.md](onboarding.md) 核实店铺和范围，取得售后列表 `/after_sale/pc/list` 的实际请求体，只保留业务字段。让助手写出本次配置，核心结构如下（标识和参数均从当前环境填入，不直接运行示意变量）：

```js
const scope = {
  store: verifiedStoreName,
  scopeDescription: readableScope,
  filters: observedListRequestBody,
  maxRecords: requestedLimit,
  maxListPages: authorizedPageLimit,
  // 只有要求精确数量时设置 expectedRecords: requestedCount
  orderIds: [], afterSaleIds: [],
  chatEndTime: Date.now(),
  buyerSource: 'precheck_uid',
  requestIntervalMs: 1000,
  retries: 0, timeoutMs: 15000, maxMessagePages: 500
};
```

chatEndTime 只在初始化时选定一次，后续不更新。用户要求更早截止时转换到相应毫秒值。编号必须字符串。指定订单号可能对应多个售后；maxRecords 太小会截断目标，不能把“找到每个订单一个售后”说成“这些订单所有售后”。

```bash
node scripts/init_run.mjs 本次配置.json 本次输出目录
```

该脚本验证参数和敏感字段，拒绝覆盖已有范围。日期字段仍需助手根据真实页面验证，脚本不能自行理解平台字段语义。输出目录宜放在 skill 目录之外，以便安全分享技能包。

## 2. 取得两个已登录页面

优先读取当前 ego-browser 的指南并用其明确支持的 API 创建/选择 taskSpace 与页面。商家页 origin 应为 `https://fxg.jinritemai.com`，飞鸽页 origin 应为 `https://im.jinritemai.com`。不要复制别人实验中的 spaceId 或 pageId。

`page_transport.mjs` 把售后列表及预检查交给商家页，把标识转换、聊天、资料、昵称交给飞鸽页。内部使用页面 fetch、credentials=include 和超时，不读取 Cookie、不伪造请求来源；仅允许已列出的只读端点。接口响应返回本地 Node 整理。

## 3. 运行 sample → list → enrich

ego-browser 适配器是 `scripts/run_fixed_scope.mjs`。它不是普通 shell CLI：在工具支持的 Node.js 环境中执行，前置本次配置，然后拼接该文件内容。准备代码示例：

```js
const runConfig = {
  skillDir: absoluteSkillDirectory,
  output: absoluteRunDirectory,
  verifiedStore: verifiedStoreName,
  spaceId: currentSpaceId,
  merchantPageId: currentMerchantPageId,
  pageId: currentFlypigeonPageId,
  phase: 'sample'
};
// 将此声明与 run_fixed_scope.mjs 全文交给当前浏览器工具的 Node.js 执行入口。
```

工具 API 不同但明确支持同等页面执行能力时，可以直接在它的 Node 宿主中调用：

```js
const {runWorkflow} = await import(pathToFileURL(absoluteWorkflowFile).href);
const result = await runWorkflow(
  {output: absoluteRunDirectory, verifiedStore: verifiedStoreName, phase: 'sample'},
  {merchant: merchantPageObject, flypigeon: flypigeonPageObject}
);
```

`pathToFileURL` 来自 `node:url`，两个页面对象必须是真实工具提供且允许使用的 evaluate 对象。不要为缺少该能力的工具虚构 API。采集本身不通过 DOM 点击订单。

三个阶段：

1. **sample**：读取第一张实际列表页，在授权范围内选择最多 3 条，验证买家映射、资料、昵称和聊天终止，保存在线样本。正常返回 `status:'verified'`。如果第一页没有指定编号，可返回 `no_matching_sample`，随后仅扫描授权列表；真正补采前先采样目标记录。
2. **list**：保留列表页，按售后号去重、核对订单一致性、应用编号和数量限制，保存固定清单。达到 maxRecords、全部指定售后号、列表终止或页数上限时停下。仅指定订单号时继续扫描授权窗口，因为同一订单可能有多条售后。选择排除量单独记录，不能与漏采混淆。指定编号仍缺失时暂停并说明，不继续 enrich。
3. **enrich**：检查完整检查点，仅查询缺失/无效/有警告记录，每批最多 20 条但内部仍串行。可以设置 `maxPendingRecords:20` 先验证一批，不改变整份清单的验收分母。前序没有目标样本时首次 enrich 最多验证 3 条并返回 `sample_only:true`；这些样本通过后可再次 enrich 继续，已有全量授权无需重复索要许可。

重新调用阶段前检查返回结果及 `最近运行.json`。认证、限流、传输、全局结构异常停止整轮；已证明只影响单条的映射差异保留缺失后可处理后续条目。记录警告仍阻止整体验收。

## 4. 恢复、锁和计时

恢复使用原目录、相同店铺和原范围，再调用 enrich。`运行绑定.json` 对范围做摘要，范围变更会拒绝混写；确需改变范围时新建目录。对于旧版无绑定目录，首次恢复会建立绑定，因此助手还需核对原清单、来源记录和截止点。

`.collection.lock` 防止重复运行，正常退出自动删除。残留锁只能在核实原任务已经结束后移除；不要通过删锁并发抢跑。文件采用临时写入后重命名。完整记录与部分检查点分开，部分聊天不会作为已完成；恢复会重采未完成记录，不承诺从中间聊天游标续接。

每次运行摘要包含总耗时、保存耗时、每批 runtime，每条记录 timing 包含买家关联、聊天、资料、昵称与整理时间。恢复会覆盖“最近运行.json”，需要长期累计审计时在下一轮前将该摘要复制到输出目录的独立历史文件；不要把它混入分享包。采集时间与浏览器准备、登录、修复和导出时间分别报告。不能沿用其他账号的测速结论。

## 5. 验收与 Excel

```bash
node scripts/audit_fixed_scope.mjs 本次输出目录
node scripts/export_fixed_scope.mjs 本次输出目录
python3 scripts/export_xlsx.py 本次输出目录/三类数据合并.json 本次输出目录/售后数据.xlsx
```

第一步返回码 2 表示未完整，不能继续当完整结果交付。导出器也会重新验收；警告、分页异常、编号/买家冲突、缺失目标、超出聊天截止时间都会阻止完整导出。没有记录且真实列表明确结束可验收为空结果；若 expectedRecords>0 则仍不能满足精确数量。

Excel 导出器仅本地读取 JSON，通过标准 OOXML 写出 XLSX，不需要本机私有渲染库。它检查验收数量、ID、聊天分页和截止点，导出后重新解包逐格比对，另存 `.验收.json`。每条售后金额仅在售后信息出现一次；多个商品拆到商品明细。长编号和以 `=` 开头的聊天都写成文本，不能变成科学计数值或公式。金额从接口分转元，profile 的 `_yuan` 字段不重复转换；空值保留。超长聊天按相同消息 ID 分段，正文和卡片文字各自按分段顺序拼接；无法写入 XML 的控制字符显示为 `\uXXXX`，不静默丢弃。其他字段超出 Excel 限额则明确报错。超出行数限制时要求缩小/拆分任务，不截掉尾部。

默认统一白色数据行、表头底色、冻结前 5 行与关联列、筛选和按内容估算行高。Excel 行高有上限，极长文字可能需要在编辑栏查看；完整文本仍在单元格/后续分段和原 JSON 中。

## 可选与历史路线

`history_report` 可作为另一个经过核实的订单关联来源，需要实际报表条件；覆盖不足时不能把无匹配当无买家。`user_search` 是旧入口，曾出现跨域和 11001 错误，不作为新任务默认路径。

`session_fetch.mjs` 是可选、实验性的独立 HTTP 适配器，仍保留旧四端点白名单，没有在线验证新版完整链路。只有当前用户授权、工具明确允许会话接口且凭据仅内存传递时才评估；不能直接将它替换为默认已验证实现。过去有一次测试在 Cookie API 被拒绝时停止，已认证请求没有发出；这不证明服务端拒绝所有独立 HTTP 客户端。纯 HTTP 路径不影响默认 page_bridge 的可用性。
