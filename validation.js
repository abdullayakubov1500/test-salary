'use strict';

const crypto = require('node:crypto');

const MAX_AMOUNT = 999999999.99;
const MIN_DATE = '1970-01-01';
const MAX_DATE = '2100-12-31';

function isValidISODate(iso) {
  if (typeof iso !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) {
    return false;
  }
  const parts = iso.split('-');
  const y = Number(parts[0]);
  const m = Number(parts[1]);
  const d = Number(parts[2]);
  const dt = new Date(y, m - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) {
    return false;
  }
  return iso >= MIN_DATE && iso <= MAX_DATE;
}

function parseAmount(val) {
  if (typeof val === 'number') {
    return Number.isFinite(val) ? val : NaN;
  }
  if (typeof val !== 'string') {
    return NaN;
  }
  const normalized = val.trim().replace(/\s+/g, '').replace(',', '.');
  if (!normalized) {
    return NaN;
  }
  const num = Number(normalized);
  return Number.isFinite(num) ? num : NaN;
}

function toKopecks(amount) {
  return Math.round(Number(amount) * 100);
}

function fromKopecks(kopecks) {
  return Math.round(kopecks) / 100;
}

function mapCategoryRow(row) {
  return {
    id: row.id,
    type: row.type,
    name: row.name,
    icon: row.icon,
    color: row.color,
    isDefault: Boolean(row.is_default)
  };
}

function mapTransactionRow(row) {
  return {
    id: row.id,
    type: row.type,
    amount: fromKopecks(row.amount_kopecks),
    categoryId: row.category_id,
    date: row.date,
    comment: row.comment,
    createdAt: row.created_at
  };
}

function validateTransactionInput(body, db) {
  if (!body || typeof body !== 'object') {
    return { ok: false, status: 400, error: 'Некорректное тело запроса' };
  }

  const type = body.type;
  if (type !== 'income' && type !== 'expense') {
    return { ok: false, status: 400, error: 'Некорректный тип операции' };
  }

  const amount = parseAmount(body.amount);
  if (!Number.isFinite(amount) || amount <= 0 || amount > MAX_AMOUNT) {
    return { ok: false, status: 400, error: 'Сумма должна быть больше нуля' };
  }

  const categoryId = typeof body.categoryId === 'string' ? body.categoryId.trim() : '';
  const cat = db.prepare('SELECT id, type FROM categories WHERE id = ?').get(categoryId);
  if (!cat || cat.type !== type) {
    return { ok: false, status: 400, error: 'Выберите корректную категорию' };
  }

  const date = body.date;
  if (!isValidISODate(date)) {
    return { ok: false, status: 400, error: 'Укажите корректную дату' };
  }

  const comment = typeof body.comment === 'string' ? body.comment.slice(0, 200) : '';

  return {
    ok: true,
    data: {
      type,
      amountKopecks: toKopecks(amount),
      categoryId: cat.id,
      date,
      comment
    }
  };
}

function isCategoryNameTaken(db, type, name, excludeId) {
  const normalized = name.trim().toLowerCase();
  const rows = db.prepare('SELECT id, name FROM categories WHERE type = ?').all(type);
  return rows.some((row) => {
    if (excludeId && row.id === excludeId) {
      return false;
    }
    return row.name.trim().toLowerCase() === normalized;
  });
}

function validateCategoryCreate(body, db) {
  if (!body || typeof body !== 'object') {
    return { ok: false, status: 400, error: 'Некорректное тело запроса' };
  }

  const type = body.type;
  if (type !== 'income' && type !== 'expense') {
    return { ok: false, status: 400, error: 'Некорректный тип категории' };
  }

  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (name.length < 1 || name.length > 30) {
    return { ok: false, status: 400, error: 'Введите название категории (от 1 до 30 символов)' };
  }

  if (isCategoryNameTaken(db, type, name, null)) {
    return { ok: false, status: 409, error: 'Категория с таким названием уже существует' };
  }

  const rawIcon = typeof body.icon === 'string' ? body.icon.trim().slice(0, 4) : '';
  const icon = rawIcon || (type === 'expense' ? '📦' : '💰');
  const color = typeof body.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(body.color)
    ? body.color
    : '#3b82f6';

  return {
    ok: true,
    data: {
      id: 'usr-' + crypto.randomUUID(),
      type,
      name,
      icon,
      color
    }
  };
}

