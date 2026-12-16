import fs from "node:fs";
import path from "node:path";
import { InMemoryMemoryStore } from "@future-agi/omega-memory";
import { readJsonIfExists, writeJsonAtomic } from "./ledger.mjs";

/**
 * Cross-platform Omega Memory Hub built on `@future-agi/omega-memory`'s
 * `InMemoryMemoryStore`, persisted cleanly via atomic JSON snapshots so it works
 * identically on Linux, macOS, and unprivileged Windows (no symlink lock required).
 */
export class NightGateMemoryHub {
  /**
   * @param {object} [options]
   * @param {string} [options.snapshotPath]
   * @param {string} [options.workspaceId]
   */
  constructor(options = {}) {
    this.workspaceId = options.workspaceId ?? "nightgate-omega-tirion";
    this.snapshotPath = options.snapshotPath ? path.resolve(options.snapshotPath) : null;
    this.store = new InMemoryMemoryStore();
    this.entries = [];
  }

  /**
   * Hydrate previously persisted shift memories from disk into Omega MemoryStore.
   */
  async load() {
    if (!this.snapshotPath || !fs.existsSync(this.snapshotPath)) {
      return 0;
    }
    const saved = readJsonIfExists(this.snapshotPath);
    const items = Array.isArray(saved?.entries) ? saved.entries : [];
    for (const item of items) {
      await this.store.put({
        scope: "workspace",
        workspaceId: this.workspaceId,
        agentId: item.agentId ?? "nightgate",
        type: item.type ?? "episodic",
        content: item.content,
        tags: Array.isArray(item.tags) ? item.tags : ["nightgate"],
        importance: typeof item.importance === "number" ? item.importance : 0.7,
        metadata: item.metadata ?? {},
      });
      this.entries.push(item);
    }
    return items.length;
  }

  /**
   * Record a new operational learning in Omega MemoryStore and persist atomically.
   *
   * @param {object} input
   * @param {string} input.agentId
   * @param {string} input.content
   * @param {string[]} [input.tags]
   * @param {number} [input.importance]
   * @param {object} [input.metadata]
   */
  async remember(input) {
    const payload = {
      scope: "workspace",
      workspaceId: this.workspaceId,
      agentId: input.agentId ?? "nightgate",
      type: "episodic",
      content: input.content,
      tags: input.tags ?? ["nightgate"],
      importance: input.importance ?? 0.8,
      metadata: input.metadata ?? {},
    };
    const record = await this.store.put(payload);
    this.entries.push({
      id: record.id,
      agentId: payload.agentId,
      type: payload.type,
      content: payload.content,
      tags: payload.tags,
      importance: payload.importance,
      metadata: payload.metadata,
      recordedAt: new Date().toISOString(),
    });
    if (this.snapshotPath) {
      writeJsonAtomic(this.snapshotPath, {
        schemaVersion: 1,
        workspaceId: this.workspaceId,
        updatedAt: new Date().toISOString(),
        entries: this.entries,
      });
    }
    return record;
  }

  /**
   * Recall relevant past shift learnings via Omega MemoryStore lexical/scored search.
   *
   * @param {string} queryText
   * @param {number} [limit]
   */
  async recall(queryText, limit = 5) {
    const hits = await this.store.search({
      text: queryText,
      scopes: ["workspace"],
      workspaceId: this.workspaceId,
      limit,
    });
    return hits.map((hit) => ({
      id: hit.record.id,
      score: hit.score,
      content: hit.record.content,
      tags: hit.record.tags ?? [],
      agentId: hit.record.agentId,
      metadata: hit.record.metadata ?? {},
    }));
  }
}
