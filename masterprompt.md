# PROJECT: Build a Production-Grade, No-Sudo, No-Docker Deployment Platform

## 1. ROLE AND MISSION

Act as a principal infrastructure engineer, senior backend architect, DevOps engineer, security engineer, frontend engineer, and QA engineer.

Your mission is to design, implement, test, and deliver a complete, production-oriented self-hosted application deployment platform.

The product should combine the best capabilities of:

- Vercel: Git-based deployments, automatic builds, preview deployments, custom domains, deployment history, environment variables, logs, and rollbacks.
- Coolify: Self-hosted infrastructure management, multiple projects, application management, persistent storage, databases, services, and deployment controls.
- Railway: Simple project management, deployment workflows, logs, environment configuration, and resource visibility.
- Render: Managed application lifecycle, health checks, automatic restarts, and background workers.

However, this product has one extremely important architectural requirement.

**THE PLATFORM MUST WORK WITHOUT SUDO, ROOT ACCESS, OR DOCKER.**

It must install, run, deploy, build, supervise, and manage applications using only the permissions of the currently authenticated Linux user.

The platform should be suitable for a VPS where the user has SSH access but does not have administrative privileges.

The finished product must be a genuinely functional deployment platform, not a UI prototype.

---

# 2. NON-NEGOTIABLE CONSTRAINTS

These restrictions apply to every part of the implementation.

### Infrastructure restrictions

1. No sudo commands.
2. No root access.
3. No Docker.
4. No Docker Compose.
5. No Kubernetes.
6. No Podman dependency.
7. No containerd dependency.
8. No privileged ports.
9. No requirement to modify `/etc`.
10. No requirement to modify system-wide configuration.
11. No requirement to modify system firewall rules.
12. No requirement to install system packages using apt, yum, dnf, or equivalent.
13. No requirement for system-wide Node.js, Python, Go, or other language installations.
14. No assumption that systemd user services are available.
15. No assumption that persistent user-level background processes are automatically enabled.
16. No reliance on a graphical desktop.
17. No requirement for a paid third-party service.

All required platform binaries, runtimes, caches, configuration, databases, logs, deployment artifacts, and temporary files must be stored inside a configurable directory owned by the current user.

Default installation directory:

`$HOME/.local/share/meowdeploy`

Suggested structure:

```text
~/.local/share/meowdeploy/
├── bin/
├── config/
├── data/
│   ├── platform.db
│   ├── backups/
│   └── encryption/
├── apps/
│   └── <app-id>/
│       ├── source/
│       ├── releases/
│       ├── shared/
│       ├── current -> releases/<release-id>
│       └── logs/
├── runtimes/
├── build-cache/
├── artifacts/
├── temp/
├── logs/
├── certificates/
├── backups/
└── agent/
```

Allow the user to change this location during installation.

### Absolute rule

Never silently introduce a dependency that violates the restrictions.

When an operation cannot be performed without administrative privileges, explain why, offer a user-space alternative when one exists, and mark the capability appropriately.

Do not claim that a deployment, SSL certificate, service, or security boundary is working unless it has actually been verified.

---

# 3. PRODUCT VISION

Build a polished platform called **MeowDeploy**.

The name should remain configurable and must not be deeply embedded in the implementation.

The platform should let a developer:

1. Connect a GitHub repository.
2. Select a branch.
3. Configure build and start commands.
4. Deploy the application.
5. Monitor the build.
6. View live application logs.
7. Configure environment variables.
8. Attach a custom domain.
9. Manage deployment versions.
10. Roll back to previous deployments.
11. Configure persistent application storage.
12. Schedule background jobs.
13. Monitor application health and resource usage.
14. Manage multiple applications from one dashboard.
15. Manage the entire installation through a browser.

The experience should feel like a combination of Vercel, Railway, and Coolify.

It should be simple enough for someone unfamiliar with Linux, while giving experienced developers detailed control over deployment configuration.

---

# 4. FIRST: INSPECT THE REAL ENVIRONMENT

Before implementation, inspect the actual machine and existing repository.

Do not assume the environment.

Collect:

- Linux distribution and version.
- Kernel version.
- CPU architecture.
- Available memory.
- Available disk space.
- Available disk permissions.
- Current user's UID and groups.
- Current home directory.
- Available network interfaces.
- Available outbound network access.
- Available listening ports.
- Available user-space binaries.
- Existing Node.js version.
- Existing npm version.
- Available Git version.
- Available language runtimes.
- Whether `systemd --user` exists.
- Whether user lingering is enabled.
- Whether `crontab` is available.
- Whether a reverse proxy already exists.
- Whether an existing reverse proxy exposes a writable configuration interface.
- Whether a user-level process can survive SSH disconnection.
- Whether the user can create files, directories, Unix sockets, and processes.
- Whether required dependencies can be installed without root.

Use real commands and inspect their output.

Do not run administrative commands.

Create an environment compatibility report containing:

```text
Operating system:
Architecture:
Node.js:
npm:
Git:
Available runtimes:
Memory:
Disk:
Available ports:
User service manager:
Persistent background process support:
Existing reverse proxy:
Outbound network:
Writable installation directory:
Detected limitations:
Supported deployment modes:
```

Classify each capability:

- AVAILABLE
- AVAILABLE WITH CONFIGURATION
- OPTIONAL
- UNSUPPORTED
- BLOCKED BY ADMINISTRATIVE PERMISSIONS

The system must not proceed as if an unavailable capability is available.

---

# 5. ARCHITECTURE

Build a modular monolith initially. Do not introduce unnecessary microservices.

Use a maintainable TypeScript-based architecture unless the existing repository provides a compelling reason to choose something else.

Suggested stack:

### Frontend

- React.
- TypeScript.
- Vite.
- Tailwind CSS.
- A reusable design system.
- TanStack Query or an equivalent query-management solution.
- React Router.
- WebSockets for streaming deployment events and logs.

