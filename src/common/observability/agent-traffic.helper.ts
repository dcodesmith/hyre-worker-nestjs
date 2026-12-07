import type { AgentTrafficClassification } from "./agent-traffic.interface";

const AI_SEARCH_BOTS: ReadonlyArray<readonly [pattern: RegExp, name: string]> = [
  [/OAI-SearchBot/i, "OAI-SearchBot"],
  [/PerplexityBot/i, "PerplexityBot"],
  [/Claude-SearchBot/i, "Claude-SearchBot"],
  [/Applebot/i, "Applebot"],
];

const AI_ASSISTANT_BOTS: ReadonlyArray<readonly [pattern: RegExp, name: string]> = [
  [/ChatGPT-User/i, "ChatGPT-User"],
  [/Perplexity-User/i, "Perplexity-User"],
  [/Claude-User/i, "Claude-User"],
  [/GPTBot/i, "GPTBot"],
  [/ClaudeBot/i, "ClaudeBot"],
  [/Google-Extended/i, "Google-Extended"],
];

const SEARCH_CRAWLERS: ReadonlyArray<readonly [pattern: RegExp, name: string]> = [
  [/Googlebot/i, "Googlebot"],
  [/Bingbot/i, "Bingbot"],
  [/DuckDuckBot/i, "DuckDuckBot"],
];

const HTTP_CLIENTS: ReadonlyArray<readonly [pattern: RegExp, name: string]> = [
  [/curl\//i, "curl"],
  [/python-requests|httpx|aiohttp/i, "python"],
  [/undici|node-fetch|axios/i, "node"],
  [/Go-http-client/i, "go"],
];

/**
 * Classifies an incoming User-Agent string into a coarse telemetry category
 * without retaining raw User-Agent strings or PII.
 */
export function classifyAgentTraffic(
  userAgent: string | string[] | undefined,
): AgentTrafficClassification {
  const raw = Array.isArray(userAgent) ? userAgent[0] : userAgent;
  if (!raw || raw.trim().length === 0) {
    return { category: "unknown", agentName: null };
  }

  for (const [pattern, name] of AI_SEARCH_BOTS) {
    if (pattern.test(raw)) {
      return { category: "ai_search_bot", agentName: name };
    }
  }
  for (const [pattern, name] of AI_ASSISTANT_BOTS) {
    if (pattern.test(raw)) {
      return { category: "ai_assistant_bot", agentName: name };
    }
  }
  for (const [pattern, name] of SEARCH_CRAWLERS) {
    if (pattern.test(raw)) {
      return { category: "search_crawler", agentName: name };
    }
  }
  for (const [pattern, name] of HTTP_CLIENTS) {
    if (pattern.test(raw)) {
      return { category: "http_client", agentName: name };
    }
  }
  if (/Mozilla\/5\.0/i.test(raw)) {
    return { category: "browser", agentName: null };
  }

  return { category: "unknown", agentName: null };
}
