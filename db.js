'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const DEFAULT_CATEGORIES = [
  // Расходы
  { id: 'exp-utilities', type: 'expense', name: 'Коммуналка', icon: '💡', color: '#f59e0b', isDefault: true },
  { id: 'exp-rent', type: 'expense', name: 'Аренда', icon: '🏠', color: '#ef4444', isDefault: true },
  { id: 'exp-groceries', type: 'expense', name: 'Продукты', icon: '🛒', color: '#22c55e', isDefault: true },
  { id: 'exp-subscriptions', type: 'expense', name: 'Подписки', icon: '📺', color: '#8b5cf6', isDefault: true },
  { id: 'exp-transport', type: 'expense', name: 'Транспорт', icon: '🚗', color: '#3b82f6', isDefault: true },
  { id: 'exp-health', type: 'expense', name: 'Здоровье', icon: '💊', color: '#ec4899', isDefault: true },
  { id: 'exp-entertainment', type: 'expense', name: 'Развлечения', icon: '🎮', color: '#f97316', isDefault: true },
  { id: 'exp-clothes', type: 'expense', name: 'Одежда', icon: '👕', color: '#14b8a6', isDefault: true },
  { id: 'exp-education', type: 'expense', name: 'Образование', icon: '📚', color: '#6366f1', isDefault: true },
  { id: 'exp-other', type: 'expense', name: 'Прочее', icon: '📦', color: '#94a3b8', isDefault: true },
  // Доходы
  { id: 'inc-salary', type: 'income', name: 'Зарплата', icon: '💼', color: '#16a34a', isDefault: true },
  { id: 'inc-bonus', type: 'income', name: 'Премия', icon: '🏆', color: '#eab308', isDefault: true },
  { id: 'inc-sidejob', type: 'income', name: 'Подработка', icon: '🛠️', color: '#3b82f6', isDefault: true },
  { id: 'inc-gifts', type: 'income', name: 'Подарки', icon: '🎁', color: '#ec4899', isDefault: true },
  { id: 'inc-investments', type: 'income', name: 'Инвестиции', icon: '📈', color: '#8b5cf6', isDefault: true },
  { id: 'inc-refunds', type: 'income', name: 'Возврат средств', icon: '↩️', color: '#14b8a6', isDefault: true },
  { id: 'inc-other', type: 'income', name: 'Прочее', icon: '💰', color: '#94a3b8', isDefault: true }
];

function createDatabase(dbPath) {
  const resolvedPath = dbPath || path.join(__dirname, 'data', 'finance.db');
  if (resolvedPath !== ':memory:') {
    fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
  }

  const db = new DatabaseSync(resolvedPath);
  db.exec('PRAGMA foreign_keys = ON;');
  if (resolvedPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS categories (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL CHECK (type IN ('income', 'expense')),
      name TEXT NOT NULL,
      icon TEXT NOT NULL,
      color TEXT NOT NULL,
      is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1))
    );

    CREATE TABLE IF NOT EXISTS transactions (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL CHECK (type IN ('income', 'expense')),
      amount_kopecks INTEGER NOT NULL CHECK (amount_kopecks > 0),
      category_id TEXT NOT NULL,
      date TEXT NOT NULL,
      comment TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      FOREIGN KEY (category_id) REFERENCES categories(id)
    );

    CREATE INDEX IF NOT EXISTS idx_transactions_date
      ON transactions(date DESC, created_at DESC);

    CREATE INDEX IF NOT EXISTS idx_transactions_category
      ON transactions(category_id);

    CREATE TABLE IF NOT EXISTS settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      version INTEGER NOT NULL DEFAULT 1,
      theme TEXT NOT NULL DEFAULT 'light' CHECK (theme IN ('light', 'dark')),
      currency TEXT NOT NULL DEFAULT 'RUB'
    );
  `);

  function ensureDefaults() {
    const insertCat = db.prepare(`
      INSERT OR IGNORE INTO categories (id, type, name, icon, color, is_default)
      VALUES (?, ?, ?, ?, ?, ?)
    `);

    for (const cat of DEFAULT_CATEGORIES) {
      insertCat.run(cat.id, cat.type, cat.name, cat.icon, cat.color, cat.isDefault ? 1 : 0);
    }

    db.prepare(`
      INSERT OR IGNORE INTO settings (id, version, theme, currency)
      VALUES (1, 1, 'light', 'RUB')
    `).run();
  }

  function runInTransaction(fn) {
    db.exec('BEGIN IMMEDIATE;');
    try {
      const result = fn();
      db.exec('COMMIT;');
      return result;
    } catch (err) {
      try {
        db.exec('ROLLBACK;');
      } catch (_) {
        // Игнорируем ошибку отката
      }
      throw err;
    }
  }

  ensureDefaults();

  return {
    db,
    ensureDefaults,
    runInTransaction,
    close: () => db.close()
  };
}

module.exports = {
  DEFAULT_CATEGORIES,
  createDatabase
};