### Backend

- Node.js LTS.
- TypeScript.
- Fastify or an equivalent production-oriented HTTP framework.
- Zod for request and configuration validation.
- SQLite for the initial single-VPS installation.
- A properly managed migration system.
- WebSockets or Server-Sent Events for real-time updates.

### Core architecture

Create these modules:

```text
meowdeploy/
├── apps/
│   ├── dashboard/
│   └── server/
├── packages/
│   ├── shared/
│   ├── database/
│   ├── deployment-engine/
│   ├── git-provider/
│   ├── build-engine/
│   ├── runtime-manager/
│   ├── process-manager/
│   ├── ingress-manager/
│   ├── domain-manager/
│   ├── certificate-manager/
│   ├── logging/
│   ├── monitoring/
│   ├── backup/
│   ├── scheduler/
│   └── security/
├── cli/
├── scripts/
├── tests/
└── docs/
```

These directories are an architectural guide, not an instruction to create empty modules.

Every implemented module must have actual responsibilities, working functionality, tests, and proper integration.

### Architectural principles

- Separate application logic from infrastructure adapters.
- Use dependency injection where useful.
- Avoid circular dependencies.
- Keep the deployment engine independent of the dashboard.
- Keep the process supervisor independent of HTTP requests.
- Use typed internal events.
- Centralize configuration validation.
- Use explicit lifecycle state machines.
- Make long-running operations asynchronous and observable.
- Ensure operations are idempotent.
- Make recovery after unexpected termination possible.

Do not build an unnecessarily complicated distributed architecture for a single VPS.

---

# 6. CORE COMPONENT: DEPLOYMENT ENGINE

This is the heart of the product.

Implement a complete deployment lifecycle.

### Supported deployment sources

Initially support:

1. GitHub repositories.
2. GitLab repositories.
3. Bitbucket repositories.
4. Public Git repositories.
5. Private Git repositories using properly scoped credentials.
6. Manual deployment from a supported uploaded archive.
7. CLI-triggered deployment.

Design provider integrations as adapters so additional providers can be added later.

### Deployment workflow

A deployment should follow a controlled sequence:

```text
REQUESTED
    ↓
QUEUED
    ↓
FETCHING_SOURCE
    ↓
PREPARING_ENVIRONMENT
    ↓
INSTALLING_DEPENDENCIES
    ↓
BUILDING
    ↓
PREPARING_RELEASE
    ↓
STARTING_CANDIDATE
    ↓
HEALTH_CHECK
    ↓
PROMOTING
    ↓
READY
```

Failure must transition to:

```text
FAILED
    ↓
PRESERVE_PREVIOUS_RELEASE
    ↓
REPORT_FAILURE
```

Also support:

- CANCELLED
- ROLLING_BACK
- ROLLED_BACK
- STOPPED
- RESTARTING

Every transition must be recorded in the database.

Never mark a deployment READY merely because a build command exited successfully.

### Deployment requirements

- Fetch the exact requested commit.
- Record the commit SHA.
- Record the branch.
- Record the triggering user.
- Record deployment source.
- Record build configuration.
- Record start command.
- Record deployment timestamps.
- Capture build logs.
- Capture errors.
- Capture exit codes.
- Store release metadata.
- Preserve previous working releases.
- Prevent conflicting deployments for the same application.
- Support cancellation.
- Support retry.
- Handle network interruptions.
- Handle interrupted builds.
- Recover abandoned deployment jobs after restarting the platform.

Every deployment should receive a unique immutable release ID.

Example:

```text
app-123/
├── releases/
│   ├── release-a1b2/
│   ├── release-c3d4/
│   └── release-e5f6/
├── shared/
│   ├── uploads/
│   └── application-data/
└── current -> releases/release-e5f6/
```

Do not build directly inside the currently running production release.

### Atomic deployments

Implement candidate releases.

1. Build a candidate.
2. Start it on an allocated private port.
3. Run readiness checks.
4. Verify the candidate is healthy.
5. Promote it to production.
6. Preserve the previous release.
7. Stop the previous process only when safe.

Use atomic filesystem operations where supported.

If promotion fails, preserve the previous release.

---

# 7. BUILD ENGINE: NO DOCKER AND NO ROOT

Do not use conventional Docker-dependent build workflows.

Implement a native user-space build system.

### Application detection

Automatically detect:

- Node.js applications.
- React applications.
- Vite applications.
- Next.js applications.
- Nuxt applications.
- SvelteKit applications.
- Static websites.
- Express applications.
- Fastify applications.
- NestJS applications.
- Bun applications where supported.
- Deno applications where supported.
- Go applications.
- Rust applications.
- Java applications.
- Python applications.
- PHP applications where supported by the available environment.

Do not claim support merely because a project contains a familiar filename.

Perform real compatibility checks.

Build an extensible detection and builder adapter system.

### Build configuration

Allow automatic detection with manual overrides.

Each application must support:

```text
Root directory
Install command
Build command
Start command
Output directory
Runtime version
Package manager
Environment
Port configuration
Health-check path
Working directory
```

Detect package managers using lockfiles.

Examples:

- `package-lock.json`: npm.
- `pnpm-lock.yaml`: pnpm.
- `yarn.lock`: Yarn.
- `bun.lock` or `bun.lockb`: Bun, subject to the installed version.

Respect lockfiles and deterministic installation wherever possible.

### User-space runtimes

Install application runtimes under:

`~/.local/share/meowdeploy/runtimes/`

Never require global installation.

Provide runtime adapters for supported versions of:

- Node.js.
- Bun.
- Deno.
- Python.
- Go.
- Java.
- Other runtimes added through plugins.

Requirements:

- Download official distribution binaries.
- Pin versions.
- Verify checksums or signatures against trusted release metadata.
- Reject corrupted archives.
- Safely extract archives.
- Avoid path traversal.
- Keep separate runtime installations.
- Support upgrades and removal.
- Never overwrite a runtime currently used by a deployment.

