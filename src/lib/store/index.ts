import "server-only";
import path from "node:path";
import { cache } from "react";
import { hash } from "bcryptjs";
import { siteConfig } from "@/config/site";
import type { AdminStats, PublicUser } from "@/types";
import type { DataStore } from "./types";

export type { DataStore } from "./types";
export { FileStore } from "./file-store";

let storePromise: Promise<DataStore> | null = null;
let seedPromise: Promise<void> | null = null;

export function isDatabaseConfigured() {
  return Boolean((process.env.DATABASE_URL || "").trim());
}

export async function isD1Configured() {
  return Boolean(await getD1Binding());
}

async function createStore(): Promise<DataStore> {
  try {
    const d1 = await getD1Binding();
    if (d1) return new D1Store(d1);
  } catch (error) {
    console.error("[farja] Could not start the D1 store, falling back.", error);
  }
  if (isDatabaseConfigured()) {
    try {
      const { PrismaStore } = await import("./prisma-store");
      return new PrismaStore();
    } catch (error) {
      console.error("[farja] Could not start the Prisma store, falling back to the file store.", error);
    }
  }
  const { FileStore } = await import("./file-store");
  return new FileStore();
}

export async function getStore(): Promise<DataStore> {
  if (!storePromise) storePromise = createStore();
  return storePromise;
}

/**
 * Automatic, non-interactive seeding:
 *  - creates the admin account from ADMIN_EMAIL / ADMIN_PASSWORD (or the defaults)
 *  - promotes an existing matching user to ADMIN
 *  - writes the default site settings once
 * Runs lazily on the first auth/page request, never during the build.
 */
export async function ensureSeeded(): Promise<void> {
  if (!seedPromise) {
    seedPromise = seed().catch((error) => {
      console.error("[farja] Seeding failed (the site keeps working):", error);
      seedPromise = null;
    });
  }
  return seedPromise;
}

async function seed(): Promise<void> {
  const store = await getStore();
  const email = (process.env.ADMIN_EMAIL || siteConfig.adminEmailDefault).trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD || siteConfig.adminPasswordDefault;

  const existing = await store.findUserByEmail(email);
  if (!existing) {
    await store.createUser({
      name: "Farja Admin",
      email,
      passwordHash: await hash(password, 10),
      role: "ADMIN",
    });
    await store.setSetting("admin.defaultPassword", process.env.ADMIN_PASSWORD ? "0" : "1");
  } else if (existing.role !== "ADMIN") {
    await store.updateUser(existing.id, { role: "ADMIN" });
  }

  const settings = await store.getSettings();
  if (!settings["site.tagline"]) await store.setSetting("site.tagline", siteConfig.tagline.ar);
  if (settings["site.announcement"] === undefined) await store.setSetting("site.announcement", "");
}

export const getSiteSettings = cache(async () => {
  try {
    const store = await getStore();
    const settings = await store.getSettings();
    return {
      tagline: settings["site.tagline"] || siteConfig.tagline.ar,
      announcement: settings["site.announcement"] || "",
      defaultPassword: settings["admin.defaultPassword"] !== "0",
    };
  } catch {
    return { tagline: siteConfig.tagline.ar, announcement: "", defaultPassword: true };
  }
});

export async function getAdminOverview(): Promise<{ stats: AdminStats; users: PublicUser[] }> {
  const store = await getStore();
  const [stats, users] = await Promise.all([store.stats(), store.listUsers()]);
  return { stats, users };
}

export function databaseLabel() {
  if (isDatabaseConfigured()) return "PostgreSQL";
  return "local-file";
}

export function dataDir() {
  return process.env.FARJA_DATA_DIR || path.join(process.cwd(), ".data");
}

/* ------------------------------------------------------------------ */
/* Cloudflare D1 store (inlined so no extra module is needed)          */
/* ------------------------------------------------------------------ */

