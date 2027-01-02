import { DurableObject } from "cloudflare:workers";

import { BeatSaberRoomController } from "./beatsaber-controller";
import { BEATSABER_ROOM_ID, type SocketTag } from "./beatsaber-lifecycle";
import { hasBeatSaberPack, serveRoomPackRequest } from "./beatsaber-packs";
import { commitBeatSaberQuest, serveRoomCoverRequest } from "./beatsaber-quest";
import type { Env } from "./runtime";

export class BeatSaberRoom extends DurableObject<Env> {
  private readonly controller: BeatSaberRoomController;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    const packsBucket = this.env.BEATSABER_PACKS;
    this.controller = new BeatSaberRoomController({
      roomId: BEATSABER_ROOM_ID,
      runtime: {
        getSockets: (tag?: SocketTag) => (tag ? this.ctx.getWebSockets(tag) : this.ctx.getWebSockets()),
        waitUntil: (promise) => this.ctx.waitUntil(promise),
        randomId: () => crypto.randomUUID(),
      },
      storage: {
        get: <T>(key: string) => this.ctx.storage.get<T>(key),
        put: (key: string, value: unknown) => this.ctx.storage.put(key, value),
        getAlarm: () => this.ctx.storage.getAlarm(),
        setAlarm: (scheduledTime: number) => this.ctx.storage.setAlarm(scheduledTime),
        deleteAlarm: () => this.ctx.storage.deleteAlarm(),
      },
      commitQuest: (command) => commitBeatSaberQuest(this.env, this.ctx, command),
      hasPack: packsBucket ? (hash, timeoutMs) => hasBeatSaberPack(packsBucket, hash, timeoutMs) : undefined,
    });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/cover/")) {
      return serveRoomCoverRequest(request, (token) => this.controller.getActiveCover(token));
    }
    if (url.pathname.startsWith("/pack/")) {
      return serveRoomPackRequest(request, (token) => this.controller.getActivePack(token));
    }

    if (request.headers.get("Upgrade")?.trim().toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }
    const pathname = url.pathname;
    if (pathname !== "/ingest" && pathname !== "/watch") {
      return new Response("Not found", { status: 404 });
    }
    if (pathname === "/watch" && !this.controller.canAcceptViewer()) {
      return new Response("Room viewer limit reached", { status: 503 });
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];

    if (pathname === "/ingest") {
      this.ctx.acceptWebSocket(server, ["publisher"]);
      await this.controller.onIngestConnect(server);
    } else {
      this.ctx.acceptWebSocket(server, ["viewer"]);
      await this.controller.onWatchConnect(server);
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    await this.controller.onMessage(ws, message);
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    await this.controller.onClose(ws, code);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.controller.onError(ws);
  }

  async alarm(): Promise<void> {
    await this.controller.onAlarm();
  }
}