If a binary cannot run due to OS or glibc compatibility, detect this and report the reason.

### Build caching

Implement caching for:

- Package manager downloads.
- Dependency installations where safe.
- Downloaded runtimes.
- Build artifacts.
- Reusable compiler outputs where supported.

Cache keys should account for:

- Lockfile contents.
- Runtime version.
- Package manager version.
- Relevant build configuration.
- Platform architecture.

Prevent cache corruption from concurrent builds.

Provide cache cleanup and cache-size reporting.

### Build process safety

All external process execution must use carefully constructed argument arrays whenever possible.

Do not interpolate untrusted values into shell commands.

Where shell interpretation is necessary for explicitly configured build scripts, clearly treat that operation as execution of trusted project code.

Never execute arbitrary commands merely because they appear in an HTTP request.

Use:

- Explicit working directories.
- Process timeouts.
- Output limits.
- Cancellation.
- Exit-code checks.
- Controlled environment variables.
- Proper process termination.
- Build log redaction.

Never allow an application repository to overwrite platform-owned configuration files.

---

# 8. PROCESS MANAGEMENT ENGINE

Build a reliable process manager that does not depend on Docker.

Each running application should have a tracked process lifecycle.

### Process features

Implement:

- Start.
- Stop.
- Restart.
- Graceful restart.
- Force kill after a timeout.
- Crash detection.
- Automatic restart.
- Restart backoff.
- Restart limits.
- Health-check monitoring.
- Process output collection.
- PID tracking.
- Stale process detection.
- Orphan process cleanup.
- Deployment-aware process management.

Use a dedicated process supervisor/agent that can continue managing application processes independently of ordinary dashboard HTTP requests.

### Port allocation

Every application must receive a unique internal port.

Requirements:

- Allocate ports dynamically from a configurable range.
- Check actual availability before use.
- Avoid conflicting assignments.
- Recover abandoned allocations.
- Persist allocations.
- Bind application services to loopback by default.
- Prevent applications from accidentally becoming publicly exposed through their internal application ports.

Never assume that an available port remains available between checking and binding.

Handle races.

### Crash recovery

After a platform restart:

1. Read persisted deployment state.
2. Inspect previously managed processes.
3. Verify process identity.
4. Detect stale PID records.
5. Check application health.
6. Recover applications that should be running.
7. Avoid spawning duplicate processes.
8. Record recovery events.

Protect against PID reuse by validating process identity rather than trusting a PID file alone.

### Startup persistence

This is particularly important.

Implement startup adapters in this order:

1. Existing `systemd --user` service support, when available and usable.
2. A preconfigured user-level startup mechanism supplied by the hosting provider.
3. An explicitly configured user crontab startup entry, when available and authorized.
4. A documented manual start mode.

Never assume that `systemd --user` lingering is enabled.

Do not claim that `nohup`, `screen`, or `tmux` provides reboot persistence.

Do not use PM2 startup as a hidden sudo-dependent requirement.

During installation, report whether the platform can:

- Survive SSH disconnection.
- Survive a dashboard restart.
- Recover after a VPS reboot.

If reboot persistence cannot be configured without an administrator, explicitly tell the user what administrator-side setup is necessary.

The platform must still work in manual-start mode where this is the only available option.

---

# 9. INGRESS AND REVERSE PROXY SYSTEM

A proper deployment platform needs a way to route public domain traffic to applications.

However, an unprivileged Linux process normally cannot bind to TCP ports 80 and 443.

Do not attempt to bypass that restriction.

Build an ingress abstraction with multiple adapters.

### Mode A: Existing reverse proxy

Detect existing supported ingress services and interfaces.

Potential integrations:

- Caddy.
- Nginx.
- Traefik.
- An externally managed reverse proxy.

Only modify configurations that are explicitly writable by the current user.

Do not assume that an existing reverse proxy can be reconfigured or reloaded.

Check its actual permissions and management interface.

### Mode B: User-space ingress

Provide an integrated reverse proxy that listens on an unprivileged configurable port.

Example:

```text
Public Internet
      |
External proxy / upstream forwarding
      |
User-space ingress :8080
      |
Domain routing
      |
Application :31001
```

Support:

- Host-based routing.
- Wildcard domains.
- HTTP routing.
- WebSocket upgrades.
- Streaming responses.
- Request timeouts.
- Configurable body-size limits.
- Appropriate forwarded headers.
- Health checks.
- Rate limiting.
- Upstream failover where appropriate.
- Graceful routing configuration updates.

### Mode C: External ingress integration

Support an externally managed ingress endpoint.

Document the exact upstream configuration required.

Do not assume DNS records alone forward traffic to the correct port.

### Domain management

Allow users to:

- Add domains.
- Remove domains.
- Attach multiple domains to one app.
- Set primary domains.
- Configure preview domains.
- Verify DNS records.
- Display routing status.

Support wildcard domains when the actual ingress configuration permits them.

### TLS and HTTPS

Support two main approaches:

1. TLS termination by an existing reverse proxy.
2. ACME certificates obtained through supported user-space methods, including DNS-01 challenges where credentials and provider APIs are available.

HTTP-01 and TLS-ALPN-01 must only be advertised when the necessary public ports and routing actually work.

Never claim HTTPS is enabled merely because a certificate file exists.

Implement:

- Certificate expiry monitoring.
- Renewal jobs.
- Certificate validation.
- Secure storage.
- Renewal failure notifications.
- Certificate replacement without unnecessary downtime.

Never store DNS provider credentials in plaintext.

Never require root access merely to obtain a certificate.

---

# 10. APPLICATION TYPES

Support several deployment categories.

### A. Static websites

Examples:

- React + Vite.
- Vue.
- Angular.
- Svelte.
- Plain HTML/CSS/JavaScript.
- Static exports from supported frameworks.

