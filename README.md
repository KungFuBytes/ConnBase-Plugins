# ConnBase Plugins

[ConnBase](https://github.com/KungFuBytes/ConnBase) 的官方免费开源连接器和工具插件。项目使用 MIT 许可证，第三方组件遵循各自的许可证。

[GitHub](https://github.com/KungFuBytes/ConnBase-Plugins) · [Gitee](https://gitee.com/chaolemen/connbase-plugins)
## 使用插件

在下表选择需要的插件，下载发行附件中的 .cbp 文件。核对同一发行页的 SHA-256，在 ConnBase 中打开「扩展中心 → 导入本地插件」，检查权限、版本、依赖后确认。Windows 新配置会安装客户端随附的插件。更新连接器前请断开对应连接和隧道。

MySQL 连接器提供 mysql.binlog.read 能力，Binlog 需要匹配的 MySQL 连接和相应权限。工具不会从项目代码中读取用户的连接信息。达梦仅提供适配器源码，不分发厂商驱动。

| 插件 | 标识 | 下载 |
|---|---|---|
| [ClickHouse](connectors/clickhouse/README.md) | drivers.clickhouse | [GitHub](https://github.com/KungFuBytes/ConnBase-Plugins/releases/tag/drivers.clickhouse-v2.0.2) · [Gitee](https://gitee.com/chaolemen/connbase-plugins/releases/tag/drivers.clickhouse-v2.0.2) |
| [Elastic](connectors/elasticsearch/README.md) | drivers.elasticsearch | [GitHub](https://github.com/KungFuBytes/ConnBase-Plugins/releases/tag/drivers.elasticsearch-v2.0.2) · [Gitee](https://gitee.com/chaolemen/connbase-plugins/releases/tag/drivers.elasticsearch-v2.0.2) |
| [人大金仓](connectors/kingbase/README.md) | drivers.kingbase | [GitHub](https://github.com/KungFuBytes/ConnBase-Plugins/releases/tag/drivers.kingbase-v2.0.2) · [Gitee](https://gitee.com/chaolemen/connbase-plugins/releases/tag/drivers.kingbase-v2.0.2) |
| [Mongo](connectors/mongodb/README.md) | drivers.mongodb | [GitHub](https://github.com/KungFuBytes/ConnBase-Plugins/releases/tag/drivers.mongodb-v2.0.1) · [Gitee](https://gitee.com/chaolemen/connbase-plugins/releases/tag/drivers.mongodb-v2.0.1) |
| [MSSQL](connectors/mssql/README.md) | drivers.mssql | [GitHub](https://github.com/KungFuBytes/ConnBase-Plugins/releases/tag/drivers.mssql-v2.0.2) · [Gitee](https://gitee.com/chaolemen/connbase-plugins/releases/tag/drivers.mssql-v2.0.2) |
| [MySQL](connectors/mysql/README.md) | drivers.mysql | [GitHub](https://github.com/KungFuBytes/ConnBase-Plugins/releases/tag/drivers.mysql-v2.1.2) · [Gitee](https://gitee.com/chaolemen/connbase-plugins/releases/tag/drivers.mysql-v2.1.2) |
| [OceanBase](connectors/oceanbase/README.md) | drivers.oceanbase | [GitHub](https://github.com/KungFuBytes/ConnBase-Plugins/releases/tag/drivers.oceanbase-v2.0.2) · [Gitee](https://gitee.com/chaolemen/connbase-plugins/releases/tag/drivers.oceanbase-v2.0.2) |
| [openGauss](connectors/opengauss/README.md) | drivers.opengauss | [GitHub](https://github.com/KungFuBytes/ConnBase-Plugins/releases/tag/drivers.opengauss-v2.0.2) · [Gitee](https://gitee.com/chaolemen/connbase-plugins/releases/tag/drivers.opengauss-v2.0.2) |
| [Postgres](connectors/postgresql/README.md) | drivers.postgresql | [GitHub](https://github.com/KungFuBytes/ConnBase-Plugins/releases/tag/drivers.postgresql-v2.0.2) · [Gitee](https://gitee.com/chaolemen/connbase-plugins/releases/tag/drivers.postgresql-v2.0.2) |
| [Redis](connectors/redis/README.md) | drivers.redis | [GitHub](https://github.com/KungFuBytes/ConnBase-Plugins/releases/tag/drivers.redis-v2.0.2) · [Gitee](https://gitee.com/chaolemen/connbase-plugins/releases/tag/drivers.redis-v2.0.2) |
| [SQLite](connectors/sqlite/README.md) | drivers.sqlite | [GitHub](https://github.com/KungFuBytes/ConnBase-Plugins/releases/tag/drivers.sqlite-v2.0.2) · [Gitee](https://gitee.com/chaolemen/connbase-plugins/releases/tag/drivers.sqlite-v2.0.2) |
| [SSH/SFTP](connectors/ssh/README.md) | drivers.ssh | [GitHub](https://github.com/KungFuBytes/ConnBase-Plugins/releases/tag/drivers.ssh-v2.0.1) · [Gitee](https://gitee.com/chaolemen/connbase-plugins/releases/tag/drivers.ssh-v2.0.1) |
| [Base64 编解码](tools/base64/README.md) | tools.base64 | [GitHub](https://github.com/KungFuBytes/ConnBase-Plugins/releases/tag/tools.base64-v2.0.2) · [Gitee](https://gitee.com/chaolemen/connbase-plugins/releases/tag/tools.base64-v2.0.2) |
| [Binlog 分析](tools/binlog/README.md) | tools.binlog | [GitHub](https://github.com/KungFuBytes/ConnBase-Plugins/releases/tag/tools.binlog-v2.0.1) · [Gitee](https://gitee.com/chaolemen/connbase-plugins/releases/tag/tools.binlog-v2.0.1) |
| [JSON 格式化](tools/json/README.md) | tools.json | [GitHub](https://github.com/KungFuBytes/ConnBase-Plugins/releases/tag/tools.json-v2.0.2) · [Gitee](https://gitee.com/chaolemen/connbase-plugins/releases/tag/tools.json-v2.0.2) |
| [URL 编解码](tools/url/README.md) | tools.url | [GitHub](https://github.com/KungFuBytes/ConnBase-Plugins/releases/tag/tools.url-v2.0.2) · [Gitee](https://gitee.com/chaolemen/connbase-plugins/releases/tag/tools.url-v2.0.2) |

## 开发

安装 Node.js 24、pnpm 12.29.0。首次准备时从客户端发行页获取锁定的 SDK 1.3.0，校验后解压到 sdk 目录。SDK 和插件产物不提交。项目不需要客户端源码、后台服务或真实数据库密码。

~~~sh
pnpm install --frozen-lockfile
pnpm setup:sdk
pnpm typecheck
pnpm test
pnpm build:plugins --only binlog
node sdk/cli.cjs check dist/binlog.cbp
~~~

- connectors 是连接器，drivers 是多种连接器共用的驱动，tools 是独立工具和共享面板。每个插件的 manifest.json、README.md 和 CHANGELOG.md 在自己的目录里。
- 使用 node sdk/cli.cjs init my-tool --panel 创建工具样例，参阅 sdk/MANIFEST.md 和 SDK 内的 templates。修改插件时同步更新版本、说明与测试。只支持 1.3 契约。最低客户端版本单独声明。
- 在 dev 上执行 pnpm changes origin/main HEAD 查看需发布的插件。共用驱动、面板和依赖变化也会检查受影响的版本。CI 在无签名密钥时验证连接器模块及工具构建。提交 PR 后由维护者同步同一提交的 dev-verify 并完成两端审核。
- 官方插件现阶段全部免费开源。向商城提交时请填写 GitHub 或 Gitee 的公开仓库根地址，建议两者都提供。审核员应核对许可证、对应标签的源码及发布包。请勿提交隐私信息或密钥。

## 维护者发布

1. 从测试通过并已合并的 main 取出发布提交。运行 pnpm changes 上次发布提交 HEAD 确定发布范围。首次可用 pnpm changes --all。正常情况下只发布有变化的插件。
2. 在受信任的机器中将 CONNBASE_SIGNING_KEY 指向仓库外与客户端匹配的驱动私钥。运行 pnpm build:plugins 和 node scripts/prepare-release.mjs。临时移除该环境变量后，用隔离的客户端配置验收。不得在外部贡献的 PR 中访问密钥。
3. 对选中的每个插件打独立标签，例如 drivers.mysql-v2.1.2。先将同一标签推送到两端，再在该标签的发行页上传 dist/mysql.cbp、dist/mysql.cbp.sha256 和 dist/THIRD-PARTY-NOTICES.txt。再分发时保留相应依赖的许可证。禁止覆盖同版本。验证匿名下载和内容摘要，更新首页下载链接。
4. 需要调整客户端随附版本时，单独向客户端 dev 提交 dist/bundled-plugins.lock.json 中选定的变更及子模块版本。客户端只采纳已验证的版本，插件更新无需同时发布客户端。商城提交须单独审核。
