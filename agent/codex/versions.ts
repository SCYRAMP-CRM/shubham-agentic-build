// 8 Dec 2026 (Agent 18, F-464, Shubham: upgrade the Codex program itself): 0.167.0 and 0.174.0 are accepted too. What was proved for them, on the Z800 in a scratch pty with a fake key and no login (the CRM answered 500, so no real chat
// start): the empty box reads as no draft, a typed draft as that draft, the /model menu as a menu, Esc back to empty (the app's own screen emulator + agent/codex/screen.ts), at 120x32, 80x24 and 46x24; 0.174.0 WRAPS a footer row longer
// than the window where 0.167.0 cut it with "…", which needs the footer-wrap fix of screen.ts (wt/codex-footer-wrap) to be read. agent/test/codex-real.ts (a real start on the CRM's login) has NOT been run on either: do that when the CRM answers.
// The Codex CLI versions native Codex chats are proved with. Shubham, 14 Nov 2026: "the new codex has new ui i want it" (0.169.0).
// 0.169.0 was run through agent/test/codex-real.ts on the Server (14 Nov 2026): start with the CRM's login, a message sent by the real
// sender, an MCP tool call, the rollout found and read by the chat view, a refreshed login written back, the chat ended and resumed with
// its memory. 0.163.0 stays accepted so a PC that still has it keeps working until it is updated.
// The Codex in Claude bridge keeps its own list (agent/codex-claude/requirements.ts, a pinned file); a test keeps the two the same.
export const SUPPORTED_CODEX_VERSIONS: readonly string[] = Object.freeze(['0.163.0', '0.167.0', '0.169.0', '0.174.0'])
export const isSupportedCodexVersion = (version: string | null | undefined): boolean => !!version && SUPPORTED_CODEX_VERSIONS.includes(version)