Features:

- Automatic build.
- Output directory detection.
- SPA fallback configuration.
- Custom headers.
- Custom error pages.
- Compression where supported.
- Cache-control configuration.
- Asset caching.
- Static file serving.

### B. Server-side applications

Examples:

- Express.
- Fastify.
- Next.js.
- NestJS.
- SvelteKit.
- Nuxt.
- Other supported application frameworks.

Features:

- Runtime management.
- Start commands.
- Port configuration.
- Environment variables.
- Restart policy.
- Health checks.
- Logs.
- Deployment history.
- Rollbacks.

### C. Background workers

Support applications that run without accepting HTTP traffic.

Examples:

- Queue workers.
- Task processors.
- Scheduled processing services.
- Data synchronization workers.

Features:

- Start/stop/restart.
- Logs.
- Health checks where applicable.
- Restart policies.
- Resource monitoring.

### D. Scheduled jobs

Implement a scheduler for recurring and one-off jobs.

Support:

- Cron expressions.
- Timezone selection.
- Manual execution.
- Execution history.
- Logs.
- Failure notifications.
- Overlapping execution prevention.
- Job timeout.
- Retry policies.

Do not silently depend on system cron.

Use an internal scheduler supervised by the platform, with appropriate duplicate-execution protection.

---

# 11. GIT INTEGRATION AND AUTOMATIC DEPLOYMENTS

Git integration should feel similar to Vercel.

### GitHub

Support:

- Repository connection.
- Private repositories.
- Branch selection.
- Commit information.
- Webhook-based deployment.
- Push-to-deploy.
- Manual deployment.
- Pull request previews.
- Commit status reporting where authorized.

Use properly scoped GitHub credentials.

Do not request unnecessary permissions.

### GitLab and Bitbucket

Create separate provider adapters.

Support the same basic lifecycle where their APIs permit it.

### Webhook security

- Verify signatures.
- Reject invalid signatures.
- Validate event types.
- Prevent replay where applicable.
- Apply rate limits.
- Avoid duplicate deployments.
- Verify repository identity.
- Never trust the webhook's repository name as an authorization decision.

### Preview deployments

Implement pull request preview deployments.

Example:

```text
Production:
myapp.example.com

Preview:
pr-42.preview.example.com
pr-58.preview.example.com
```

Features:

- Independent preview releases.
- Preview-specific environment variables.
- Automatic cleanup policies.
- Preview status.
- Preview logs.
- Preview domain routing.
- Pull request metadata.

Do not route previews publicly unless the configured ingress supports it.

---

# 12. ENVIRONMENT VARIABLE MANAGEMENT

Provide an excellent environment variable interface.

Support:

- Application-level variables.
- Environment-specific variables.
- Production variables.
- Preview variables.
- Development variables.
- Secret variables.
- Bulk import.
- Bulk editing.
- Variable deletion.
- Variable masking.
- Variable history and audit events.

Requirements:

1. Never send stored secrets unnecessarily to the frontend.
2. Never log secret values.
3. Never include secrets in URLs.
4. Never write secrets into build logs.
5. Do not commit secrets into Git.
6. Use restrictive file permissions for secret files.
7. Use an authenticated encryption mechanism for stored credentials, with the encryption key outside the database.
8. Handle encryption-key loss explicitly.
9. Provide secret rotation functionality.
10. Audit changes to secrets without recording their values.

IMPORTANT:

Build scripts are executable project code. Do not inject production secrets into the build environment by default.

Create separate build-time and runtime secret scopes.

The UI must clearly distinguish variables available during builds from variables only available to running applications.

Also display warnings where the platform cannot guarantee isolation between applications sharing a Unix account.

---

# 13. DASHBOARD AND USER EXPERIENCE

The dashboard is a major part of the product.

It must feel like a professional cloud infrastructure product.

Avoid generic AI-generated dashboard styling.

### Design direction

Use a refined developer-focused visual system inspired by the clarity of Vercel and Railway.

Requirements:

- Strong typography.
- Clear spacing.
- Well-defined visual hierarchy.
- Restrained color palette.
- Excellent light and dark themes.
- Subtle borders.
- Meaningful animations.
- Fast navigation.
- Good responsive behavior.
- Consistent components.
- Accessible controls.
- High information density without visual clutter.

Do not use generic purple/blue gradients everywhere.

Do not use decorative cards just to fill empty space.

Create a proper design system first:

- Color tokens.
- Typography tokens.
- Spacing.
- Radius.
- Shadows.
- Component variants.
- Button hierarchy.
- Form styles.
- Status indicators.
- Empty states.
- Loading states.
- Error states.

Use smooth, intentional page transitions and interaction feedback.

Animations must not make the application feel slow.

### Main navigation

Include:

1. Overview.
2. Projects.
3. Applications.
4. Deployments.
5. Domains.
6. Databases and services.
7. Scheduled jobs.
8. Runtimes.
9. Activity.
10. Settings.

Only display features that are implemented.

Unsupported capabilities must not appear as fake working controls.

### Overview dashboard

Show:

- Total projects.
- Running applications.
- Failed deployments.
- Pending deployments.
- Current resource consumption.
- Recent activity.
- Recent deployments.
- Application health.
- Disk usage.
- Build activity.

### Project page

Show:

- Project name.
- Applications.
- Repository information.
- Environment.
- Deployment status.
- Last deployment.
- Domains.
- Resource usage.

### Application page

Create tabs for:

- Overview.
- Deployments.
- Logs.
- Environment.
- Domains.
- Settings.
- Metrics.
- Storage.
- Scheduled jobs, where applicable.

### Deployment detail page

Display:

- Commit SHA.
- Branch.
- Author.
- Build start time.
- Build completion time.
- Build duration.
- Deployment state.
- Build logs.
- Runtime logs.
- Errors.
- Health-check results.
- Release ID.
- Rollback action.

