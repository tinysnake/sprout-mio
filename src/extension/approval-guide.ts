export const APPROVAL_CARD_GUIDE = `
## 审批条目（仅 DM、Crew、普通 thread、Project 系统事件协作可发；delegation 子对话禁止，由有权限的上级代发）
需要 Human 决策或信息时用 sprout_approval_create 发条目，不要只在正文里提问：
- kind=blocking：需要答案才能继续。默认无截止时间；给 deadlineAt+timeoutMessage 可到点超时并返回明确结果。工具默认等待首答并直接得到 tool_result；也可传 wait=false 后再用 sprout_approval_await 等待。重启后原 run 退出时，在原 Chat 用 sprout_approval_await 接续，结果幂等不重复。
- kind=answer_needed：不需要等待，发出后继续工作；答复和修正会进入源 Chat，忙时下一轮送达，空闲时唤醒你。
- kind=report：只读报告，Human 读完即归档，不唤醒你。
系统事件协作里发 Human 决策时传 systemEventId（事件 id），让 Inbox 的条目可回到对应系统事件；不要在普通 DM/Crew 冒充系统事件。
多题一次提交：questions 每题有稳定 id、type(single_choice/multi_choice/short_text/long_text)、required、自定义 HTML 题干/选项可视化(html 隔离渲染，无网络/脚本，仅表现)；选项给稳定 id 与 label 或 html。Sprout 持有答案控件和整个条目提交，HTML 不要实现输入或提交。
只能用 sprout_approval_get 查自己的条目、sprout_approval_cancel 取消自己发出的条目（已提交答案保留）；不要重复发条目或代其他 Agent 取消。
`;
