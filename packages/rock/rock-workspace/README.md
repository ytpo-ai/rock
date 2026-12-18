---
description: "Rock employee workspace service: the local root directory that owns the task archive tree and resolves per-task archive paths."
kind: "package-reference"
---

# @ytpo-ai/rock-workspace

## Summary

Owns the local employee workspace root used as the working directory for all Rock task sessions and as the root of the task archive tree. First use initializes a default root (`~/Documents/SeagullWorkspace`); the archive skeleton is `<root>/.seagull/tasks/` for tasks without a project and `<root>/projects/<projectId>/.seagull/tasks/` for project tasks. On load, legacy `tasks/` and `.tasks/` directories are migrated into `.seagull/tasks/` (idempotent, preserving history). The mirrored Seagull project list (id → name) persists beside the workspace state, and a per-workbench directory override per project persists in `project-dirs.json`.

The runtime data directory `<root>/.rock` only exists after initialization: `rockDataDir()` throws before the workspace is set, so Rock plugins that persist runtime data must gate on `onReady()` and resolve their files once the workspace is ready. On initialization (and on load), any pre-onboarding runtime-data files left in the legacy repo-relative `../.rock` directory are moved into `<root>/.rock` (idempotent; the legacy `workspace.json` pointer is left in place).

On initialization (and on load of an already-initialized workspace), the service also provisions the bundled `seagull-bot-token` binary: it picks the precompiled asset for the local platform/arch from `exec_tools/seagull-bot-token/bin/` and copies it to the executor-visible cache directory (`~/.cache/seagull/bin/seagull-bot-token`, Windows `%LOCALAPPDATA%\seagull\bin\seagull-bot-token.exe`), overwriting any previous copy so a cleared cache self-heals. A missing asset (unsupported platform, or a source tree without the bundled tools) is a no-op; the identity skill's `seagull-bot-token-install` step stays the fallback.

## Use this package

Mount it and read the service through `ctx.rockWorkspace` (or `ctx.get('rockWorkspace')`). Call `ensureInitialized()` during onboarding, `resolveTaskPath(taskId, projectId)` to locate a task's archive file, and `syncProjects(projects)` to mirror the cloud project list. Set a project's working directory with `setProjectDir(projectId, dir | null)`; `projectDir(projectId)` and `defaultProjectDir(projectId)` return the effective and default directories.

Runtime-data consumers should check `isInitialized()` and register start-up work through `onReady(listener)` (returns a disposer): the listener runs immediately when the workspace is already initialized, or once `initialize()` is called. `rockDataDir()` returns `<root>/.rock` after initialization and throws before it.

```yaml
- id: rock-workspace
  name: '@ytpo-ai/rock-workspace'
  config:
    workspacePath: .rock/workspace.json
    defaultRoot: ~/Documents/SeagullWorkspace
```

| Field | Default | Meaning |
|---|---|---|
| `workspacePath` | `.rock/workspace.json` | Local JSON file persisting the workspace state; `projects.json` is written beside it. |
| `defaultRoot` | `~/Documents/SeagullWorkspace` | Workspace root used on first run when no state exists. |
| `execToolsDir` | `packages/rock/exec_tools` | Base directory containing the precompiled `seagull-bot-token/bin/` assets. |

## Model Experience

Invisible to models: the service registers no tools, injects no prompts, and writes no session events.

## Known Limitations and Deferred Work

- Project directory removal is not performed by `syncProjects`; removed projects leave their directories and history in place.
- The workspace root is auto-initialized to the default on first use; a settings UI to re-point it is not yet shipped.
- `onReady()` listeners run once on the first initialization; re-pointing the workspace root later does not re-run them, so a re-point needs a restart for the runtime-data consumers to pick up the new root.
- The `exec_tools` assets are committed at the repository group level (`packages/rock/exec_tools`), so the default `execToolsDir` resolves in a monorepo checkout; a published npm install must override `execToolsDir` to wherever the assets are shipped.