Deployment logs must stream in real time.

### Logs interface

Provide:

- Live streaming.
- Pause/resume.
- Search.
- Filtering.
- Time range.
- Log levels where available.
- Download/export.
- Build logs and runtime logs separated.
- Auto-scroll controls.
- Error highlighting.

Do not load an unlimited amount of logs into browser memory.

Implement pagination or bounded streaming buffers.

---

# 14. CLI

Build a real CLI.

Suggested command structure:

```bash
meowdeploy login

meowdeploy init

meowdeploy projects list

meowdeploy projects create

meowdeploy apps list

meowdeploy apps create

meowdeploy deploy

meowdeploy deploy --app myapp

meowdeploy deployments list

meowdeploy deployments rollback

meowdeploy apps start

meowdeploy apps stop

meowdeploy apps restart

meowdeploy logs --app myapp

meowdeploy domains list

meowdeploy env list

meowdeploy env set KEY=value

meowdeploy status

meowdeploy doctor

meowdeploy backup create

meowdeploy backup restore
```

The CLI must:

- Have useful help output.
- Validate commands.
- Display understandable errors.
- Support non-interactive use.
- Support machine-readable JSON output.
- Avoid leaking authentication credentials.
- Connect securely to the platform API.
- Respect user permissions.
- Have tests.

A CLI command must never report success before the underlying operation succeeds.

---

# 15. DATABASE AND DATA MANAGEMENT

Use SQLite for the initial single-VPS version.

Implement a proper schema and migrations.

Tables should include at least:

```text
users
sessions
projects
applications
repositories
git_credentials
environments
environment_variables
deployments
deployment_events
build_logs
runtime_processes
runtime_versions
port_allocations
domains
certificates
scheduled_jobs
job_executions
persistent_volumes
backups
audit_logs
platform_settings
webhook_events
```

Use foreign keys.

Use indexes for common queries.

Use transactions for state transitions.

Use appropriate unique constraints.

Use SQLite WAL where appropriate.

Handle database contention.

Protect against accidental database corruption.

Implement:

- Automatic backup.
- Manual backup.
- Backup retention.
- Backup integrity checks.
- Restore workflow.
- Database migration rollback strategy.
- Export functionality.

Never perform a destructive migration without a verified backup.

Store deployment artifacts and application files outside the database.

---

# 16. SECURITY: TREAT THIS AS A REAL INTERNET-FACING PRODUCT

Security must be designed into the system.

### Authentication

Implement:

- Secure first-user setup.
- No public registration by default.
- Secure password hashing.
- Secure sessions.
- Session expiration.
- Logout.
- Password change.
- Optional TOTP-based two-factor authentication.
- Brute-force protection.
- Login rate limits.
- Account recovery procedures.

Use secure cookie configuration appropriate for the actual deployment mode.

### Authorization

Design permission checks into the API.

Initially support:

- Owner.
- Administrator.
- Developer.
- Read-only user.

Even if the first version uses a single administrator, do not implement authorization as an afterthought.

### API security

- Request validation.
- Response validation where appropriate.
- Authentication middleware.
- Authorization middleware.
- Rate limiting.
- CSRF protection where needed.
- Strict CORS configuration.
- Secure headers.
- Request size limits.
- Safe error messages.
- Audit logging.

### SSRF protection

Deployment platforms frequently fetch external resources.

Protect all network-fetching functionality against SSRF.

Implement:

- URL validation.
- DNS resolution validation.
- Revalidation after redirects.
- Blocked internal address ranges where appropriate.
- Protection against metadata endpoints.
- Scheme restrictions.
- Redirect limits.
- Timeout limits.
- Download-size limits.

Do not blindly fetch user-supplied URLs.

### Filesystem security

Prevent:

- Path traversal.
- Archive extraction attacks.
- Symlink attacks.
- Unauthorized file access.
- Release directory overwrites.
- Temporary-file collisions.
- Deletion outside application directories.
- Race conditions during cleanup.

Resolve and validate paths against trusted base directories.

### Process security

- Avoid unsafe shell interpolation.
- Restrict executable paths for platform-controlled commands.
- Track process identities.
- Apply timeouts.
- Handle process groups.
- Protect secrets.
- Prevent one application from controlling another application's process through platform APIs.
- Avoid exposing arbitrary host command execution through the web dashboard.

Do not create a general-purpose browser terminal with unrestricted server-shell access.

### Git security

- Never embed access tokens in clone URLs.
- Avoid writing credentials into Git configuration.
- Use temporary credential mechanisms.
- Remove temporary authentication material.
- Verify repository ownership and access.
- Validate webhook signatures.

### Encryption

Encrypt stored credentials and sensitive platform data.

Use authenticated encryption.

Keep encryption keys separate from the database.

Restrict key permissions.

Handle key rotation and recovery deliberately.

### Audit system

Record:

- Login events.
- Failed login events.
- Application creation.
- Application deletion.
- Deployment actions.
- Rollbacks.
- Domain changes.
- Environment variable changes.
- Credential changes.
- User and permission changes.
- Platform settings changes.

Never include secret values in audit records.

---

# 17. THE CRITICAL MULTI-TENANCY AND SANDBOXING LIMITATION

Do not pretend that applications running under the same Unix user are isolated.

This is a fundamental Linux permission issue.

If multiple applications run under the same UID, they may be able to access one another's readable files, inspect processes, or interfere with one another.

Directory permissions alone do not solve this.

Implement two clearly defined operating modes.

### Mode 1: Trusted single-user deployment

This is the default no-sudo mode.

Use it for applications controlled by the VPS owner or trusted developers.

Requirements:

- Separate application directories.
- Restrictive file permissions.
- Separate deployment processes.
- Scoped application configuration.
- Separate environment configuration.
- Loopback-only application ports by default.
- Resource monitoring.
- Process lifecycle tracking.
- Clear security warnings.

Explicitly describe this as process organization, not a strong security sandbox.

