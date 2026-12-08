export interface PipedSocket {
  send(data: string | ArrayBuffer | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(type: "close", listener: (event: { code?: number; reason?: string }) => void): void;
  addEventListener(type: "error", listener: (event: unknown) => void): void;
}

export function closeQuietly(socket: PipedSocket, code: number | undefined, reason: string | undefined): void {
  const sendable = code === 1000 || (code !== undefined && code >= 3000 && code <= 4999) ? code : 1000;
  try {
    socket.close(sendable, (reason ?? "").slice(0, 120));
  } catch {}
}

export function pipeSockets(browser: PipedSocket, upstream: PipedSocket, hooks: { visitorSpoke(): void; ended(): void }): void {
  let open = true;
  const end = () => {
    if (!open) return;
    open = false;
    hooks.ended();
  };
  browser.addEventListener("message", (event) => {
    hooks.visitorSpoke();
    try {
      upstream.send(event.data as string | ArrayBuffer);
    } catch {}
  });
  upstream.addEventListener("message", (event) => {
    try {
      browser.send(event.data as string | ArrayBuffer);
    } catch {}
  });
  browser.addEventListener("close", (event) => {
    closeQuietly(upstream, event.code, event.reason);
    end();
  });
  upstream.addEventListener("close", (event) => {
    closeQuietly(browser, event.code, event.reason);
    end();
  });
  browser.addEventListener("error", () => {
    closeQuietly(upstream, 1011, "visitor error");
    end();
  });
  upstream.addEventListener("error", () => {
    closeQuietly(browser, 1011, "page error");
    end();
  });
}

export function acceptVisitorSocket(protocol: string | null): { browser: WebSocket; response: Response } {
  const pair = new WebSocketPair();
  const [client, browser] = [pair[0], pair[1]];
  browser.accept();
  return { browser, response: new Response(null, { status: 101, webSocket: client, headers: protocol ? { "sec-websocket-protocol": protocol } : {} }) };
}
