import { handleMcpRequest } from "./mcp";
import { buildRebalanceSuggestions, inferWorkload, routeTask } from "./router";
import type {
  AlertRecord,
  AlertStatus,
  CommandRecord,
  DiscordReactionResult,
  FleetEvent,
  HeartbeatPayload,
  IdeaRecord,
  NodeRecord,
  OverviewResponse,
  Priority,
  RouteRequest,
  StoredThread,
  TaskVisibility,
} from "./types";
import { pushHelmWebhook } from "./webhook";

const STALE_NODE_MS = 90_000;
const OFFLINE_NODE_MS = 300_000;
const NODE_PERSIST_INTERVAL_MS = 60_000; // Persist unchanged node heartbeats at most once/min (< STALE_NODE_MS)
const STALL_THREAD_MS = 20 * 60_000; // 20 min without itemCount/update movement while running
const MAX_STORED_EVENTS = 500;
const MAX_FINISHED_COMMANDS = 200;
const DEFAULT_ALERT_COOLDOWN_SECONDS = 21_600; // 6 hours
const DEFAULT_NOTIFY_DISCORD_REPO_PATH = "https://github.com/sesam/flagship";
const VALID_ALERT_STATUSES: ReadonlySet<AlertStatus> = new Set([
  "open",
  "working",
  "resolved",
  "false_positive",
  "wontfix",
]);
const REACTION_ALERT_STATUSES: ReadonlySet<AlertStatus> = new Set([
  "working",
  "resolved",
  "false_positive",
  "wontfix",
]);

export function isStorageQuotaError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /exceeded allowed rows|sqlite_full|storage.*quota|rows written/i.test(msg);
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (typeof raw !== "string" || !raw.trim()) return fallback;
  try {
    const parsed = JSON.parse(raw);
    return parsed === null || parsed === undefined ? fallback : (parsed as T);
  } catch {
    return fallback;
  }
}

function toFiniteNumber(value: unknown, fallback: number): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function normalizeTelemetry(raw: unknown): NodeRecord["telemetry"] {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const rawDevices = Array.isArray(obj.devices) ? obj.devices : [];
  const devices = rawDevices
    .filter((d): d is Record<string, unknown> => Boolean(d && typeof d === "object"))
    .map((d) => ({
      id: String(d.id ?? ""),
      platform: (d.platform === "ios" ? "ios" : "android") as "android" | "ios",
      name: String(d.name ?? ""),
      state: String(d.state ?? "unknown"),
    }));
  return {
    ramTotalMb: toFiniteNumber(obj.ramTotalMb, 0),
    ramFreeMb: toFiniteNumber(obj.ramFreeMb, 0),
    ramUsedPct: toFiniteNumber(obj.ramUsedPct, 0),
    cpuCores: toFiniteNumber(obj.cpuCores, 0),
    load1m: toFiniteNumber(obj.load1m, 0),
    diskFreeGb: toFiniteNumber(obj.diskFreeGb, 0),
    activeThreads: toFiniteNumber(obj.activeThreads, 0),
    maxSlots: Math.max(1, toFiniteNumber(obj.maxSlots, 4)),
    devices,
  };
}

function normalizeQuota(raw: unknown): NodeRecord["quota"] {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return {
    businessMaxSharePct: toFiniteNumber(obj.businessMaxSharePct, 90),
    spotMinFreeRamPct: toFiniteNumber(obj.spotMinFreeRamPct, 50),
  };
}

function normalizeCapabilities(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((c): c is string => typeof c === "string");
}

function normalizeProjects(raw: unknown): NodeRecord["projects"] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((p): p is Record<string, unknown> => Boolean(p && typeof p === "object"))
    .map((p) => ({
      ...(typeof p.id === "string" && p.id ? { id: p.id } : {}),
      title: String(p.title ?? ""),
      path: String(p.path ?? ""),
      ...(typeof p.repo === "string" && p.repo ? { repo: p.repo } : {}),
    }))
    .filter((p) => Boolean(p.title || p.path));
}

function normalizeRecord(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

interface NodeRow {
  node_id: string;
  name: string;
  role: string;
  environment_id: string | null;
  owner: string;
  platform: string;
  arch: string;
  capabilities_json: string;
  projects_json: string;
  telemetry_json: string;
  quota_json: string;
  last_seen_at: string;
}

interface ThreadRow {
  node_id: string;
  thread_id: string;
  project_id: string | null;
  project_title: string | null;
  project_path: string | null;
  title: string;
  link: string | null;
  status: string;
  settled: number;
  snoozed: number;
  item_count: number;
  updated_at: string;
  last_progress_at: string;
  stalled: number;
  dismissed_at: string | null;
}

interface LiveNodeEntry {
  record: NodeRecord;
  persistedAtMs: number;
  metadataKey: string;
  activeThreads: number;
  devicesKey: string;
}

export interface NotifyDiscordConfig {
  url?: string;
  token?: string;
  repoPath?: string;
  fetchImpl?: typeof fetch;
}

class NotFoundError extends Error {
  readonly status = 404;
}

export interface SqlCursorLike<T = Record<string, unknown>> {
  toArray(): T[];
}

export interface SqlStorageLike {
  exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): SqlCursorLike<T>;
}

export type WebhookPusher = typeof pushHelmWebhook;

export function validateWebhookUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid webhook URL");
  }
  const host = parsed.hostname.toLowerCase();
  const isLocalDev = host === "localhost" || host === "127.0.0.1";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLocalDev)) {
    throw new Error("Webhook URL must use https:// (or http://localhost for local dev)");
  }
  if (host === "169.254.169.254" || host === "metadata.google.internal") {
    throw new Error("Webhook URL host is not allowed");
  }
  return parsed.toString();
}

function makeJsonResponse(data: unknown, status = 200, corsOrigin?: string): Response {
  const headers: Record<string, string> = {
    "Content-Type": "application/json; charset=utf-8",
  };
  const origin = corsOrigin?.trim();
  if (origin) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Access-Control-Allow-Headers"] = "Authorization, Content-Type";
    headers["Access-Control-Allow-Methods"] = "GET, POST, PATCH, DELETE, OPTIONS";
    headers["Vary"] = "Origin";
  }
  return new Response(JSON.stringify(data, null, 2), { status, headers });
}

function nowIso(): string {
  return new Date().toISOString();
}

function shortId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

export class FlagshipHubCore {
  private initialized = false;
  private readonly liveNodes = new Map<string, LiveNodeEntry>();
  private readonly liveThreads = new Map<string, ThreadRow>();

  constructor(
    private readonly sql: SqlStorageLike,
    private readonly version = "0.1.0",
    private readonly webhookPusher: WebhookPusher = pushHelmWebhook,
    private readonly corsOrigin?: string,
    private readonly notifyDiscord?: NotifyDiscordConfig,
  ) {}

  private json(data: unknown, status = 200): Response {
    return makeJsonResponse(data, status, this.corsOrigin);
  }