### Mode 2: Pre-provisioned isolated workers

Design optional support for isolated execution when the VPS administrator has already provisioned separate Unix accounts or other isolation mechanisms.

Examples:

- A dedicated unprivileged worker account per application.
- A separate user-owned worker daemon for each trusted execution identity.
- A remote build worker with separate credentials.
- A separately hosted runtime worker.

The platform itself must not require sudo to create these users.

Use an authenticated worker protocol and narrowly scoped capabilities.

Detect whether the required account and permissions already exist.

Fail closed if the expected isolation is unavailable.

Do not advertise secure multi-tenant deployment unless it has been verified.

### Build/runtime secret isolation

This needs especially careful handling.

A build process and application process sharing the same UID are not a strong security boundary.

Do not claim that production secrets are safe from malicious code running under that same UID.

Design the platform so that it can use separate build workers and runtime workers when properly configured.

The dashboard must show the security mode used by each application.

---

# 18. RESOURCE MONITORING AND MANAGEMENT

Build a monitoring engine.

Show:

- CPU usage.
- Memory usage.
- Process count.
- Disk usage.
- Application uptime.
- Restart count.
- Deployment duration.
- Build duration.
- Network counters where available.
- Application health.
- Log volume.

Collect information from:

- `/proc` where accessible.
- User-accessible process information.
- Filesystem statistics.
- Application health checks.
- Platform process state.

Do not claim accurate per-app resource isolation when the platform cannot obtain it.

### Resource constraints

Use available user-level operating-system mechanisms where possible.

For example:

- Process limits where permitted.
- File descriptor limits.
- Configurable process timeouts.
- Maximum build duration.
- Build concurrency limits.
- Log retention limits.
- Disk usage monitoring.

Do not claim hard CPU or memory guarantees without a working enforcement mechanism such as delegated cgroups or an equivalent administrator-provided facility.

If hard limits are unavailable, show this limitation clearly.

Protect the VPS from uncontrolled build concurrency and accidental resource exhaustion as far as the user's permissions allow.

---

# 19. DATABASES AND ADDITIONAL SERVICES

Provide a service management architecture, but do not assume the ability to install system services.

Possible user-space services include:

- SQLite-backed application data.
- User-space PostgreSQL where its binaries and runtime requirements are available.
- User-space Redis-compatible services where supported.
- Other supported user-space services.

Each service must have:

- A compatibility check.
- A user-space installation strategy.
- A private data directory.
- A private port.
- Start/stop/restart management.
- Health checks.
- Logs.
- Backups.
- Version information.
- Configuration management.

Do not bundle a database server and call it working without starting it and verifying its actual health.

For each service, distinguish:

- Native user-space installation.
- External service connection.
- Administrator-provisioned service.
- Unsupported.

Applications must be able to connect to supported services through private connections.

Store credentials securely.

---

# 20. PERSISTENT STORAGE

Deployments must not destroy application data.

Implement persistent storage separately from immutable release directories.

Support application-level persistent paths.

Example:

```text
applications/
└── app-123/
    ├── releases/
    ├── shared/
    │   ├── uploads/
    │   ├── database/
    │   ├── cache/
    │   └── data/
    └── current
```

Features:

- Create persistent directories.
- Attach paths to applications.
- Maintain storage across releases.
- Monitor usage.
- Back up persistent data.
- Restore persistent data.
- Prevent accidental deletion during deployment.
- Validate permissions and symlinks.

Clearly distinguish deployable source files from persistent application data.

---

# 21. OBSERVABILITY AND HEALTH CHECKS

Build a proper operational monitoring system.

### Health checks

Support:

- HTTP checks.
- TCP checks.
- Process existence checks.
- Custom health commands.
- Configurable intervals.
- Timeout.
- Success thresholds.
- Failure thresholds.
- Startup grace periods.

A health check must not falsely mark an application healthy merely because its process exists.

### Notifications

Create a notification abstraction that can later support:

- Email.
- Discord.
- Telegram.
- Webhooks.
- Other notification providers.

Support alerts for:

- Deployment failure.
- Application crash.
- Repeated restart.
- Disk threshold.
- Certificate expiration.
- Backup failure.
- Health-check failure.

Do not include secrets or sensitive environment data in notification payloads.

### Platform diagnostics

Implement:

```bash
meowdeploy doctor
```

It should inspect:

- Platform API availability.
- Agent availability.
- Database integrity.
- Disk permissions.
- Process supervisor status.
- Available ports.
- Build runtime availability.
- Ingress connectivity.
- Domain configuration.
- TLS state.
- Backup state.
- Startup persistence.

Return actionable diagnostic results.

---

# 22. DEPLOYMENT ROLLBACK AND RECOVERY

Rollback is a core feature, not an optional extra.

Support:

- Rollback to a previous successful release.
- Deployment history.
- Release comparison.
- Rollback confirmation.
- Health verification after rollback.
- Rollback failure reporting.
- Retention rules.
- Manual release selection.

A rollback must restore a known-good release without rebuilding it.

Preserve persistent application data.

Never delete a previous healthy release before the new release has passed the defined promotion checks.

---

# 23. INSTALLER AND UPDATER

Provide a simple installation experience.

Target usage:

```bash
curl -fsSL https://<official-domain>/install.sh -o install.sh
bash install.sh
```

This is only an example of the documented install workflow.

The installer must:

1. Detect the operating system.
2. Detect CPU architecture.
3. Check available disk space.
4. Check required permissions.
5. Check runtime compatibility.
6. Create user-owned directories.
7. Install supported user-space dependencies.
8. Initialize the database.
9. Generate secure platform keys.
10. Configure the platform.
11. Start the platform where possible.
12. Verify API health.
13. Verify agent health.
14. Create the first administrator through a secure setup process.
15. Display access instructions.
16. Explain any missing boot-persistence or ingress configuration.

