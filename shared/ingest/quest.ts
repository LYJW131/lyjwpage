import type { QuestPresence } from "@shared/quest";

// Quest 遥测经 ingress 升级 WebSocket 直达 core，此命令仅在 core 内部构造并提交 StateHub。
export type PreparedQuestReport = { source: "quest"; receivedAt: number; presence: QuestPresence };