import type {
  CustomTitleInput,
  CustomTitleRecord,
  HistoryRecord,
  MediaType,
  StreamSourceInput,
  StreamSourceRecord,
  UserRecord,
  WatchlistRecord,
} from "@/types";
import type { HistoryInput, NewUser, WatchlistInput } from "./types";
import { hasTmdbCredentials } from "@/lib/tmdb";
import {
  nextNumericId,
  normalizeCustomFields,
  normalizeStreamInput,
  rowToCustomTitle,
  rowToStreamSource,
  type CustomTitleRow,
  type StreamSourceRow,
} from "./custom-helpers";

interface D1Result<T> {
  results?: T[];
  success: boolean;
}
interface D1Prepared {
  bind(...values: unknown[]): D1Prepared;
  first<T = unknown>(): Promise<T | null>;
  all<T = unknown>(): Promise<D1Result<T>>;
  run(): Promise<{ success: boolean; meta?: { changes?: number } }>;
}
interface D1Database {
  prepare(sql: string): D1Prepared;
  batch(statements: D1Prepared[]): Promise<unknown[]>;
}

type Row = Record<string, unknown>;

const now = () => new Date().toISOString();
const id = () =>
  typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `id-${Date.now()}-${Math.random().toString(16).slice(2)}`;

const toUser = (row: Row): UserRecord => ({
  id: String(row.id),
  name: (row.name as string | null) ?? null,
  email: String(row.email),
  passwordHash: String(row.passwordHash),
  role: (row.role as "USER" | "ADMIN") ?? "USER",
  createdAt: String(row.createdAt),
});

const toPublic = (row: Row): PublicUser => ({
  id: String(row.id),
  name: (row.name as string | null) ?? null,
  email: String(row.email),
  role: (row.role as "USER" | "ADMIN") ?? "USER",
  createdAt: String(row.createdAt),
});

const toWatchlist = (row: Row): WatchlistRecord => ({
  id: String(row.id),
  tmdbId: Number(row.tmdbId),
  mediaType: String(row.mediaType) as MediaType,
  title: String(row.title),
  posterPath: (row.posterPath as string | null) ?? null,
  rating: row.rating === null || row.rating === undefined ? null : Number(row.rating),
  releaseDate: (row.releaseDate as string | null) ?? null,
  createdAt: String(row.createdAt),
});

const toHistory = (row: Row): HistoryRecord => ({
  id: String(row.id),
  tmdbId: Number(row.tmdbId),
  mediaType: String(row.mediaType) as MediaType,
  title: String(row.title),
  posterPath: (row.posterPath as string | null) ?? null,
  season: row.season === null || row.season === undefined ? null : Number(row.season),
  episode: row.episode === null || row.episode === undefined ? null : Number(row.episode),
  progress: Number(row.progress ?? 0),
  duration: row.duration === null || row.duration === undefined ? null : Number(row.duration),
  lastWatchedAt: String(row.lastWatchedAt),
});

const customRow = (row: Row): CustomTitleRow => ({
  ...(row as unknown as CustomTitleRow),
  published: Boolean(row.published),
  featured: Boolean(row.featured),
  createdAt: String(row.createdAt),
  updatedAt: String(row.updatedAt),
});

const streamRow = (row: Row): StreamSourceRow => ({
  ...(row as unknown as StreamSourceRow),
  createdAt: String(row.createdAt),
});

/**
 * Cloudflare D1 store — the free, serverless backend used on Workers.
 * Same DataStore contract as the Prisma store, backed by SQLite tables
 * created by `prisma/d1-schema.sql`.
 */
export class D1Store implements DataStore {
  mode = "d1" as const;

  constructor(private readonly db: D1Database) {}

  private async one(sql: string, ...params: unknown[]): Promise<Row | null> {
    return (await this.db.prepare(sql).bind(...params).first<Row>()) ?? null;
  }

