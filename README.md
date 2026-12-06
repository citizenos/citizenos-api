# CitizenOS-API

* CitizenOS API - https://api.citizenos.com
* Interactive API Docs (dev/test) - http://api.citizenos.com/documentation

## Documentation

* [Documentation Hub & System Context](docs/index.md)
* [System & Application Architecture](docs/architecture.md)
* [Domain Catalog & Bounded Context Map](docs/domains/index.md)
* [Data Model & ER Diagrams](docs/data-model.md)
* [Security, Configuration & Operations](docs/security-and-operations.md)
* [Domain Glossary (CONTEXT.md)](CONTEXT.md)

**TOC:**

<!-- toc -->

- [Running locally](#running-locally)
  * [Prerequisites](#prerequisites)
  * [Installing](#installing)
  * [Configuration](#configuration)
  * [Running](#running)
  * [Updating](#updating)
  * [Testing](#testing)
  * [Debugging](#debugging)
  * [Issues](#issues)
    + [FATAL ERROR: Committing semi space failed. Allocation failed - process out of memory](#fatal-error-committing-semi-space-failed-allocation-failed---process-out-of-memory)
    + [Endpoint GET "/api/auth/google/callback" failed miserably. Status: undefined Stack: InternalOAuthError: failed to fetch user profile](#endpoint-get-apiauthgooglecallback-failed-miserably-status-undefined-stack-internaloautherror-failed-to-fetch-user-profile)
- [Contributing](#contributing)
  * [Pull requests](#pull-requests)
  * [DB changes](#db-changes)
- [Improvement ideas](#improvement-ideas)

<!-- tocstop -->

## Running locally

### Prerequisites

* [Understand the architecture of CitizenOS platform](docs/index.md)
* Software
    * Node.js `24.19.0` (see `engines.node` in `package.json`)
    * PostgreSQL >= 15
    * Redis >= 7
    * Etherpad-Lite - https://github.com/citizenos/etherpad-lite-heroku. See the README.md and use the `config/local.json.example` as a basis to get the right plugin configuration.
    * OPTIONAL: 7zip (https://www.7-zip.org/) - `7z` executable in PATH. Used to generate BDOC-s wrapped in ZIP, initially used and designed for containers sent to Estonian Parliament. To install on Debian/Ubuntu (`apt-get install 7zip` or `apt-get install p7zip-full`).

### Installing

* Get the source - `git clone git@github.com:citizenos/citizenos-api.git`
* Go to the source directory - `cd citizenos-api`
* Install dependencies - `npm install`
* Add to dev.api.citizenos.com to your hosts file - `sudo -- sh -c -e "echo '127.0.0.1 dev.api.citizenos.com' >> /etc/hosts"`
* Create the DB:
    ```
    sudo su -c "DATABASE_URL=postgres://citizenos:citizenos@localhost:5432/citizenos npm run dbcreate" postgres
    ```
* Create DB user:
    * **NOTE:** DO NOT use this in production, you may want different privileges! 
    ```
    sudo su -c "psql -c \"CREATE USER citizenos WITH PASSWORD 'citizenos'\"" postgres
    sudo su -c "psql -c \"GRANT ALL PRIVILEGES ON DATABASE citizenos TO citizenos\"" postgres
    ```
      
### Configuration

We use https://github.com/lorenwest/node-config.

Configuration files are in `./config` directory.

Order of applying, further down the list overrides value from the sources above it:

* `default.json` - Global configuration that is same for all environments.
* `{process.env.NODE_ENV}.json` - Environment specific overrides.
* `local.json` - Your local configuration that you create your self. This file is for YOUR SPECIFIC overrides, the file is in .gitignore so you don't accidentally commit it.
* ENV - configuration values defined in environment variables. What can be overwritten there, can be read from `custom-environment-variables.json`

Examples of Citizen OS API configuration: https://github.com/citizenos/citizenos-api/wiki/Configuration

### Running

* Start the app - `npm start`
* By default API is available https://dev.api.citizenos.com:3003 or over plain HTTP http://dev.api.citizenos.com:3002.

**NOTES:**

* When using over HTTPS you need to add `./config/certs/citizenosCARoot.pem` to your trusted CA certificate store or browsers will complain.


### Updating

You need to do the following to update Citizen OS on your server:

* Pull new code from GitHub. Production environments should use `prod` branch.
* Run migrations on your DB to apply DB changes - https://github.com/citizenos/citizenos-api/wiki/DB-Migrations

### Testing & Linting

* Ensure PostgreSQL and Redis are running (plus `etherpad-lite` for full end-to-end Etherpad integration specs).
* Run Mocha tests: `npm test`
* Run parallel worker tests (after initializing worker DBs with `DATABASE_URL=... npm run test:setup`): `npm run test:parallel`
* Run ESLint (0 warnings enforced in CI): `npm run eslint`
* Container setup: `docker compose up` (see `Dockerfile` and `docker-compose.yml`); CI runs via `.github/workflows/ci.yml`.

### Debugging

* By default logs are in `./logs/app.log`


### Issues

#### FATAL ERROR: Committing semi space failed. Allocation failed - process out of memory

Node.JS runs out of memory. This can be solved by tuning the garbage collection (GC) of Node.JS runtime via V8 options.

* `--max-old-space-size` - Max size of the old generation (in Mbytes). By default it's 1.5GB. Set it to amount that is maximum that you want Node.JS process to allocate. Example: `node --max-old-space-size=250 ./bin/www`

Reading:

* All available V8 options - https://gist.github.com/sarupbanskota/a68e8148aa4cdc95e66a1b0e93df48ef

#### Endpoint GET "/api/auth/google/callback" failed miserably. Status: undefined Stack: InternalOAuthError: failed to fetch user profile

Google+ API is not enabled. Enable Google+ API at https://console.developers.google.com/apis/library/plus.googleapis.com by clicking "ENABLE".


## Contributing

### Pull requests

* All pull requests target `development` (integration) or `main` (release)

### DB changes

DB changes require migrations, please read https://github.com/citizenos/citizenos-api/wiki/DB-Migrations

## Improvement ideas

* Support different authentication and signing methods so that anyone could add their country specifics. That takes us to modular architecture where ideally I would like to add new methods by installing a module and configuring it.
* Implement generic "if this, then that" engine where anyone can plug into Topic state changes with their own custom logic. Right now for example Rahvaalgatus.ee has a flow where a signed document is sent to Parliament via e-mail, but this is very region/partner specific.  
* Email layout designing should be much simpler. Right now there is hard-coded CitizenOS layout and special layout for Rahvaalgatus.ee. We may consider using MailChimp or other services so that there is a separate service where mails are designed and sent and for which each Partner pays themselves.
* ...
