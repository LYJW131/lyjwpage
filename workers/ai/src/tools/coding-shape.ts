import { object } from "@shared/json";

export function codingForModel(raw: unknown): unknown {
  const envelope = object(raw);
  const data = envelope ? object(envelope.data) : null;
  if (!envelope || !data || !Array.isArray(data.agents)) return raw;
  return {
    ...envelope,
    data: {
      ...data,
      // recentDays 仅用于前端柱状图，省掉以防多代理响应超长截断靠后的代理（逐日明细在 codingYear）。
      agents: data.agents.map((entry) => {
        const record = object(entry);
        if (!record) return entry;
        const copy = { ...record };
        delete copy.recentDays;
        return copy;
      }),
    },
  };
}
