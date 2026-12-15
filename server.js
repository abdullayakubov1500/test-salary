'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const express = require('express');
const { createDatabase, DEFAULT_CATEGORIES } = require('./db');
const {
  fromKopecks,
  mapCategoryRow,
  mapTransactionRow,
  validateTransactionInput,
  validateCategoryCreate,
  validateCategoryUpdate,
  validateImportPayload
} = require('./validation');

function createApp(dbPath) {
  const { db, ensureDefaults, runInTransaction, close } = createDatabase(dbPath);
  const app = express();
  app.locals.closeDb = close;

  app.use(express.json({ limit: '5mb' }));

  // Обработка некорректного JSON в теле запроса
  app.use((err, req, res, next) => {
    if (err && err.type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'Некорректный JSON' });
    }
    return next(err);
  });

  // Статические файлы фронтенда (только клиентские ассеты)
  app.get('/', (_req, res) => res.sendFile(path.join(__dirname, 'index.html')));
  app.get('/index.html', (_req, res) => res.sendFile(path.join(__dirname, 'index.html')));
  app.get('/style.css', (_req, res) => res.sendFile(path.join(__dirname, 'style.css')));
  app.get('/script.js', (_req, res) => res.sendFile(path.join(__dirname, 'script.js')));

  function getSettingsRow() {
    const row = db.prepare('SELECT version, theme, currency FROM settings WHERE id = 1').get();
    return row || { version: 1, theme: 'light', currency: 'RUB' };
  }

  function getAllCategories() {
    return db.prepare('SELECT id, type, name, icon, color, is_default FROM categories ORDER BY rowid ASC')
      .all()
      .map(mapCategoryRow);
  }

  function getAllTransactions() {
    return db.prepare(`
      SELECT id, type, amount_kopecks, category_id, date, comment, created_at
      FROM transactions
      ORDER BY date DESC, created_at DESC
    `).all().map(mapTransactionRow);
  }

  // Healthcheck
  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  // Начальная загрузка всех данных
  app.get('/api/bootstrap', (_req, res) => {
    res.json({
      categories: getAllCategories(),
      transactions: getAllTransactions(),
      settings: getSettingsRow()
    });
  });

  // ---------------------------------------------------------------------------
  // Settings
  // ---------------------------------------------------------------------------
  app.get('/api/settings', (_req, res) => {
    res.json(getSettingsRow());
  });

  app.patch('/api/settings', (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object') {
      return res.status(400).json({ error: 'Некорректное тело запроса' });
    }
    const current = getSettingsRow();
    const theme = body.theme === 'dark' || body.theme === 'light' ? body.theme : current.theme;
    db.prepare('UPDATE settings SET theme = ? WHERE id = 1').run(theme);
    return res.json(getSettingsRow());
  });

  // ---------------------------------------------------------------------------
  // Categories
  // ---------------------------------------------------------------------------
  app.get('/api/categories', (req, res) => {
    const { type } = req.query;
    if (type === 'income' || type === 'expense') {
      const rows = db.prepare('SELECT id, type, name, icon, color, is_default FROM categories WHERE type = ? ORDER BY rowid ASC')
        .all(type)
        .map(mapCategoryRow);
      return res.json(rows);
    }
    return res.json(getAllCategories());
  });

  app.post('/api/categories', (req, res) => {
    const check = validateCategoryCreate(req.body, db);
    if (!check.ok) {
      return res.status(check.status).json({ error: check.error });
    }
    const { id, type, name, icon, color } = check.data;
    db.prepare(`
      INSERT INTO categories (id, type, name, icon, color, is_default)
      VALUES (?, ?, ?, ?, ?, 0)
    `).run(id, type, name, icon, color);

    const created = db.prepare('SELECT id, type, name, icon, color, is_default FROM categories WHERE id = ?').get(id);
    return res.status(201).json(mapCategoryRow(created));
  });

  function handleCategoryUpdate(req, res) {
    const { id } = req.params;
    const existing = db.prepare('SELECT id, type, name, icon, color, is_default FROM categories WHERE id = ?').get(id);
    if (!existing) {
      return res.status(404).json({ error: 'Категория не найдена' });
    }
    if (existing.is_default) {
      return res.status(403).json({ error: 'Базовую категорию нельзя редактировать' });
    }

    const check = validateCategoryUpdate(req.body, existing, db);
    if (!check.ok) {
      return res.status(check.status).json({ error: check.error });
    }

    const { name, icon, color } = check.data;
    db.prepare('UPDATE categories SET name = ?, icon = ?, color = ? WHERE id = ?')
      .run(name, icon, color, id);

    const updated = db.prepare('SELECT id, type, name, icon, color, is_default FROM categories WHERE id = ?').get(id);
    return res.json(mapCategoryRow(updated));
  }

  app.patch('/api/categories/:id', handleCategoryUpdate);
  app.put('/api/categories/:id', handleCategoryUpdate);

  app.delete('/api/categories/:id', (req, res) => {
    const { id } = req.params;
    const existing = db.prepare('SELECT id, type, is_default FROM categories WHERE id = ?').get(id);
    if (!existing) {
      return res.status(404).json({ error: 'Категория не найдена' });
    }
    if (existing.is_default) {
      return res.status(403).json({ error: 'Базовую категорию нельзя удалить' });
    }

    const fallbackId = existing.type === 'expense' ? 'exp-other' : 'inc-other';
    const reassignedCount = runInTransaction(() => {
      const info = db.prepare('UPDATE transactions SET category_id = ? WHERE category_id = ?')
        .run(fallbackId, id);
      db.prepare('DELETE FROM categories WHERE id = ?').run(id);
      return Number(info.changes || 0);
    });

    return res.json({ deleted: true, fallbackId, reassignedCount });
  });

  // ---------------------------------------------------------------------------
  // Transactions
  // ---------------------------------------------------------------------------
  app.get('/api/transactions', (req, res) => {
    const { type, categoryId, from, to } = req.query;
    if (from && to && String(from) > String(to)) {
      return res.json([]);
    }

    const conditions = [];
    const params = [];

    if (type === 'income' || type === 'expense') {
      conditions.push('type = ?');
      params.push(type);
    }
    if (categoryId && categoryId !== 'all') {
      conditions.push('category_id = ?');
      params.push(String(categoryId));
    }
    if (from) {
      conditions.push('date >= ?');
      params.push(String(from));
    }
    if (to) {
      conditions.push('date <= ?');
      params.push(String(to));
    }

    const whereClause = conditions.length > 0 ? 'WHERE ' + conditions.join(' AND ') : '';
    const rows = db.prepare(`
      SELECT id, type, amount_kopecks, category_id, date, comment, created_at
      FROM transactions
      ${whereClause}
      ORDER BY date DESC, created_at DESC
    `).all(...params);

    return res.json(rows.map(mapTransactionRow));
  });

  app.get('/api/transactions/:id', (req, res) => {
    const row = db.prepare(`
      SELECT id, type, amount_kopecks, category_id, date, comment, created_at
      FROM transactions
      WHERE id = ?
    `).get(req.params.id);
    if (!row) {
      return res.status(404).json({ error: 'Операция не найдена' });
    }
    return res.json(mapTransactionRow(row));
  });

  app.post('/api/transactions', (req, res) => {
    const check = validateTransactionInput(req.body, db);
    if (!check.ok) {
      return res.status(check.status).json({ error: check.error });
    }

    const { type, amountKopecks, categoryId, date, comment } = check.data;
    const id = crypto.randomUUID();
    const createdAt = Date.now();

    db.prepare(`
      INSERT INTO transactions (id, type, amount_kopecks, category_id, date, comment, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, type, amountKopecks, categoryId, date, comment, createdAt);

    const created = db.prepare(`
      SELECT id, type, amount_kopecks, category_id, date, comment, created_at
      FROM transactions
      WHERE id = ?
    `).get(id);

    return res.status(201).json(mapTransactionRow(created));
  });

  function handleTransactionUpdate(req, res) {
    const { id } = req.params;
    const existing = db.prepare('SELECT id FROM transactions WHERE id = ?').get(id);
    if (!existing) {
      return res.status(404).json({ error: 'Операция не найдена' });
    }

    const check = validateTransactionInput(req.body, db);
    if (!check.ok) {
      return res.status(check.status).json({ error: check.error });
    }

    const { type, amountKopecks, categoryId, date, comment } = check.data;
    db.prepare(`
      UPDATE transactions
      SET type = ?, amount_kopecks = ?, category_id = ?, date = ?, comment = ?
      WHERE id = ?
    `).run(type, amountKopecks, categoryId, date, comment, id);

    const updated = db.prepare(`
      SELECT id, type, amount_kopecks, category_id, date, comment, created_at
      FROM transactions
      WHERE id = ?
    `).get(id);

    return res.json(mapTransactionRow(updated));
  }

  app.put('/api/transactions/:id', handleTransactionUpdate);
  app.patch('/api/transactions/:id', handleTransactionUpdate);

  app.delete('/api/transactions/:id', (req, res) => {
    const info = db.prepare('DELETE FROM transactions WHERE id = ?').run(req.params.id);
    if (!info.changes) {
      return res.status(404).json({ error: 'Операция не найдена' });
    }
    return res.json({ deleted: true });
  });

  // ---------------------------------------------------------------------------
  // Summary / Analytics
  // ---------------------------------------------------------------------------
  app.get('/api/summary', (req, res) => {
    const { from, to } = req.query;
    const balanceRow = db.prepare(`
      SELECT COALESCE(SUM(CASE WHEN type = 'income' THEN amount_kopecks ELSE -amount_kopecks END), 0) AS balance_k
      FROM transactions
    `).get();

    const rangeConds = [];
    const rangeParams = [];
    if (from) {
      rangeConds.push('date >= ?');
      rangeParams.push(String(from));
    }
    if (to) {
      rangeConds.push('date <= ?');
      rangeParams.push(String(to));
    }
    const rangeWhere = rangeConds.length > 0 ? 'WHERE ' + rangeConds.join(' AND ') : '';

    const periodRow = db.prepare(`
      SELECT
        COALESCE(SUM(CASE WHEN type = 'income' THEN amount_kopecks ELSE 0 END), 0) AS income_k,
        COALESCE(SUM(CASE WHEN type = 'expense' THEN amount_kopecks ELSE 0 END), 0) AS expense_k
      FROM transactions
      ${rangeWhere}
    `).get(...rangeParams);

    const incomeK = Number(periodRow.income_k || 0);
    const expenseK = Number(periodRow.expense_k || 0);

    function getByCategory(type) {
      const conds = ['t.type = ?'];
      const params = [type];
      if (from) {
        conds.push('t.date >= ?');
        params.push(String(from));
      }
      if (to) {
        conds.push('t.date <= ?');
        params.push(String(to));
      }
      const rows = db.prepare(`
        SELECT c.id, c.type, c.name, c.icon, c.color, c.is_default, SUM(t.amount_kopecks) AS total_k
        FROM transactions t
        JOIN categories c ON c.id = t.category_id
        WHERE ${conds.join(' AND ')}
        GROUP BY c.id
        ORDER BY total_k DESC
      `).all(...params);

      const totalAll = rows.reduce((acc, r) => acc + Number(r.total_k || 0), 0);
      if (totalAll === 0) return [];
      return rows.map((r) => {
        const k = Number(r.total_k || 0);
        return {
          category: mapCategoryRow(r),
          total: fromKopecks(k),
          percent: (k / totalAll) * 100
        };
      });
    }

    const monthsCount = Math.min(Math.max(parseInt(req.query.months, 10) || 12, 1), 60);
    const now = new Date();
    const monthlyBalance = [];
    for (let i = monthsCount - 1; i >= 0; i--) {
      const dt = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const ym = dt.getFullYear() + '-' + String(dt.getMonth() + 1).padStart(2, '0');
      const mEnd = ym + '-31';
      const row = db.prepare(`
        SELECT COALESCE(SUM(CASE WHEN type = 'income' THEN amount_kopecks ELSE -amount_kopecks END), 0) AS bal_k
        FROM transactions
        WHERE date <= ?
      `).get(mEnd);
      monthlyBalance.push({
        month: ym,
        balance: fromKopecks(Number(row.bal_k || 0))
      });
    }

    return res.json({
      balance: fromKopecks(Number(balanceRow.balance_k || 0)),
      period: {
        income: fromKopecks(incomeK),
        expense: fromKopecks(expenseK),
        net: fromKopecks(incomeK - expenseK)
      },
      byCategory: {
        expense: getByCategory('expense'),
        income: getByCategory('income')
      },
      monthlyBalance
    });
  });

  // ---------------------------------------------------------------------------
  // Export / Import / Reset
  // ---------------------------------------------------------------------------
  app.get('/api/data/export', (_req, res) => {
    res.json({
      app: 'finance-tracker',
      version: 1,
      exportedAt: new Date().toISOString(),
      transactions: getAllTransactions(),
      categories: getAllCategories(),
      settings: getSettingsRow()
    });
  });

  app.post('/api/data/import', (req, res) => {
    const currentSettings = getSettingsRow();
    const validated = validateImportPayload(req.body, currentSettings.theme);
    if (!validated) {
      return res.status(400).json({ error: 'Ошибка импорта: некорректный файл' });
    }

    runInTransaction(() => {
      db.prepare('DELETE FROM transactions').run();
      db.prepare('DELETE FROM categories').run();

      const insertCat = db.prepare(`
        INSERT OR IGNORE INTO categories (id, type, name, icon, color, is_default)
        VALUES (?, ?, ?, ?, ?, ?)
      `);
      for (const c of validated.categories) {
        insertCat.run(c.id, c.type, c.name, c.icon, c.color, c.isDefault ? 1 : 0);
      }
      for (const def of DEFAULT_CATEGORIES) {
        insertCat.run(def.id, def.type, def.name, def.icon, def.color, 1);
      }

      const insertTx = db.prepare(`
        INSERT INTO transactions (id, type, amount_kopecks, category_id, date, comment, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      for (const t of validated.transactions) {
        insertTx.run(t.id, t.type, t.amountKopecks, t.categoryId, t.date, t.comment, t.createdAt);
      }

      db.prepare('UPDATE settings SET version = 1, theme = ?, currency = ? WHERE id = 1')
        .run(validated.settings.theme, 'RUB');
    });

    return res.json({
      categories: getAllCategories(),
      transactions: getAllTransactions(),
      settings: getSettingsRow()
    });
  });

  app.post('/api/data/reset', (req, res) => {
    const currentSettings = getSettingsRow();
    const theme = req.body && (req.body.theme === 'dark' || req.body.theme === 'light')
      ? req.body.theme
      : currentSettings.theme;

    runInTransaction(() => {
      db.prepare('DELETE FROM transactions').run();
      db.prepare('DELETE FROM categories').run();
      ensureDefaults();
      db.prepare('UPDATE settings SET version = 1, theme = ?, currency = ? WHERE id = 1')
        .run(theme, 'RUB');
    });

    return res.json({
      categories: getAllCategories(),
      transactions: [],
      settings: getSettingsRow()
    });
  });

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'Маршрут не найден' });
  });

  return app;
}

if (require.main === module) {
  const PORT = Number(process.env.PORT) || 3000;
  const app = createApp(process.env.DB_PATH);
  app.listen(PORT, () => {
    console.log(`Finance Tracker server listening on http://localhost:${PORT}`);
  });
} else if (process.env.VERCEL) {
  const dbPath = process.env.DB_PATH || '/tmp/finance.db';
  const app = createApp(dbPath);
  app.createApp = createApp;
  module.exports = app;
} else {
  module.exports = { createApp };
}