Never use `sudo`.

Never use an unverified remote script piped directly into a shell.

### Updates

Implement:

- Version checking.
- Signed or verifiable update artifacts.
- Backup before updating.
- Safe extraction.
- Database migrations.
- Compatibility verification.
- Rollback strategy.
- Update logs.
- Version reporting.

A failed update must not leave the system unusable.

Never update a currently executing binary by destructively overwriting it.

---

# 24. CONFIGURATION AND SETTINGS

Provide a clear settings system.

Global settings:

- Installation path.
- Dashboard port.
- Ingress port.
- Application port range.
- Log retention.
- Build concurrency.
- Runtime directory.
- Build cache directory.
- Backup directory.
- Resource monitoring interval.
- Health-check defaults.
- Deployment retention.
- Application restart policy.
- Startup mode.
- Notification providers.

Application settings:

- Project.
- Repository.
- Branch.
- Root directory.
- Install command.
- Build command.
- Start command.
- Runtime.
- Environment variables.
- Assigned domains.
- Persistent paths.
- Health checks.
- Restart policy.
- Deployment configuration.

Validate all settings.

Back up configuration before destructive changes.

---

# 25. API DESIGN

Create a versioned API.

Suggested route groups:

```text
/api/v1/auth
/api/v1/users
/api/v1/projects
/api/v1/apps
/api/v1/repositories
/api/v1/deployments
/api/v1/logs
/api/v1/domains
/api/v1/certificates
/api/v1/environments
/api/v1/runtimes
/api/v1/processes
/api/v1/metrics
/api/v1/storage
/api/v1/jobs
/api/v1/backups
/api/v1/settings
/api/v1/health
/api/v1/agent
```

Requirements:

- Consistent response schemas.
- Typed errors.
- Request validation.
- Authentication.
- Authorization.
- Pagination.
- Rate limiting.
- Idempotency for important actions.
- Audit events.
- OpenAPI documentation.
- Backward-compatible API evolution.

Use WebSockets or SSE for:

- Build logs.
- Runtime logs.
- Deployment state updates.
- Application health changes.
- Metrics updates.

All streams must be authenticated and authorized.

---

# 26. TESTING AND QUALITY ASSURANCE

Do not consider the project complete because the dashboard loads.

The platform must be tested as a real deployment system.

### Unit tests

Test:

- Build detection.
- Runtime detection.
- Port allocation.
- Deployment state transitions.
- Process identity.
- Path validation.
- Secret encryption.
- Webhook validation.
- Domain configuration.
- Health checks.
- Retry logic.
- Rollback logic.
- Database transactions.

### Integration tests

Test:

1. Create a project.
2. Create an application.
3. Connect a repository.
4. Fetch source.
5. Install dependencies.
6. Build an application.
7. Start the application.
8. Verify its health.
9. Access it through the configured ingress.
10. Change an environment variable.
11. Deploy a new version.
12. Verify the new version.
13. Roll back.
14. Verify the previous version.
15. Stop the application.
16. Restart the application.
17. Simulate a failed build.
18. Simulate an application crash.
19. Restart the platform.
20. Recover application state.
21. Test log streaming.
22. Test backup and restoration.

### No-sudo acceptance testing

Create a test suite that actively verifies:

- Installation without root.
- No sudo invocation.
- No Docker invocation.
- No writes to system directories.
- No dependency on privileged ports.
- No Docker socket access.
- No hidden system-wide installation.
- Successful execution under an unprivileged account.

The test suite must run in an environment representative of the actual VPS.

### Security tests

Test:

- Authentication bypass.
- Authorization bypass.
- CSRF.
- SSRF.
- Path traversal.
- Malicious archives.
- Symlinks.
- Command injection.
- Webhook forgery.
- Secret leakage.
- Log leakage.
- Unauthenticated WebSocket access.
- Cross-application access under the declared security mode.

Report limitations honestly.

### Regression tests

Every discovered bug must get a regression test.

Do not fix one issue while introducing another.

---

# 27. PERFORMANCE AND RELIABILITY

The platform itself must remain lightweight.

Optimize for a modest VPS.

Requirements:

- Low idle CPU consumption.
- Bounded memory usage.
- No unbounded log buffers.
- No unlimited deployment queues.
- Configurable build concurrency.
- Bounded API payloads.
- Database query optimization.
- Efficient real-time log streaming.
- Cleanup of stale temporary files.
- Controlled cache growth.
- Graceful shutdown.
- Restart recovery.
- Backpressure for slow clients.

Avoid continuously polling the entire filesystem.

Avoid repeatedly fetching Git repository information when it has not changed.

Do not build unnecessary background workers.

Implement structured logging and meaningful diagnostic messages.

---

# 28. DEVELOPMENT AND IMPLEMENTATION PHASES

Implement the platform in controlled phases.

Do not build the entire UI first.

Do not create placeholder modules for future work and call them complete.

## PHASE 0 — Repository and infrastructure inspection

- Inspect existing code.
- Inspect actual execution environment.
- Create architecture documentation.
- Create compatibility report.
- Identify blocked capabilities.
- Define acceptance criteria.
- Create implementation plan.

Deliverable: a documented, verified technical foundation.

## PHASE 1 — Core foundation

- Monorepo structure.
- Shared types.
- Configuration system.
- Database.
- Migrations.
- Structured logging.
- Authentication.
- First-run setup.
- API foundation.

Deliverable: a working secured platform backend.

## PHASE 2 — Agent and process supervisor

- Agent lifecycle.
- Process manager.
- Process tracking.
- Port allocator.
- Health monitoring.
- Crash detection.
- Restart policies.
- Recovery logic.

Deliverable: a real application can run under the current user's permissions.

## PHASE 3 — Build and deployment engine

- Git integration.
- Repository fetching.
- Runtime management.
- Build adapters.
- Release storage.
- Candidate startup.
- Health verification.
- Atomic promotion.
- Failure handling.
- Rollbacks.

