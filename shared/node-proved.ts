// F-422 part 5 (Lead, 5 Dec 2026): the ONE number of the Node.js version Christopher is proved with.
// The Codex-in-Claude-Code bridge is proved with exactly this Node.js and refuses to start with any other (agent/codex-claude/requirements.ts BRIDGE_REQUIREMENTS.node; runtime.ts: process.versions.node
// !== REQUIRED.node throws execution-capability-required), so every command the app shows or runs to install Node.js on Windows installs EXACTLY this version, never "the newest 24.x" (a new PC would get 24.22.3 and
// the bridge would refuse to start there). The bridge's own file is not touched: a test (agent/node-proved.test.ts) keeps the two equal, so they cannot drift apart. The Desktop scripts "steps for setup"
// (scripts/install-node.ps1 and the Node block of install-node-git-claude.ps1) carry the same number as $NodeVersion, outside this repo.

export const NODE_PROVED = '24.22.1'