  private async many(sql: string, ...params: unknown[]): Promise<Row[]> {
    const result = await this.db.prepare(sql).bind(...params).all<Row>();
    return result.results ?? [];
  }

  private async count(sql: string, ...params: unknown[]): Promise<number> {
    const row = await this.one(sql, ...params);
    const value = row ? Object.values(row)[0] : 0;
    return Number(value ?? 0);
  }

  /* ------------------------------- users ------------------------------- */

  async findUserByEmail(email: string): Promise<UserRecord | null> {
    const row = await this.one("SELECT * FROM users WHERE email = ?", email.toLowerCase());
    return row ? toUser(row) : null;
  }

  async findUserById(userId: string): Promise<UserRecord | null> {
    const row = await this.one("SELECT * FROM users WHERE id = ?", userId);
    return row ? toUser(row) : null;
  }

  async createUser(input: NewUser): Promise<UserRecord> {
    const email = input.email.toLowerCase();
    if (await this.findUserByEmail(email)) throw new Error("EMAIL_TAKEN");
    const record: UserRecord = {
      id: id(),
      name: input.name,
      email,
      passwordHash: input.passwordHash,
      role: input.role ?? "USER",
      createdAt: now(),
    };
    await this.db
      .prepare(
        "INSERT INTO users (id, name, email, passwordHash, role, createdAt) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .bind(record.id, record.name, record.email, record.passwordHash, record.role, record.createdAt)
      .run();
    return record;
  }

  async updateUser(
    userId: string,
    patch: Partial<Pick<UserRecord, "name" | "email" | "passwordHash" | "role">>,
  ): Promise<UserRecord | null> {
    const current = await this.findUserById(userId);
    if (!current) return null;
    const next: UserRecord = {
      ...current,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.email !== undefined ? { email: patch.email.toLowerCase() } : {}),
      ...(patch.passwordHash !== undefined ? { passwordHash: patch.passwordHash } : {}),
      ...(patch.role !== undefined ? { role: patch.role } : {}),
    };
    if (next.email !== current.email) {
      const clash = await this.findUserByEmail(next.email);
      if (clash && clash.id !== current.id) throw new Error("EMAIL_TAKEN");
    }
    await this.db
      .prepare("UPDATE users SET name = ?, email = ?, passwordHash = ?, role = ? WHERE id = ?")
      .bind(next.name, next.email, next.passwordHash, next.role, current.id)
      .run();
    return next;
  }

  async deleteUser(userId: string): Promise<void> {
    await this.db.batch([
      this.db.prepare("DELETE FROM watchlist WHERE userId = ?").bind(userId),
      this.db.prepare("DELETE FROM history WHERE userId = ?").bind(userId),
      this.db.prepare("DELETE FROM users WHERE id = ?").bind(userId),
    ]);
  }

  async listUsers(): Promise<PublicUser[]> {
    const rows = await this.many("SELECT * FROM users ORDER BY createdAt DESC LIMIT 200");
    return rows.map(toPublic);
  }

  async countUsers() {
    const total = await this.count("SELECT COUNT(*) AS c FROM users");
    const admins = await this.count("SELECT COUNT(*) AS c FROM users WHERE role = 'ADMIN'");
    return { total, admins };
  }

  /* ----------------------------- watchlist ----------------------------- */

  async getWatchlist(userId: string): Promise<WatchlistRecord[]> {
    const rows = await this.many(
      "SELECT * FROM watchlist WHERE userId = ? ORDER BY createdAt DESC",
      userId,
    );
    return rows.map(toWatchlist);
  }

  async isInWatchlist(userId: string, tmdbId: number, mediaType: MediaType): Promise<boolean> {
    const row = await this.one(
      "SELECT id FROM watchlist WHERE userId = ? AND tmdbId = ? AND mediaType = ?",
      userId,
      tmdbId,
      mediaType,
    );
    return Boolean(row);
  }

