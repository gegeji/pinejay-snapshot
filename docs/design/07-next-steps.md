---
title: 接下来读什么
summary: 入门到这里结束。公开快照只附带 01–07 入门章，这里列出继续阅读代码与配置的入口。
section: guide
---

# 接下来读什么

公开快照只包含入门 01–07 章，不包含完整的内部模块参考章节。入门讲的是系统做什么、各部分怎样配合；如果想继续了解某个模块的具体实现、参数或配置方式，可以直接从下面的代码入口读起。

## 我想上手和配置

| 想做的事 | 去哪里 |
| --- | --- |
| 了解整体用法与运行方式 | 仓库根目录 `README.md`、安装脚本 `setup.sh` 与 `setup/` |
| 查看环境变量与配置样例 | `.env.example`、`config-examples/` |
| 管理话题、会话与角色 | 命令行入口 `bin/ncl` 与 `src/extensions/cli/` |
| 查看 Web 面板前端 | `web/src/` |

## 我想看具体功能实现

| 功能 | 代码入口 |
| --- | --- |
| 消息渠道与路由 | `src/core/channels/`、`src/core/router/` |
| 隔离、容器与模型接入 | `src/core/container/`、`container/agent-runner/`、`src/shared/providers/` |
| 日记（Chronicle） | `src/extensions/chronicle/`、`groups/chronicle_compiler/` |
| 课程与学习系统 | `src/extensions/learning/`、`config/learning-domains/` |
| 订阅摘要与邮件 | `src/extensions/feeds/`、`src/extensions/email/` |
| 定时任务与跨会话回顾 | `src/extensions/scheduling/`、`src/extensions/hermes/` |
| 天气预警与交互式组件 | `src/extensions/weather-alerts/`、`src/extensions/widget-renderer/` |

## 我想看架构与边界

| 主题 | 位置 |
| --- | --- |
| 分层与模块依赖清单 | `architecture/ownership.json` |
| 扩展挂点与宿主生命周期 | `src/core/extension-runtime/`、`src/shared/host-lifecycle/` |
| 数据存储与备份 | `src/shared/storage/` |
