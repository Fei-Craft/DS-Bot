# WeCom 流式反馈生命周期状态机 · 正式设计

日期：2026-12-09 ｜ 状态：设计评审中（未实施） ｜ 作者区域：perrypeng-peng
关联：PR #3418（真流式）· PR #3309（投票卡）· feature request #3432 · 工作区《昇腾专家bot部署与TopN问答记录方案.md》

---

## 1. 为什么需要状态机

流式功能 v3.1-v3.8 的八个版本增量修复已出现**每轮修一个症状引入一个新交互**的架构问题。八个版本的修复全部围绕同一个隐式状态（每 chat 的打字/占位流）展开，但该状态从未被显式建模——生命周期被绑在"第一条消息"上、账目跨 turn 污染、卡片事件不开流、重开占位在最终回答后误触发、看门狗与实际状态脱节。本设计将该隐式状态提升为**显式状态机**，每个已发现问题转化为一条设计约束（§8 逐项映射），新增行为必须在状态转移表中有明确定义。

## 2. 设计约束（已发现问题 → 约束编号）

| # | 已发现问题 | 约束 |
|---|---|---|
| C1 | 流生命周期曾绑"第一条消息"，多步长 turn 中途流死亡 | 流生命周期 = turn 生命周期（从入站消息到 turn 完成） |
| C2 | 明文回复不关流（P1-1） | 每条回复路径显式声明与流的关系 |
| C3 | 打字账目（lastAt/lastLen）跨 turn 污染 | turn 边界重置全部账目状态 |
| C4 | 卡片事件不开流（S5） | 事件触发的回答 turn 与消息触发的同构开流 |
| C5 | 重开占位在最终回答后误触发（悬挂→看门狗） | 重开仅在 turn 未完成时；最终回答 finish 后不再重开 |
| C6 | 看门狗误触发/漏触发 | 看门狗与状态转移联动（每次合法转移重置；仅悬挂态触发） |
| C7 | 20KB/频控/断线/req_id 轮换 | 每种的降级路径显式 |
| C8 | msgid/事件重放 | 入口去重 |
| C9 | 多聊天隔离 | 状态按 chatKey 隔离，禁止跨 chat 泄漏 |
| C10 | 首轮预热（模型层） | 文档化（不修，说明首条可能整段） |

## 3. 状态定义

每个 chat（chatKey）同时维护**至多一条流**。状态是流的阶段，不是消息的阶段。

| 状态 | 含义 | 客户端表现 | 进入条件 |
|---|---|---|---|
| `IDLE` | 无活跃流 | 无气泡 | 初始 / 上一流 CLOSED |
| `OPEN` | 占位帧已发，等待首条打字增量 | 气泡显示占位文案（"专家正在处理…"） | 占位帧（finish:false）发出 |
| `TYPING` | 打字帧持续，内容渐进生长 | 气泡内容原地生长 | 首条打字帧（finish:false, content=累积全文）发出 |
| `INTERIM` | 中间出站（明细/卡片/通知）已发，流暂停但未关闭 | 气泡保留最后内容；中间出站以独立帧呈现 | 同 turn 的 send 完成（final 除外） |
| `FINAL` | 终稿帧已发（finish:true） | 气泡变为最终答案（整段替换） | 终稿帧发出 |
| `CLOSED` | 流已收口（正常/异常/超时/轮换） | 气泡保留终态 | CLOSED 转移 |

**不变量**：
- I1：每 chat 同时至多一条非 CLOSED 流（跨 chat 禁止泄漏）。
- I2：同一 stream id 的 finish:true 之后不再有 finish:false（客户端按 finish 标志判定流结束）。
- I3：stream id 全局唯一、不复用（新流必新 id）。
- I4：账目（lastAt/lastLen/reqId）在 OPEN/TYPING 期间持续，进入 FINAL/CLOSED 后销毁。
- I5：所有状态转移必经 `transition()` 唯一入口（诊断日志在转移内发出，调用方不可绕过）。

## 4. 触发源清单

| 代号 | 触发源 | 方向 | 说明 |
|---|---|---|---|
| T-MSG | 入站消息（`aibot_msg_callback`） | 企微→桥 | turn 边界；携带新回调 req_id |
| T-EVENT | 卡片事件（`aibot_event_callback`） | 企微→桥 | S5：受理后开流 |
| T-DELTA | feed 增量（text-delta） | core→桥 | 模型生成的累积全文 |
| T-ATTEMPT | attempt 切换（start/end） | core→桥 | 工具调用产生的多段生成 |
| T-SEND-INTERIM | bot send（明细/卡片/通知） | core→桥 | 同 turn 中间出站 |
| T-SEND-FINAL | bot send（最终回答） | core→桥 | 终稿 |
| T-TURN-END | turn/end 事件 | core→桥 | turn 生命周期结束 |
| T-ABORT | 回合取消/异常 | core→桥 | 无终稿的终止 |
| T-WATCHDOG | 看门狗超时 | 桥内部 | 流悬挂检测 |
| T-RATE | 频控回执（45009/45011） | 企微网关 | 写入被拒 |
| T-CONN | 断线/重连/req_id 轮换 | 传输层 | 被动窗口失效 |
| T-CAP | 20KB 内容超限 | 桥内部 | 流帧内容上限 |

