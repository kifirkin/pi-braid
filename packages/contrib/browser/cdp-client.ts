/**
 * Native CDP (Chrome DevTools Protocol) client - no external deps.
 * Uses Node.js built-in WebSocket to connect to Chrome at localhost:9222.
 */

import { createLogger } from "../logger.js";

const log = createLogger("browser:cdp");

interface CdpCommand {
  id: number;
  method: string;
  params?: Record<string, unknown>;
}

interface CdpResponse {
  id: number;
  result?: unknown;
  error?: { code: number; message: string };
}

type CdpEventHandler = (method: string, params: unknown) => void;

/**
 * Lightweight CDP WebSocket client.
 */
export class CdpClient {
  private ws: WebSocket | null = null;
  private pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
  >();
  private eventHandlers: CdpEventHandler[] = [];
  private nextId = 1;
  private _isConnected = false;
  private _sessionId: string | null = null;
  private _targetId: string | null = null;

  async connect(wsUrl: string): Promise<void> {
    this.ws = new WebSocket(wsUrl);

    return new Promise((resolve, reject) => {
      if (!this.ws) return reject(new Error("No socket"));

      this.ws.onopen = () => {
        this._isConnected = true;
        resolve();
      };
      this.ws.onerror = () => reject(new Error("WebSocket error"));
      this.ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data as string) as CdpResponse & {
            method?: string;
            params?: unknown;
          };
          if ("result" in msg || "error" in msg) {
            const pending = this.pending.get(msg.id);
            if (pending) {
              this.pending.delete(msg.id);
              if (msg.error)
                pending.reject(
                  new Error(`${msg.error.code}: ${msg.error.message}`),
                );
              else pending.resolve(msg.result);
            }
          } else if (msg.method) {
            for (const h of this.eventHandlers) h(msg.method, msg.params);
          }
        } catch {
          // Malformed inbound CDP frame — drop it and keep the socket's
          // message pump alive; the connection itself is unaffected.
        }
      };
      this.ws.onclose = () => {
        this._isConnected = false;
      };
    });
  }

  /**
   * Enable required CDP domains after connecting to a tab.
   * The WebSocket URL from /json/<tab-id> already provides full CDP access.
   */
  async enableDomains(): Promise<void> {
    // Connected to tab WebSocket - should have full access
    // Try to enable domains one at a time with delays
    const domains = [
      "Log.enable",
      "Page.enable",
      "Runtime.enable",
      "DOM.enable",
    ];

    for (const domain of domains) {
      try {
        await this.send(domain);
        // Small delay between enabling domains
        await new Promise((r) => setTimeout(r, 50));
      } catch (err) {
        log.warn(`Failed to enable ${domain}: ${(err as Error).message}`);
      }
    }

    // Verify Page domain works by checking if we can get version
    try {
      const version = (await this.send("Browser.getVersion")) as {
        protocolVersion?: string;
      };
      log.debug(`Browser protocol: ${version?.protocolVersion}`);
    } catch {
      log.warn("Could not get browser version");
    }
  }

  async connectToBrowser(): Promise<void> {
    const resp = await fetch("http://localhost:9222/json/version");
    const data = (await resp.json()) as { webSocketDebuggerUrl?: string };
    if (!data.webSocketDebuggerUrl)
      throw new Error(
        "No WebSocket URL. Is Chrome running with --remote-debugging-port=9222?",
      );
    await this.connect(data.webSocketDebuggerUrl);
  }

  async send(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<unknown> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error("Not connected");
    }

    const id = this.nextId++;
    const cmd: CdpCommand = { id, method, params };

    log.debug(
      `>>> ${method}${params ? " " + JSON.stringify(params).slice(0, 100) : ""}`,
    );

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, 30000);

      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timeout);
          log.debug(`<<< ${method}: OK`);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timeout);
          log.debug(`!!! ${method}: ${e.message}`);
          reject(e);
        },
      });
      this.ws!.send(JSON.stringify(cmd));
    });
  }

  onEvent(handler: CdpEventHandler): () => void {
    this.eventHandlers.push(handler);
    return () => {
      const idx = this.eventHandlers.indexOf(handler);
      if (idx >= 0) this.eventHandlers.splice(idx, 1);
    };
  }

  disconnect(): void {
    this.ws?.close();
    this.ws = null;
    this._isConnected = false;
  }

  get isConnected(): boolean {
    return this._isConnected;
  }

  get sessionId(): string | null {
    return this._sessionId;
  }

  setTargetId(targetId: string): void {
    this._targetId = targetId;
  }
}

/** Check if Chrome is reachable on the debugging port. */
export async function isBrowserAvailable(port = 9222): Promise<boolean> {
  try {
    const resp = await fetch(`http://localhost:${port}/json/version`, {
      signal: AbortSignal.timeout(2000),
    });
    return resp.ok;
  } catch {
    return false;
  }
}
