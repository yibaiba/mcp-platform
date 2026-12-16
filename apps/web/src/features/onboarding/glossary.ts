/** In-app version of docs/glossary.md: the words the UI uses, and what they used to be called. */
export const glossary = [
  {
    term: '连接',
    meaning: '平台接入的一个 MCP 服务，保存地址或命令和凭证',
    was: 'MCP 连接、服务账号',
  },
  { term: '内置服务', meaning: '“添加连接”里预置的常用服务', was: '内置连接器' },
  {
    term: '运行位置',
    meaning: '平台服务器，或我的设备（通过设备连接器）；Pi 桥接是高级选项',
    was: '执行适配器、平台直连、平台主机',
  },
  {
    term: '连接方式',
    meaning: '远程地址（HTTP/SSE）、本地命令（stdio）、SSH 密钥远端命令（ssh-stdio）或内置 SFTP 文件传输',
    was: '传输协议、进程模式',
  },
  {
    term: '原生桌面端 / 设备连接器',
    meaning: '安装在个人电脑或服务器上的轻量 Go 客户端，主动外连平台（无需公网端口），支持扫描管理本机 17 款 IDE 的 MCP 与 Skills',
    was: 'Connector、设备代理',
  },
  {
    term: '内置 SFTP 文件传输',
    meaning: '平台内置的 SSH/SFTP MCP 服务（仅管理员可用），不执行远端 Shell，强制根目录白名单与默认只读，下载文件自动进入产物库',
    was: 'SSH 文件隧道',
  },
  {
    term: '智能发现 / Code Mode',
    meaning: '按需搜索工具以节省上下文 Token；Code Mode 额外允许模型在隔离 JS 沙箱中一次编排调用多个已授权工具并汇总结果',
    was: 'Smart Routing、渐进披露',
  },
  {
    term: 'Skills over MCP',
    meaning: '在 Agent 中勾选平台托管的 Skill 版本后，自动向外部 MCP 客户端暴露读取指南与附件的工具，无需本地安装',
    was: 'Skill 暴露',
  },
  {
    term: '锁定工具定义（防 Rug-Pull）',
    meaning: '记录已确认工具定义的哈希；若上游服务静默篡改描述或参数，自动拦截调用等待人工复核',
    was: 'Tool Pinning',
  },
  {
    term: '英文标识',
    meaning: '客户端里工具名的前缀：英文标识__工具名',
    was: '连接展示前缀',
  },
  {
    term: '角色',
    meaning: '管理员或普通用户；全新部署里第一个注册的账号是管理员，在账号菜单里可以看到',
    was: 'admin / member',
  },
  { term: 'Agent', meaning: '一组权限，客户端以它的身份接入', was: 'Agent 配置、Profile' },
  {
    term: 'Agent 详情',
    meaning: '能用的工具、编辑权限、接入客户端；其余在“高级”',
    was: '工作空间',
  },
  { term: '客户端配置（不含密钥）', meaning: '只含地址和密钥占位符的配置', was: '配置模板' },
  { term: '批量配置', meaning: '用声明文件批量创建连接和 Agent（高级）', was: '配置模板' },
  {
    term: '工具列表',
    meaning: '连接提供的工具；“刷新工具列表”重新读取',
    was: '工具目录、更新目录',
  },
  {
    term: '提示词与资源',
    meaning: 'MCP 的 Prompts、Resources 和平台内容',
    was: 'Prompts 与 Resources、内容库',
  },
  { term: '文件', meaning: '上传、工具产出或交接的文件', was: '产物' },
  { term: '扩展包（.mcpb）', meaning: 'MCPB 格式的打包服务', was: 'MCPB 扩展包、Bundle' },
  { term: '测试身份：我自己', meaning: '在“工具”页用你自己的权限测试', was: '管理账号' },
  { term: '服务授权', meaning: '在 GitHub、Google 等服务方登录并授权', was: '上游授权' },
  { term: '用我的账号凭证', meaning: '共享连接时让对方用你的凭证调用', was: '所有者凭证' },
] as const;