  private ensureSchema(): void {
    if (this.initialized) return;

    // Check existing tables via read-only query first so cold-start reads never
    // trigger DDL/write operations on an already-initialized database.
    const existingTables = new Set(
      this.sql
        .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
        .toArray()
        .map((r) => r.name),
    );

    const tableDdls: Array<[string, string]> = [
      [
        "control",
        `CREATE TABLE IF NOT EXISTS control (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        )`,
      ],
      [
        "nodes",
        `CREATE TABLE IF NOT EXISTS nodes (
          node_id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          role TEXT NOT NULL,
          environment_id TEXT,
          owner TEXT NOT NULL DEFAULT 'default',
          platform TEXT NOT NULL DEFAULT 'unknown',
          arch TEXT NOT NULL DEFAULT 'unknown',
          capabilities_json TEXT NOT NULL DEFAULT '[]',
          projects_json TEXT NOT NULL DEFAULT '[]',
          telemetry_json TEXT NOT NULL DEFAULT '{}',
          quota_json TEXT NOT NULL DEFAULT '{}',
          last_seen_at TEXT NOT NULL
        )`,
      ],
      [
        "threads",
        `CREATE TABLE IF NOT EXISTS threads (
          node_id TEXT NOT NULL,
          thread_id TEXT NOT NULL,
          project_id TEXT,
          project_title TEXT,
          project_path TEXT,
          title TEXT NOT NULL,
          link TEXT,
          status TEXT NOT NULL,
          settled INTEGER NOT NULL DEFAULT 0,
          snoozed INTEGER NOT NULL DEFAULT 0,
          item_count INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL,
          last_progress_at TEXT NOT NULL,
          stalled INTEGER NOT NULL DEFAULT 0,
          dismissed_at TEXT,
          PRIMARY KEY (node_id, thread_id)
        )`,
      ],
      [
        "ideas",
        `CREATE TABLE IF NOT EXISTS ideas (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          notes TEXT NOT NULL DEFAULT '',
          priority TEXT NOT NULL DEFAULT 'P2',
          status TEXT NOT NULL DEFAULT 'inbox',
          workload TEXT NOT NULL DEFAULT 'small',
          visibility TEXT NOT NULL DEFAULT 'business',
          project TEXT,
          assigned_node TEXT,
          thread_id TEXT,
          thread_link TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        )`,
      ],
      [
        "commands",
        `CREATE TABLE IF NOT EXISTS commands (
          id TEXT PRIMARY KEY,
          node_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending',
          result_json TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        )`,
      ],
      [
        "events",
        `CREATE TABLE IF NOT EXISTS events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          kind TEXT NOT NULL,
          node_id TEXT,
          thread_id TEXT,
          summary TEXT NOT NULL,
          payload_json TEXT NOT NULL DEFAULT '{}',
          delivered INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL
        )`,
      ],
      [
        "alerts",
        `CREATE TABLE IF NOT EXISTS alerts (
          alert_key TEXT PRIMARY KEY,
          repo TEXT,
          channel_id TEXT,
          message_id TEXT,
          source TEXT,
          severity TEXT,
          status TEXT,
          summary TEXT,
          text TEXT,
          thread_id TEXT,
          thread_link TEXT,
          silent_first INTEGER DEFAULT 0,
          hit_count INTEGER DEFAULT 1,
          note TEXT,
          created_at TEXT,
          updated_at TEXT
        )`,
      ],
    ];

    for (const [tableName, stmt] of tableDdls) {
      if (!existingTables.has(tableName)) {
        this.sql.exec(stmt);
      }
    }

    if (existingTables.has("threads")) {
      const threadCols = this.sql
        .exec<{ name: string }>("PRAGMA table_info(threads)")
        .toArray();
      if (!threadCols.some((c) => c.name === "dismissed_at")) {
        this.sql.exec("ALTER TABLE threads ADD COLUMN dismissed_at TEXT");
      }
    }

    this.initialized = true;
  }

  private getControl(key: string): string | null {
    const rows = this.sql
      .exec<{ value: string }>("SELECT value FROM control WHERE key = ?", key)
      .toArray();
    return rows[0]?.value ?? null;
  }

  private setControl(key: string, value: string): void {
    this.sql.exec(
      "INSERT INTO control (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      key,
      value,
    );
  }

  private isStandDown(): { standDown: boolean; reason: string | null } {
    return {
      standDown: this.getControl("stand_down") === "true",
      reason: this.getControl("stand_down_reason"),
    };
  }

  private computeNodeStatus(lastSeenAt: string, nowMs: number): NodeRecord["status"] {
    const parsed = Date.parse(lastSeenAt);
    if (!Number.isFinite(parsed)) return "offline";
    const ageMs = nowMs - parsed;
    return ageMs > OFFLINE_NODE_MS ? "offline" : ageMs > STALE_NODE_MS ? "stale" : "online";
  }

  private threadRowChanged(prev: ThreadRow | undefined, next: ThreadRow): boolean {
    if (!prev) return true;
    return (
      prev.project_id !== next.project_id ||
      prev.project_title !== next.project_title ||
      prev.project_path !== next.project_path ||
      prev.title !== next.title ||
      prev.link !== next.link ||
      prev.status !== next.status ||
      prev.settled !== next.settled ||
      prev.snoozed !== next.snoozed ||
      prev.item_count !== next.item_count ||
      prev.updated_at !== next.updated_at ||
      prev.last_progress_at !== next.last_progress_at ||
      prev.stalled !== next.stalled ||
      prev.dismissed_at !== next.dismissed_at
    );
  }

  private listNodes(allowQuotaFallback = false): { nodes: NodeRecord[]; degraded: boolean } {
    const now = Date.now();
    let degraded = false;
    let rows: NodeRow[] = [];

    try {
      rows = this.sql.exec<NodeRow>("SELECT * FROM nodes ORDER BY name ASC").toArray();
    } catch (err) {
      if (!allowQuotaFallback || !isStorageQuotaError(err)) throw err;
      degraded = true;
    }

    const byId = new Map<string, NodeRecord>();

    for (const r of rows) {
      const record: NodeRecord = {
        nodeId: r.node_id,
        name: r.name || r.node_id,
        role: (r.role || "vm") as NodeRecord["role"],
        environmentId: r.environment_id ?? null,
        owner: r.owner || "default",
        platform: r.platform || "unknown",
        arch: r.arch || "unknown",
        capabilities: normalizeCapabilities(safeJsonParse(r.capabilities_json, [])),
        projects: normalizeProjects(safeJsonParse(r.projects_json, [])),
        telemetry: normalizeTelemetry(safeJsonParse(r.telemetry_json, {})),
        quota: normalizeQuota(safeJsonParse(r.quota_json, {})),
        status: this.computeNodeStatus(r.last_seen_at, now),
        lastSeenAt: r.last_seen_at || "",
      };
      byId.set(r.node_id, record);
    }

    for (const [nodeId, live] of this.liveNodes.entries()) {
      const persisted = byId.get(nodeId);
      const liveMs = Date.parse(live.record.lastSeenAt);
      const persistedMs = persisted ? Date.parse(persisted.lastSeenAt) : Number.NEGATIVE_INFINITY;
      if (!persisted || (Number.isFinite(liveMs) && (!Number.isFinite(persistedMs) || liveMs >= persistedMs))) {
        byId.set(nodeId, {
          ...live.record,
          status: this.computeNodeStatus(live.record.lastSeenAt, now),
        });
      }
    }

    return {
      nodes: Array.from(byId.values()).sort((a, b) => a.name.localeCompare(b.name)),
      degraded,
    };
  }

  private listThreads(allowQuotaFallback = false): { threads: StoredThread[]; degraded: boolean } {
    let degraded = false;
    let rows: ThreadRow[] = [];
    try {
      rows = this.sql
        .exec<ThreadRow>("SELECT * FROM threads ORDER BY updated_at DESC LIMIT 200")
        .toArray();
    } catch (err) {
      if (!allowQuotaFallback || !isStorageQuotaError(err)) throw err;
      degraded = true;
    }

    const byKey = new Map<string, ThreadRow>();
    for (const r of rows) {
      byKey.set(`${r.node_id}:${r.thread_id}`, r);
    }
    for (const [key, live] of this.liveThreads.entries()) {
      byKey.set(key, live);
    }

    const threads = Array.from(byKey.values())
      .sort((a, b) => (b.updated_at || "").localeCompare(a.updated_at || ""))
      .slice(0, 200)
      .map((r) => ({
        nodeId: r.node_id,
        threadId: r.thread_id,
        projectId: r.project_id,
        projectTitle: r.project_title,
        projectPath: r.project_path,
        title: r.title,
        link: r.link,
        status: r.status,
        settled: Boolean(r.settled),
        snoozed: Boolean(r.snoozed),
        itemCount: r.item_count,
        updatedAt: r.updated_at,
        lastProgressAt: r.last_progress_at,
        stalled: Boolean(r.stalled),
        dismissedAt: r.dismissed_at ?? null,
      }));
    return { threads, degraded };
  }

