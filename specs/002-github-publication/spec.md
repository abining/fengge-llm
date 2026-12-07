# GitHub 开源发布与 Cloudflare 迁移

## Overview

将当前已迁入的 Fengge Chat 源码安全开源，并通过 GitHub Actions 提供持续集成；另建完全独立的 Cloudflare 实现仓库，使用 Cloudflare 托管前端、应用 API、结构化数据和私有音频对象。Cloudflare 版不得复用或触碰现有服务器、生产 PostgreSQL、密钥、用户数据库或未授权人物素材。

## Scope

- 原项目仓库作为 Docker/PostgreSQL 参考实现，提供可审查源码、开发说明、CI 和依赖安全检查。
- Cloudflare 新仓库实现可运行的 Workers + Static Assets + D1 + R2 MVP，保留邮箱认证、AI 对话、私有音频、积分流水/价格快照及管理端的产品边界。
- Cloudflare 版启用明确的占位 provider 与安全配置校验；不得复制现存 API 凭据、邮箱地址、生产域名、音色 ID、数据库或本人会话数据。
- 只有取得授权的自有/可再分发头像与声音样本才能进入公开仓库。未核实素材以通用占位素材替代。

## Acceptance criteria

1. 原仓库历史和当前 index 中无 `.env`、本地 SQLite/备份/音频、`node_modules`、构建缓存、浏览器 trace、生产截图/声音样本及可识别生产凭据。
2. 原仓库含明确开源许可证、贡献/配置说明与 CI；CI 能安装锁定依赖、执行单测和生产构建，密钥由 GitHub Secrets 提供且无默认生产发布。
3. 原站人格、图片、声音/音色标识仅在有充分再分发授权时保留；否则公开仓库使用通用虚构人格及原创/可再分发素材。
4. Cloudflare 仓库由独立的 git remote/repository 管理，含自己的 Spec Kit 规格、Wrangler 配置、D1 migrations、R2 binding、CI 与部署文档；不得成为原仓库子目录式共享 Git 历史。
5. Cloudflare 运行适配器为官方支持的 Workers 方案；存储适合用途：D1 持久化业务数据，R2 私有保存音频，Static Assets 托管 SPA。用户私有音频必须经过授权 API 访问或短期签名 URL。
6. Cloudflare 的注册/登录、对话、计费预留/结算/回滚与充值回调具备并发安全、幂等和可测试性；不能将 D1 batch 误作支持交互式 BEGIN/SAVEPOINT 的事务。
7. PR CI 覆盖静态资产构建、D1 本地 migration/关键业务测试、Worker 预览；生产发布只在 main 且配置完成后执行，secret 不进入 Git。
8. GitHub 上原版仓库与 Cloudflare 仓库分别存在、仓库权限/可见性符合开源意图、默认分支 CI 通过；Cloudflare 部署 URL 可健康访问，测试账户可完成关键流程。
9. 如果 Cloudflare API 令牌、账户绑定、合法授权素材或 GitHub/Cf 访问不足，明确阻塞点；不得静默切换服务或将未经授权资产发布。

## User stories

### US1 安全发布参考源码
开发者可克隆原仓库，在本地按说明启动和运行测试；公开内容不泄漏运营数据或凭据。

### US2 GitHub CI
每次 Pull Request 自动运行测试、构建和安全基础检查；合并后产生可审查结果。

### US3 独立 Cloudflare 版本
运营者能在独立仓库维护 Workers 版，并使用 Cloudflare D1 与 R2 完成核心聊天/计费流程。

### US4 持续部署
合并至主分支后，GitHub Actions 通过最小权限凭证将 Cloudflare 版发布到测试/生产环境，部署结果可回滚且不变更旧服务器。
