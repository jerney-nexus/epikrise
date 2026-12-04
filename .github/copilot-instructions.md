# GitHub Copilot Instructions

Read and follow the repository-root [AGENTS.md](../AGENTS.md) before working in this repository. Resolve this link relative to this file in `.github/`, not the working directory. In the dev container, the file is `/workspaces/epikrise/AGENTS.md`. It is the source of truth for shared project rules, architecture, code style, and commands.

## Session History

- Separate local persistence, cloud history sync, and remote session control. Working GitHub MCP or `gh` authentication does not prove that session export is working; a local session listing does not prove cloud upload.
- Investigate using the relevant session/runtime logs and effective settings. Never enable sync, remote control, or sharing, export chats, or delete/migrate session stores as an automatic repair. Do not copy live session databases.
