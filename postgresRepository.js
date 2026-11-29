import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import pg from 'pg';

const { Pool } = pg;
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export function sanitizeId(rawId) {
  const cleaned = String(rawId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 36);
  return cleaned.length >= 6 ? cleaned : null;
}

export class PostgresRepository {
  constructor(connectionString = process.env.DATABASE_URL) {
    this.connectionString = connectionString ? connectionString.trim() : '';
    this.pool = null;
    this.enabled = false;
  }

  async init() {
    if (!this.connectionString) {
      this.enabled = false;
      return false;
    }

    const useSsl =
      process.env.PGSSL === 'true' ||
      this.connectionString.includes('supabase.co') ||
      this.connectionString.includes('render.com');

    this.pool = new Pool({
      connectionString: this.connectionString,
      ssl: useSsl ? { rejectUnauthorized: false } : false,
      max: 5,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 6000
    });

    try {
      const schemaPath = path.join(__dirname, 'schema.sql');
      const sql = fs.readFileSync(schemaPath, 'utf8');
      await this.pool.query(sql);
      this.enabled = true;
      console.log('StarVibe DB conectada y esquema verificado.');
      return true;
    } catch (err) {
      this.enabled = false;
      console.warn('Aviso DB (modo memoria activo):', err.message || err);
      return false;
    }
  }

  async getUserById(userId) {
    if (!this.enabled || !this.pool || !userId) return null;
    try {
      const res = await this.pool.query(
        `SELECT id, display_name, role, status FROM users WHERE id = $1 LIMIT 1`,
        [userId]
      );
      return res.rowCount > 0 ? res.rows[0] : null;
    } catch (err) {
      console.warn('getUserById error:', err.message || err);
      return null;
    }
  }

  async upsertUser({ userId, displayName, role = 'viewer' }) {
    if (!this.enabled || !this.pool || !userId) return;
    try {
      await this.pool.query(
        `INSERT INTO users (id, display_name, role, status, updated_at)
         VALUES ($1, $2, $3, 'active', NOW())
         ON CONFLICT (id) DO UPDATE
         SET display_name = EXCLUDED.display_name,
             role = CASE WHEN users.role = 'admin' THEN users.role ELSE EXCLUDED.role END,
             updated_at = NOW()`,
        [userId, displayName, role]
      );
    } catch (err) {
      console.warn('upsertUser error:', err.message || err);
    }
  }

  async createRoomRecord({ roomId, hostUserId, title }) {
    if (!this.enabled || !this.pool) return;
    try {
      await this.pool.query(
        `INSERT INTO live_rooms (id, host_user_id, title, status, peak_viewers, total_likes, started_at)
         VALUES ($1, $2, $3, 'live', 0, 0, NOW())
         ON CONFLICT (id) DO NOTHING`,
        [roomId, hostUserId, title]
      );
    } catch (err) {
      console.warn('createRoomRecord error:', err.message || err);
    }
  }

  async syncRoomMetrics({ roomId, peakViewers, totalLikes }) {
    if (!this.enabled || !this.pool || !roomId) return;
    try {
      await this.pool.query(
        `UPDATE live_rooms
         SET peak_viewers = GREATEST(peak_viewers, $2),
             total_likes = GREATEST(total_likes, $3)
         WHERE id = $1`,
        [roomId, peakViewers || 0, totalLikes || 0]
      );
    } catch (err) {
      console.warn('syncRoomMetrics error:', err.message || err);
    }
  }

  async endRoomRecord({ roomId, peakViewers, totalLikes }) {
    if (!this.enabled || !this.pool || !roomId) return;
    try {
      await this.pool.query(
        `UPDATE live_rooms
         SET status = 'ended',
             peak_viewers = GREATEST(peak_viewers, $2),
             total_likes = GREATEST(total_likes, $3),
             ended_at = NOW()
         WHERE id = $1`,
        [roomId, peakViewers || 0, totalLikes || 0]
      );
    } catch (err) {
      console.warn('endRoomRecord error:', err.message || err);
    }
  }

  async recordBan({ roomId, targetUserId, bannedByUserId, reason = 'Expulsado por el anfitrion' }) {
    if (!this.enabled || !this.pool || !roomId || !targetUserId || !bannedByUserId) return;
    try {
      await this.pool.query(
        `INSERT INTO room_bans (room_id, target_user_id, banned_by_user_id, reason)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (room_id, target_user_id) DO NOTHING`,
        [roomId, targetUserId, bannedByUserId, reason]
      );
    } catch (err) {
      console.warn('recordBan error:', err.message || err);
    }
  }

  async isBanned(roomId, targetUserId) {
    if (!this.enabled || !this.pool || !roomId || !targetUserId) return false;
    try {
      const res = await this.pool.query(
        `SELECT 1 FROM room_bans WHERE room_id = $1 AND target_user_id = $2 LIMIT 1`,
        [roomId, targetUserId]
      );
      return res.rowCount > 0;
    } catch (err) {
      console.warn('isBanned error:', err.message || err);
      return false;
    }
  }

  async createReport({ roomId, reporterUserId, reportedUserId, category, notes }) {
    if (!this.enabled || !this.pool || !reporterUserId || !reportedUserId || !category) return false;
    try {
      await this.pool.query(
        `INSERT INTO moderation_reports (room_id, reporter_user_id, reported_user_id, category, notes)
         VALUES ($1, $2, $3, $4, $5)`,
        [roomId || null, reporterUserId, reportedUserId, category, notes || null]
      );
      return true;
    } catch (err) {
      console.warn('createReport error:', err.message || err);
      return false;
    }
  }
}
