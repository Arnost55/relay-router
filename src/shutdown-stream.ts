import type { MiddlewareHandler } from "hono";

const activeStreams = new Set<() => void>();
let shuttingDown = false;

function terminalErrorFrame(): Uint8Array {
  const payload = JSON.stringify({
    type: "error",
    error: {
      type: "overloaded_error",
      message: "Relay is shutting down",
    },
  });
  return new TextEncoder().encode(`event: error\ndata: ${payload}\n\n`);
}

/** Close every tracked SSE stream with a terminal error frame. */
export function closeShutdownStreams(): void {
  shuttingDown = true;
  for (const close of Array.from(activeStreams)) {
    try {
      close();
    } catch {
      /* ignore */
    }
  }
  activeStreams.clear();
}

function wrapSseResponse(res: Response): Response {
  const body = res.body;
  if (
    !body ||
    res.status === 204 ||
    res.status === 205 ||
    res.status === 304
  ) {
    return res;
  }
  if (shuttingDown) {
    return new Response(terminalErrorFrame(), {
      status: res.status,
      headers: res.headers,
    });
  }
  const reader = body.getReader();
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
  let finished = false;
  const cleanup = () => {
    if (finished) return;
    finished = true;
    activeStreams.delete(close);
    try {
      reader.releaseLock();
    } catch {
      /* ignore */
    }
  };
  const close = () => {
    if (finished) return;
    const controller = controllerRef;
    if (controller) {
      try {
        controller.enqueue(terminalErrorFrame());
        controller.close();
      } catch {
        /* already closed */
      }
    }
    cleanup();
    try {
      void reader.cancel("relay shutting down").catch(() => {});
    } catch {
      /* ignore */
    }
  };
  activeStreams.add(close);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller;
    },
    async pull(controller) {
      if (finished) return;
      try {
        const { done, value } = await reader.read();
        if (finished) return;
        if (done) {
          controller.close();
          cleanup();
          return;
        }
        if (value) controller.enqueue(value);
      } catch (err) {
        if (finished) return;
        try {
          controller.error(err);
        } catch {
          /* ignore */
        }
        cleanup();
      }
    },
    cancel(reason) {
      cleanup();
      try {
        void reader.cancel(reason).catch(() => {});
      } catch {
        /* ignore */
      }
    },
  });
  return new Response(stream, {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  });
}

/**
 * Wrap SSE responses so graceful shutdown can send a terminal error frame and
 * close them instead of waiting for keep-alive/stream connections to time out.
 */
export const shutdownStreamMiddleware: MiddlewareHandler = async (c, next) => {
  await next();
  const contentType = (c.res.headers.get("content-type") || "").toLowerCase();
  if (contentType.includes("text/event-stream") && c.res.body) {
    c.res = wrapSseResponse(c.res);
  }
};
