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
    this.memoryBalances = new Map();
  }

  _getMemWallet(userId) {
    if (!this.memoryBalances.has(userId)) {
      this.memoryBalances.set(userId, { coins_balance: 500, earned_coins: 0 });
    }
    return this.memoryBalances.get(userId);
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
      console.log('StarVibe DB conectada y esquema v1.9.2 verificado.');
      return true;
    } catch (err) {
      this.enabled = false;
      console.warn('Aviso DB (modo memoria activo):', err.message || err);
      return false;
    }
  }

  async getUserById(userId) {
    if (!userId) return null;
    if (!this.enabled || !this.pool) {
      const w = this._getMemWallet(userId);
      return { id: userId, display_name: null, role: 'viewer', status: 'active', ...w };
    }
    try {
      const res = await this.pool.query(
        `SELECT id, display_name, role, status, coins_balance, earned_coins FROM users WHERE id = $1 LIMIT 1`,
        [userId]
      );
      return res.rowCount > 0 ? res.rows[0] : null;
    } catch (err) {
      console.warn('getUserById error:', err.message || err);
      return null;
    }
  }

  async upsertUser({ userId, displayName, role = 'viewer' }) {
    if (!userId) return { coins_balance: 500, earned_coins: 0 };
    if (!this.enabled || !this.pool) {
      return this._getMemWallet(userId);
    }
    try {
      const res = await this.pool.query(
        `INSERT INTO users (id, display_name, role, status, coins_balance, earned_coins, updated_at)
         VALUES ($1, $2, $3, 'active', 500, 0, NOW())
         ON CONFLICT (id) DO UPDATE
         SET display_name = EXCLUDED.display_name,
             role = CASE WHEN users.role = 'admin' THEN users.role ELSE EXCLUDED.role END,
             updated_at = NOW()
         RETURNING coins_balance, earned_coins`,
        [userId, displayName, role]
      );
      return res.rows[0] || { coins_balance: 500, earned_coins: 0 };
    } catch (err) {
      console.warn('upsertUser error:', err.message || err);
      return { coins_balance: 500, earned_coins: 0 };
    }
  }

  async topupTestCoins(userId, amount = 500) {
    const safeAmount = Math.min(Math.max(Number(amount) || 500, 50), 2000);
    if (!userId) return null;
    if (!this.enabled || !this.pool) {
      const w = this._getMemWallet(userId);
      w.coins_balance += safeAmount;
      return { ...w };
    }
    try {
      const res = await this.pool.query(
        `UPDATE users
         SET coins_balance = coins_balance + $2,
             updated_at = NOW()
         WHERE id = $1
         RETURNING coins_balance, earned_coins`,
        [userId, safeAmount]
      );
      return res.rows[0] || null;
    } catch (err) {
      console.warn('topupTestCoins error:', err.message || err);
      return null;
    }
  }

  async sendGiftTransaction({ roomId, senderUserId, recipientUserId, gift }) {
    if (!senderUserId || !recipientUserId || !gift) {
      return { ok: false, reason: 'invalid' };
    }

    if (!this.enabled || !this.pool) {
      const senderW = this._getMemWallet(senderUserId);
      const hostW = this._getMemWallet(recipientUserId);
      if (senderW.coins_balance < gift.cost) {
        return { ok: false, reason: 'insufficient_coins', coinsBalance: senderW.coins_balance };
      }
      senderW.coins_balance -= gift.cost;
      hostW.earned_coins += gift.cost;
      return {
        ok: true,
        senderCoinsBalance: senderW.coins_balance,
        hostEarnedCoins: hostW.earned_coins
      };
    }

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const debitRes = await client.query(
        `UPDATE users
         SET coins_balance = coins_balance - $2,
             updated_at = NOW()
         WHERE id = $1 AND coins_balance >= $2
         RETURNING coins_balance`,
        [senderUserId, gift.cost]
      );

      if (debitRes.rowCount === 0) {
        await client.query('ROLLBACK');
        const balRes = await client.query(`SELECT coins_balance FROM users WHERE id = $1`, [senderUserId]);
        return {
          ok: false,
          reason: 'insufficient_coins',
          coinsBalance: balRes.rows[0]?.coins_balance ?? 0
        };
      }

      const creditRes = await client.query(
        `UPDATE users
         SET earned_coins = earned_coins + $2,
             updated_at = NOW()
         WHERE id = $1
         RETURNING earned_coins`,
        [recipientUserId, gift.cost]
      );

      if (roomId) {
        await client.query(
          `UPDATE live_rooms
           SET total_gift_coins = total_gift_coins + $2
           WHERE id = $1`,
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
        senderCoinsBalance: debitRes.rows[0].coins_balance,
        hostEarnedCoins: creditRes.rows[0]?.earned_coins ?? 0
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      console.warn('sendGiftTransaction error:', err.message || err);
      return { ok: false, reason: 'db-error' };
    } finally {
      client.release();
    }
  }

  async createRoomRecord({ roomId, hostUserId, title, streamType = 'camera', gameName = '', region = 'global' }) {
    if (!this.enabled || !this.pool) return;
    try {
      await this.pool.query(
        `INSERT INTO live_rooms (id, host_user_id, title, stream_type, game_name, region, status, peak_viewers, total_likes, total_gift_coins, started_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'live', 0, 0, 0, NOW())
         ON CONFLICT (id) DO NOTHING`,
        [roomId, hostUserId, title, streamType, gameName || '', region || 'global']
      );
    } catch (err) {
      console.warn('createRoomRecord error:', err.message || err);
    }
  }

  async syncRoomMetrics({ roomId, peakViewers, totalLikes, totalGiftCoins = 0 }) {
    if (!this.enabled || !this.pool || !roomId) return;
    try {
      await this.pool.query(
        `UPDATE live_rooms
         SET peak_viewers = GREATEST(peak_viewers, $2),
             total_likes = GREATEST(total_likes, $3),
             total_gift_coins = GREATEST(total_gift_coins, $4)
         WHERE id = $1`,
        [roomId, peakViewers || 0, totalLikes || 0, totalGiftCoins || 0]
      );
    } catch (err) {
      console.warn('syncRoomMetrics error:', err.message || err);
    }
  }

  async endRoomRecord({ roomId, peakViewers, totalLikes, totalGiftCoins = 0 }) {
    if (!this.enabled || !this.pool || !roomId) return;
    try {
      await this.pool.query(
        `UPDATE live_rooms
         SET status = 'ended',
             peak_viewers = GREATEST(peak_viewers, $2),
             total_likes = GREATEST(total_likes, $3),
             total_gift_coins = GREATEST(total_gift_coins, $4),
             ended_at = NOW()
         WHERE id = $1`,
        [roomId, peakViewers || 0, totalLikes || 0, totalGiftCoins || 0]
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
