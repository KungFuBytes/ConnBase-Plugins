# 数据工作台

本目录在 ConnBase-Plugins 的 dev 分支维护数据库、终端和数据迁移的业务代码。主程序通过 `manifest.json` 中的 `backend`、`preload`、`views`、`connectionViews` 四个入口组合工作台。依赖宿主提供的连接、权限、存储和视图类型由 `@host` 引用。通用脚本和连接器仍使用 SDK 1.3 的 CBP 契约。

- `src/main/ipc/dataHandlers.ts` 负责 SQL、事务、表格编辑、文档与键值库、SSH 和数据迁移。
- `src/main/ipc/dataTools.ts` 负责在线和本地日志操作。
- `src/renderer/DataTab.tsx` 负责业务标签。连接树、对象菜单和对话框在 `src/renderer/components` 中。

工作台包含与主进程同级的原生权限。只允许当前客户端发行锁核验过的工作台。禁止把第三方来源的脚本作为工作台加载。打包和集成测试在使用本仓库固定提交的 ConnBase 项目执行。检查实际安装、撤权和权限边界后，再按两个仓库的 dev 到 main 流程发布。工作台版本与连接器版本分别管理。

工作台契约当前为 1.1。Windows 在构建时生成独立的 `.cbw`，内容为该版工作台与宿主的集成代码，不含 Node 或浏览器运行时。主进程、页面桥接、标签和连接动作一起启用。请通过扩展中心安装和移除，重启生效。
