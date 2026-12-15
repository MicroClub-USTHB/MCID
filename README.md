# MCID

Micro Club Identity is the central service that connects Micro Club applications to Discord. It gives every club project one way to sign members in, one place to ask who a member is and what they may do, and one admin panel to run all of it. This repository is a [Turborepo](https://turborepo.dev) monorepo (pnpm) with the NestJS API, the Next.js admin panel and the command-line client.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="apps/web/public/landing/admin-panel-dark.webp">
  <img alt="The MCID admin panel, where admins manage projects, servers, roles, sync and webhooks" src="apps/web/public/landing/admin-panel-light.webp">
</picture>

*The admin panel, where admins manage projects, servers, roles, sync and webhooks.*

## What MCID is

A member signs in with Discord once, and every club project that uses MCID knows who they are:

1. A member clicks "Login with Micro Club" in a project.
2. The project sends the browser to MCID. MCID sends the member to Discord, unless they already signed in on another club project.
3. MCID checks that the member belongs to the server and holds a role the project accepts, then sends the browser back to the project with a one-time code.
4. The project's backend exchanges the code, together with its API key, for a session token for that member.

After that, the project asks MCID who the member is and what they may do, so no project has to talk to Discord for identity.

What you can do with it:

- **Sign-in across projects** with a Discord account (SSO).
- **Role and permission checks** for members, based on their Discord roles.
- **Signed inbound webhooks**: a schema-validated endpoint that lets a project send MCID structured data, such as a form or an event.
- **The admin panel** to manage projects, servers, roles, synchronisation with Discord and webhooks.
- **`mcid-cli`** to do the same from a terminal.

## What uses MCID

| Project | What it uses MCID for |
|---|---|
| DevLeaderboard | SSO sign-in, an inbound webhook for account linking, and `/identities` to build a roster |
| HR-Events | SSO, permission checks, member lookup, webhook submission and rotation, and Discord provisioning |
| mc-lab | Full SSO login, role capture and `/auth/logout` |
| multAI | Admin SSO and live role lookup |

To connect a project, start with [What is MCID](apps/web/src/content/docs/start-here/what-is-mcid.mdx) and the [Quickstart](apps/web/src/content/docs/start-here/quickstart.mdx) in the developer documentation.

## Repository layout

```
apps/
  api/                 NestJS 11 API (Drizzle + Postgres + Redis) — deployed with Docker
  web/                 Next.js 16 admin panel                    — deployed on Vercel
  cli/                 mcid-cli, the MCID command-line client (projects, servers, members, roles, access, sync, webhooks, dev tools)
packages/
  contracts/           Types and constants shared by api and web (compiled, CJS + .d.ts)
  form-schema/         Inbound webhook FormSchema types, schema validator and condition evaluator, shared by api and cli
  typescript-config/   Base / nestjs / nextjs / library tsconfig presets
  eslint-config/       Shared ESLint flat-config base (typescript-eslint + prettier)
docs/                  Historical design records (the current docs are in apps/web, see below)
```

Workspace packages are named `@mcid/*`: `@mcid/api`, `@mcid/web`, `@mcid/contracts`, `@mcid/form-schema`, `@mcid/typescript-config`, `@mcid/eslint-config`. The one exception is `apps/cli`, published to npm as `mcid-cli`.

## Documentation

The developer documentation is in the admin panel app, at `/docs` (`http://localhost:3002/docs` when you run it). It covers how to integrate a project with MCID, how to run and change MCID, the generated API reference, and the reasons behind past decisions. It is MDX in [`apps/web/src/content/docs`](apps/web/src/content/docs), and tests keep it in step with the code. The files in [`docs/`](docs/README.md) are historical design records.

## Getting started

Requires Node.js >= 22 and pnpm 10 (`corepack enable` picks the pinned version from `package.json`).

```bash
pnpm install                 # once, at the repository root
cp apps/api/.env.example apps/api/.env
cp apps/web/.env.example apps/web/.env

pnpm dev                     # api on :3000 and web on :3002 (needs Postgres + Redis, see below)
```

The API needs Postgres and Redis. The easiest way is the dev compose stack, which also runs the API itself:

```bash
cd apps/api && docker compose up --build -d     # see apps/api/README.md
```

## Commands

Run from the repository root; Turborepo runs them per package in dependency order and caches the results.

| Command | What it does |
|---|---|
| `pnpm dev` | Watch-builds `@mcid/contracts`, runs the API and the web app |
| `pnpm build` | Builds everything (contracts → api, web) |
| `pnpm lint` | ESLint (note: the API's `lint` runs with `--fix`) |
| `pnpm typecheck` | `tsc --noEmit` in every package |
| `pnpm test` | Unit tests (Jest for the API, Vitest for the web and the CLI) |
| `pnpm test:e2e` | API end-to-end tests (needs Postgres, see `.github/workflows/ci.yml`) |

Target one package with a filter, e.g. `pnpm turbo run test --filter=@mcid/web`, or run a script inside it: `pnpm --filter @mcid/api run db:migrate`.

## How the packages fit together

- **`@mcid/contracts`** is a *compiled* internal package. The API is CommonJS and resolves modules the classic way, so a just-in-time TypeScript package would not load there. Every task that imports it depends on `^build` in `turbo.json`, so `pnpm build`/`test`/`typecheck` build it first; in `pnpm dev` it rebuilds on change. Keep it dependency-free and limited to things both sides really share (wire types, enum-like unions, the `admin_session` cookie name, …).
- **`@mcid/form-schema`** is compiled the same way. It holds the FormSchema language of inbound webhooks: its types, the Layer 1 schema validator and the condition evaluator. The API validates schemas with it and the CLI pre-checks them with it, so the two can never disagree. Its only runtime dependency is `validator`.
- **`@mcid/typescript-config`** and **`@mcid/eslint-config`** are config-only packages. Apps extend them (`"extends": "@mcid/typescript-config/nextjs.json"`, `import base from '@mcid/eslint-config/base'`) and keep only their own overrides.
- Dependency versions that must be pinned for security live in `overrides` in `pnpm-workspace.yaml`. Some are scoped (`jsdom>undici`, `msw>path-to-regexp`) because a global pin broke the web test tooling — prefer scoped overrides.

## Deployment

### API — Docker (dokploy)

Only the backend ships as a container. CI builds and pushes the image to GHCR on `main`:

```bash
docker build -f apps/api/Dockerfile .      # run from the repository root
```

The Dockerfile uses `turbo prune @mcid/api --docker`, so the image contains only the API and the workspace packages it depends on. Compose files live in `apps/api/` (`docker-compose.yml` for dev, `docker-compose.prod.yml` for dokploy, `docker-compose.fuzz.yml` for fuzzing). See [`apps/api/DEPLOY.md`](apps/api/DEPLOY.md).

### Web — Vercel

The web app is not containerised. Import the repository in Vercel as a project with:

| Setting | Value |
|---|---|
| Root Directory | `apps/web` (keep *Include source files outside of the Root Directory* enabled) |
| Build Command | `cd ../.. && pnpm turbo run build --filter=@mcid/web` (builds `@mcid/contracts` first) |
| Ignored Build Step | `npx turbo-ignore @mcid/web` |
| Environment variables | `NEXT_PUBLIC_API_URL` (API URL including `/api`), `NEXT_PUBLIC_APP_URL` |

Add the Vercel domain to `CORS_ORIGINS` on the API.

## CI

`.github/workflows/ci.yml` runs lint + typecheck, unit tests with coverage, a full build and a check that the generated API docs are current for every push/PR to `main` and `dev`, API e2e tests against Postgres, and the API image build on `main`.

## License

MIT, see [`LICENSE`](LICENSE). Every workspace package is MIT too, including the ones bundled into the published `mcid-cli`.