## 5. 转移表

以下每行定义一个合法转移：**当前状态 × 触发 → 新状态**，含前置条件（守卫）、动作、副作用、诊断日志字段。**未列出的组合 = 非法转移 = 记录诊断后维持原状态**（fail-silent for diagnostics, fail-safe for delivery）。

### 5.1 IDLE 状态

| 触发 | 守卫 | 动作 | 新状态 | 副作用/诊断 |
|---|---|---|---|---|
| T-MSG（新回调，非重放） | req_id 有效 | 发占位帧；创建流条目（id/reqId/账目清零）；挂看门狗 | OPEN | `diag{tag:"tr-open", chatKey, streamId, trigger:"msg", reqId}` |
| T-EVENT（受理成功） | req_id 有效 | 发占位帧；创建流条目；挂看门狗 | OPEN | `diag{tag:"tr-open", trigger:"event", reqId}` |
| T-EVENT（受理拒绝/未配对） | — | 无动作（不做占位） | IDLE | `diag{tag:"tr-reject", trigger:"event", reason}` |
| T-EVENT（重放 msgid） | — | 无动作（入口去重） | IDLE | `diag{tag:"tr-replay", msgid}` |
| T-DELTA | — | 无动作（无流可打字） | IDLE | `diag{tag:"tr-idle-delta"}` |
| T-SEND-* | — | 正常发送（markdown 分块/卡片），**无流参与** | IDLE | 现有行为 |
| T-TURN-END | — | 无动作 | IDLE | — |

### 5.2 OPEN 状态

| 触发 | 守卫 | 动作 | 新状态 | 副作用/诊断 |
|---|---|---|---|---|
| T-DELTA（首条增量） | — | 发打字帧（finish:false，content=累积全文，**锁内重读**）；重置看门狗 | TYPING | `diag{tag:"tr-typing", textLen}` |
| T-SEND-FINAL | 流 reqId 仍有效 | 发 finish:true（content=final 全文）；清看门狗 | CLOSED | `diag{tag:"tr-final", content_len, via:"stream"}` |
| T-SEND-FINAL（超 20KB） | — | 发 finish:true（content=安全截断前缀）；清看门狗；随后 chunk 循环重发全文 | CLOSED+分块 | `diag{tag:"tr-final-overflow", prefix_len}` |
| T-SEND-FINAL（reqId 失效） | — | 清流条目；chunk 循环重发全文（**降级**） | CLOSED | `diag{tag:"tr-final-degraded", reason:"reqid-rotated"}` |
| T-SEND-INTERIM | — | 正常发送中间出站（独立帧），流保持 | OPEN | `diag{tag:"tr-interim", kind}` |
| T-TURN-END | — | 发 finish:true（content=已生成 tail）；清看门狗 | CLOSED | `diag{tag:"tr-turnend-close", tail_len}` |
| T-ABORT | — | 发 finish:true（content=tail 或空）；清看门狗 | CLOSED | `diag{tag:"tr-abort-close"}` |
| T-WATCHDOG（120s） | — | 发 finish:true（content=失败文案）或主动 markdown；清看门狗 | CLOSED | `diag{tag:"tr-watchdog", streamId}` |
| T-RATE（45009/45011） | — | **流收口放弃**：清条目；该 chat 标记 throttled；**回退**：后续回复走 chunk 循环（占位+终稿降级） | CLOSED（降级） | `diag{tag:"tr-rate-limited"}` |
| T-CONN（断线/req_id 轮换） | — | 清条目；气泡停留（无 finish 通道） | CLOSED | `diag{tag:"tr-conn-lost"}` |
| T-CAP（20KB 单帧超限） | — | 停止打字帧（该流不再发 finish:false）；等 T-SEND-FINAL 的前缀收口 | TYPING（停更） | `diag{tag:"tr-cap-hit"}` |
| T-EVENT（重放 msgid） | — | 无动作（入口去重） | OPEN | `diag{tag:"tr-replay"}` |

### 5.3 TYPING 状态

