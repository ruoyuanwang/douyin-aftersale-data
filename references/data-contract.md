# 接口与字段

以下来自 2026-11-30 原流程观察；重构版仍需在线复核，不能保证平台接口不变。

| 步骤 | 接口 | 范围 |
| --- | --- | --- |
| 售后列表 | POST `https://fxg.jinritemai.com/after_sale/pc/list` | 页面实际筛选和分页 |
| 买家映射 | POST `https://pigeon.jinritemai.com/backstage/conversation_search/user_fuzzy_search` | keyword=订单编号，user_search_type=3；返回订单号须唯一匹配 |
| 售后关联 | POST `https://fxg.jinritemai.com/shopuser/aftersale/operationPreCheck` | after_sale_operation 固定 im_contact_user，只检查并解析链接，不执行联系 |
| 买家标识转换 | GET `/backstage/queryOriginUid`（pigeon 域） | user_id=预检查 otherSideId，from_order=订单编号；返回 data.security_user_id |
| 昵称 | GET `/backstage/getuserinfo`（pigeon 域） | security_uids=买家标识；返回 data 数组中 security_id 精确匹配行的 screen_name |
| 报表关联买家 | POST `/backstage/fuzzySearchConversation`（pigeon 域） | 实际报表日期与筛选，content=订单编号；仅接受 order_id_list 精确包含订单的记录 |
| 聊天 | POST `/backstage/conversation_search/message_fuzzy_search`（pigeon 域） | 买家 security_user_id，start_time=0，截止运行开始，limit=50，message_search_type=1，searchFrom=history，按 cursor 翻页 |
| 顶部资料 | GET `/backstage/workstation/get_user_card`（pigeon 域） | 买家及最近消息的 talk_id，用于对齐来访渠道 |

Pigeon 附加已观察查询参数 `biz_type=4&PIGEON_BIZ_TYPE=2&_pms=1&device_platform=web&FUSION=true`。不是开放平台应用凭证；失败需检查真实请求，不猜签名、伪造凭证或无限重试。

## 订单预检查与标识转换

`buyerSource: 'precheck_uid'` 已由当前客户端代码、普通页面 fetch 和固定样本核验。预检查请求体为 `{after_sale_operation:'im_contact_user', order_id, after_sale_id}`，响应要求 `data.hit_data.hit_action === 'jump'`。只解析 `jump_url`，验证目标为 `https://im.jinritemai.com/pc_seller_v2/main/workspace` 且 `fromOrder` 等于目标订单，再取 `otherSideId`。不打开链接，不调用外层联系买家 handler；外层流程可能在没有会话时创建会话。

`otherSideId` 与飞鸽 `security_user_id` 属于不同标识，不能直接替换。GET queryOriginUid 携带 `user_id` 与 `from_order`，返回 `data.security_user_id`；原清单前3条已与旧检查点验证一致。get_user_card 不提供昵称，因此额外调用 getuserinfo：单值 `security_uids=<ID>`（客户端多值用逗号拼接，尚未实测批量）。严格以返回 `security_id` 等值匹配，不用明文 `id` 或昵称猜测。三类数据的完整记录必须包含昵称；昵称失败仍保留已成功的资料指标与聊天。

部分售后清单的 `related_id` 是子订单，预检查链接的 `fromOrder` 则是主订单。不能直接接受任意不同编号：仅在域、路径及两个参数均正常且唯一时，用已观察的列表查询 `search_id=该售后编号,page=1` 读取原始行。必须唯一命中同一售后编号，`after_sale_info.related_id` 等于原订单，且 `order_info.shop_order_id` 精确等于链接的 fromOrder，才以该主订单号做 UID 转换。原输出 order_id 不变，关联证据保存在 `sources.buyer_mapping.order_relation`。无法证明的订单差异只跳过该条并保留缺失；认证、传输和全局结构错误仍停止整轮。

