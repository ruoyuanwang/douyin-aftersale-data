# 抖店售后数据采集 Skill

供 Codex 等具备工具执行能力的助手使用，只读采集抖店售后、买家资料和历史文字聊天，并导出 Excel。

## 功能

- 引导登录、核对店铺，按当前筛选、日期范围或指定编号采集。
- 小样本验证、请求限速、固定清单、断点续采和完整性验收。
- 导出售后信息、买家资料、聊天明细、商品明细四张表。
- Excel 数据行统一白底，长编号按文本保存，超长聊天分段保留。

数据通过接口获取，浏览器提供正常登录环境和页面请求执行能力，无需逐单点击，也无需开放平台开发者账号。

## 安装与使用

需要 **Node.js 20+、Python 3.9+**，以及支持已登录页面脚本执行的浏览器工具。已验证适配为 [ego-browser](https://lite.ego.app/)，需单独安装。采集和导出脚本不需要额外 npm/pip 包。

下载后，将整个目录命名为 `douyin-aftersale-data`，放入 Codex 技能目录（默认 `~/.codex/skills/`，自定义 CODEX_HOME 时使用其 `skills` 子目录），或直接告诉助手该目录的位置。

对助手说：

> 使用 $douyin-aftersale-data，检查环境并引导我登录，采集当前售后筛选前 20 条，完成后导出 Excel。

首次使用需要登录自己的店铺并验证小样本。密码、验证码在正常浏览器页面输入，不发到聊天中。

详细步骤见 [登录与范围引导](references/onboarding.md)、[执行说明](references/execution.md) 和 [字段约定](references/data-contract.md)。已有合并 JSON 时，可直接本地导出，无需再次登录。

## 本地检查

在本目录执行；Windows 可按实际安装用 `python` 或 `py -3` 替代 `python3`：

```bash
python3 scripts/doctor.py
node --test scripts/test_collector.cjs scripts/test_workflow.mjs
python3 scripts/test_export_xlsx.py
```

测试使用虚构数据，不访问商家后台。

## 数据范围

聊天为固定截止时间前平台可返回的买家跨订单历史，不包含媒体、OCR、语音转写和已排除的系统提示；退货次数标明为推算。内部接口可能变化，固定清单验收通过不等于全店动态分页绝无遗漏。

本项目不包含账号凭据或真实店铺数据。请把运行输出保存在项目外，仅采集自己有权访问的数据；脚本不执行退款、发消息或修改业务状态。
