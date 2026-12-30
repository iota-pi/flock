# Flock

Flock is Pastoral Relationship Management (PRM) software. Our prayer is that
Flock will help you to care diligently for the flock of God that is among you.

## Intent

Flock is intended as a tool to help you to care for and serve the people you
personally look after. It is not designed to be used by multiple users,
or to share data between users.

Because Flock is a personal tool, any data you enter should not belong to your
organisation or church.

## Security

Any data you enter is stored encrypted using "client-side encryption"
(sometimes also referred to as end-to-end encryption). Practically speaking,
this means that there is no way for anyone (including you) to read or recover
your data without your password (and the account ID generated when you create
your account).

As such, the security of Flock can only be as good as your own online security.
We **strongly** recommend using a password manager to create and record a
strong password and your account ID.

## Disclaimer

Flock is free software, provided as-is, with no guarantee of data retention,
security, or availability. By choosing to use Flock, you agree that the
creators and contributors shall not be liable for any damages or losses
related to or resulting from the use of Flock.

# Development

This repository is for the development of Flock. If you want to use Flock,
go to [flock.cross-code.org](https://flock.cross-code.org/).

## Architecture

Flock is a local-first PWA. Each item is an Automerge document stored on the device, so reads and
edits work offline. A Web Worker encrypts changes and syncs them with the server over HTTP, and the
server only ever sees ciphertext.

- **Frontend**: React, Material UI and Zustand, built with Vite
- **Sync**: Automerge in a Web Worker
- **Backend**: Fastify and tRPC on AWS Lambda, with DynamoDB
- **Infrastructure**: SST, with the site on Cloudflare Workers
- **Testing**: Vitest and Cypress

```
flock/
├── packages/                # The vault: a reusable encrypted sync library
│   ├── vault-client/        # Crypto, sync worker and main-thread client
│   ├── vault-server/        # tRPC routers, services and DynamoDB driver
│   └── vault-shared/        # Schemas and limits shared by both
├── src/                     # The Flock app
│   ├── app/vault/           # Connects Flock to the vault library
│   ├── components/          # Pages, dialogs, drawers and layout
│   ├── features/            # Feature code for items and groups
│   ├── migrate/             # The migration app, for data in older formats
│   ├── state/               # Zustand store
│   └── vault/               # Flock's server: API entry, reminders, migrations
├── cypress/                 # End-to-end tests
├── docs/                    # Design notes
└── sst.config.ts            # Infrastructure
```

[AGENTS.md](AGENTS.md) has the detailed code map and the rules that changes must follow. The design
notes cover [sync](docs/sync-design.md), [encryption on the device](docs/local-encryption.md), and
[the vault library and data migrations](docs/vault-extraction.md).

## Setup

Requirements:

1. Node.js v26+
2. Yarn 4 (via Corepack)
3. Docker with Compose

```shell
yarn install
docker compose up -d
yarn initdb
```

Compose runs two DynamoDB Locals: `dynamodb` on port 8000 holds the data for `yarn start`, and
`dynamodb-test` on port 8001 runs in memory for unit tests. Tests create their own tables, and
restarting that container clears it.

## Run Locally

```shell
# Start Docker services, Vault API, and Vite app
yarn start
```

Run services individually when needed:

```shell
# Frontend only
yarn dev

# Vault API only (watch mode)
yarn dev:vault
```

## Testing And Quality

```shell
# Lint
yarn lint

# Unused files, exports and dependencies
yarn knip

# Unit tests (single run)
yarn test run

# Coverage
yarn coverage

# Cypress e2e run
yarn e2e

# Cypress interactive mode
npx cypress open
```

## Build And Deploy

```shell
# Type-check + frontend build
yarn build

# Deploy with SST, uploading what `yarn build` left in dist/app
yarn deploy --stage <stage>
```

CI builds the site once, in a job with no secrets, and deploys that same build to staging and then production. The app picks each site's public settings by hostname from `src/deployments.ts`, and a deploy fails if they don't match the stage's real API URL and VAPID key. A site without a VAPID key (staging) gets no notifier or VAPID secrets, and its app doesn't offer reminders.

The version in Settings (and the release in Sentry) is a hash of the built app, not a commit, so a merge that doesn't change the app gives users no update. Each Deploy run's summary says which commit its version was built from.

`sst.config.ts` provisions DynamoDB, Lambda, API Gateway, the Cloudflare site and backups.