| 触发 | 守卫 | 动作 | 新状态 | 副作用/诊断 |
|---|---|---|---|---|
| T-DELTA | 增量 ≥ min_delta 且 throttle 窗口开 | 发打字帧（finish:false，content=**锁内重读**的累积全文）；重置看门狗 | TYPING | `diag{tag:"tr-typing", textLen}` |
| T-DELTA | 增量 < min_delta 或 throttle 窗口未开 | 挂 120ms 延迟评估 timer（不打帧）；看门狗**不重置** | TYPING | `diag{tag:"tr-throttle", textLen}` |
| T-ATTEMPT（切换） | — | 账目重置（text/lastLen/lastAt 归零）；看门狗**不重置** | TYPING | `diag{tag:"tr-attempt-reset"}` |
| T-SEND-FINAL | — | 发 finish:true（content=final 全文）；清看门狗 | CLOSED | `diag{tag:"tr-final"}` |
| T-SEND-FINAL（超 20KB） | — | 发 finish:true（content=截断前缀）；清看门狗；chunk 循环重发全文 | CLOSED+分块 | `diag{tag:"tr-final-overflow"}` |
| T-SEND-FINAL（reqId 失效） | — | 清条目；chunk 循环（**降级**） | CLOSED | `diag{tag:"tr-final-degraded"}` |
| T-SEND-INTERIM | — | 正常发送中间出站（独立帧），流保持 | TYPING | `diag{tag:"tr-interim"}` |
| T-TURN-END | — | 发 finish:true（content=tail）；清看门狗 | CLOSED | `diag{tag:"tr-turnend-close"}` |
| T-ABORT | — | 同上（tail 收口） | CLOSED | `diag{tag:"tr-abort-close"}` |
| T-WATCHDOG | — | 同 OPEN 的 watchdog 转移 | CLOSED | `diag{tag:"tr-watchdog"}` |
| T-RATE | — | 清条目；该 chat 标记 throttled；回退 chunk 循环 | CLOSED | `diag{tag:"tr-rate-limited"}` |
| T-CONN | — | 清条目；回退 chunk 循环 | CLOSED | `diag{tag:"tr-conn-lost"}` |
| T-CAP | — | 停止打字帧；等 T-SEND-FINAL 的前缀收口 | TYPING（停更） | `diag{tag:"tr-cap-hit"}` |
| T-EVENT（重放） | — | 无动作（入口去重） | TYPING | `diag{tag:"tr-replay"}` |

### 5.4 FINAL 状态（终态，无出站转移）

| 触发 | 动作 |
|---|---|
| 任何触发 | 无动作（流已完成；该 chat 回 IDLE 等下一 turn） |

### 5.5 CLOSED 状态（终态）

| 触发 | 动作 |
|---|---|
| T-MSG（新回调） | 同 IDLE 的 open 转移（新流） |
| T-EVENT（受理） | 同 IDLE 的 open 转移 |
| T-DELTA/T-SEND-* | 无动作（ CLOSED 流不复活；新 send 走 IDLE 路径） |

**注意**：CLOSED ≠ IDLE 的唯一区别是诊断语义（CLOSED 记录了收口原因）。功能上等价于 IDLE（无活跃流时所有触发按 IDLE 处理）。

## 6. 降级矩阵

每个故障场景的降级行为（**永远不比无流式的基线差**——占位反馈可有可无，回答必须完整送达）：

| 故障场景 | 流侧行为 | 回答侧行为 | 客户体验 |
|---|---|---|---|
| 频控（45009/45011） | 流条目清；chat 标记 throttled | 回退 chunk 循环（markdown 逐块直发） | 整段到达（等同 v3.3 前行为） |
| 断线/req_id 轮换 | 流条目清；气泡停留（无 finish 通道） | 重连后 chunk 循环（markdown 直发） | 占位气泡停留 + 回复整段到达 |
| 被动窗口过期（>5min） | 流条目清 | chunk 循环 | 同上 |
| 20KB 内容超限 | finish(true, 截断前缀) 收口 | chunk 循环重发全文 | 前缀气泡 + 完整分块消息 |
| 回合取消/异常 | finish(true, tail) 收口 | 无回复 | 气泡变为已生成的部分文本 |
| turn end 无 final | finish(true, tail) 收口 | 无回复 | 气泡变为已生成的部分文本 |
| 看门狗 120s | finish(true, 失败文案) | 无回复（超时即失败） | 气泡变为"本次处理失败" |
| 明文快速路径无标志 | 流保持（isReply=false 不关流） | chunk 循环重发全文 | **v3.3 已知缺陷**——v3.7 修复后纯文本也带标志 |

## 7. 配置面（状态机语义下的重新定义）

