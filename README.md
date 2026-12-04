# 通信台架离线更新台账

试制班组可以核查一份合成配置的签名、为台架排定小范围试启、复核现场回证，再决定是否扩面。材料均为无实际用途的合成字节和摘要。所有命令在受信工作站执行，名册里的操作人代号由工作站管理，数据库与独立归档由本地账号权限保护。台账只记录合成台架的办理决定，不连接或控制设备。

## 运行

使用 Node.js 22.23.4，项目只使用 Node 自带的 SQLite 与密码组件。

    node cli/bench.mjs --help
    npm run acceptance
    npm run acceptance:group
    npm test
    npm run build

命令指定本地 SQLite 文件。数据文件是 UTF-8 JSON，文件参数用一个短横线时从标准输入读取。时间应使用包含毫秒的 UTC 文本。成功返回 JSON 到标准输出。拒绝办理时在标准错误输出 JSON，并用退出码 1。独立检查发现状态异常时用退出码 2。

## 从收录到扩面

1. 管理员用 init 建立名册，包括台架族安全阈值、班组并行上限与人员职责。用 register-key 登记签名用途、台架族、公钥和有效窗口。供应、检验和台架签名采用独立凭据。现场管理员用 enroll-station 登记台架。
2. 管理员用 accept-release 同时提交供应方签名清单和另一把密钥签过的独立检验证。清单列出每个条目的名称、字节数和摘要。证据签名使用规范 JSON，并绑定文档用途与版本。可参考 examples/fixture.mjs 里的合成来件。
3. 维护人员用 submit-plan 指定目标台架、试点、通过条件以及窗口。独立批准人用 approve-plan 确认系统返回的确定范围指纹。未通过扩面审核时，只有批准的试点可预装。stage 对照清单检查实际条目，并预留非当前槽位。activate 将本次试启和原预装绑定。
4. 现场人用 observe 提交三种带签名的回证。分别记录配置归属与隔离、时延和丢失率。回证按各自现场时间收录且绑定本次启动标识。到达截止时刻须停止收录。全部通过后，独立批准人用 confirm 确认并提高版本下限。达到试点条件后用 expand-plan 办理扩面。
5. 观测失败会取消当次试启。扩面后发生观测失败，工作单停止接受后续作业，其他尚未完成的预装或试启回到安全状态。班组也可使用 stop-trial、cancel-plan 和 sweep 收尾。超时仍占用的现场位置在 sweep 实际处理后释放。

## 成组兼容试验

成对工作的两个模拟端必须以一组为单位相容、启用和确认。组流程是单台流程的可选编排：工作单不声明 groups 时，所有台架仍按上文原单台流程办理；声明了组的台架则必须成组启用、成组确认、成组收尾，不能单独取得新的版本下限。完整可运行示例见 `examples/group-acceptance.mjs`（`npm run acceptance:group`），材料构造助手见 `examples/fixture.mjs` 的 `groupPlan`、`compatibility`、`stageGroup`、`startGroupMaterial`、`confirmGroupMaterial`。

1. **经独立检验的相容范围**：accept-release 的独立检验证可在 report 中携带 `compatibility`，由检验方密钥签署并绑定清单台架族：

   ```json
   { "peerFamily": "link-bench", "range": { "min": 2, "max": 7 } }
   ```

   它表示本清单版本可与对端 `[min,max]` 闭区间内的版本互通。组合相容要求双向覆盖（A 的范围覆盖 B 的版本且 B 的范围覆盖 A 的版本）。相容范围随 release 保存，可经 `release-evidence` 或 `compatibility` 查询核对；缺少范围或范围不覆盖时，组不能核准、不能开始。
2. **工作单指定组与各自材料**：submit-plan 增加可选 `groups`，每组恰好两台、各指定自己适用的 release（版本可以不同），组内台架都必须在 pilots 中，且 `concurrent` 至少为组大小；同一台架不能加入同一张工作单的多个组。groups 是确定范围指纹的一部分，approve-plan 仍只批准系统返回的指纹，并在批准时核对每组组合的相容范围与材料可用性：

   ```json
   { "kind": "submit-plan", "pool": "east", "release": "rel-a",
     "stations": ["bench-a", "bench-b", "bench-c"], "pilots": ["bench-a", "bench-b"],
     "minimum": 2, "concurrent": 2, "starts": "…", "ends": "…", "note": "成对兼容试验",
     "groups": [{ "id": "pair-ab", "members": [
       { "station": "bench-a", "release": "rel-a" },
       { "station": "bench-b", "release": "rel-b" } ] }] }
   ```

   工作单顶层 `release` 仍是班组主材料（用于既有窗口、容量与视图），组内每台实际安装其 member.release。
3. **分开预装**：stage 增加可选 `group`。组内台架必须带 `group` 并按该组指定的 release 对照清单和摘要预装、预留非当前槽位；不带 group 给组内台架预装会被拒绝。两台可以在不同时间分别预装，stage 请求号由各自保存。
4. **成组开始（硬门槛）**：两台都预装后，值班员用 start-group 一次性引用两台的 stage 请求号：

   ```json
   { "kind": "start-group", "plan": "work", "group": "pair-ab",
     "stages": { "bench-a": "stage-a-request", "bench-b": "stage-b-request" }, "note": "…" }
   ```

   开始时逐台核对：预装材料就是指纹核准的组内材料、组合通过双向相容范围检验、两台当前都有可信稳定恢复槽（stableSlot）、台架签名资格可用、工作单在窗口内。通过后生成**同一个组试验标识**（start 请求号，两台 station.trial.id 相同）与组摘要 nonce，并为每台派生各自的回证 nonce 和截止时间；两台同时进入 trial。任一门槛不满足则整个开始不成立。
