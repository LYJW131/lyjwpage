import type { RoomBroadcastMessage } from "@shared/beatsaber-protocol";

import {
  MAX_VIEWERS,
  PUBLISHER_MARK_PERSIST_MS,
  readAttachment,
  safeClose,
  trySerializeAttachment,
  type PublisherAttachment,
  type RoomRuntime,
  type RoomSocket,
  type ViewerAttachment,
} from "./beatsaber-lifecycle";

export class BeatSaberSocketHub {
  private readonly runtime: RoomRuntime;
  private readonly maxViewers: number;
  private currentPublisherId: string | null = null;
  private lastPublisherSeenAt = 0;
  private lastMarkPersistAt = 0;

  constructor(runtime: RoomRuntime, maxViewers = MAX_VIEWERS) {
    this.runtime = runtime;
    this.maxViewers = maxViewers;
  }

  canAcceptViewer(): boolean {
    return this.viewerSockets().length < this.maxViewers;
  }

  viewerCount(excluding?: RoomSocket): number {
    return this.viewerSockets(excluding).length;
  }

  getLastPublisherSeenAt(): number {
    return this.lastPublisherSeenAt;
  }

  recordPublisherSeen(now: number): void {
    this.lastPublisherSeenAt = now;
  }

  hydrateFromSockets(lastObservedAt: number): void {
    const live = this.findActivePublisher();
    if (!live) return;
    this.currentPublisherId = live.mark.id;
    this.lastPublisherSeenAt = Math.max(
      this.lastPublisherSeenAt,
      live.mark.lastSeenAt,
      lastObservedAt,
    );
    this.lastMarkPersistAt = live.mark.lastSeenAt;
  }

  findActivePublisher(excluding?: RoomSocket): { ws: RoomSocket; mark: PublisherAttachment } | null {
    let latest: { ws: RoomSocket; mark: PublisherAttachment } | null = null;
    for (const ws of this.runtime.getSockets("publisher")) {
      if (ws === excluding) continue;
      const mark = readAttachment(ws);
      if (!mark || mark.role !== "publisher" || mark.superseded) continue;
      if (!latest || mark.connectedAt >= latest.mark.connectedAt) latest = { ws, mark };
    }
    return latest;
  }

  isCurrentPublisher(mark: PublisherAttachment): boolean {
    return !mark.superseded && (this.currentPublisherId === null || mark.id === this.currentPublisherId);
  }

  // 先标 superseded 再关闭旧发布者，避免其异步 close 误清新会话。
  replacePublisher(ws: RoomSocket, now: number): PublisherAttachment {
    for (const existing of this.runtime.getSockets("publisher")) {
      if (existing === ws) continue;
      const prev = readAttachment(existing);
      trySerializeAttachment(
        existing,
        prev && prev.role === "publisher"
          ? { ...prev, superseded: true }
          : { role: "publisher", id: "superseded", connectedAt: 0, lastSeenAt: 0, active: false, superseded: true },
      );
      safeClose(existing, 4000, "Replaced by newer publisher");
    }

    const id = this.runtime.randomId();
    this.currentPublisherId = id;
    this.lastPublisherSeenAt = now;
    this.lastMarkPersistAt = now;
    const attachment: PublisherAttachment = {
      role: "publisher",
      id,
      connectedAt: now,
      lastSeenAt: now,
      active: false,
    };
    ws.serializeAttachment(attachment);
    return attachment;
  }

  attachViewer(ws: RoomSocket, now: number): void {
    ws.serializeAttachment({ role: "viewer", connectedAt: now } satisfies ViewerAttachment);
  }

  retirePublisher(ws: RoomSocket, mark: PublisherAttachment, code: number, reason: string): void {
    trySerializeAttachment(ws, { ...mark, superseded: true });
    if (this.currentPublisherId === mark.id) this.currentPublisherId = null;
    safeClose(ws, code, reason);
  }

  claimActivePublisherDrop(ws: RoomSocket, mark: PublisherAttachment): boolean {
    if (mark.superseded) return false;
    if (this.currentPublisherId !== null && mark.id !== this.currentPublisherId) return false;
    if (this.findActivePublisher(ws)) return false;
    trySerializeAttachment(ws, { ...mark, superseded: true });
    if (this.currentPublisherId === mark.id) this.currentPublisherId = null;
    return true;
  }

  closeActivePublishers(code: number, reason: string): void {
    for (const ws of this.runtime.getSockets("publisher")) {
      const mark = readAttachment(ws);
      if (mark && mark.role === "publisher") trySerializeAttachment(ws, { ...mark, superseded: true });
      safeClose(ws, code, reason);
    }
    this.currentPublisherId = null;
  }

  persistPublisherMark(ws: RoomSocket, mark: PublisherAttachment, now: number, active: boolean): void {
    this.lastMarkPersistAt = now;
    trySerializeAttachment(ws, { ...mark, lastSeenAt: now, active });
  }

  maybePersistPublisherMark(ws: RoomSocket, mark: PublisherAttachment, now: number, active: boolean): void {
    if (mark.active !== active || now - this.lastMarkPersistAt >= PUBLISHER_MARK_PERSIST_MS) {
      this.persistPublisherMark(ws, mark, now, active);
    }
  }

  broadcastJson(msg: RoomBroadcastMessage, excluding?: RoomSocket): void {
    const encoded = JSON.stringify(msg);
    for (const ws of this.viewerSockets(excluding)) {
      try {
        ws.send(encoded);
      } catch {
        safeClose(ws, 1011, "Send failed");
      }
    }
  }

  broadcastBinary(buf: Uint8Array): void {
    for (const ws of this.viewerSockets()) {
      try {
        ws.send(buf);
      } catch {
        safeClose(ws, 1011, "Send failed");
      }
    }
  }

  broadcastViewers(now: number, opts?: { leaving?: RoomSocket; skipRecipient?: RoomSocket }): void {
    const viewers = this.viewerCount(opts?.leaving);
    const excludeRecipient = opts?.skipRecipient ?? opts?.leaving;
    this.broadcastJson({ type: "viewers", data: { viewers, serverNowMs: now } }, excludeRecipient);
  }

  private viewerSockets(excluding?: RoomSocket): RoomSocket[] {
    const sockets = this.runtime.getSockets("viewer");
    return excluding ? sockets.filter((ws) => ws !== excluding) : sockets;
  }
}
