---
name: self-customize
description: Customize your own agent — install packages, add MCP servers, or edit your memory file and workspace. Use when the user asks you to add a feature, install a tool, or modify how you work. Changes to your own source code or container image are not yours to make; tell the user they go through the project's development process.
extension: self-mod
---

# Self-Customization

You can modify parts of your own environment. Different kinds of changes have different workflows.

## Decision Tree

**What needs to change?**

- **`AGENT_MEMORY.md` or files in your workspace** → Edit directly, no approval needed. Your workspace (`/workspace/agent/`) is persisted on the host. Your persona and rules (`.agent-instructions/`) and the composed `CLAUDE.md` are read-only: a write there fails. If your instructions need to change, tell the user what to change instead of working around the write protection.
- **System package (apt) or global npm package** → `install_packages`. Requires admin approval. On approval, image rebuild + container restart happen automatically.
- **MCP server** → `add_mcp_server`. Requires admin approval. On approval, container restarts with the new server wired up (no rebuild — bun runs TS directly).
- **Your source code, the shared skills, or your container image (Dockerfile)** → Do not change it yourself. Tell the user it needs the project's development process (see below).
- **A new long-lived specialist** (a researcher, a calendar assistant) → `create_agent` to spin up a dedicated agent for it. Never use it to get your own source code or image changed.

## Your Source Code and Container Image

You do not modify your own source code, the shared skills, or your container image. `/app/src` and `/app/skills` are mounted read-only, and changes to them belong in the project repository, where they are reviewed and deployed before any agent runs them.

When the user asks for such a change:

1. Tell the user plainly that this is a change to the project itself and has to go through the project's development process: a change in the repository that is reviewed and deployed by whoever maintains this installation.
2. If it helps, describe what would need to change so they can pass it on.
3. Do not edit those files, do not work around the read-only mounts, and do not create another agent with `create_agent` to make the change for you.

If what the user wants can be reached another way — an apt or npm package, an MCP server, or a script in your workspace — offer that instead.

## Example: Adding a New MCP Tool to Yourself

User: "Can you add a tool for reading RSS feeds?"

1. Check [mcp.so](https://mcp.so) for an existing RSS MCP server
2. If one exists → `add_mcp_server({ name: "rss", command: "npx", args: ["some-rss-mcp"] })` → admin approves → container restarts with the new server → done
3. If nothing suitable exists → tell the user that a new built-in tool is a change to the project's source code and needs the project's development process. Offer a workspace script in the meantime if that covers what they need.

## Example: Installing a System Tool

User: "Can you transcribe audio?"

1. Check what's available — `which ffmpeg` (likely not installed in base image)
2. Decide approach: `@xenova/transformers` (npm, workspace-local) or `whisper.cpp` (apt + compile)
3. For persistent system tool: `install_packages({ apt: ["ffmpeg"], npm: ["@xenova/transformers"], reason: "Audio transcription for voice messages" })`
4. Wait for admin approval — on approve, the image is rebuilt and your container is restarted automatically
5. Test the new capability once the container restarts

## When NOT to Self-Customize

- **The change is for a one-off task** — just do it in your workspace, don't modify the container
- **The request is ambiguous** — ask the user what they actually need before requesting installs
- **You don't know if it will work** — prototype in your workspace first (`pnpm install` in `/workspace/agent/`), then promote to container-level install if it proves useful
