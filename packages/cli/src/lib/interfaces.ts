export type ProviderId = "claude" | "codex" | "cursor" | "opencode" | "openclaw" | "pi";

export const providerIds: ProviderId[] = [
  "claude",
  "codex",
  "cursor",
  "opencode",
  "openclaw",
  "pi",
];

export const providerStatusLabel: Record<ProviderId, string> = {
  claude: "Claude code",
  codex: "Codex",
  cursor: "Cursor",
  opencode: "Open Code",
  openclaw: "OpenClaw",
  pi: "Pi Coding Agent",
};
