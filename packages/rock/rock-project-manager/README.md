---
description: "Rock project manager: syncs employee-visible Seagull projects and serves per-workbench working-directory overrides with a console management panel."
kind: "package-reference"
---

# @ytpo-ai/rock-project-manager

## Summary

Syncs the employee-visible Seagull project list (`GET /v1/connectors/gateway/projects`, now including each project's `botAuthKey`) into the local workspace and serves a console panel (`rock-projects`) listing each project with its local working directory and enable state. A project runs in its default directory `<workspaceRoot>/projects/<slug|id>` unless the workbench sets a per-project directory override, persisted in `project-dirs.json` beside the workspace state. Each card exposes an overflow menu for enabling/disabling the project (writing or removing `.seagull/project.json`) and editing its directory; `enabled` reflects whether the secret file exists. The deploy flow writes the secret file (0600, gitignored) from the synced key when it is missing, so a deployed project bot can access Seagull LLM; a re-bind that changes the working directory offers to merge-copy the previous `.seagull` folder into the new directory, and each sync converges an enabled project's secret file to the latest synced key.

## Use this package

Mount it and read the Remote through `ctx.rockProjects` (Host) or `remote.rockProjects` (Client). Call `listProjects()` to sync and list projects, `setProjectDir(projectId, dir | null)` to set or clear a directory override, `enableProject(projectId)` / `disableProject(projectId)` to write or remove the secret file, and `copySeagullDir(projectId, fromDir, toDir)` to merge-copy a previous directory's `.seagull` folder after a re-bind. Host consumers (the relay token gate, the task dispatcher, and the bot deploy flow) call the non-Remote `resolveProjectAuth(projectId)` to read the key (`.seagull/project.json` first, then the synced connector key) and `ensureProjectFile(projectId)` to write the secret file when missing; the key never crosses a Remote endpoint.

```yaml
- id: rock-project-manager
  name: '@ytpo-ai/rock-project-manager'
  config:
    projectsUrl: http://127.0.0.1:3100/v1/connectors/gateway/projects
    employeeId: employee-a
```

| Field | Default | Meaning |
|---|---|---|
| `projectsUrl` | `''` | Full projects endpoint URL (no query); empty disables sync. |
| `employeeId` | `''` | Employee id the endpoint filters by; empty disables sync. |
| `syncIntervalMs` | `60000` | Interval between project-list syncs. |

## Model Experience

Invisible to models: the service registers no tools, injects no prompts, and writes no session events.

## Known Limitations and Deferred Work

- Directory overrides are Rock-local per-workbench; they are not synced to the Seagull `Project.localDirectory`.
- Removed projects leave their directories and overrides in place (mirrors `rock-workspace`).
- The panel sets a free-text path; no native directory picker is wired yet.