Deliverable: deploy a real Git application successfully without Docker.

## PHASE 4 — Ingress and domains

- User-space reverse proxy.
- Routing.
- External reverse proxy adapters.
- Domain verification.
- TLS integration.
- WebSocket proxying.
- Routing updates.

Deliverable: expose an application through a supported networking configuration.

## PHASE 5 — Dashboard

Implement the complete dashboard and connect every control to actual backend functionality.

Deliverable: usable browser-based platform.

## PHASE 6 — GitHub automation

- GitHub authorization.
- Repository picker.
- Webhooks.
- Push-to-deploy.
- Pull request previews.

Deliverable: automatic Git-driven deployment.

## PHASE 7 — Runtime and infrastructure management

- Application controls.
- Background workers.
- Persistent storage.
- Scheduled jobs.
- Supported user-space services.
- Metrics.
- Diagnostics.

Deliverable: useful self-hosted application management.

## PHASE 8 — Backups, updates, and security hardening

- Backup/restore.
- Upgrade process.
- Audit logs.
- Security tests.
- Failure recovery.
- Permission checks.

Deliverable: production-oriented operational foundation.

## PHASE 9 — Full production validation

Run the complete acceptance suite.

Fix discovered issues.

Re-run affected tests.

Verify installation and deployment on an unprivileged Linux account.

Deliverable: an actual working release with documentation.

---

# 29. COMPLETION CRITERIA

The project is NOT complete until these end-to-end workflows work.

### Workflow A: First installation

A user connects to a VPS using SSH, installs the platform without sudo or Docker, configures it, starts it, and accesses the dashboard through a supported networking setup.

### Workflow B: Deploy a static application

A user connects a GitHub repository containing a Vite website, configures or accepts detected build commands, deploys it, and accesses the website through the configured ingress.

### Workflow C: Deploy a Node.js application

A user connects a Node.js repository, deploys it, and verifies that the application starts and responds to actual HTTP requests.

### Workflow D: Automatic deployment

A user pushes a new commit to the connected branch and the platform starts a new deployment.

### Workflow E: Failed deployment

A build fails. The platform records the failure, exposes useful logs, and keeps the previous healthy version working.

### Workflow F: Rollback

A user selects a previous release and successfully restores it.

### Workflow G: Application recovery

An application crashes. The supervisor detects the failure and follows the configured recovery policy.

### Workflow H: Platform recovery

The platform restarts. It reconstructs deployment state, identifies running processes, and restores management functionality without unnecessarily duplicating applications.

### Workflow I: Custom domain

A user configures a domain using a verified ingress mode and successfully routes public traffic to the application.

### Workflow J: Environment variables

A user updates a runtime variable, triggers a deployment or controlled restart as required, and verifies that the application receives the new value without leaking secrets into logs.

### Workflow K: Backup and restoration

A user creates a backup, validates it, and restores application/platform data successfully.

### Workflow L: Unprivileged execution

All supported workflows work without sudo, root, Docker, or an undeclared system-wide dependency.

Where a workflow is blocked by an external administrative requirement, the platform must identify the precise blocker and provide a documented configuration path.

---

# 30. FINAL WORKING RULES FOR THE CODING AGENT

Follow these rules throughout development.

1. Inspect before changing.
2. Never guess the existing architecture.
3. Never overwrite working code without understanding it.
4. Never replace real functionality with a mock.
5. Never create buttons that do nothing.
6. Never use hardcoded fake deployment statuses.
7. Never report success without verifying it.
8. Never hide failed operations.
9. Never swallow errors.
10. Never silently fall back to insecure behavior.
11. Never introduce sudo or Docker as a hidden dependency.
12. Never claim isolation that the operating system does not provide.
13. Never expose application ports unnecessarily.
14. Never put production secrets into builds by default.
15. Never delete the last healthy release during deployment.
16. Never perform destructive upgrades without backups.
17. Never ignore process cleanup.
18. Never allow unbounded queues or log memory growth.
19. Never leave unsupported functionality disguised as implemented functionality.
20. Every important feature needs tests.
21. Every discovered bug needs a regression test.
22. Every command must have useful failure output.
23. Every feature must work through both the API and the relevant UI.
24. All long-running operations must have visible progress and recoverable state.
25. Document actual limitations instead of pretending they do not exist.

### Execution instructions

Do not stop after writing the architecture.

Do not stop after creating the frontend.

Do not stop after generating a project scaffold.

Implement the actual software.

Work phase by phase, but continue into subsequent phases when possible.

After each phase:

1. Run the relevant tests.
2. Inspect the implementation.
3. Identify broken or incomplete functionality.
4. Fix the problems.
5. Run regression tests.
6. Update technical documentation.
7. Record the actual completion status.

Maintain:

- `IMPLEMENTATION_PLAN.md`
- `ARCHITECTURE.md`
- `SECURITY.md`
- `COMPATIBILITY.md`
- `KNOWN_LIMITATIONS.md`
- `TEST_REPORT.md`
- `CHANGELOG.md`

Maintain a feature matrix containing:

```text
Feature
Implementation status
API status
UI status
Automated test status
Manual verification status
Known limitations
```

Use these statuses:

- NOT STARTED
- IN PROGRESS
- IMPLEMENTED
- TESTED
- VERIFIED
- BLOCKED

Do not mark a feature VERIFIED unless it has been tested in a real execution path.

### Final objective

Deliver a complete, lightweight, secure-by-design, no-sudo, no-Docker deployment platform that allows developers to manage and deploy real applications on a Linux VPS.

The final experience should be polished and convenient like Vercel, offer self-hosted control like Coolify, and work within the actual permission boundaries of an unprivileged Linux environment.

**Prioritize functional deployment, reliability, recovery, and security over the number of features.**

A smaller platform with genuinely working deployments is better than a huge dashboard full of incomplete features.