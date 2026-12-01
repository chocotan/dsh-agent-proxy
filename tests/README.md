# 自检脚本

`fake-acp-agent.mjs` 是一个最小 ACP agent，用于确定性验证权限审批链路。

用环境变量把它注入为一个临时类型（只在该进程生效）：

```bash
DSH_AGENT_PROXY_EXTRA_TYPES='{"permtest":{"title":"权限自检","description":"测试 ACP 权限请求 -> DSH 审批","transport":"acp","command":"node","args":["tests/fake-acp-agent.mjs"],"order":1}}' \
  dsh web --host 127.0.0.1 --port 46899 --no-open
```

然后新建会话、选择「权限自检」、把会话权限设为「工作区内修改」，发送任意提示词：
应出现 DSH 审批卡片（允许一次 / 拒绝），允许后外部 agent 回复 `APPROVED`，拒绝则 `DENIED`。
