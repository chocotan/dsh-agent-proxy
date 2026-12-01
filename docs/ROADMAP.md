# 后续工作

2026-12-01 已完成：

- 终端、pi、pie、Codex、Claude、agy、Kimi、OpenCode 的工作区终端创建与归档流程。
- 中英文运行时 i18n、原生标题同步及手动名称保护。
- Ctrl+Shift+C/V、macOS Cmd+C/V、原生右键菜单；Esc/点击/输入清选区；组合输入保护；历史滚动及禁用滚轮转上下键。
- pi/pie 通过会话级扩展读取真实 busy/idle，Codex/Kimi 精确原生日志状态；没有可靠源时 unknown。
- pi/pie ACP Task*→待办，后台任务→真实 jobs，Agent→原生 external activation，精确焦点+owner 目标同步。
- 子代理和后台任务结算通知到准确主会话，持久去重；新通知轮次不重发旧人类命令。

已验证：完整回归；真实 Kimi/OpenCode GUI 创建和归档恢复；中文/英文控件切换；真实 Shell 复制粘贴、Esc/点击取消选区、Ctrl+C；Chromium CDP 中文组合提交；滚轮历史及备用屏幕无方向键注入；真实 pi/pie CLI 连接 localhost 模型模拟器时的 busy→idle；受控 ACP 事件驱动真实 DSH 的待办/子代理/后台任务/完成通知；真实安装 pi-goal-x 纯函数写出的目标文件解析与阶段更新。

仍有边界：

1. agy 本机未登录，真实登录后历史恢复未验收。
2. OpenCode 未发送付费提示，因此历史记忆仅验证准确 ID 的启动/恢复流程。
3. Claude/agy/OpenCode 没有已确认的可靠持久运行状态源，不把进程存活作为任务运行。
4. 外部子代理缺少独立实时 token 流和 ACP 直接取消能力；在所属 pi/pie 内使用 TaskStop/steer_subagent。
5. 外部上下文占用专用界面、ACP mode/命令列表和压缩策略仍可继续完善。
6. 浏览器组合输入验证不等于逐个平台真实 OS 输入法候选窗口验收。

验证记录保存在 verification/；自动化测试运行 npm test。
