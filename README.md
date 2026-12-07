# AI Traveler Chat

A self-hostable conversational AI demo with email authentication, streaming chat, optional text-to-speech, a credit ledger, and an operator dashboard. The default persona and bundled avatar are fictional placeholders. This project is not affiliated with or an endorsement by any real person.

## Requirements

- Node.js 22.12 or newer
- PostgreSQL for production; local demo mode can use SQLite
- Optional compatible chat, speech, email, and payment provider credentials

## Run locally

```sh
npm ci
npm run setup
npm run build
npm start
```

The demo server listens on `127.0.0.1:4318`. Copy `.env.example` to `.env` and configure provider values as needed. Never use demo authentication or simulated payments in production. The admin UI is available at `/admin` after an administrator is created with the offline CLI described by `scripts/admin-user.mjs --help`.

## Tests and build

```sh
npm test
npm run build
```

GitHub Actions runs these checks for pushes and pull requests. PostgreSQL integration and browser tests require separate local test services and are not run against production.

## Deployment

A Docker Compose example is provided in `deploy/compose.yaml`. Configure a dedicated PostgreSQL database and provide secrets through an untracked environment file. Review the deployment file and [Operations](docs/OPERATIONS.md) before deploying; do not point it at a database containing unrelated applications.

## Data and assets

Generated audio, databases, browser sessions, deployment credentials, and user records are private runtime data and must not be committed. The bundled avatar is an original generic placeholder. Configure only voices and images that you own or have permission to use and redistribute. Provider voice IDs do not establish rights to a person's identity or voice.

## License

The software is licensed under MIT. Third-party services retain their own terms. See [LICENSE](LICENSE) and [SECURITY.md](SECURITY.md).