  async addToWatchlist(userId: string, input: WatchlistInput): Promise<WatchlistRecord> {
    const existing = await this.one(
      "SELECT * FROM watchlist WHERE userId = ? AND tmdbId = ? AND mediaType = ?",
      userId,
      input.tmdbId,
      input.mediaType,
    );
    if (existing) return toWatchlist(existing);
    const record: WatchlistRecord = {
      id: id(),
      tmdbId: input.tmdbId,
      mediaType: input.mediaType,
      title: input.title,
      posterPath: input.posterPath,
      rating: input.rating,
      releaseDate: input.releaseDate,
      createdAt: now(),
    };
    await this.db
      .prepare(
        "INSERT INTO watchlist (id, userId, tmdbId, mediaType, title, posterPath, rating, releaseDate, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(
        record.id,
        userId,
        record.tmdbId,
        record.mediaType,
        record.title,
        record.posterPath,
        record.rating,
        record.releaseDate,
        record.createdAt,
      )
      .run();
    return record;
  }

  async removeFromWatchlist(userId: string, tmdbId: number, mediaType: MediaType): Promise<void> {
    await this.db
      .prepare("DELETE FROM watchlist WHERE userId = ? AND tmdbId = ? AND mediaType = ?")
      .bind(userId, tmdbId, mediaType)
      .run();
  }

  /* ------------------------------ history ------------------------------ */

  async getHistory(userId: string, limit = 50): Promise<HistoryRecord[]> {
    const rows = await this.many(
      "SELECT * FROM history WHERE userId = ? ORDER BY lastWatchedAt DESC LIMIT ?",
      userId,
      limit,
    );
    return rows.map(toHistory);
  }

  async upsertHistory(userId: string, input: HistoryInput): Promise<HistoryRecord> {
    const existing = await this.one(
      "SELECT * FROM history WHERE userId = ? AND tmdbId = ? AND mediaType = ?",
      userId,
      input.tmdbId,
      input.mediaType,
    );
    const record: HistoryRecord = {
      id: existing ? String(existing.id) : id(),
      tmdbId: input.tmdbId,
      mediaType: input.mediaType,
      title: input.title,
      posterPath: input.posterPath,
      season: input.season,
      episode: input.episode,
      progress: input.progress,
      duration: input.duration,
      lastWatchedAt: now(),
    };
    if (existing) {
      await this.db
        .prepare(
          "UPDATE history SET title = ?, posterPath = ?, season = ?, episode = ?, progress = ?, duration = ?, lastWatchedAt = ? WHERE id = ?",
        )
        .bind(
          record.title,
          record.posterPath,
          record.season,
          record.episode,
          record.progress,
          record.duration,
          record.lastWatchedAt,
          record.id,
        )
        .run();
    } else {
      await this.db
        .prepare(
          "INSERT INTO history (id, userId, tmdbId, mediaType, title, posterPath, season, episode, progress, duration, lastWatchedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(
          record.id,
          userId,
          record.tmdbId,
          record.mediaType,
          record.title,
          record.posterPath,
          record.season,
          record.episode,
          record.progress,
          record.duration,
          record.lastWatchedAt,
        )
        .run();
    }
    return record;
  }

  async removeHistory(userId: string, tmdbId: number, mediaType: MediaType): Promise<void> {
    await this.db
      .prepare("DELETE FROM history WHERE userId = ? AND tmdbId = ? AND mediaType = ?")
      .bind(userId, tmdbId, mediaType)
      .run();
  }

  /* ----------------------------- settings ------------------------------ */

  async getSettings(): Promise<Record<string, string>> {
    const rows = await this.many("SELECT key, value FROM settings");
    return Object.fromEntries(rows.map((row) => [String(row.key), String(row.value)]));
  }

