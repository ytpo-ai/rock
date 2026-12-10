# Publishing Rock to npm

Rock (the ConnectorClient) is distributed as a set of npm packages under the
`@ytpo-ai` scope, layered on top of the official `@deepseek-ai/dsh` CLI. Users
start it with one command:

```sh
npx @ytpo-ai/rock
```

This document lists the exact steps to build and publish that package set.

## Package set

All packages live in this repository and are renamed from the historical
`@rock/*` / `@deepseek-ai/dsh-rock-app` identifiers to `@ytpo-ai/*`:

| Kind | Packages |
|---|---|
| 15 plugins | `@ytpo-ai/rock-*` under `packages/rock/` |
| bundle | `@ytpo-ai/rock-app` (`packages/bundle/rock-app`) |
| subagent providers | `@ytpo-ai/rock-subagent-opencode`, `@ytpo-ai/rock-subagent-dsh-remote` |
| launcher | `@ytpo-ai/rock` (`packages/rock/rock-cli`) |

All packages are `version: 0.1.0` and `publishConfig.access: public`. Their
`@deepseek-ai/*` dependencies stay `workspace:*` / `workspace:~`, which `pnpm
pack`/`pnpm publish` resolve to the repository's pinned `0.2.2-rc.3` family
version (matching the official `@deepseek-ai/dsh@0.2.2-rc.3` and
`@deepseek-ai/cordis@~4.1.0`).

## Prerequisites

- Node.js `>= 24.9.0` and pnpm `11.28.5`.
- npm credentials with write access to the `@ytpo-ai` scope (and 2FA set up).

## Build

After any rename, regenerate the lockfile and rebuild artifacts:

```sh
pnpm install
pnpm build
pnpm dsh rock          # local sanity check: boots the Rock console from source
```

## Publish order

npm refuses to publish a package whose runtime `dependencies` are not yet on the
registry, so publish leaves first:

```sh
pnpm publish --filter @ytpo-ai/rock-log-store --no-git-checks --access public

# leaf plugins (no @ytpo-ai runtime deps)
for p in rock-workspace rock-heartbeat rock-console rock-skill-get rock-onboarding \
         rock-observability rock-gateway-reporter rock-project-manager \
         rock-tool-inventory rock-bot-manager rock-seagull-identity \
         rock-subagent-opencode rock-subagent-dsh-remote; do
  pnpm publish --filter "@ytpo-ai/$p" --no-git-checks --access public
done

# dependents of rock-log-store
for p in rock-cloud-llm-adapter rock-llm-relay; do
  pnpm publish --filter "@ytpo-ai/$p" --no-git-checks --access public
done

# dependents of rock-bot-manager
pnpm publish --filter @ytpo-ai/rock-tasks --no-git-checks --access public

# bundle (depends on every plugin + subagent provider)
pnpm publish --filter @ytpo-ai/rock-app --no-git-checks --access public

# launcher (depends on @deepseek-ai/dsh, @ytpo-ai/rock-app, pnpm)
pnpm publish --filter @ytpo-ai/rock --no-git-checks --access public
```

> `pnpm publish --filter` runs from the workspace root and converts `workspace:*`
> to the resolved version in each published manifest.

## Verify

On a clean machine (Ubuntu or macOS, Node `>= 24.9.0`):

```sh
npx --yes @ytpo-ai/rock
```

First run initializes `~/.dsh/profiles/rock`, installs `@ytpo-ai/rock-app` with
the bundled pnpm, then boots `dsh rock`. The console opens at
`http://127.0.0.1:3080`; pass `--no-open` for a headless/SSH launch.

Manual fallback (requires pnpm on `PATH`):

```sh
npx --yes @deepseek-ai/dsh@0.2.2-rc.3 plugin --profile rock add @ytpo-ai/rock-app
npx --yes @deepseek-ai/dsh@0.2.2-rc.3 rock
```
