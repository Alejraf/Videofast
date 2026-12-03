import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import pg from 'pg';

const { Pool } = pg;
const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function sanitizeId(rawId) {
  const cleaned = String(rawId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 36);
  return cleaned.length >= 6 ? cleaned : null;
}

const START_COINS = 500;

export class PostgresRepository {
  constructor(connectionString = process.env.DATABASE_URL) {
    this.connectionString = connectionString ? connectionString.trim() : '';
    this.pool = null;
    this.enabled = false;
    this.memoryBalances = new Map();
  }

  _mem(userId) {
    if (!this.memoryBalances.has(userId)) {
      this.memoryBalances.set(userId, { coins_balance: START_COINS, earned_coins: 0 });
    }
    return this.memoryBalances.get(userId);
  }

  async init() {
    if (!this.connectionString) {
      console.warn('DATABASE_URL no definida: modo memoria (las monedas se pierden al reiniciar).');
      return false;
    }
    const useSsl =
      process.env.PGSSL === 'true' ||
      this.connectionString.includes('supabase.co') ||
      this.connectionString.includes('render.com') ||
      this.connectionString.includes('neon.tech');

    this.pool = new Pool({
      connectionString: this.connectionString,
      ssl: useSsl ? { rejectUnauthorized: false } : false,
      max: Number(process.env.PG_POOL_MAX) || 8,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 6000
    });
    this.pool.on('error', (e) => console.warn('Pool DB error:', e.message));

    try {
      const sql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
      await this.pool.query(sql);
      this.enabled = true;
      console.log('DB conectada y esquema verificado.');
      return true;
    } catch (err) {
      this.enabled = false;
      console.warn('Aviso DB (modo memoria activo):', err.message || err);
      return false;
    }
  }

  get live() {
    return this.enabled && this.pool;
  }

  async getUserById(userId) {
    if (!userId) return null;
    if (!this.live) return { id: userId, display_name: null, role: 'viewer', ...this._mem(userId) };
    try {
      const r = await this.pool.query(
        `SELECT id, display_name, role, status, coins_balance, earned_coins FROM users WHERE id = $1 LIMIT 1`,
        [userId]
      );
      return r.rows[0] || null;
    } catch (e) {
      console.warn('getUserById:', e.message);
      return null;
    }
  }

  async upsertUser({ userId, displayName, role = 'viewer' }) {
    if (!userId) return { coins_balance: START_COINS, earned_coins: 0 };
    if (!this.live) return this._mem(userId);
    try {
      const r = await this.pool.query(
        `INSERT INTO users (id, display_name, role, status, coins_balance, earned_coins, updated_at)
         VALUES ($1, $2, $3, 'active', $4, 0, NOW())
         ON CONFLICT (id) DO UPDATE
         SET display_name = EXCLUDED.display_name,
             role = CASE WHEN users.role = 'admin' THEN users.role ELSE EXCLUDED.role END,
             updated_at = NOW()
         RETURNING coins_balance, earned_coins, status`,
        [userId, displayName, role, START_COINS]
      );
      return r.rows[0] || { coins_balance: START_COINS, earned_coins: 0 };
    } catch (e) {
      console.warn('upsertUser:', e.message);
      return { coins_balance: START_COINS, earned_coins: 0 };
    }
  }

  async topupTestCoins(userId, amount = 500) {
    const safe = Math.min(Math.max(Number(amount) || 500, 50), 2000);
    if (!userId) return null;
    if (!this.live) {
      const w = this._mem(userId);
      w.coins_balance += safe;
      return { ...w };
    }
    try {
      const r = await this.pool.query(
        `UPDATE users SET coins_balance = coins_balance + $2, updated_at = NOW()
         WHERE id = $1 RETURNING coins_balance, earned_coins`,
        [userId, safe]
      );
      return r.rows[0] || null;
    } catch (e) {
      console.warn('topupTestCoins:', e.message);
      return null;
    }
  }

