'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../server');

async function startTestServer() {
  const app = createApp(':memory:');
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  async function api(method, path, body) {
    const opts = { method, headers: {} };
    if (body !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    const res = await fetch(baseUrl + path, opts);
    const data = await res.json();
    return { status: res.status, data };
  }

  return {
    api,
    close: () => new Promise((resolve) => {
      server.close(() => {
        app.locals.closeDb();
        resolve();
      });
    })
  };
}

test('Bootstrap seeds 17 default categories and default settings', async () => {
  const { api, close } = await startTestServer();
  try {
    const health = await api('GET', '/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.data.status, 'ok');

    const boot = await api('GET', '/api/bootstrap');
    assert.equal(boot.status, 200);
    assert.equal(boot.data.categories.length, 17);
    assert.equal(boot.data.transactions.length, 0);
    assert.deepEqual(boot.data.settings, { version: 1, theme: 'light', currency: 'RUB' });
  } finally {
    await close();
  }
});

test('Settings PATCH updates theme', async () => {
  const { api, close } = await startTestServer();
  try {
    const res = await api('PATCH', '/api/settings', { theme: 'dark' });
    assert.equal(res.status, 200);
    assert.equal(res.data.theme, 'dark');

    const getRes = await api('GET', '/api/settings');
    assert.equal(getRes.data.theme, 'dark');
  } finally {
    await close();
  }
});

test('Categories CRUD, validation, default protection, and fallback reassignment', async () => {
  const { api, close } = await startTestServer();
  try {
    // Create custom category
    const created = await api('POST', '/api/categories', {
      type: 'expense',
      name: 'Кофе',
      icon: '☕',
      color: '#a16207'
    });
    assert.equal(created.status, 201);
    assert.ok(created.data.id.startsWith('usr-'));
    assert.equal(created.data.isDefault, false);

    // Duplicate name rejected (case-insensitive)
    const dup = await api('POST', '/api/categories', {
      type: 'expense',
      name: 'кофе'
    });
    assert.equal(dup.status, 409);

    // Default category cannot be edited or deleted
    const editDef = await api('PATCH', '/api/categories/exp-groceries', { name: 'Еда' });
    assert.equal(editDef.status, 403);
    const delDef = await api('DELETE', '/api/categories/exp-groceries');
    assert.equal(delDef.status, 403);

    // Update custom category
    const updated = await api('PATCH', `/api/categories/${created.data.id}`, {
      name: 'Кофейни',
      icon: '🥐',
      color: '#b45309'
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.data.name, 'Кофейни');

    // Add transaction to custom category, then delete category -> reassigned to exp-other
    const tx = await api('POST', '/api/transactions', {
      type: 'expense',
      amount: 350.5,
      categoryId: created.data.id,
      date: '2026-12-15',
      comment: 'Капучино'
    });
    assert.equal(tx.status, 201);

    const delCat = await api('DELETE', `/api/categories/${created.data.id}`);
    assert.equal(delCat.status, 200);
    assert.equal(delCat.data.fallbackId, 'exp-other');
    assert.equal(delCat.data.reassignedCount, 1);

    const txAfter = await api('GET', `/api/transactions/${tx.data.id}`);
    assert.equal(txAfter.status, 200);
    assert.equal(txAfter.data.categoryId, 'exp-other');
  } finally {
    await close();
  }
});

test('Transactions CRUD, filtering, validation, and summary', async () => {
  const { api, close } = await startTestServer();
  try {
    // Validation errors
    const badAmount = await api('POST', '/api/transactions', {
      type: 'expense',
      amount: -10,
      categoryId: 'exp-groceries',
      date: '2026-12-15'
    });
    assert.equal(badAmount.status, 400);

    const badCatType = await api('POST', '/api/transactions', {
      type: 'income',
      amount: 100,
      categoryId: 'exp-groceries',
      date: '2026-12-15'
    });
    assert.equal(badCatType.status, 400);

    // Valid income and expense (including decimal precision)
    const inc = await api('POST', '/api/transactions', {
      type: 'income',
      amount: 1000.1,
      categoryId: 'inc-salary',
      date: '2026-12-10',
      comment: 'Аванс'
    });
    assert.equal(inc.status, 201);

    const exp = await api('POST', '/api/transactions', {
      type: 'expense',
      amount: 250.2,
      categoryId: 'exp-groceries',
      date: '2026-12-12',
      comment: 'Продукты'
    });
    assert.equal(exp.status, 201);

    // Update transaction
    const upd = await api('PUT', `/api/transactions/${exp.data.id}`, {
      type: 'expense',
      amount: 300.05,
      categoryId: 'exp-groceries',
      date: '2026-12-12',
      comment: 'Пятёрочка'
    });
    assert.equal(upd.status, 200);
    assert.equal(upd.data.amount, 300.05);
    assert.equal(upd.data.comment, 'Пятёрочка');

    // Filter by type and date range
    const filtered = await api('GET', '/api/transactions?type=expense&from=2026-12-11&to=2026-12-15');
    assert.equal(filtered.status, 200);
    assert.equal(filtered.data.length, 1);

    const emptyRange = await api('GET', '/api/transactions?from=2026-12-20&to=2026-12-10');
    assert.equal(emptyRange.status, 200);
    assert.equal(emptyRange.data.length, 0);

    // Summary
    const summary = await api('GET', '/api/summary?from=2026-12-01&to=2026-12-31');
    assert.equal(summary.status, 200);
    assert.equal(summary.data.balance, 700.05);
    assert.equal(summary.data.period.income, 1000.1);
    assert.equal(summary.data.period.expense, 300.05);
    assert.equal(summary.data.period.net, 700.05);
    assert.equal(summary.data.monthlyBalance.length, 12);

    // Delete transaction
    const del = await api('DELETE', `/api/transactions/${inc.data.id}`);
    assert.equal(del.status, 200);
    const notFound = await api('GET', `/api/transactions/${inc.data.id}`);
    assert.equal(notFound.status, 404);
  } finally {
    await close();
  }
});

test('Export, import validation, and reset preserving theme', async () => {
  const { api, close } = await startTestServer();
  try {
    await api('PATCH', '/api/settings', { theme: 'dark' });
    await api('POST', '/api/transactions', {
      type: 'income',
      amount: 5000,
      categoryId: 'inc-salary',
      date: '2026-12-15',
      comment: 'ЗП'
    });

    const exported = await api('GET', '/api/data/export');
    assert.equal(exported.status, 200);
    assert.equal(exported.data.app, 'finance-tracker');
    assert.equal(exported.data.version, 1);
    assert.equal(exported.data.transactions.length, 1);

    // Invalid import rejected without losing existing data
    const badImport = await api('POST', '/api/data/import', { app: 'wrong', version: 1 });
    assert.equal(badImport.status, 400);
    const stillThere = await api('GET', '/api/transactions');
    assert.equal(stillThere.data.length, 1);

    // Reset clears transactions, keeps theme
    const reset = await api('POST', '/api/data/reset', { theme: 'dark' });
    assert.equal(reset.status, 200);
    assert.equal(reset.data.transactions.length, 0);
    assert.equal(reset.data.categories.length, 17);
    assert.equal(reset.data.settings.theme, 'dark');

    // Re-import exported data
    const reimport = await api('POST', '/api/data/import', exported.data);
    assert.equal(reimport.status, 200);
    assert.equal(reimport.data.transactions.length, 1);
    assert.equal(reimport.data.transactions[0].amount, 5000);
  } finally {
    await close();
  }
});
