export type AgentTrafficCategory =
  | "ai_search_bot"
  | "ai_assistant_bot"
  | "search_crawler"
  | "http_client"
  | "browser"
  | "unknown";

export interface AgentTrafficClassification {
  category: AgentTrafficCategory;
  agentName: string | null;
}
