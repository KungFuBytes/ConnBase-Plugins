# ConnBase Plugins

为 [ConnBase](https://github.com/KungFuBytes/ConnBase) 提供免费开源的连接器、工具和[数据工作台](workbenches/data)。连接器管理数据库会话，工具按声明的权限读取数据，工作台提供查询、表格、终端和数据迁移界面。主项目使用 MIT 许可，第三方组件按各自许可证分发。

[GitHub 源码](https://github.com/KungFuBytes/ConnBase-Plugins) · [Gitee 源码](https://gitee.com/chaolemen/connbase-plugins) · [Windows 下载与安装](https://github.com/KungFuBytes/ConnBase/releases/tag/v2.0.0-beta.5) · [国内下载](https://gitee.com/chaolemen/connbase/releases/tag/v2.0.0-beta.5)

## 我要装哪些扩展？

| 任务 | 需要安装 |
| --- | --- |
| 格式化 JSON 或处理 Base64、URL | 对应的工具 `.cbp`，无需数据库 |
| 连接数据库并运行 SQL | 匹配的数据工作台 `.cbw` 和相应连接器 `.cbp` |
| 分析 MySQL Binlog | 数据工作台、MySQL 连接器、Binlog 分析工具，绑定有读取权限的 MySQL 连接 |

Windows 轻量版按需安装。在客户端的「扩展中心」选择「安装数据工作台」，载入和安装包同一发行版的 `.cbw`，保存工作后重启。普通插件在「官方目录」选择，也可从下表下载 `.cbp` 和摘要，核对 SHA-256 后「导入本地插件」。更新连接器前请先断开相关连接和隧道。

## 连接器与工具

Binlog 分析依赖 `mysql.binlog.read`，使用前会校验连接器、服务器日志状态和读取权限。达梦仅提供适配器源码，不分发厂商驱动。

| 插件 | 标识 | 下载 |
|---|---|---|
| [ClickHouse](connectors/clickhouse/README.md) | drivers.clickhouse | [GitHub](https://github.com/KungFuBytes/ConnBase-Plugins/releases/tag/drivers.clickhouse-v2.0.2) · [Gitee](https://gitee.com/chaolemen/connbase-plugins/releases/tag/drivers.clickhouse-v2.0.2) |
| [Elastic](connectors/elasticsearch/README.md) | drivers.elasticsearch | [GitHub](https://github.com/KungFuBytes/ConnBase-Plugins/releases/tag/drivers.elasticsearch-v2.0.2) · [Gitee](https://gitee.com/chaolemen/connbase-plugins/releases/tag/drivers.elasticsearch-v2.0.2) |
| [人大金仓](connectors/kingbase/README.md) | drivers.kingbase | [GitHub](https://github.com/KungFuBytes/ConnBase-Plugins/releases/tag/drivers.kingbase-v2.0.24) · [Gitee](https://gitee.com/chaolemen/connbase-plugins/releases/tag/drivers.kingbase-v2.0.24) |
| [Mongo](connectors/mongodb/README.md) | drivers.mongodb | [GitHub](https://github.com/KungFuBytes/ConnBase-Plugins/releases/tag/drivers.mongodb-v2.0.1) · [Gitee](https://gitee.com/chaolemen/connbase-plugins/releases/tag/drivers.mongodb-v2.0.1) |
| [MSSQL](connectors/mssql/README.md) | drivers.mssql | [GitHub](https://github.com/KungFuBytes/ConnBase-Plugins/releases/tag/drivers.mssql-v2.0.5) · [Gitee](https://gitee.com/chaolemen/connbase-plugins/releases/tag/drivers.mssql-v2.0.5) |
| [MySQL](connectors/mysql/README.md) | drivers.mysql | [GitHub](https://github.com/KungFuBytes/ConnBase-Plugins/releases/tag/drivers.mysql-v2.1.26) · [Gitee](https://gitee.com/chaolemen/connbase-plugins/releases/tag/drivers.mysql-v2.1.26) |
| [OceanBase](connectors/oceanbase/README.md) | drivers.oceanbase | [GitHub](https://github.com/KungFuBytes/ConnBase-Plugins/releases/tag/drivers.oceanbase-v2.0.26) · [Gitee](https://gitee.com/chaolemen/connbase-plugins/releases/tag/drivers.oceanbase-v2.0.26) |
| [openGauss](connectors/opengauss/README.md) | drivers.opengauss | [GitHub](https://github.com/KungFuBytes/ConnBase-Plugins/releases/tag/drivers.opengauss-v2.0.24) · [Gitee](https://gitee.com/chaolemen/connbase-plugins/releases/tag/drivers.opengauss-v2.0.24) |
| [Postgres](connectors/postgresql/README.md) | drivers.postgresql | [GitHub](https://github.com/KungFuBytes/ConnBase-Plugins/releases/tag/drivers.postgresql-v2.0.24) · [Gitee](https://gitee.com/chaolemen/connbase-plugins/releases/tag/drivers.postgresql-v2.0.24) |
| [Redis](connectors/redis/README.md) | drivers.redis | [GitHub](https://github.com/KungFuBytes/ConnBase-Plugins/releases/tag/drivers.redis-v2.0.2) · [Gitee](https://gitee.com/chaolemen/connbase-plugins/releases/tag/drivers.redis-v2.0.2) |
| [SQLite](connectors/sqlite/README.md) | drivers.sqlite | [GitHub](https://github.com/KungFuBytes/ConnBase-Plugins/releases/tag/drivers.sqlite-v2.0.23) · [Gitee](https://gitee.com/chaolemen/connbase-plugins/releases/tag/drivers.sqlite-v2.0.23) |
| [SSH/SFTP](connectors/ssh/README.md) | drivers.ssh | [GitHub](https://github.com/KungFuBytes/ConnBase-Plugins/releases/tag/drivers.ssh-v2.0.2) · [Gitee](https://gitee.com/chaolemen/connbase-plugins/releases/tag/drivers.ssh-v2.0.2) |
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

### SQL 参数绑定

MySQL、OceanBase、PostgreSQL、人大金仓、openGauss、SQLite 和 MSSQL 声明 `sql.bound-query`。客户端将命名参数编译为驱动占位符，再调用 `adapter.capabilities['sql.bound-query'](sql, values, database?, signal?)`。每处引用对应一个值，结果为 `Promise<QueryExecutionResponse>`。不要把值拼接到 SQL 中。参数校验失败会拒绝调用，服务端错误会隐藏可能带有数据的详情。

| 连接器 | 占位符 | 执行方式 |
|---|---|---|
| MySQL、OceanBase | `?` | mysql2 的 `execute` |
| PostgreSQL、人大金仓、openGauss | `$1`、`$2` 顺序递增 | pg 的 `query({text, values})` |
| SQLite | `?` | sql.js 的 `prepare`，布尔值转为 1 或 0 |
| MSSQL | `@cb1`、`@cb2` 顺序递增 | `Request.input`，仅支持简单单表查询和写入 |

每次最多传入 1024 个文本、安全整数、有限小数、布尔值或 null。单个文本最多 16384 个 UTF-16 代码单元，禁止空字符和孤立代理项。SQL 与参数数组的 JSON 文本合计最多 4 MiB（UTF-8）。仅接受单条语句，不能通过参数指定表名或列名。支持手动事务的连接器还提供 `executeBound(sql, values, signal?)`，只允许简单单表语句，校验或执行失败时停止事务并尝试回滚。

SQLite 在执行前和分批返回行时响应取消，无法打断正在运行的单次同步 `step()`。SQLite 的独立写入需要先结束 SQL 事务并清理临时对象、附加库。SQL 编辑器在存在临时对象或附加库时保留内存中的会话并提示文件尚未保存。

### 按来源创建空表

开发版 MySQL 2.1.24、PostgreSQL 2.0.22 和 SQLite 2.0.22 实现 `sql.schema-create`。按原序保留列、可选主键、常量及指定日期时间默认值、普通索引、唯一键和普通外键。创建前核实名称可用，创建后回读完整定义和零行结果。不会复制行数据。遇到其他计算表达式、触发器、特殊索引或无法核实的属性会停止预览。

每张表都要传 `foreignKeys` 数组，最多 32 项。每项只含 `name`、`columns`、`table`、`references`、`onDelete`、`onUpdate`。父表限定在同一库与 Schema，要求引用完整的主键或唯一键。部署时由宿主按表对改写父表名，先创建父表。自引用可在表内声明。创建请求必须携带 `parents` 数组，按首次引用顺序列出每个外部父表的名称、身份和定义，不含自引用。无相应内容均传空数组。

创建请求的每个父表必须标明来源。新建父表传 `{kind:"created",table,identity,definition}`，取自本次创建回执，核实仍为空表。已明确选中的既有父表传 `{kind:"existing",table,identity,revision,definition}`。使用 `action:"reference"` 以只读操作核对目标父表和引用权限，返回 `kind:"reference"` 的身份、修订及定义快照，允许父表已有数据。创建子表前重新核实父表证据和完整键序。无 `kind` 的父表证明无效。禁止修改已有父表。数据传输单独审批。

驱动核对父表及约束后再执行建表。SQLite 在文件副本中做完整性检查，PostgreSQL 在同一事务中对父表持有排他锁，MySQL 核对引用权限、外键重名和外键检查状态，隐式提交前后分别回读父表。拒绝跨库和可延迟约束。

成组创建互相引用的空表需要目标端另行提供 `sql.schema-cycle`。MySQL 2.1.22、PostgreSQL 2.0.20、SQLite 2.0.20 可写连接支持。在同一库和 Schema 内，一组 2 至 8 张表，连同组外父表最多 8 张。组内成员必须能沿外键互相到达。按审阅顺序提交完整定义、缺表证明与建表、索引、补加外键的 SQL。驱动独立生成并比对语句，拒绝拆组或替换。执行前再次核实组外父表。

SQLite 在建表时声明全部外键。PostgreSQL、MySQL 先建完组内空表，再逐表补加组内跨表外键。MySQL 的 [DDL 会隐式提交](https://dev.mysql.com/doc/refman/8.4/en/implicit-commit.html)，且 [ALTER TABLE 可能释放锁](https://dev.mysql.com/doc/refman/8.4/en/lock-tables.html)。每次补加前重新锁表和核验，出错后保留分步状态，先回读现场再决定修复方式。禁止关闭外键检查、自动删除已建表或盲目重试。

每列必填 `defaultValue`。没有默认值时传 `null`。数字、文本和布尔常量用 `{kind, value}` 表示，十进制值按字符串传递。当前日期和时间默认值用 `{"kind":"clock","value":"CURRENT_TIMESTAMP","precision":null}` 表示，精度省略时显式传 `null`。只按列类型和固定枚举生成 SQL，禁止照抄目录表达式或在预览中求值。带默认值的 SQL 只在预览中展示，避免将其写入审计日志。

- MySQL 在 `datetime` 和 `timestamp` 列上保留与列精度一致的 `CURRENT_TIMESTAMP`。仅当列有 `ON UPDATE CURRENT_TIMESTAMP` 时加 `updateClock: true`。核对目录和 `SHOW CREATE TABLE`，涉及 `timestamp` 时要求两端都启用 `explicit_defaults_for_timestamp`。
- PostgreSQL 支持 `CURRENT_DATE`、`CURRENT_TIME`、`LOCALTIME`、`CURRENT_TIMESTAMP`、`LOCALTIMESTAMP` 以及时间戳列的 `now()` 和 `transaction_timestamp()`。保留列和默认值各自的精度及列的时区类型。两项函数由驱动限定在 `pg_catalog`。
- SQLite 按原始 DDL 和列目录区分 `CURRENT_DATE`、`CURRENT_TIME`、`CURRENT_TIMESTAMP` 和同名字符串，不接受带参数的函数。

MySQL 目标必须启用 `STRICT_TRANS_TABLES` 或 `STRICT_ALL_TABLES`，同时启用 `innodb_strict_mode`。否则非唯一索引有可能在建表时被截短。驱动核验预览和执行各自使用的会话，不改服务器设置。

每表的 `indexes` 和 `uniqueConstraints` 合计最多 32 项，无相应内容传空数组。独立索引必须明确 `unique`。同时违反多个唯一键时，索引顺序可能改变更新命中的行。

- MySQL 将 `UNIQUE KEY` 和 `KEY` 放在建表语句内，`indexSql` 为空数组。唯一键沿用 `SHOW CREATE TABLE` 顺序，普通索引随后按名排列。
- PostgreSQL 在表内声明唯一约束，按名排列独立索引，在同一事务中逐条创建和核验。
- SQLite 在表内声明唯一约束。按名排列索引后保留普通索引的位置，剩余位置按来源 `PRAGMA index_list` 的 `seq` 降序依次填入独立唯一索引。在同一文件副本内核验，无法保持约束与主键顺序时拒绝预览。

PostgreSQL 两端使用不同 Schema、SQLite 两端使用独立文件，可避开同名索引冲突。

MySQL 2.1.13 在严格追加和合并时也会核实 `partial_revokes` 处于关闭状态。若无法确认目标触发器可见，请保留原权限设置并交由管理员核查。

- MySQL 只处理 InnoDB。保留表级字符集和排序规则，检查库级目录可见性及权限。无法确认[隐形主键](https://dev.mysql.com/doc/refman/8.4/en/create-table-gipks.html)可见或[部分撤权](https://dev.mysql.com/doc/refman/8.4/en/partial-revokes.html)未启用时停止。DDL 可能已提交，遇到结果未知应先回读，不能直接重试。
- PostgreSQL 在独立事务中复核目标 Schema、表、类型及主键索引名称。SQLite 限定 `main`，在副本上应用后复核再发布，已有外键引用目标名时拒绝创建。

### 多表一次提交

开发版 MySQL 2.1.23、PostgreSQL 2.0.21 和 SQLite 2.0.21 的可写连接提供 `sql.verified-batch`。同库、同 Schema 的 2 至 8 张目标表共用一次提交。可以先写一个部门，再写该部门的员工，最后写引用该员工的另一部门。全程保留外键检查。真正互相等待的新增行仍须先处理依赖。

先以 `{action:'inspect'}` 只读核对目标表，取得 64 位小写十六进制摘要。再以 `{action:'apply',digest,sourceRows,work,verified}` 提交。连接器在写事务中锁定全部目标表，重新核对每张表的实际身份和结构。即使表名和字段相同，表被重建后也须重新预检。SQLite 还核对主库的结构版本，同库其他表有结构变动也需重新预检。

`sourceRows` 必填，按确认顺序逐表列出预检的来源行数（含跳过与原值相同的行）。总计 1 至 10 万行。例如 `[0,1]` 表示第一张表照常锁定核对，仅第二张表传入 1 行。不传空批次，不能漏传、多传或省略零值。

客户端按需交错传入数据，每批 1 至 128 行。严格追加只插入。跳过、更新和新增或更新按主键先核对原值，再执行操作。每批写入后回读。工作回调须按顺序等待每一次写入，核对成功后才能提交。最后一批失败也会撤销前面各表未提交的修改。提交回执丢失时，先核对目标表，切勿直接重试。事务只覆盖目标表的行变更，自增编号和序列可能留有间隔。

- MySQL 要求 InnoDB 基表、启用外键检查和唯一性检查、能核实目标触发器。查询表身份需要 `PROCESS` 权限，目标表在 InnoDB 目录中须有可精确匹配的单一条目。含更新或新增或更新的表还需核实跨库级联与全局读取权限。权限不足时请保留现有权限，停止本次传输。
- PostgreSQL 锁定全部目标表后写入。行级安全、继承、分区、重写规则和触发器状态异常会阻止提交。
- SQLite 只用于独立的离线 UTF-8 主库，先结束 SQL 事务并关闭其他访问该文件的程序。驱动在私有副本中完成写入和外键检查，成功后替换原文件。

### 整表覆盖

开发版 MySQL 2.1.19、PostgreSQL 2.0.17 和 SQLite 2.0.17 在可写连接声明 `sql.verified-replace`。工具从另一个连接读取整张来源表，用主键映射并填满目标的全部列。每端最多 10 万行、100 万个单元格、32 MiB，拒绝空来源。目标有触发器、任一方向的外键、生成列或其他无法完整核对的属性时，操作会停止。MySQL 还需要能核实 InnoDB 表身份、跨库外键及触发器。核验权限不足时请保留现有权限，改用其他工作流。

MySQL、PostgreSQL 和 SQLite 还提供独立的 `sql.verified-delete`。只允许按完整主键提交经核对的目标独有记录，每次最多 500 行、8 MiB。整批验证原值，逐键删除并回读，任一冲突回滚。拒绝触发器、任一方向的外键或无法核实的表身份。

预览期间只读。提交前，连接器在目标事务或 SQLite 独立副本中重新读取表身份、结构和全部原行，交给客户端核对。确认后删除原行，分批写入并回读全部结果。任何一项不符都放弃本次写入。连接中断且无法确认提交结果时，先检查目标表再决定下一步。此操作不保存恢复副本，执行前请另行备份。

## 维护者发布

1. 从测试通过并已合并的 main 取出发布提交。运行 pnpm changes 上次发布提交 HEAD 确定发布范围。首次可用 pnpm changes --all。正常情况下只发布有变化的插件。
2. 在受信任的机器中将 CONNBASE_SIGNING_KEY 指向仓库外与客户端匹配的驱动私钥。运行 pnpm build:plugins 和 node scripts/prepare-release.mjs。临时移除该环境变量后，用隔离的客户端配置验收。不得在外部贡献的 PR 中访问密钥。
3. 对选中的每个插件打独立标签，例如 drivers.mysql-v2.1.2。先将同一标签推送到两端，再在该标签的发行页上传 dist/mysql.cbp、dist/mysql.cbp.sha256 和 dist/THIRD-PARTY-NOTICES.txt。再分发时保留相应依赖的许可证。禁止覆盖同版本。验证匿名下载和内容摘要，更新首页下载链接。
4. 需要调整客户端随附版本时，单独向客户端 dev 提交 dist/bundled-plugins.lock.json 中选定的变更及子模块版本。客户端只采纳已验证的版本，插件更新无需同时发布客户端。商城提交须单独审核。
