# 企微投票交互卡（ask_user 与审批的原生卡片）

- 日期：2026-12-06
- 相关：企微智能机器人模板卡片官方 schema（developer.work.weixin.qq.com/document/path/101032）；IM 平台能力表（`src/shared/im-platforms.js`）

## 为什么

企微渠道原来把带按钮的交互文本整段塞进 `text_notice` 的 `main_title.title`，企微窄屏对标题只显示约 13 个字就省略，而 `text_notice` 根本不渲染任何交互字段（`button_selection` 被服务端静默丢弃）；改用 `button_interaction` 时按钮横排一行、每个只剩约 4 个字。结果是：用户在手机上既看不到问题全文，也没有可用的选项控件，审批卡更是看不到要批的是什么。

实测约束（全部在真机验证过）：

- `text_notice` 不渲染交互字段；`button_interaction + button_selection` 单独下发返回 40016 "invalid button size"。
- `vote_interaction` 官方支持 `checkbox`（`mode` 0=单选 1=多选、`option_list[].is_checked` 默认选中）+ `submit_button`，回调以 `selected_items` 回传选项 id，是智能机器人上唯一可用的选择题控件。
- 回调事件字段扁平地落在 `body.event` 上，判别字段叫 `eventtype`（无下划线），没有嵌套的 `template_card_event` 对象。
- 选项每项只渲染一行（约 14 个字）自带省略号，永不换行；`main_title.desc`（建议 ≤160 字）按段渲染，是放置事实信息的官方字段；`sub_title_text` 在 vote_interaction 上被服务端丢弃。

## 已定的行为

### 卡片形态

- 带按钮的交互文本最后一段改为 `vote_interaction` 卡：`checkbox`（`question_key: 'choice'`，模式随 `multiSelect` 取 0/1，选项 id 沿用按钮 data 载荷 `q:<qid>:<index>` / `a:<id>:…`）+ `submit_button`（`key: 'submit'`，文案「提交」，置灰后「已提交」）。
- 标题/描述拆分：首个冒号前（≤14 字）作为 `main_title.title`（问候头），其余事实进 `main_title.desc`；实现把 desc 预算定为 **60 个码点**（超出按码点截断加 `…`；官方建议 ≤160 字只是宽松上限，取舍是让最关键的事实先显示在卡上并同时触发前置明细）。审批卡的 desc 先是缩短后的主参数（取自 `detail.code` 的主参数原样，路径形取末两段），再拼 `｜` 分隔的工具与原因（以及 `detail.text`/`detail.code` 的剩余正文，已展示短路径时剩余正文里相同的命令/路径不再重复；"escalate sandbox to …" 是机制文案不是人工理由，剥掉）；问题卡的 desc 为问题行。冒号超出标题预算时回退为整段文本，不做固定偏移截断。
- 选项文案与 id 上限 **120 UTF-8 字节**（网关硬限 128 字节；官方"建议 ≤11 字"是软建议，但纯中文 60 字即 180 字节会被拒收）——按码点截断，不劈开代理对。
- 问题内容超卡（任一选项 >14 字、desc >24 字、选项超过 20 个、desc 被截断，或正文出现超出"头+问题"骨架的长行）时，卡前先发一条普通 markdown 明细（完整问题+选项全文，markdown 可自由换行）；**审批卡 desc 被截断或原文超长时同样前置明细**——破坏性命令必须在批准前可读。短内容零变化。明细为尽力而为：卡片段重试时可能重复一条。
- `sub_title_text` 在 vote_interaction 上被服务端丢弃，不下发。
- 提交事件先交核心鉴权与受理（内存操作，远小于企微 5 秒窗口）；**仅受理成功**后用同一 `req_id` 发 `aibot_respond_update_msg`：卡片置灰（`disable: true`）并用 `is_checked` 保留勾选态。未受理（未配对者、过期卡、受理抛错）不动卡片——群聊中旁人点击不再能把卡置灰给所有人。

### 回传

- `selected_items` 的选项 id 合成一个动作：多选为 `q:<qid>:i1,i2`，核心侧按逗号拆分（严格 `/^\d+$/` 过滤 + Set 去重，空段/非数字段不会经 `Number('') === 0` 误选首项）后整组作答；`selected_items` 优先于 `event_key`（提交按钮的 key 也走 `event_key`，不能遮蔽真实选择）。
- 多选题只在声明了 `multiPickButtons` 的平台（目前企微）下发按钮卡；其余按钮平台保持数字回复路径（其多选 in-range 检查本就接受多选）。
- 置灰注册表按 200 条封顶（淘汰最旧）；条目随卡片生命周期存在（无时间过期，置灰成功后移除），并镜像到连接运行时（`env.runtime.wecomCardRegistry`），重启/重连后按快照重建原卡（含 `pendingGrey` 的待重试选择）。`stop()` 清空内存与待重试状态，但保留持久化快照供下一次连接恢复。

### 作用域

- 只影响企微渠道的卡片渲染与回传；桌面端、其他 IM 渠道除"多选题不再下发按钮卡"（原为 undefined，行为不变）外无变化。