| 配置项 | 默认 | 状态机语义 |
|---|---|---|
| `streamTypingEnabled` | `true` | `false` 时**整台状态机旁路**：所有触发按 IDLE 处理（无占位/打字/finish——纯 v3.3 前行为） |
| `streamThrottleMs` | `2000` | TYPING 状态的打字帧最小间隔（首帧豁免） |
| `streamPlaceholderText` | "专家正在处理，请稍候..." | OPEN 状态的占位文案 |
| `streamWatchdogMs` | `120000` | OPEN/TYPING 状态的悬挂超时（INTERIM/FINAL/CLOSED 不挂看门狗） |
| `streamReopenAfterSend` | `true` | INTERIM 重开开关（false 时中间出站后不重开占位，等最终回答 finish） |

## 8. 与既有机制的协同

| 机制 | 协同方式 | 冲突避免 |
|---|---|---|
| msgid 去重（消息+事件） | 入口守卫：重放回调/事件在状态机之前拦截，状态不变 | 防止重放触发非法转移 |
| 置灰管线（update_template_card） | 独立通道（sendFrame 直发，不走 stream）；状态机的占位帧与置灰帧共享 req_id 的 serializePassive 队列，串行保序 | 占位帧在置灰后发出（置灰 5s 窗口优先），不阻塞 |
| turn 边界收口（W24） | T-MSG 触发的 closePrevTurnStream：finish 旧流（旧 req_id）+ 清看门狗 + 重置账目 → 新流 | 边界先于新占位 |
| S5 事件开流 | T-EVENT 受理后的 open 转移：与消息触发的 open 同构（同一 openEventStream 路径） | C4 满足 |
| 20KB 前缀收口 | T-CAP/T-SEND-FINAL 超限时 finish(true, 截断前缀) 闭合气泡，chunk 循环重发全文 | C7 满足 |
| 频控降级 | T-RATE：流收口+throttled 标记 → chunk 循环 | C7 满足 |
| 看门狗 | OPEN/TYPING 状态挂看门狗；每次合法转移（TYPING 帧发出/finish/interim）重置；仅 OPEN/TYPING 悬挂态触发 | C6 满足 |

## 9. 测试计划

**每个合法转移至少一条测试**（状态机全覆盖）+ **每条非法转移一条负测试**（状态不变）+ **边界矩阵**：

| 测试 | 覆盖 | 红绿 |
|---|---|---|
| T-A | 入站消息 → OPEN（占位帧 on 回调 req_id） | 已有（T2） |
| T-B | 首条增量 → TYPING（打字帧 content=累积全文） | 已有（T2 增强） |
| T-C | 重放回调不叠加占位 | 已有（T3） |
| T-D | 终稿 finish:true 携带全文 | 已有（T4） |
| T-E | turn 边界收口（tail finish + 账目重置） | 新增（W38 红绿已证） |
| T-F | 跨轮短答案立即流式 | 新增（W38） |
| T-G | 轮内节流（burst → 单帧+最新累积） | 已有（T11 增强） |
| T-H | 卡片提交 → 置灰+占位 → 打字 → finish 衔接 | 部分（S5 补丁包测试增强） |
| T-I | 频控降级（无流 → chunk 循环） | 已有（T6/T12） |
| T-J | 超窗降级（重连后 chunk 循环） | 已有（T8） |
| T-K | 20KB 前缀收口+分块重发 | 新增（P2-3 回归） |
| T-L | 看门狗兜底+状态可恢复 | 已有（T7） |
| T-M | 看门狗对真悬挂仍生效（红绿：无看门狗 → 悬挂） | 已有（T7 红绿） |
| T-N | 事件重放不叠加流/不重跑动作 | 已有（W34 重放防重） |
| T-O | 多 chat 隔离（chat A 的流不影响 chat B） | 新增 |
| T-P | streamTypingEnabled=false 全旁路（帧序=纯 v3.3） | 新增（C7 红绿） |
| T-Q | 集成：sendReply → wecom send → 流关闭无重复（P1-1 端到端） | 已有（P1-1 集成） |

**边界矩阵**（新增）：

| 边界 | 预期 |
|---|---|
| 20KB 恰好 | finish 正常（≤20480 含） |
| 20KB+1B | 前缀收口+分块重发 |
| throttle 恰好到期 | 帧发出 |
| throttle 未到期 | 帧挂起（timer） |
| 占位流 + 事件流 + 重放 | 事件防重一次 |
| 群聊 @ + 未配对成员 | onAction false → 不置灰不开流 |

## 10. 实施注记（迁移路径）

- **v3.8（在役）→ v3.9（状态机重构）**：以状态机骨架重写 wecom.js 的流式区域（现有隐式状态→显式 `transition()`），**测试先写**（fake 全覆盖 257 项）→ **实现替换** → 全量绿 → **补丁包 v3.9**（ORIG=在役 v3.8）。
- **不改变**：置灰管线、msgid 去重、TEXT_LIMIT 分块、媒体下载解密——这些在状态机之外，行为不变。
- **不引入**：模型层流式改造（首轮预热另议）、多 chat 并发会话（#3432 另行设计）。
