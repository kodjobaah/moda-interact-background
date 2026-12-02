import { createConnection } from "node:net";

// Shared checks Redis inside the container. Verify the published host port as
// well: a healthy container is not proof that Docker's port forwarding works.
// Prisma migrate deploy already checks PostgreSQL through its published port.
export function verifyPublishedRedis(redis, signal, timeoutMs = 5_000) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: redis.host, port: redis.port });
    let response = "";
    let settled = false;
    const timer = setTimeout(
      () => finish(new Error("Published Redis PING timed out")),
      timeoutMs,
    );
    function finish(error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      socket.destroy();
      if (error) reject(error);
      else resolve();
    }
    function onAbort() {
      finish(signal.reason);
    }
    socket.once("connect", () => socket.write("*1\r\n$4\r\nPING\r\n"));
    socket.on("data", (chunk) => {
      response += chunk.toString("utf8");
      if (response === "+PONG\r\n") finish();
      else if (!"+PONG\r\n".startsWith(response))
        finish(new Error("Unexpected published Redis PING response"));
    });
    socket.once("error", finish);
    socket.once("close", () =>
      finish(new Error("Published Redis closed before PONG")),
    );
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}