function validateCategoryUpdate(body, existing, db) {
  if (!body || typeof body !== 'object') {
    return { ok: false, status: 400, error: 'Некорректное тело запроса' };
  }

  const name = typeof body.name === 'string' ? body.name.trim() : existing.name;
  if (name.length < 1 || name.length > 30) {
    return { ok: false, status: 400, error: 'Введите название категории (от 1 до 30 символов)' };
  }

  if (isCategoryNameTaken(db, existing.type, name, existing.id)) {
    return { ok: false, status: 409, error: 'Категория с таким названием уже существует' };
  }

  let icon = existing.icon;
  if (typeof body.icon === 'string') {
    const trimmed = body.icon.trim().slice(0, 4);
    icon = trimmed || (existing.type === 'expense' ? '📦' : '💰');
  }

  const color = typeof body.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(body.color)
    ? body.color
    : existing.color;

  return {
    ok: true,
    data: { name, icon, color }
  };
}

function validateImportPayload(obj, currentTheme) {
  if (!obj || typeof obj !== 'object') {
    return null;
  }
  if (obj.app !== 'finance-tracker' || obj.version !== 1) {
    return null;
  }
  if (!Array.isArray(obj.transactions) || !Array.isArray(obj.categories)) {
    return null;
  }

  const categories = [];
  const catMap = Object.create(null);

  for (const c of obj.categories) {
    if (!c || typeof c !== 'object') {
      return null;
    }
    if (typeof c.id !== 'string' || !c.id.trim()) {
      return null;
    }
    if (c.type !== 'income' && c.type !== 'expense') {
      return null;
    }
    if (typeof c.name !== 'string') {
      return null;
    }
    const trimmedName = c.name.trim();
    if (trimmedName.length < 1 || trimmedName.length > 30) {
      return null;
    }
    const icon = typeof c.icon === 'string' && c.icon.trim()
      ? c.icon.trim().slice(0, 4)
      : (c.type === 'expense' ? '📦' : '💰');
    const color = typeof c.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(c.color)
      ? c.color
      : '#3b82f6';

    const normalizedCat = {
      id: c.id.trim(),
      type: c.type,
      name: trimmedName,
      icon,
      color,
      isDefault: Boolean(c.isDefault)
    };
    categories.push(normalizedCat);
    catMap[normalizedCat.id] = normalizedCat;
  }

  const transactions = [];
  for (const t of obj.transactions) {
    if (!t || typeof t !== 'object') {
      return null;
    }
    if (t.type !== 'income' && t.type !== 'expense') {
      return null;
    }
    const amount = Number(t.amount);
    if (!Number.isFinite(amount) || amount <= 0 || amount > MAX_AMOUNT) {
      return null;
    }
    if (typeof t.date !== 'string' || !isValidISODate(t.date)) {
      return null;
    }

    const fallbackId = t.type === 'expense' ? 'exp-other' : 'inc-other';
    const cat = typeof t.categoryId === 'string' ? catMap[t.categoryId] : null;
    const resolvedCatId = cat && cat.type === t.type ? cat.id : fallbackId;
    const comment = typeof t.comment === 'string' ? t.comment.slice(0, 200) : '';
    const createdAt = typeof t.createdAt === 'number' && Number.isFinite(t.createdAt)
      ? Math.trunc(t.createdAt)
      : Date.now();

    transactions.push({
      id: typeof t.id === 'string' && t.id.trim() ? t.id.trim() : crypto.randomUUID(),
      type: t.type,
      amountKopecks: toKopecks(amount),
      categoryId: resolvedCatId,
      date: t.date,
      comment,
      createdAt
    });
  }

  const theme = obj.settings && (obj.settings.theme === 'dark' || obj.settings.theme === 'light')
    ? obj.settings.theme
    : (currentTheme === 'dark' ? 'dark' : 'light');

  return {
    categories,
    transactions,
    settings: {
      version: 1,
      theme,
      currency: 'RUB'
    }
  };
}

module.exports = {
  MAX_AMOUNT,
  MIN_DATE,
  MAX_DATE,
  isValidISODate,
  parseAmount,
  toKopecks,
  fromKopecks,
  mapCategoryRow,
  mapTransactionRow,
  validateTransactionInput,
  validateCategoryCreate,
  validateCategoryUpdate,
  validateImportPayload
};