  private listIdeas(): IdeaRecord[] {
    const rows = this.sql
      .exec<{
        id: string;
        title: string;
        notes: string;
        priority: string;
        status: string;
        workload: string;
        visibility: string;
        project: string | null;
        assigned_node: string | null;
        thread_id: string | null;
        thread_link: string | null;
        created_at: string;
        updated_at: string;
      }>(
        "SELECT * FROM ideas ORDER BY CASE priority WHEN 'P0' THEN 0 WHEN 'P1' THEN 1 WHEN 'P2' THEN 2 ELSE 3 END, updated_at DESC LIMIT 200",
      )
      .toArray();

    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      notes: r.notes,
      priority: r.priority as Priority,
      status: r.status as IdeaRecord["status"],
      workload: r.workload as IdeaRecord["workload"],
      visibility: r.visibility as TaskVisibility,
      project: r.project,
      assignedNode: r.assigned_node,
      threadId: r.thread_id,
      threadLink: r.thread_link,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  private listEvents(limit = 25): FleetEvent[] {
    const safeLimit = Math.max(1, Math.min(100, Number.isFinite(limit) ? limit : 25));
    const rows = this.sql
      .exec<{
        id: number;
        kind: string;
        node_id: string | null;
        thread_id: string | null;
        summary: string;
        payload_json: string;
        delivered: number;
        created_at: string;
      }>("SELECT * FROM events ORDER BY id DESC LIMIT ?", safeLimit)
      .toArray();

    return rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      nodeId: r.node_id,
      threadId: r.thread_id,
      summary: r.summary,
      payload: normalizeRecord(safeJsonParse(r.payload_json, {})),
      delivered: Boolean(r.delivered),
      createdAt: r.created_at,
    }));
  }

  private recordEvent(
    kind: string,
    nodeId: string | null,
    threadId: string | null,
    summary: string,
    payload: Record<string, unknown> = {},
  ): FleetEvent {
    const createdAt = nowIso();
    this.sql.exec(
      "INSERT INTO events (kind, node_id, thread_id, summary, payload_json, delivered, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)",
      kind,
      nodeId,
      threadId,
      summary,
      JSON.stringify(payload),
      createdAt,
    );
    const idRow = this.sql
      .exec<{ id: number }>("SELECT last_insert_rowid() AS id")
      .toArray()[0];
    this.sql.exec(
      "DELETE FROM events WHERE id NOT IN (SELECT id FROM events ORDER BY id DESC LIMIT ?)",
      MAX_STORED_EVENTS,
    );
    return {
      id: idRow?.id ?? 0,
      kind,
      nodeId,
      threadId,
      summary,
      payload,
      delivered: false,
      createdAt,
    };
  }

  private async maybePushWebhook(events: FleetEvent[]): Promise<void> {
    if (events.length === 0) return;
    if (this.isStandDown().standDown) return;
    const url = this.getControl("helm_webhook_url");
    if (!url) return;
    const helmThreadId = this.getControl("helm_thread_id")?.trim() || null;
    const outbound = helmThreadId
      ? events.filter((e) => !e.threadId || e.threadId !== helmThreadId)
      : events;
    if (outbound.length === 0) return;

    const secret = this.getControl("helm_webhook_secret");
    const res = await this.webhookPusher(url, secret, outbound);
    if (res.ok) {
      for (const e of outbound) {
        if (e.id > 0) {
          try {
            this.sql.exec("UPDATE events SET delivered = 1 WHERE id = ?", e.id);
          } catch (err) {
            if (!isStorageQuotaError(err)) throw err;
          }
        }
      }
    }
  }

  private claimPendingCommands(nodeId: string): CommandRecord[] {
    const now = nowIso();
    const rows = this.sql
      .exec<{
        id: string;
        node_id: string;
        kind: string;
        payload_json: string;
        status: string;
        result_json: string | null;
        created_at: string;
        updated_at: string;
      }>(
        "SELECT * FROM commands WHERE node_id = ? AND status = 'pending' ORDER BY created_at ASC LIMIT 10",
        nodeId,
      )
      .toArray();

    for (const r of rows) {
      this.sql.exec(
        "UPDATE commands SET status = 'claimed', updated_at = ? WHERE id = ?",
        now,
        r.id,
      );
    }

    return rows.map((r) => ({
      id: r.id,
      nodeId: r.node_id,
      kind: r.kind as CommandRecord["kind"],
      payload: normalizeRecord(safeJsonParse(r.payload_json, {})),
      status: "claimed",
      result: null,
      createdAt: r.created_at,
      updatedAt: now,
    }));
  }

  private async handleHeartbeat(payload: HeartbeatPayload): Promise<Response> {
    if (!payload.nodeId || !payload.name || !payload.role || !payload.telemetry) {
      return this.json({ error: "nodeId, name, role, and telemetry are required" }, 400);
    }

    const now = nowIso();
    const nowMs = Date.now();
    let storageDegraded = false;
    let helmThreadId: string | null = null;
    try {
      helmThreadId = this.getControl("helm_thread_id")?.trim() || null;
    } catch (err) {
      if (!isStorageQuotaError(err)) throw err;
      storageDegraded = true;
    }

    const normalizedTelemetry = normalizeTelemetry(payload.telemetry);
    const normalizedCapabilities = normalizeCapabilities(payload.capabilities ?? []);
    const normalizedProjects = normalizeProjects(payload.projects ?? []);
    const normalizedQuota = normalizeQuota(payload.quota ?? {});
    const environmentId = payload.environmentId ?? null;
    const owner = payload.owner ?? "default";
    const platform = payload.platform ?? "unknown";
    const arch = payload.arch ?? "unknown";

    const capabilitiesJson = JSON.stringify(normalizedCapabilities);
    const projectsJson = JSON.stringify(normalizedProjects);
    const quotaJson = JSON.stringify(normalizedQuota);
    const telemetryJson = JSON.stringify(normalizedTelemetry);
    const metadataKey = JSON.stringify([
      payload.name,
      payload.role,
      environmentId,
      owner,
      platform,
      arch,
      capabilitiesJson,
      projectsJson,
      quotaJson,
    ]);
    const devicesKey = JSON.stringify(normalizedTelemetry.devices ?? []);

    const liveEntry = this.liveNodes.get(payload.nodeId);
    let prevNode: NodeRow | null = null;
    let sqlReadFailed = false;
    if (!liveEntry) {
      try {
        prevNode =
          this.sql
            .exec<NodeRow>("SELECT * FROM nodes WHERE node_id = ?", payload.nodeId)
            .toArray()[0] ?? null;
      } catch (err) {
        if (!isStorageQuotaError(err)) throw err;
        storageDegraded = true;
        sqlReadFailed = true;
      }
    }

    const prevExistsInSql = Boolean(liveEntry || prevNode);
    const prevLastSeenAt = liveEntry?.record.lastSeenAt ?? prevNode?.last_seen_at ?? null;
    const prevLastSeenMs = prevLastSeenAt ? Date.parse(prevLastSeenAt) : Number.NaN;
    const cameOnline =
      !sqlReadFailed &&
      (!prevLastSeenAt || !Number.isFinite(prevLastSeenMs) || nowMs - prevLastSeenMs > OFFLINE_NODE_MS);

    const prevMetadataKey = liveEntry
      ? liveEntry.metadataKey
      : prevNode
        ? JSON.stringify([
            prevNode.name,
            prevNode.role,
            prevNode.environment_id ?? null,
            prevNode.owner,
            prevNode.platform,
            prevNode.arch,
            JSON.stringify(normalizeCapabilities(safeJsonParse(prevNode.capabilities_json, []))),
            JSON.stringify(normalizeProjects(safeJsonParse(prevNode.projects_json, []))),
            JSON.stringify(normalizeQuota(safeJsonParse(prevNode.quota_json, {}))),
          ])
        : "";
    const prevTelemetry = prevNode ? normalizeTelemetry(safeJsonParse(prevNode.telemetry_json, {})) : null;
    const prevActiveThreads = liveEntry ? liveEntry.activeThreads : (prevTelemetry?.activeThreads ?? -1);
    const prevDevicesKey = liveEntry
      ? liveEntry.devicesKey
      : prevTelemetry
        ? JSON.stringify(prevTelemetry.devices ?? [])
        : "";
    const lastPersistedAtMs = liveEntry
      ? liveEntry.persistedAtMs
      : Number.isFinite(prevLastSeenMs)
        ? prevLastSeenMs
        : 0;

    const shouldPersistNode =
      !prevExistsInSql ||
      cameOnline ||
      metadataKey !== prevMetadataKey ||
      normalizedTelemetry.activeThreads !== prevActiveThreads ||
      devicesKey !== prevDevicesKey ||
      nowMs - lastPersistedAtMs >= NODE_PERSIST_INTERVAL_MS;

    let persistedAtMs = lastPersistedAtMs;

    if (shouldPersistNode && !storageDegraded) {
      try {
        this.sql.exec(
          `INSERT INTO nodes (
            node_id, name, role, environment_id, owner, platform, arch,
            capabilities_json, projects_json, telemetry_json, quota_json, last_seen_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(node_id) DO UPDATE SET
            name = excluded.name,
            role = excluded.role,
            environment_id = excluded.environment_id,
            owner = excluded.owner,
            platform = excluded.platform,
            arch = excluded.arch,
            capabilities_json = excluded.capabilities_json,
            projects_json = excluded.projects_json,
            telemetry_json = excluded.telemetry_json,
            quota_json = excluded.quota_json,
            last_seen_at = excluded.last_seen_at`,
          payload.nodeId,
          payload.name,
          payload.role,
          environmentId,
          owner,
          platform,
          arch,
          capabilitiesJson,
          projectsJson,
          telemetryJson,
          quotaJson,
          now,
        );
        persistedAtMs = nowMs;
      } catch (err) {
        if (!isStorageQuotaError(err)) throw err;
        storageDegraded = true;
      }
    }

    const liveNodeRecord: NodeRecord = {
      nodeId: payload.nodeId,
      name: payload.name,
      role: payload.role,
      environmentId,
      owner,
      platform,
      arch,
      capabilities: normalizedCapabilities,
      projects: normalizedProjects,
      telemetry: normalizedTelemetry,
      quota: normalizedQuota,
      status: "online",
      lastSeenAt: now,
    };
    this.liveNodes.set(payload.nodeId, {
      record: liveNodeRecord,
      persistedAtMs,
      metadataKey,
      activeThreads: normalizedTelemetry.activeThreads,
      devicesKey,
    });

    const newEvents: FleetEvent[] = [];
    const safeRecordEvent = (
      kind: string,
      nodeId: string | null,
      threadId: string | null,
      summary: string,
      eventPayload: Record<string, unknown> = {},
    ): FleetEvent => {
      if (storageDegraded) {
        return {
          id: 0,
          kind,
          nodeId,
          threadId,
          summary,
          payload: eventPayload,
          delivered: false,
          createdAt: now,
        };
      }
      try {
        return this.recordEvent(kind, nodeId, threadId, summary, eventPayload);
      } catch (err) {
        if (!isStorageQuotaError(err)) throw err;
        storageDegraded = true;
        return {
          id: 0,
          kind,
          nodeId,
          threadId,
          summary,
          payload: eventPayload,
          delivered: false,
          createdAt: now,
        };
      }
    };

    if (cameOnline) {
      newEvents.push(
        safeRecordEvent(
          "node_online",
          payload.nodeId,
          null,
          `${payload.name} (${payload.role}) came online with ${normalizedTelemetry.ramFreeMb}MB RAM free.`,
          { role: payload.role, ramFreeMb: normalizedTelemetry.ramFreeMb },
        ),
      );
    }

    // Reconcile observed T3 threads & detect state transitions
    if (Array.isArray(payload.threads)) {
      let existingSqlRows: ThreadRow[] = [];
      if (!storageDegraded) {
        try {
          existingSqlRows = this.sql
            .exec<ThreadRow>("SELECT * FROM threads WHERE node_id = ?", payload.nodeId)
            .toArray();
        } catch (err) {
          if (!isStorageQuotaError(err)) throw err;
          storageDegraded = true;
        }
      }
      const sqlByThreadId = new Map<string, ThreadRow>(
        existingSqlRows.map((r) => [r.thread_id, r]),
      );
      const seenThreadIds = new Set<string>();

      for (const th of payload.threads) {
        if (!th.threadId) continue;
        seenThreadIds.add(th.threadId);
        const threadKey = `${payload.nodeId}:${th.threadId}`;
        const sqlPrev = sqlByThreadId.get(th.threadId);
        const prev = this.liveThreads.get(threadKey) ?? sqlPrev;

        const itemCount = th.itemCount ?? 0;
        const updatedAt = th.updatedAt ?? prev?.updated_at ?? now;
        const progressed =
          !prev ||
          itemCount !== prev.item_count ||
          th.status !== prev.status ||
          updatedAt !== prev.updated_at;
        const lastProgressAt = progressed ? now : prev.last_progress_at;
        const isActive = th.status === "running" || th.status === "starting";
        const lastProgressMs = Date.parse(lastProgressAt);
        const stalled =
          isActive &&
          !th.settled &&
          Number.isFinite(lastProgressMs) &&
          nowMs - lastProgressMs > STALL_THREAD_MS;
        // Clear any prior dismissal automatically once a thread runs again
        const dismissedAt = isActive ? null : (prev?.dismissed_at ?? null);

        const nextRow: ThreadRow = {
          node_id: payload.nodeId,
          thread_id: th.threadId,
          project_id: th.projectId ?? null,
          project_title: th.projectTitle ?? null,
          project_path: th.projectPath ?? null,
          title: th.title || "(untitled)",
          link: th.link ?? null,
          status: th.status,
          settled: th.settled ? 1 : 0,
          snoozed: th.snoozed ? 1 : 0,
          item_count: itemCount,
          updated_at: updatedAt,
          last_progress_at: lastProgressAt,
          stalled: stalled ? 1 : 0,
          dismissed_at: dismissedAt,
        };

        if (storageDegraded) {
          this.liveThreads.set(threadKey, nextRow);
        } else if (this.threadRowChanged(sqlPrev, nextRow)) {
          try {
            this.sql.exec(
              `INSERT INTO threads (
                node_id, thread_id, project_id, project_title, project_path, title, link,
                status, settled, snoozed, item_count, updated_at, last_progress_at, stalled, dismissed_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(node_id, thread_id) DO UPDATE SET
                project_id = excluded.project_id,
                project_title = excluded.project_title,
                project_path = excluded.project_path,
                title = excluded.title,
                link = excluded.link,
                status = excluded.status,
                settled = excluded.settled,
                snoozed = excluded.snoozed,
                item_count = excluded.item_count,
                updated_at = excluded.updated_at,
                last_progress_at = excluded.last_progress_at,
                stalled = excluded.stalled,
                dismissed_at = excluded.dismissed_at`,
              nextRow.node_id,
              nextRow.thread_id,
              nextRow.project_id,
              nextRow.project_title,
              nextRow.project_path,
              nextRow.title,
              nextRow.link,
              nextRow.status,
              nextRow.settled,
              nextRow.snoozed,
              nextRow.item_count,
              nextRow.updated_at,
              nextRow.last_progress_at,
              nextRow.stalled,
              nextRow.dismissed_at,
            );
            this.liveThreads.delete(threadKey);
          } catch (err) {
            if (!isStorageQuotaError(err)) throw err;
            storageDegraded = true;
            this.liveThreads.set(threadKey, nextRow);
          }
        } else {
          this.liveThreads.delete(threadKey);
        }

        // Suppress self-wakeup events for the Helm Home thread itself
        if (helmThreadId && th.threadId === helmThreadId) {
          continue;
        }

        // Emit webhook-worthy events only on real transitions (never on initial baseline!)
        if (prev && prev.status !== th.status) {
          const linkTag = th.link ? ` (${th.link})` : "";
          if (
            (prev.status === "running" || prev.status === "starting" || prev.status === "queued") &&
            (th.status === "completed" || th.status === "idle")
          ) {
            if (!storageDegraded) {
              try {
                this.sql.exec(
                  "UPDATE ideas SET status = 'done', updated_at = ? WHERE thread_id = ? AND status = 'dispatched'",
                  now,
                  th.threadId,
                );
              } catch (err) {
                if (!isStorageQuotaError(err)) throw err;
                storageDegraded = true;
              }
            }
            newEvents.push(
              safeRecordEvent(
                "thread_completed",
                payload.nodeId,
                th.threadId,
                `[${payload.name}] "${th.title}" completed${linkTag}`,
                { status: th.status, link: th.link, projectTitle: th.projectTitle },
              ),
            );
          } else if (th.status === "failed" || th.status === "interrupted") {
            newEvents.push(
              safeRecordEvent(
                "thread_failed",
                payload.nodeId,
                th.threadId,
                `[${payload.name}] "${th.title}" ${th.status}${linkTag}`,
                { status: th.status, link: th.link, projectTitle: th.projectTitle },
              ),
            );
          } else if (th.status === "waiting") {
            newEvents.push(
              safeRecordEvent(
                "thread_needs_input",
                payload.nodeId,
                th.threadId,
                `[${payload.name}] "${th.title}" is waiting on input/approval${linkTag}`,
                { status: th.status, link: th.link, projectTitle: th.projectTitle },
              ),
            );
          }
        } else if (prev && !prev.stalled && stalled) {
          newEvents.push(
            safeRecordEvent(
              "thread_stalled",
              payload.nodeId,
              th.threadId,
              `[${payload.name}] "${th.title}" appears stalled (no progress for 20m)`,
              { link: th.link, lastProgressAt },
            ),
          );
        }
      }

      // Reconcile previously active threads that disappeared from Lookout's snapshot
      // (e.g. settled threads Lookout omits, or old mcp:launch:* threads aged past top-12).
      const activeStatuses = new Set(["running", "starting", "queued", "preparing"]);
      for (const row of existingSqlRows) {
        if (seenThreadIds.has(row.thread_id)) continue;
        if (!activeStatuses.has(row.status) && row.settled) continue;
        if (!activeStatuses.has(row.status)) continue;
        const lastProgMs = Date.parse(row.last_progress_at || row.updated_at || "");
        const agedOut = !Number.isFinite(lastProgMs) || nowMs - lastProgMs > OFFLINE_NODE_MS;
        if (!agedOut && !(payload.threads.length > 0 && normalizedTelemetry.activeThreads === 0)) {
          continue;
        }
        const threadKey = `${payload.nodeId}:${row.thread_id}`;
        this.liveThreads.delete(threadKey);
        if (!storageDegraded) {
          try {
            this.sql.exec(
              "UPDATE threads SET status = 'completed', settled = 1, stalled = 0, updated_at = ? WHERE node_id = ? AND thread_id = ?",
              now,
              payload.nodeId,
              row.thread_id,
            );
            this.sql.exec(
              "UPDATE ideas SET status = 'done', updated_at = ? WHERE thread_id = ? AND status = 'dispatched'",
              now,
              row.thread_id,
            );
          } catch (err) {
            if (!isStorageQuotaError(err)) throw err;
            storageDegraded = true;
          }
        }
      }
    }

    if (!storageDegraded) {
      await this.maybePushWebhook(newEvents);
    }

    let standDown = false;
    let reason: string | null = null;
    if (!storageDegraded) {
      try {
        const sd = this.isStandDown();
        standDown = sd.standDown;
        reason = sd.reason;
      } catch (err) {
        if (!isStorageQuotaError(err)) throw err;
        storageDegraded = true;
      }
    }

    let pendingCommands: CommandRecord[] = [];
    if (!standDown && !storageDegraded) {
      try {
        pendingCommands = this.claimPendingCommands(payload.nodeId);
      } catch (err) {
        if (!isStorageQuotaError(err)) throw err;
        storageDegraded = true;
        pendingCommands = [];
      }
    }

    return this.json({
      ok: true,
      serverTime: now,
      standDown,
      standDownReason: reason,
      eventsRecorded: newEvents.length,
      pendingCommands,
      ...(storageDegraded
        ? {
            storageDegraded: true,
            storageWarning: "Durable Object daily write quota exceeded; heartbeat cached in memory.",
          }
        : {}),
    });
  }

  private rowToAlert(r: {
    alert_key: string;
    repo: string | null;
    channel_id: string | null;
    message_id: string | null;
    source: string | null;
    severity: string | null;
    status: string | null;
    summary: string | null;
    text: string | null;
    thread_id: string | null;
    thread_link: string | null;
    silent_first: number | null;
    hit_count: number | null;
    note: string | null;
    created_at: string | null;
    updated_at: string | null;
  }): AlertRecord {
    return {
      alertKey: r.alert_key,
      repo: r.repo ?? null,
      channelId: r.channel_id ?? null,
      messageId: r.message_id ?? null,
      source: r.source ?? "discord",
      severity: r.severity ?? "ops",
      status: (VALID_ALERT_STATUSES.has(r.status as AlertStatus) ? r.status : "open") as AlertStatus,
      summary: r.summary ?? "",
      text: r.text ?? "",
      threadId: r.thread_id ?? null,
      threadLink: r.thread_link ?? null,
      silentFirst: Boolean(r.silent_first),
      hitCount: r.hit_count ?? 1,
      note: r.note ?? null,
      createdAt: r.created_at ?? "",
      updatedAt: r.updated_at ?? "",
    };
  }

  private getAlert(alertKey: string): AlertRecord | null {
    const rows = this.sql
      .exec<{
        alert_key: string;
        repo: string | null;
        channel_id: string | null;
        message_id: string | null;
        source: string | null;
        severity: string | null;
        status: string | null;
        summary: string | null;
        text: string | null;
        thread_id: string | null;
        thread_link: string | null;
        silent_first: number | null;
        hit_count: number | null;
        note: string | null;
        created_at: string | null;
        updated_at: string | null;
      }>("SELECT * FROM alerts WHERE alert_key = ?", alertKey)
      .toArray();
    return rows[0] ? this.rowToAlert(rows[0]) : null;
  }

  private listAlerts(statusParam?: string | null): AlertRecord[] {
    const raw = (statusParam ?? "").trim();
    const isAll = raw.toLowerCase() === "all";
    let rows: Array<{
      alert_key: string;
      repo: string | null;
      channel_id: string | null;
      message_id: string | null;
      source: string | null;
      severity: string | null;
      status: string | null;
      summary: string | null;
      text: string | null;
      thread_id: string | null;
      thread_link: string | null;
      silent_first: number | null;
      hit_count: number | null;
      note: string | null;
      created_at: string | null;
      updated_at: string | null;
    }>;

    if (isAll) {
      rows = this.sql
        .exec("SELECT * FROM alerts ORDER BY updated_at DESC, created_at DESC LIMIT 200")
        .toArray() as typeof rows;
    } else {
      const requested = raw
        ? raw
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : ["open", "working"];
      const valid = requested.filter((s) => VALID_ALERT_STATUSES.has(s as AlertStatus));
      if (valid.length === 0) {
        throw new Error(
          `Invalid status filter: ${raw}. Allowed: open, working, resolved, false_positive, wontfix, all`,
        );
      }
      const placeholders = valid.map(() => "?").join(", ");
      rows = this.sql
        .exec(
          `SELECT * FROM alerts WHERE status IN (${placeholders}) ORDER BY updated_at DESC, created_at DESC LIMIT 200`,
          ...valid,
        )
        .toArray() as typeof rows;
    }

    return rows.map((r) => this.rowToAlert(r));
  }

  private async ingestAlert(
    body: Record<string, unknown>,
  ): Promise<{ status: number; payload: { ok: true; deduped: boolean; alert: AlertRecord } }> {
    const alertKey = typeof body.alertKey === "string" ? body.alertKey.trim() : "";
    const summary = typeof body.summary === "string" ? body.summary.trim() : "";
    if (!alertKey || !summary) {
      throw new Error("alertKey and summary are required");
    }

    const repo = typeof body.repo === "string" && body.repo.trim() ? body.repo.trim() : null;
    const channelId =
      typeof body.channelId === "string" && body.channelId.trim() ? body.channelId.trim() : null;
    const messageId =
      typeof body.messageId === "string" && body.messageId.trim() ? body.messageId.trim() : null;
    const source =
      typeof body.source === "string" && body.source.trim() ? body.source.trim() : "discord";
    const severity =
      typeof body.severity === "string" && body.severity.trim() ? body.severity.trim() : "ops";
    const text = typeof body.text === "string" ? body.text : "";
    const silentFirst = body.silentFirst === true;
    const rawCooldown = Number(body.cooldownSeconds);
    const cooldownSeconds =
      body.cooldownSeconds !== undefined && Number.isFinite(rawCooldown) && rawCooldown >= 0
        ? rawCooldown
        : DEFAULT_ALERT_COOLDOWN_SECONDS;

    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const existing = this.getAlert(alertKey);

    if (existing) {
      const isOpenOrWorking = existing.status === "open" || existing.status === "working";
      const isTerminal =
        existing.status === "resolved" ||
        existing.status === "false_positive" ||
        existing.status === "wontfix";
      const updatedMs = Date.parse(existing.updatedAt);
      const withinCooldown =
        isTerminal &&
        Number.isFinite(updatedMs) &&
        nowMs - updatedMs < cooldownSeconds * 1000;

      if (isOpenOrWorking || withinCooldown) {
        const nextHits = existing.hitCount + 1;
        const nextChannelId = channelId ?? existing.channelId;
        const nextMessageId = messageId ?? existing.messageId;
        this.sql.exec(
          `UPDATE alerts SET
            hit_count = ?,
            updated_at = ?,
            channel_id = ?,
            message_id = ?
          WHERE alert_key = ?`,
          nextHits,
          now,
          nextChannelId,
          nextMessageId,
          alertKey,
        );
        const updated: AlertRecord = {
          ...existing,
          hitCount: nextHits,
          updatedAt: now,
          channelId: nextChannelId,
          messageId: nextMessageId,
        };
        return { status: 200, payload: { ok: true, deduped: true, alert: updated } };
      }
    }

    this.sql.exec(
      `INSERT INTO alerts (
        alert_key, repo, channel_id, message_id, source, severity, status,
        summary, text, thread_id, thread_link, silent_first, hit_count, note,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, NULL, NULL, ?, 1, NULL, ?, ?)
      ON CONFLICT(alert_key) DO UPDATE SET
        repo = excluded.repo,
        channel_id = excluded.channel_id,
        message_id = excluded.message_id,
        source = excluded.source,
        severity = excluded.severity,
        status = 'open',
        summary = excluded.summary,
        text = excluded.text,
        thread_id = NULL,
        thread_link = NULL,
        silent_first = excluded.silent_first,
        hit_count = 1,
        note = NULL,
        created_at = excluded.created_at,
        updated_at = excluded.updated_at`,
      alertKey,
      repo,
      channelId,
      messageId,
      source,
      severity,
      summary,
      text,
      silentFirst ? 1 : 0,
      now,
      now,
    );

    const alert: AlertRecord = {
      alertKey,
      repo,
      channelId,
      messageId,
      source,
      severity,
      status: "open",
      summary,
      text,
      threadId: null,
      threadLink: null,
      silentFirst,
      hitCount: 1,
      note: null,
      createdAt: now,
      updatedAt: now,
    };

    const ev = this.recordEvent(
      "discord_alert",
      null,
      null,
      `[Alert] (${repo ?? "unknown"}) ${summary}`,
      {
        alertKey,
        repo,
        channelId,
        messageId,
        severity,
        silentFirst,
      },
    );
    await this.maybePushWebhook([ev]);

    return { status: 201, payload: { ok: true, deduped: false, alert } };
  }

  private async notifyDiscordAlertStatus(
    alert: AlertRecord,
  ): Promise<DiscordReactionResult | null> {
    if (!REACTION_ALERT_STATUSES.has(alert.status)) {
      return null;
    }
    const baseUrl = this.notifyDiscord?.url?.trim().replace(/\/+$/, "");
    const token = this.notifyDiscord?.token?.trim();
    if (!baseUrl || !token) {
      return null;
    }
    const hasTarget = Boolean((alert.channelId && alert.messageId) || alert.alertKey);
    if (!hasTarget) {
      return null;
    }

    const repoPath =
      this.notifyDiscord?.repoPath?.trim() || DEFAULT_NOTIFY_DISCORD_REPO_PATH;
    const fetchFn = this.notifyDiscord?.fetchImpl ?? fetch;

    try {
      const res = await fetchFn(`${baseUrl}/alert/status`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...(alert.channelId ? { channelId: alert.channelId } : {}),
          ...(alert.messageId ? { messageId: alert.messageId } : {}),
          alertKey: alert.alertKey,
          state: alert.status,
          repoPath,
          token,
        }),
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        return {
          ok: false,
          status: res.status,
          error: errText.slice(0, 300) || `HTTP ${res.status}`,
        };
      }
      return { ok: true, status: res.status };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private async updateAlert(
    alertKey: string,
    body: Record<string, unknown>,
  ): Promise<{ ok: true; alert: AlertRecord; discordReaction: DiscordReactionResult | null }> {
    const key = alertKey.trim();
    if (!key) {
      throw new Error("alertKey is required");
    }
    const existing = this.getAlert(key);
    if (!existing) {
      throw new NotFoundError(`Alert not found: ${key}`);
    }

    let nextStatus: AlertStatus = existing.status;
    if ("status" in body && body.status !== undefined) {
      const candidate = String(body.status).trim() as AlertStatus;
      if (!VALID_ALERT_STATUSES.has(candidate)) {
        throw new Error(
          `Invalid alert status: ${String(body.status)}. Allowed: open, working, resolved, false_positive, wontfix`,
        );
      }
      nextStatus = candidate;
    }

    const nextThreadId =
      typeof body.threadId === "string" ? body.threadId.trim() || null : existing.threadId;
    const nextThreadLink =
      typeof body.threadLink === "string" ? body.threadLink.trim() || null : existing.threadLink;
    const nextNote = typeof body.note === "string" ? body.note : existing.note;
    const now = nowIso();

    this.sql.exec(
      `UPDATE alerts SET
        status = ?,
        thread_id = ?,
        thread_link = ?,
        note = ?,
        updated_at = ?
      WHERE alert_key = ?`,
      nextStatus,
      nextThreadId,
      nextThreadLink,
      nextNote,
      now,
      key,
    );

    const updated: AlertRecord = {
      ...existing,
      status: nextStatus,
      threadId: nextThreadId,
      threadLink: nextThreadLink,
      note: nextNote,
      updatedAt: now,
    };

    const discordReaction = await this.notifyDiscordAlertStatus(updated);
    return { ok: true, alert: updated, discordReaction };
  }

  private getOverview(): OverviewResponse {
    const nodesRes = this.listNodes(true);
    const threadsRes = this.listThreads(true);
    let storageDegraded = nodesRes.degraded || threadsRes.degraded;

    const safeRead = <T>(fn: () => T, fallback: T): T => {
      if (storageDegraded) return fallback;
      try {
        return fn();
      } catch (err) {
        if (!isStorageQuotaError(err)) throw err;
        storageDegraded = true;
        return fallback;
      }
    };

    const nodes = nodesRes.nodes;
    const threads = threadsRes.threads;
    const ideas = safeRead(() => this.listIdeas(), [] as IdeaRecord[]);
    const openAlerts = safeRead(() => this.listAlerts("open,working"), [] as AlertRecord[]);
    const recentEvents = safeRead(() => this.listEvents(20), [] as FleetEvent[]);
    const { standDown, reason } = safeRead(
      () => this.isStandDown(),
      { standDown: false, reason: null },
    );

    const activeStatuses = new Set(["running", "starting", "queued", "preparing"]);
    const recentFailCutoffMs = Date.now() - 24 * 60 * 60_000;

    const inFlight = threads.filter((t) => !t.settled && activeStatuses.has(t.status));
    const needsAttention = threads.filter((t) => {
      if (t.settled || t.snoozed || t.dismissedAt) return false;
      if (t.status === "waiting" || t.stalled) return true;
      if (t.status === "failed" || t.status === "interrupted") {
        const updatedMs = Date.parse(t.updatedAt);
        return Number.isFinite(updatedMs) && updatedMs >= recentFailCutoffMs;
      }
      return false;
    });
    const pendingCommandsRow = safeRead(
      () =>
        this.sql
          .exec<{ c: number }>("SELECT COUNT(*) AS c FROM commands WHERE status = 'pending'")
          .toArray()[0],
      undefined,
    );

    return {
      generatedAt: nowIso(),
      standDown,
      standDownReason: reason,
      ...(storageDegraded
        ? {
            storageDegraded: true,
            storageWarning:
              "Durable Object SQLite free-tier daily quota exceeded (resets at 00:00 UTC); showing live in-memory fleet telemetry.",
          }
        : {}),
      counts: {
        nodesOnline: nodes.filter((n) => n.status === "online").length,
        nodesTotal: nodes.length,
        threadsActive: inFlight.length,
        needsAttention: needsAttention.length,
        ideasInbox: ideas.filter((i) => i.status === "inbox").length,
        pendingCommands: pendingCommandsRow?.c ?? 0,
        openAlerts: openAlerts.length,
      },
      nodes,
      needsAttention,
      inFlight,
      ideas,
      openAlerts,
      recentEvents,
      rebalanceSuggestions: buildRebalanceSuggestions(nodes, threads),
    };
  }

  private dismissThreads(body: Record<string, unknown>): Record<string, unknown> {
    const now = nowIso();
    const allFailed = body.allFailed === true;
    const threadId = typeof body.threadId === "string" ? body.threadId.trim() : "";
    const nodeId = typeof body.nodeId === "string" && body.nodeId.trim() ? body.nodeId.trim() : null;

    if (!allFailed && !threadId) {
      throw new Error("Provide threadId or allFailed: true");
    }

    if (allFailed) {
      const countRow = this.sql
        .exec<{ c: number }>(
          "SELECT COUNT(*) AS c FROM threads WHERE status IN ('failed', 'interrupted') AND dismissed_at IS NULL",
        )
        .toArray()[0];
      this.sql.exec(
        "UPDATE threads SET dismissed_at = ? WHERE status IN ('failed', 'interrupted') AND dismissed_at IS NULL",
        now,
      );
      for (const [key, row] of this.liveThreads.entries()) {
        if ((row.status === "failed" || row.status === "interrupted") && !row.dismissed_at) {
          this.liveThreads.set(key, { ...row, dismissed_at: now });
        }
      }
      return {
        ok: true,
        mode: "allFailed",
        dismissedCount: countRow?.c ?? 0,
        dismissedAt: now,
      };
    }

    const countRow = nodeId
      ? this.sql
          .exec<{ c: number }>(
            "SELECT COUNT(*) AS c FROM threads WHERE node_id = ? AND thread_id = ? AND dismissed_at IS NULL",
            nodeId,
            threadId,
          )
          .toArray()[0]
      : this.sql
          .exec<{ c: number }>(
            "SELECT COUNT(*) AS c FROM threads WHERE thread_id = ? AND dismissed_at IS NULL",
            threadId,
          )
          .toArray()[0];

    if (nodeId) {
      this.sql.exec(
        "UPDATE threads SET dismissed_at = ? WHERE node_id = ? AND thread_id = ?",
        now,
        nodeId,
        threadId,
      );
      const live = this.liveThreads.get(`${nodeId}:${threadId}`);
      if (live) {
        this.liveThreads.set(`${nodeId}:${threadId}`, { ...live, dismissed_at: now });
      }
    } else {
      this.sql.exec(
        "UPDATE threads SET dismissed_at = ? WHERE thread_id = ?",
        now,
        threadId,
      );
      for (const [key, row] of this.liveThreads.entries()) {
        if (row.thread_id === threadId) {
          this.liveThreads.set(key, { ...row, dismissed_at: now });
        }
      }
    }

    return {
      ok: true,
      mode: "thread",
      threadId,
      nodeId,
      dismissedCount: countRow?.c ?? 0,
      dismissedAt: now,
    };
  }

  private createIdea(body: Record<string, unknown>): IdeaRecord {
    const title = String(body.title ?? "").trim();
    if (!title) throw new Error("title is required");
    const now = nowIso();
    const id = shortId("idea");
    const notes = String(body.notes ?? "");
    const priority = (["P0", "P1", "P2", "P3"].includes(String(body.priority))
      ? String(body.priority)
      : "P2") as Priority;
    const workload = inferWorkload({
      title,
      description: notes,
      workload: body.workload as RouteRequest["workload"],
    });
    const visibility = (["business", "public", "private-spot"].includes(String(body.visibility))
      ? String(body.visibility)
      : "business") as TaskVisibility;
    const project = typeof body.project === "string" && body.project.trim() ? body.project.trim() : null;

    this.sql.exec(
      `INSERT INTO ideas (
        id, title, notes, priority, status, workload, visibility, project, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'inbox', ?, ?, ?, ?, ?)`,
      id,
      title,
      notes,
      priority,
      workload,
      visibility,
      project,
      now,
      now,
    );

    return {
      id,
      title,
      notes,
      priority,
      status: "inbox",
      workload,
      visibility,
      project,
      assignedNode: null,
      threadId: null,
      threadLink: null,
      createdAt: now,
      updatedAt: now,
    };
  }

  private updateIdea(id: string, body: Record<string, unknown>): IdeaRecord {
    const existing = this.listIdeas().find((i) => i.id === id);
    if (!existing) throw new Error(`Idea not found: ${id}`);

    const updated: IdeaRecord = {
      ...existing,
      title: typeof body.title === "string" && body.title.trim() ? body.title.trim() : existing.title,
      notes: typeof body.notes === "string" ? body.notes : existing.notes,
      priority: (["P0", "P1", "P2", "P3"].includes(String(body.priority))
        ? String(body.priority)
        : existing.priority) as Priority,
      status: (["inbox", "planned", "dispatched", "done", "parked"].includes(String(body.status))
        ? String(body.status)
        : existing.status) as IdeaRecord["status"],
      assignedNode:
        typeof body.assignedNode === "string" ? body.assignedNode : existing.assignedNode,
      threadId: typeof body.threadId === "string" ? body.threadId : existing.threadId,
      threadLink: typeof body.threadLink === "string" ? body.threadLink : existing.threadLink,
      updatedAt: nowIso(),
    };

    this.sql.exec(
      `UPDATE ideas SET
        title = ?, notes = ?, priority = ?, status = ?, assigned_node = ?,
        thread_id = ?, thread_link = ?, updated_at = ?
      WHERE id = ?`,
      updated.title,
      updated.notes,
      updated.priority,
      updated.status,
      updated.assignedNode,
      updated.threadId,
      updated.threadLink,
      updated.updatedAt,
      id,
    );

    return updated;
  }

  private dispatchTask(body: Record<string, unknown>): Record<string, unknown> {
    const { standDown, reason: sdReason } = this.isStandDown();
    if (standDown) {
      throw new Error(`Flagship is in stand-down (${sdReason ?? "paused"}). Resume before dispatching.`);
    }

    const title = String(body.title ?? "").trim();
    const prompt = String(body.prompt ?? title).trim();
    if (!title) throw new Error("title is required");

    const decision = routeTask(this.listNodes().nodes, {
      title,
      description: prompt,
      workload: body.workload as RouteRequest["workload"],
      project: typeof body.project === "string" ? body.project : undefined,
      preferredNode: typeof body.preferredNode === "string" ? body.preferredNode : undefined,
      requireDevice: body.requireDevice as RouteRequest["requireDevice"],
      visibility: body.visibility as RouteRequest["visibility"],
      allowFallback: body.allowFallback !== false,
    });

    if (!decision.selectedNode) {
      return { ok: false, decision };
    }

    const mode = body.mode === "plan" ? "plan" : "lookout";
    if (mode === "plan") {
      return {
        ok: true,
        mode: "plan",
        decision,
        targetEnvironmentId: decision.selectedNode.environmentId,
        targetProject: decision.matchedProject,
      };
    }

    const cmdId = shortId("cmd");
    const now = nowIso();
    const payload = {
      title,
      prompt,
      project: decision.matchedProject?.path ?? (typeof body.project === "string" ? body.project : "."),
      worktree: typeof body.worktree === "string" ? body.worktree : undefined,
      branch: typeof body.branch === "string" ? body.branch : undefined,
      provider: typeof body.provider === "string" ? body.provider : undefined,
      model: typeof body.model === "string" ? body.model : undefined,
      ideaId: typeof body.ideaId === "string" ? body.ideaId : undefined,
    };

    this.sql.exec(
      "INSERT INTO commands (id, node_id, kind, payload_json, status, created_at, updated_at) VALUES (?, ?, 'launch_thread', ?, 'pending', ?, ?)",
      cmdId,
      decision.selectedNode.nodeId,
      JSON.stringify(payload),
      now,
      now,
    );

    if (typeof body.ideaId === "string" && body.ideaId) {
      try {
        this.updateIdea(body.ideaId, {
          status: "dispatched",
          assignedNode: decision.selectedNode.nodeId,
        });
      } catch {
        // Ignore unknown ideaId
      }
    }

    this.recordEvent(
      "task_dispatched",
      decision.selectedNode.nodeId,
      null,
      `Dispatched "${title}" (${decision.inferredWorkload}) to ${decision.selectedNode.name}`,
      { commandId: cmdId, workload: decision.inferredWorkload },
    );

    return {
      ok: true,
      mode: "lookout",
      commandId: cmdId,
      decision,
    };
  }

  private queueSend(body: Record<string, unknown>): Record<string, unknown> {
    const nodeId = String(body.nodeId ?? "").trim();
    const threadId = String(body.threadId ?? "").trim();
    const message = String(body.message ?? "").trim();
    if (!nodeId || !threadId || !message) {
      throw new Error("nodeId, threadId, and message are required");
    }
    const cmdId = shortId("cmd");
    const now = nowIso();
    this.sql.exec(
      "INSERT INTO commands (id, node_id, kind, payload_json, status, created_at, updated_at) VALUES (?, ?, 'send_message', ?, 'pending', ?, ?)",
      cmdId,
      nodeId,
      JSON.stringify({ threadId, message }),
      now,
      now,
    );
    return { ok: true, commandId: cmdId, nodeId, threadId };
  }

  private async handleCommandResult(
    id: string,
    body: Record<string, unknown>,
  ): Promise<Response> {
    const rows = this.sql
      .exec<{ node_id: string; kind: string; payload_json: string }>(
        "SELECT node_id, kind, payload_json FROM commands WHERE id = ?",
        id,
      )
      .toArray();
    if (rows.length === 0) {
      return this.json({ error: `Command not found: ${id}` }, 404);
    }

    const status = body.ok === false ? "failed" : "done";
    const now = nowIso();
    this.sql.exec(
      "UPDATE commands SET status = ?, result_json = ?, updated_at = ? WHERE id = ?",
      status,
      JSON.stringify(body),
      now,
      id,
    );
    this.sql.exec(
      "DELETE FROM commands WHERE status IN ('done', 'failed') AND id NOT IN (SELECT id FROM commands WHERE status IN ('done', 'failed') ORDER BY updated_at DESC LIMIT ?)",
      MAX_FINISHED_COMMANDS,
    );

    const payload = normalizeRecord(safeJsonParse(rows[0].payload_json, {}));
    const threadId = typeof body.threadId === "string" ? body.threadId : null;
    const threadLink = typeof body.threadLink === "string" ? body.threadLink : null;

    if (payload.ideaId && (threadId || threadLink)) {
      try {
        this.updateIdea(String(payload.ideaId), {
          threadId: threadId ?? undefined,
          threadLink: threadLink ?? undefined,
        });
      } catch {
        // ignore
      }
    }

    const ev = this.recordEvent(
      status === "done" ? "command_done" : "command_failed",
      rows[0].node_id,
      threadId,
      status === "done"
        ? `[${rows[0].node_id}] Launched "${payload.title ?? rows[0].kind}"${threadLink ? ` (${threadLink})` : ""}`
        : `[${rows[0].node_id}] Command ${rows[0].kind} failed: ${String(body.error ?? "unknown error")}`,
      { commandId: id, ...body },
    );

    if (status === "failed") {
      await this.maybePushWebhook([ev]);
    }

    return this.json({ ok: true, commandId: id, status });
  }

  private async runMcpTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    switch (name) {
      case "flagship_overview":
        return this.getOverview();
      case "flagship_route":
        return routeTask(this.listNodes(true).nodes, args as unknown as RouteRequest);
      case "flagship_idea_add":
        return this.createIdea(args);
      case "flagship_idea_update":
        return this.updateIdea(String(args.id ?? ""), args);
      case "flagship_dispatch":
        return this.dispatchTask(args);
      case "flagship_send":
        return this.queueSend(args);
      case "flagship_stand_down": {
        const reason =
          typeof args.reason === "string" && args.reason.trim()
            ? args.reason.trim()
            : "Paused by operator";
        this.setControl("stand_down", "true");
        this.setControl("stand_down_reason", reason);
        this.recordEvent("stand_down", null, null, `Flagship standing down: ${reason}`);
        return { ok: true, standDown: true, reason };
      }
      case "flagship_resume": {
        this.setControl("stand_down", "false");
        this.setControl("stand_down_reason", "");
        this.recordEvent("resume", null, null, "Flagship resumed.");
        return { ok: true, standDown: false };
      }
      case "flagship_dismiss":
        return this.dismissThreads(args);
      case "flagship_events":
        return { events: this.listEvents(Number(args.limit ?? 25)) };
      case "flagship_alerts":
        return { alerts: this.listAlerts(typeof args.status === "string" ? args.status : undefined) };
      case "flagship_alert_update":
        return await this.updateAlert(String(args.alertKey ?? ""), args);
      default:
        throw new Error(`Unsupported MCP tool: ${name}`);
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;
    const supportsLiveQuotaFallback =
      (path === "/api/nodes/heartbeat" && method === "POST") ||
      (path === "/api/nodes" && method === "GET") ||
      (path === "/api/overview" && method === "GET") ||
      (path === "/api/route" && method === "POST") ||
      (path === "/mcp" && method === "POST");

    try {
      try {
        this.ensureSchema();
      } catch (err) {
        if (!supportsLiveQuotaFallback || !isStorageQuotaError(err)) {
          throw err;
        }
      }

      if (path === "/api/nodes/heartbeat" && method === "POST") {
        return await this.handleHeartbeat((await request.json()) as HeartbeatPayload);
      }

      if (path === "/api/nodes" && method === "GET") {
        const { nodes, degraded } = this.listNodes(true);
        return this.json({ nodes, ...(degraded ? { storageDegraded: true } : {}) });
      }

      if (path === "/api/overview" && method === "GET") {
        return this.json(this.getOverview());
      }

      if (path === "/api/route" && method === "POST") {
        const body = (await request.json()) as RouteRequest;
        return this.json(routeTask(this.listNodes(true).nodes, body));
      }

      if (path === "/api/ideas" && method === "GET") {
        return this.json({ ideas: this.listIdeas() });
      }

      if (path === "/api/ideas" && method === "POST") {
        const body = (await request.json()) as Record<string, unknown>;
        return this.json(this.createIdea(body), 201);
      }

      const ideaMatch = path.match(/^\/api\/ideas\/([^/]+)$/);
      if (ideaMatch && method === "PATCH") {
        const body = (await request.json()) as Record<string, unknown>;
        return this.json(this.updateIdea(decodeURIComponent(ideaMatch[1]), body));
      }

      if (path === "/api/alerts" && method === "GET") {
        const statusParam = url.searchParams.get("status");
        return this.json({ alerts: this.listAlerts(statusParam) });
      }

      if (path === "/api/alerts" && method === "POST") {
        const body = (await request.json()) as Record<string, unknown>;
        const result = await this.ingestAlert(body);
        return this.json(result.payload, result.status);
      }

      const alertMatch = path.match(/^\/api\/alerts\/(.+)$/);
      if (alertMatch && method === "PATCH") {
        const body = (await request.json()) as Record<string, unknown>;
        const result = await this.updateAlert(decodeURIComponent(alertMatch[1]), body);
        return this.json(result);
      }

      if (path === "/api/dispatch" && method === "POST") {
        const body = (await request.json()) as Record<string, unknown>;
        return this.json(this.dispatchTask(body));
      }

      if (path === "/api/threads/send" && method === "POST") {
        const body = (await request.json()) as Record<string, unknown>;
        return this.json(this.queueSend(body));
      }

      if (path === "/api/threads/dismiss" && method === "POST") {
        const body = (await request.json()) as Record<string, unknown>;
        return this.json(this.dismissThreads(body));
      }

      const cmdMatch = path.match(/^\/api\/commands\/([^/]+)\/result$/);
      if (cmdMatch && method === "POST") {
        const body = (await request.json()) as Record<string, unknown>;
        return await this.handleCommandResult(decodeURIComponent(cmdMatch[1]), body);
      }

      if (path === "/api/commands" && method === "GET") {
        const rows = this.sql
          .exec("SELECT * FROM commands ORDER BY created_at DESC LIMIT 50")
          .toArray();
        return this.json({ commands: rows });
      }

      if (path === "/api/events" && method === "GET") {
        const limit = Number(url.searchParams.get("limit") ?? "25");
        return this.json({ events: this.listEvents(limit) });
      }

      if (path === "/api/control/stand-down" && method === "POST") {
        const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
        const reason =
          typeof body.reason === "string" && body.reason.trim()
            ? body.reason.trim()
            : "Paused by operator";
        this.setControl("stand_down", "true");
        this.setControl("stand_down_reason", reason);
        this.recordEvent("stand_down", null, null, `Flagship standing down: ${reason}`);
        return this.json({ ok: true, standDown: true, reason });
      }

      if (path === "/api/control/resume" && method === "POST") {
        this.setControl("stand_down", "false");
        this.setControl("stand_down_reason", "");
        this.recordEvent("resume", null, null, "Flagship resumed.");
        return this.json({ ok: true, standDown: false });
      }

      if (path === "/api/control/webhook" && method === "POST") {
        const body = (await request.json()) as Record<string, unknown>;
        if ("url" in body) {
          const webhookUrl = validateWebhookUrl(typeof body.url === "string" ? body.url : "");
          this.setControl("helm_webhook_url", webhookUrl);
        }
        if ("secret" in body) {
          const webhookSecret = typeof body.secret === "string" ? body.secret.trim() : "";
          this.setControl("helm_webhook_secret", webhookSecret);
        }
        if ("threadId" in body) {
          const threadId = typeof body.threadId === "string" ? body.threadId.trim() : "";
          this.setControl("helm_thread_id", threadId);
        }
        const currentUrl = this.getControl("helm_webhook_url") ?? "";
        const currentSecret = this.getControl("helm_webhook_secret") ?? "";
        const currentHelmThreadId = this.getControl("helm_thread_id")?.trim() || null;
        return this.json({
          ok: true,
          configured: Boolean(currentUrl),
          hasSecret: Boolean(currentSecret),
          helmThreadId: currentHelmThreadId,
        });
      }

      if (path === "/api/control/webhook/test" && method === "POST") {
        const urlVal = this.getControl("helm_webhook_url");
        if (!urlVal) return this.json({ ok: false, error: "No Helm webhook configured" }, 400);
        const testEv = this.recordEvent("webhook_test", null, null, "Flagship test wakeup to Helm.");
        const res = await this.webhookPusher(urlVal, this.getControl("helm_webhook_secret"), [testEv]);
        return this.json({ ...res, eventId: testEv.id }, res.ok ? 200 : 502);
      }

      if (path === "/mcp" && method === "POST") {
        const body = await request.json().catch(() => null);
        const res = await handleMcpRequest(body, (n, a) => this.runMcpTool(n, a), this.version);
        if (res.body === null) {
          return new Response(null, { status: 202 });
        }
        return this.json(res.body, res.status);
      }

      return this.json({ error: `Not found: ${method} ${path}` }, 404);
    } catch (err) {
      if (isStorageQuotaError(err)) {
        return this.json(
          {
            error: err instanceof Error ? err.message : String(err),
            code: "STORAGE_QUOTA_EXCEEDED",
          },
          503,
        );
      }
      const status = err instanceof NotFoundError ? err.status : 400;
      return this.json(
        { error: err instanceof Error ? err.message : String(err) },
        status,
      );
    }
  }
}