  async sendGiftTransaction({ roomId, senderUserId, recipientUserId, gift }) {
    if (!senderUserId || !recipientUserId || !gift || senderUserId === recipientUserId) {
      return { ok: false, reason: 'invalid' };
    }

    if (!this.live) {
      const s = this._mem(senderUserId);
      const h = this._mem(recipientUserId);
      if (s.coins_balance < gift.cost) {
        return { ok: false, reason: 'insufficient_coins', coinsBalance: s.coins_balance };
      }
      s.coins_balance -= gift.cost;
      h.earned_coins += gift.cost;
      return { ok: true, senderCoinsBalance: s.coins_balance, hostEarnedCoins: h.earned_coins };
    }

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const debit = await client.query(
        `UPDATE users SET coins_balance = coins_balance - $2, updated_at = NOW()
         WHERE id = $1 AND coins_balance >= $2 RETURNING coins_balance`,
        [senderUserId, gift.cost]
      );
      if (debit.rowCount === 0) {
        await client.query('ROLLBACK');
        const b = await this.pool.query(`SELECT coins_balance FROM users WHERE id = $1`, [senderUserId]);
        return { ok: false, reason: 'insufficient_coins', coinsBalance: b.rows[0]?.coins_balance ?? 0 };
      }
      const credit = await client.query(
        `UPDATE users SET earned_coins = earned_coins + $2, updated_at = NOW()
         WHERE id = $1 RETURNING earned_coins`,
        [recipientUserId, gift.cost]
      );
      if (credit.rowCount === 0) {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'invalid' };
      }
      if (roomId) {
        await client.query(
          `UPDATE live_rooms SET total_gift_coins = total_gift_coins + $2 WHERE id = $1`,
          [roomId, gift.cost]
        );
      }
      await client.query(
        `INSERT INTO gift_transactions (room_id, sender_user_id, recipient_user_id, gift_id, gift_name, coins_cost)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [roomId || null, senderUserId, recipientUserId, gift.id, gift.name, gift.cost]
      );
      await client.query('COMMIT');
      return {
        ok: true,
        senderCoinsBalance: Number(debit.rows[0].coins_balance),
        hostEarnedCoins: Number(credit.rows[0].earned_coins)
      };
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      console.warn('sendGiftTransaction:', e.message);
      return { ok: false, reason: 'db-error' };
    } finally {
      client.release();
    }
  }

  async _exec(label, sql, params) {
    if (!this.live) return null;
    try {
      return await this.pool.query(sql, params);
    } catch (e) {
      console.warn(`${label}:`, e.message);
      return null;
    }
  }

  createRoomRecord({ roomId, hostUserId, title, streamType, gameName, region }) {
    return this._exec(
      'createRoomRecord',
      `INSERT INTO live_rooms (id, host_user_id, title, stream_type, game_name, region, status, started_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'live', NOW()) ON CONFLICT (id) DO NOTHING`,
      [roomId, hostUserId, title, streamType, gameName || '', region || 'global']
    );
  }

  syncRoomMetrics({ roomId, peakViewers, totalLikes, totalGiftCoins = 0 }) {
    if (!roomId) return null;
    return this._exec(
      'syncRoomMetrics',
      `UPDATE live_rooms SET peak_viewers = GREATEST(peak_viewers, $2),
         total_likes = GREATEST(total_likes, $3), total_gift_coins = GREATEST(total_gift_coins, $4)
       WHERE id = $1`,
      [roomId, peakViewers || 0, totalLikes || 0, totalGiftCoins || 0]
    );
  }

  endRoomRecord({ roomId, peakViewers, totalLikes, totalGiftCoins = 0 }) {
    if (!roomId) return null;
    return this._exec(
      'endRoomRecord',
      `UPDATE live_rooms SET status = 'ended', ended_at = NOW(),
         peak_viewers = GREATEST(peak_viewers, $2), total_likes = GREATEST(total_likes, $3),
         total_gift_coins = GREATEST(total_gift_coins, $4)
       WHERE id = $1`,
      [roomId, peakViewers || 0, totalLikes || 0, totalGiftCoins || 0]
    );
  }

  recordBan({ roomId, targetUserId, bannedByUserId, reason = 'Expulsado por el anfitrion' }) {
    if (!roomId || !targetUserId || !bannedByUserId) return null;
    return this._exec(
      'recordBan',
      `INSERT INTO room_bans (room_id, target_user_id, banned_by_user_id, reason)
       VALUES ($1, $2, $3, $4) ON CONFLICT (room_id, target_user_id) DO NOTHING`,
      [roomId, targetUserId, bannedByUserId, reason]
    );
  }

  async createReport({ roomId, reporterUserId, reportedUserId, category, notes }) {
    if (!reporterUserId || !reportedUserId || !category) return false;
    const r = await this._exec(
      'createReport',
      `INSERT INTO moderation_reports (room_id, reporter_user_id, reported_user_id, category, notes)
       VALUES ($1, $2, $3, $4, $5)`,
      [roomId || null, reporterUserId, reportedUserId, category, notes || null]
    );
    return Boolean(r);
  }

  async endStaleRooms() {
    // Salas que quedaron en 'live' por un reinicio del servidor.
    return this._exec(
      'endStaleRooms',
      `UPDATE live_rooms SET status = 'ended', ended_at = NOW() WHERE status = 'live'`,
      []
    );
  }
}
