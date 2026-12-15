'use strict';

const path = require('node:path');
const { createApp } = require('../server');

const dbPath = process.env.DB_PATH || (process.env.VERCEL
  ? '/tmp/finance.db'
  : path.join(__dirname, '..', 'data', 'finance.db'));

const app = createApp(dbPath);

module.exports = app;