  async setSetting(key: string, value: string): Promise<void> {
    await this.db
      .prepare(
        "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .bind(key, value)
      .run();
  }

  async stats(): Promise<AdminStats> {
    const [totalUsers, totalAdmins, watchlistItems, historyItems, customTitles] = await Promise.all([
      this.count("SELECT COUNT(*) AS c FROM users"),
      this.count("SELECT COUNT(*) AS c FROM users WHERE role = 'ADMIN'"),
      this.count("SELECT COUNT(*) AS c FROM watchlist"),
      this.count("SELECT COUNT(*) AS c FROM history"),
      this.count("SELECT COUNT(*) AS c FROM custom_titles"),
    ]);
    return {
      totalUsers,
      totalAdmins,
      watchlistItems,
      historyItems,
      customTitles,
      source: hasTmdbCredentials() ? "tmdb" : "catalog",
      database: true,
    };
  }

  /* -------------------------- custom titles --------------------------- */

  async listCustomTitles(options?: { publishedOnly?: boolean }): Promise<CustomTitleRecord[]> {
    const rows = options?.publishedOnly
      ? await this.many("SELECT * FROM custom_titles WHERE published = 1 ORDER BY numericId DESC")
      : await this.many("SELECT * FROM custom_titles ORDER BY numericId DESC");
    return rows.map((row) => rowToCustomTitle(customRow(row)));
  }

  async findCustomTitle(customId: string): Promise<CustomTitleRecord | null> {
    const row = await this.one("SELECT * FROM custom_titles WHERE id = ?", customId);
    return row ? rowToCustomTitle(customRow(row)) : null;
  }

  async findCustomTitleByNumericId(numericId: number): Promise<CustomTitleRecord | null> {
    const row = await this.one("SELECT * FROM custom_titles WHERE numericId = ?", numericId);
    return row ? rowToCustomTitle(customRow(row)) : null;
  }

  async createCustomTitle(input: CustomTitleInput): Promise<CustomTitleRecord> {
    const maxRow = await this.one("SELECT MAX(numericId) AS maxId FROM custom_titles");
    const maxId = maxRow && maxRow.maxId !== null && maxRow.maxId !== undefined ? Number(maxRow.maxId) : null;
    const numericId = nextNumericId(maxId === null ? [] : [maxId]);
    const fields = normalizeCustomFields(input);
    const stamp = now();
    const row: CustomTitleRow = {
      id: id(),
      numericId,
      ...fields,
      createdAt: stamp,
      updatedAt: stamp,
    };
    await this.db
      .prepare(
        `INSERT INTO custom_titles (id, numericId, type, titleAr, titleEn, overviewAr, overviewEn, posterUrl, backdropUrl, trailerUrl, year, rating, runtime, genres, castNames, seasons, episodes, streams, published, featured, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        row.id,
        row.numericId,
        row.type,
        row.titleAr,
        row.titleEn,
        row.overviewAr,
        row.overviewEn,
        row.posterUrl,
        row.backdropUrl,
        row.trailerUrl,
        row.year,
        row.rating,
        row.runtime,
        row.genres,
        row.castNames,
        row.seasons,
        row.episodes,
        row.streams,
        row.published ? 1 : 0,
        row.featured ? 1 : 0,
        row.createdAt,
        row.updatedAt,
      )
      .run();
    return rowToCustomTitle(row);
  }

  async updateCustomTitle(
    customId: string,
    patch: Partial<CustomTitleInput>,
  ): Promise<CustomTitleRecord | null> {
    const existing = await this.one("SELECT * FROM custom_titles WHERE id = ?", customId);
    if (!existing) return null;
    const current = customRow(existing);
    const merged = normalizeCustomFields(patch as CustomTitleInput, current);
    const row: CustomTitleRow = { ...current, ...merged, updatedAt: now() };
    await this.db
      .prepare(
        `UPDATE custom_titles SET type = ?, titleAr = ?, titleEn = ?, overviewAr = ?, overviewEn = ?, posterUrl = ?, backdropUrl = ?, trailerUrl = ?, year = ?, rating = ?, runtime = ?, genres = ?, castNames = ?, seasons = ?, episodes = ?, streams = ?, published = ?, featured = ?, updatedAt = ? WHERE id = ?`,
      )
      .bind(
        row.type,
        row.titleAr,
        row.titleEn,
        row.overviewAr,
        row.overviewEn,
        row.posterUrl,
        row.backdropUrl,
        row.trailerUrl,
        row.year,
        row.rating,
        row.runtime,
        row.genres,
        row.castNames,
        row.seasons,
        row.episodes,
        row.streams,
        row.published ? 1 : 0,
        row.featured ? 1 : 0,
        row.updatedAt,
        row.id,
      )
      .run();
    return rowToCustomTitle(row);
  }

  async deleteCustomTitle(customId: string): Promise<void> {
    const existing = await this.one("SELECT * FROM custom_titles WHERE id = ?", customId);
    if (!existing) return;
    const numericId = Number(existing.numericId);
    await this.db.batch([
      this.db.prepare("DELETE FROM watchlist WHERE tmdbId = ?").bind(numericId),
      this.db.prepare("DELETE FROM history WHERE tmdbId = ?").bind(numericId),
      this.db.prepare("DELETE FROM custom_titles WHERE id = ?").bind(customId),
    ]);
  }

  /* --------------------------- stream sources -------------------------- */

  async listStreamSources(filter?: {
    mediaType?: MediaType;
    tmdbId?: number;
  }): Promise<StreamSourceRecord[]> {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter?.mediaType) {
      where.push("mediaType = ?");
      params.push(filter.mediaType);
    }
    if (filter?.tmdbId) {
      where.push("tmdbId = ?");
      params.push(filter.tmdbId);
    }
    const clause = where.length ? ` WHERE ${where.join(" AND ")}` : "";
    const rows = await this.many(`SELECT * FROM stream_sources${clause} ORDER BY createdAt DESC`, ...params);
    return rows.map((row) => rowToStreamSource(streamRow(row)));
  }

  async addStreamSource(input: StreamSourceInput): Promise<StreamSourceRecord> {
    const normalized = normalizeStreamInput(input);
    if (normalized.error || !normalized.value) throw new Error(normalized.error ?? "invalid_input");
    const value = normalized.value;
    const existing = await this.one(
      "SELECT * FROM stream_sources WHERE mediaType = ? AND tmdbId = ? AND url = ?",
      value.mediaType,
      value.tmdbId,
      value.url,
    );
    if (existing) return rowToStreamSource(streamRow(existing));
    const row: StreamSourceRow = {
      id: id(),
      mediaType: value.mediaType,
      tmdbId: value.tmdbId,
      label: value.label,
      url: value.url,
      quality: value.quality ?? null,
      createdAt: now(),
    };
    await this.db
      .prepare(
        "INSERT INTO stream_sources (id, mediaType, tmdbId, label, url, quality, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(row.id, row.mediaType, row.tmdbId, row.label, row.url, row.quality, row.createdAt)
      .run();
    return rowToStreamSource(row);
  }

  async removeStreamSource(streamId: string): Promise<void> {
    await this.db.prepare("DELETE FROM stream_sources WHERE id = ?").bind(streamId).run();
  }
}

/**
 * Resolves the D1 binding exposed by the Cloudflare runtime.
 * Returns null outside Workers (local build, Vercel) so the app falls back
 * to the Prisma or file store.
 */
async function getD1Binding(): Promise<D1Database | null> {
  try {
    const mod = await import("@opennextjs/cloudflare");
    const context = (mod as unknown as { getCloudflareContext: (opts?: unknown) => { env?: Record<string, unknown> } })
      .getCloudflareContext();
    const binding = context?.env?.DB;
    return binding ? (binding as D1Database) : null;
  } catch {
    return null;
  }
  }
