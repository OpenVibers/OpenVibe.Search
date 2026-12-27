'use strict';
/**
 * A migrated database for one test boot (ADR-035), from openvibe-sdk/testing: PGlite by default; with
 * SEARCH_TEST_STORE=pg (npm run test:pg) the PostgreSQL + PgBouncer containers, with roles and a schema of its own.
 */
const { createTestDb, pgAvailable } = require('openvibe-sdk/testing');
const { MIGRATIONS } = require('../server/db');

const testDb = ({ store = process.env.SEARCH_TEST_STORE || 'pglite', max = 4, seed } = {}) => createTestDb({ migrations: MIGRATIONS, store, service: 'search', max, seed });

module.exports = { testDb, pgAvailable };
