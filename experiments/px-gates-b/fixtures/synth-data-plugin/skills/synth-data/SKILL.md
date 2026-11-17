---
name: synth-data
description: 查询合成病区数据（示例数据插件）。需要统计或查看合成患者时使用。
---

# 合成数据查询

1. 先用 `mcp__synth__count_by_ward` 看各病区人数。
2. 用 `mcp__synth__query_patients`（参数 `ward`）列出某病区的患者；患者编号以句柄返回。
3. 用 `mcp__synth__get_observations`（参数 `patient` 为上一步的句柄）查看观察值。

所有数据都是合成数据。