5. **按各自时间收录回证**：observe 材料与签名方式不变，回证中的 `trial` 用开始应答里该台的 `trial`（组标识）、`nonce` 用该台成员 nonce；两台可按各自现场时间提交三种通道回证，请求号必须各自唯一。每条形如 `group-proof` 的出处记录保留提交请求号、流水 seq、办理人、签名资格与指纹。
6. **共同确认**：只有两台三种回证全部通过，独立批准人才能用 confirm-group 指向组试验标识与组 nonce 办理；批准人仍须独立于启动、预装、回证提交和工作单申请。确认时再次核对两台实际运行槽位、清单摘要与核准组合一致，且两台 trial 绑定同一次组试验（groupTrial 相同、启动时间与成员摘要相符）。通过后**在同一笔办理中**把两台 floor 分别提高到各自材料版本并关闭试启；组摘要 proof 同时绑定两台证据摘要。组内任一台先收齐回证只代表该台证据充分：floor 不变，原单台 confirm 对组内台架直接返回 `group_confirmation_required`，提前 confirm-group 因证据未齐被拒绝。
7. **失败与撤信的整组收敛**：任一台观察不通过、任一方签名资格被独立撤信、release 被隔离、工作单被 cancel、台架被 isolate 或被 sweep 收尾时，尚未确认的组都由 convergeGroup 整组收敛，任何一方都不能再持有有效新确认（组一旦 converged/blocked，confirm-group 即拒绝）。收敛时先摘除两台未确认候选，再为整组挑选**相容的可信恢复组合**：各台原稳定槽必须当前可信（已确认且其版本未被隔离/撤信影响），且两槽版本按各自独立检验范围双向相容；工厂槽对工厂槽视为相容，登记版本与工厂之间要求该版本范围明确覆盖 0。
   - 找到可信相容组合：两台分别回到该恢复槽，组记为 converged（有试启的台架状态 rolled-back，仅预装的为 cancelled），保留全部失败回证与摘要，版本下限不变。
   - 找不到可信相容组合（槽位不可信或旧版本范围互不相容）：**整组两台一起标为 blocked、boot 置空、组 outcome 记 needsField**，不能靠两台各自挑旧槽就结束恢复。现场人员按原 recover-factory 流程凭独立工厂凭据逐台恢复（保留各自已确认下限），组的阻塞结论作为历史保留；之后可凭新工作单重新发起成组试验。
8. **扩面与独立台架**：含组的工作单必须所有组都 confirmed 才能 expand-plan；扩面后队列中不属于任何组的台架（如 bench-c）仍走 stage/activate/observe/confirm 原单台流程，失败联动规则不变。

查询面新增：`group`（组声明、运行状态、同试验绑定、组合相容结论、当前恢复评估与每台进度/回证摘要）、`group-proof`（班组可见，逐通道重新验签并给出每条回证的请求号/seq/签名出处与组共同确认摘要）、`compatibility`（按两个 release 查询双向范围结论）。审计仍可用 `release-evidence`、`trial-proof`（组内台架会自动改用其组内材料版本核验）、`slot-custody`（组槽位核对成组批准与共同确认）和 `audit`/`inspect` 核对；inspect 包含组指纹、同试验绑定、组状态与台架状态的派生一致性检查。

## 隔离与证据

- 管理员能用 withdraw-key 撤回签名资格，或用 quarantine-release 隔离版本。preview-impact 可先查看对工作单和启动槽位的影响。签名资格自然到期时，窗口内已合法收录的供应与检验证继续提供历史签名依据。主动撤信会影响先前签发的相关版本。
- 已确认的旧槽位可作为合格的恢复位置。没有可信槽位时将台架标为阻塞。recover-factory 以独立凭据记载工厂恢复，仍保留原先已确认的版本下限。台架签名资格失效后可由批准人按 rebind-station 办理换钥。
- 批准人使用 isolate-station 暂停单台台架办理更新。另一名批准人使用 clear-station 解除暂停，需要带当前设备签名、暂停记录和可信槽位的现场凭据。
- 查询文档包含 view 与 args。可查询 station、plan、plans、eligibility、pool-load、station-isolations、group、group-proof 与 compatibility。带分页的结果用 after 与 limit 读取。审计人员通过 release-evidence、trial-proof 和 slot-custody 分别核对收录签名、现场回证以及槽位的原批准来路。历史上确实收到的证据得到保留，现时可用性单独核查。
- audit 会核对原流水及派生状态，rebuild 可依据原流水修复派生状态，inspect 检查业务关联。独立保存 audit 返回的 seq 和 hash，作为 export / restore 的可信检查点。as-of 可按较早流水位置查询当时的状态。相同人员以原请求号与原材料重试会得到原办理结果。
