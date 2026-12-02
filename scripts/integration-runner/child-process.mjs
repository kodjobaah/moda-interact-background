import { spawn } from "node:child_process";

const MAX_CAPTURE_BYTES = 1024 * 1024;
const TERMINATION_GRACE_MS = 5_000;
const MIGRATION_TIMEOUT_MS = 120_000;

// On Unix, own a process group rather than only the Vitest/Prisma leader.
// A child deliberately starting a new session is outside this ownership scope.
export function runManagedChild(
  command,
  args,
  {
    cwd,
    env,
    signal,
    capture = false,
    timeoutMs,
    graceMs = TERMINATION_GRACE_MS,
  } = {},
) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const grouped = process.platform !== "win32";
    const child = spawn(command, args, {
      cwd,
      env,
      detached: grouped,
      stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
    });
    let result;
    let closed = false;
    let leaderExited = false;
    let settled = false;
    let stopping = false;
    let escalated = false;
    let graceTimer;
    let deadlineTimer;
    let drainTimer;
    let failure;
    const buffers = { stdout: [], stderr: [] };
    const sizes = { stdout: 0, stderr: 0 };

    function send(name) {
      if (!child.pid) return;
      try {
        if (grouped) process.kill(-child.pid, name);
        else if (!closed) child.kill(name);
      } catch (error) {
        if (error?.code !== "ESRCH") failure ??= error;
      }
    }
    function groupExists() {
      if (!grouped || !child.pid) return false;
      try {
        process.kill(-child.pid, 0);
        return true;
      } catch (error) {
        if (error?.code !== "ESRCH") failure ??= error;
        return false;
      }
    }
    function stop(name = "SIGTERM") {
      if (stopping) return;
      stopping = true;
      send(name);
      graceTimer = setTimeout(() => {
        escalated = true;
        send("SIGKILL");
        if (leaderExited && !closed && capture) closeStuckPipes();
        finish();
      }, graceMs);
    }
    function finish() {
      if (!closed || settled) return;
      if (!escalated && groupExists()) {
        stop();
        return;
      }
      settled = true;
      clearTimeout(graceTimer);
      clearTimeout(deadlineTimer);
      clearTimeout(drainTimer);
      signal?.removeEventListener("abort", onAbort);
      const output = Object.fromEntries(
        Object.entries(buffers).map(([key, chunks]) => [
          key,
          Buffer.concat(chunks).toString("utf8").trim(),
        ]),
      );
      if (failure) {
        Object.assign(failure, output);
        reject(failure);
      } else {
        resolve({ ...result, ...output });
      }
    }
    function closeStuckPipes() {
      // A detached descendant can keep capture pipes open after the leader
      // exits. Report that failure rather than wait indefinitely on `close`.
      failure ??= new Error(
        "Integration subprocess output remained open after exit",
      );
      child.stdout?.destroy();
      child.stderr?.destroy();
    }
    function onAbort() {
      failure ??= signal.reason;
      stop();
    }
    if (capture) {
      for (const key of ["stdout", "stderr"]) {
        child[key].on("data", (chunk) => {
          sizes[key] += chunk.length;
          if (sizes[key] > MAX_CAPTURE_BYTES) {
            failure ??= new Error(
              `Integration subprocess ${key} exceeded capture limit`,
            );
            stop();
          } else buffers[key].push(chunk);
        });
      }
    }
    child.once("error", (error) => {
      failure ??= error;
    });
    child.once("exit", () => {
      leaderExited = true;
      // A failed leader can leave workers holding its pipes open.
      if (groupExists()) stop();
      if (capture)
        drainTimer = setTimeout(() => {
          if (!closed) closeStuckPipes();
        }, graceMs);
    });
    child.once("close", (code, exitSignal) => {
      closed = true;
      result = { code, signal: exitSignal };
      finish();
    });
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    if (timeoutMs !== undefined) {
      deadlineTimer = setTimeout(() => {
        failure ??= new Error(
          `Integration subprocess timed out after ${timeoutMs}ms`,
        );
        stop();
      }, timeoutMs);
    }
  });
}

async function checkedCommand(command, args, options, description) {
  const result = await runManagedChild(command, args, options);
  if (result.code !== 0 || result.signal) {
    const error = new Error(`${description} failed`);
    Object.assign(error, result);
    throw error;
  }
  return { stdout: result.stdout, stderr: result.stderr };
}

export function migrationCommand(control) {
  return (command, args, options = {}) =>
    checkedCommand(
      command,
      args,
      {
        cwd: options.cwd,
        env: options.env,
        signal: control.signal,
        capture: true,
        timeoutMs: options.timeout ?? MIGRATION_TIMEOUT_MS,
      },
      "Prisma migration subprocess",
    );
}

// Docker creation is intentionally not interrupted by the run-control signal.
// Its existing command deadline is retained, with process-group termination
// on timeout. The outer scope then inspects and removes any owned container.
export function dockerCommand(args, options = {}) {
  return checkedCommand(
    "docker",
    args,
    {
      cwd: options.cwd,
      env: options.env,
      capture: true,
      timeoutMs: options.timeout ?? 30_000,
    },
    `Docker ${args[0]}`,
  );
}
