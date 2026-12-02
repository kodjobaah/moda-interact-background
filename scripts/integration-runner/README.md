# Disposable integration runner lifecycle

Continue to run integration suites with `node scripts/test-integration.mjs`.
Arguments, including Vitest filters such as `-t`, are passed through unchanged.
The PostgreSQL image, migration command, test policy environment and existing
one-time PostgreSQL readiness retry are retained. Application test failures are
not retried. Neither production transaction settings nor test assertions change.

## Ownership and cleanup

Each invocation attempt generates a unique `com.modainteract.integration.run-id`
label and two run-specific container names. The Background wrapper uses the
existing Shared helper to provision PostgreSQL and Redis, perform readiness
checks and deploy the Prisma schema. Actual removal is owned by the wrapper,
which checks the label and container ID, removes only that container and its
anonymous volumes, then verifies absence. Cleanup errors cannot silently turn a
successful test suite into a successful runner exit. An already-failed test exit
code is preserved; a startup or migration exception remains the primary cause
when cleanup also fails. Cleanup continues for the other container after a
failure. Persistent local test infrastructure and other test runs are not
removed. Published ports are bound to loopback.

PostgreSQL readiness uses TCP inside the container instead of its temporary
initialisation socket. Prisma migration already verifies the database's
published endpoint. A bounded PING/PONG verifies the published Redis port before
Vitest starts.

SIGINT and SIGTERM are handled from before startup until cleanup completes.
Prisma and Vitest processes are supervised in their own process group on Unix,
with SIGTERM followed by SIGKILL after a five-second grace if necessary. The
runner returns 130/143 for SIGINT/SIGTERM. Windows supervises the direct child
only. Docker commands retain their existing command deadlines; a Docker creation
already in flight is allowed to settle before inspection and cleanup. During
Shared's readiness polling, cancellation may take until the existing readiness
deadline to unwind. No blanket process or Docker pruning is performed.

## Failure diagnostics

Search for `background.integration.run.started` to find the unique run ID.
`background.integration.run.failed` includes the stage and bounded error
metadata, and `background.integration.container.state` reports container status,
exit code, OOM status and timestamps. On failure, a bounded tail of the owned
container's logs is recorded before deletion. Generated database passwords,
known secret environment values and common credential/URL patterns are redacted;
free-form container logs cannot be guaranteed free of all sensitive values. Do
not share unreviewed logs. Full container inspect data, environment variables
and raw command arguments are not logged by the runner. Vitest output is still
streamed unchanged to the terminal.

If Docker is unreachable, the OS kills the runner with SIGKILL, or the host
crashes, cleanup cannot be guaranteed. Inspect the named run only when Docker is
available again. For a reported run ID (replace `RUN_ID` with the logged value):

```sh
docker ps -a --filter 'label=com.modainteract.integration.run-id=RUN_ID'
```

After verifying that the run is no longer active, remove only the confirmed
container IDs with `docker rm --force --volumes <container-id>`. Do not prune
unrelated containers or volumes. This mechanism does not retroactively label or
remove containers from older versions of the runner.

## Regression checks

```sh
node --test \
  scripts/integration-prisma-path.test.mjs \
  scripts/integration-startup-retry.test.mjs \
  scripts/integration-runner/*.test.mjs
```

These tests use the Shared testing entrypoint with a fake Docker implementation,
real Node subprocesses and a local TCP server. They require the existing Shared
package to be installed. Run a real PostgreSQL/Redis suite after these checks to
verify the Docker lifecycle on the host. Do not interrupt a suite using a
production database; this runner only creates disposable infrastructure.
