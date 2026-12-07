# 部署与维护

本文提供通用部署说明，不含服务器地址或生产凭据。部署前请根据自己的环境填写配置并审查 Compose 文件。

## 本地运行

```sh
npm ci
npm run setup
npm run build
npm start
```

复制 `.env.example` 为 `.env`，按需设置 provider。不要将 `.env`、`data/`、音频、用户记录、trace 或访问日志提交到版本控制。

## 生产配置

生产模式要求 PostgreSQL、邮件服务和 HTTPS。将 `APP_MODE=production` 与 `APP_ORIGIN=https://your-domain.example` 配置为自己的服务值，并将反向代理设置为覆盖转发头。生产 Cookie 使用 Secure 属性；不要通过 HTTP 提供登录页面。provider 配置项见 `.env.example`。

Nginx 参考片段（需按自己的域名、TLS 和网络配置调整）：

```nginx
location / {
    proxy_pass http://127.0.0.1:4318;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_buffering off;
    proxy_read_timeout 180s;
    proxy_send_timeout 180s;
    client_max_body_size 1m;
}
```

健康检查为 `GET /api/health`。该接口不能证明模型、邮件和支付供应商可用。多实例部署前应评估数据库锁、任务恢复和会话行为。

## SQLite 演示数据备份

```sh
npm run backup
```

此命令只适用于 SQLite 演示数据。PostgreSQL 的备份与恢复应使用数据库服务提供的工具和经验证的操作流程。备份与恢复前先确认服务停止写入，并保留独立副本。

不得将 `.env`、`data/`、测试 trace 或访问日志公开为静态站点。Express 只公开 `dist/`，私有音频经过鉴权接口提供。