这条路径跨商家与飞鸽两种页面来源。使用执行文档的 `page_bridge`，让请求在各自正常登录页面运行；不抽取 Cookie、不伪造 Origin、不关闭跨域保护。记录 `sources` 的端点、关联链、时间和聊天截止点，另计 `timing.nickname_ms`。

## 历史会话报表作为关联来源

2026-12-01 已用正常登录页面 fetch 验证原失败单，报表请求只需显式设置 `PIGEON_BIZ_TYPE=2&_pms=1`，其余动态参数由平台页面自动附加。不要复制签名值。

设置 `buyerSource: 'history_report'`，提供 `historyReportFilters`（页面实际请求体，保留日期及分类筛选）与 `maxHistoryReportPages`。请求强制以当前目标订单覆写 `content`，并从 page=1 开始。已观察 size=20、startTime/endTime 为毫秒。

响应根 `data` 是会话数组，`page/size/total` 位于根层。会话记录含 `security_userId`、`userName`、`conversationId` 及 `chats`，`order_id_list` 可缺省或为空，此时该行不提供订单关联，不视为全局结构错误。检查所有报表分页并确认精确匹配的记录只有一个买家，同一买家多次会话允许合并；分页重复、数量变化或截断不能作为完整映射。报表日期窗口只是关联线索，零匹配不等于不存在买家或聊天。

报表附带的 `chats` 只涵盖该会话，不能替代买家跨会话历史。collector 取得买家后仍独立调用历史消息和资料接口，使用固定 `chatEndTime`，保存各来源及查询窗口。该路线目前存在有聊天但报表无订单匹配的样本，应与其他可靠关联来源共同使用。

## 三类输出

1. `aftersale`：text_part 展示信息，申请时间、退款金额/邮费、件数、期限、标签、脱敏昵称及商品名称/规格/编码/付款金额/数量/标签。refund_amount、refund_post_amount、商品 pay_amount 保留接口单位**分**。订单及售后编号在记录顶层。
2. `profile`：昵称、会员状态/等级、新客标签、来源、店铺消费金额/次数/客单价、72h 回访、退货率、福袋、备注、会员消费金额/次数/客单价。带 `_yuan` 的金额已经转元。不采好评率。
3. `messages`：时间、角色、类型、正文、卡片文字，内部 ID 用于去重。过滤图片/音频/视频及分配/关闭/浏览提示，不下载附件；卡片保留 textContent 等文字。卡片解析失败必须提示。

聊天是对应买家跨订单历史，可能涉及多个订单；talk_id 是平台会话参数，不是订单号。只承诺本次查询及平台保留范围内数据，不能称终身历史或当前订单专属聊天。

2026-12-01 在线确认合法终止空页为业务码0、`data.chats === null` 且 `data.has_more === false`。仅该组合归一化成空数组，保留 `chat_pages[].terminal_null`；不能将缺省 chats、缺省 has_more 或 has_more=true 的 null 当成功。零原始消息记录标记 `sources.messages.empty_for_query=true`，表示固定查询窗口内无记录，并非采集缺失或终身没有聊天。此时不存在可供对齐的 talk_id，资料仍独立取得，并注明 `sources.profile.talk_context='no_messages_in_query'`；非空聊天缺少 talk_id 时继续保留核验警告。

## 退货次数推算

`return_count_estimated = round(消费次数 * p / (100-p))`；p 为百分数50，而非0.5。依赖消费次数代表未退消费次数、统计口径一致的前提；必须标明推算，非平台直接统计。

- 消费1次、50% → 推算退货1次；消费5次、16.67% → 1次；消费4次、20% → 1次。
- 缺失/“-”/100%、无效输入、0次消费却正退货率 → null并记录原因。
- 当前 UI 将原始 refund_rate=0 显示为“-”，不能据此推算0次。
- 比例四舍五入、更新延迟、统计窗口和部分退款可能影响结果。

一行对应一个售后编号，不一定独立订单；同一买家可能出现多次，当前没有跨行缓存。selection_complete 仅表示指定编号都找到，未指定编号时不能拿它证明全量。结合 stop_reason、list_exhausted 和完成数量判断。
