# 项目规则

遵守 `.specify/memory/constitution.md`；本轮按全局 `spec-kit-project` 与 `risk-tiered-delegation` 执行。当前 feature 见 `.specify/feature.json`。

- 不格式化，不做类型检查，不自动 Git commit。
- 最多 3 个 worker，禁止 worker 再派任务，文件归属见 coordination.md。
- 生产仅 PostgreSQL 新建项目专用 database；不修改/删除其他业务库，不重启共享数据库。
- 密钥不进入源码、前端、镜像或输出；只有负责人操作服务器、浏览器和生产数据库。
- 保护既有数据和用户改动；旧 SQLite 保留备份，迁移只导入新库。
