// No request data enters the statement text. The driver selects the database separately.
// Do not return statement text, client addresses, lock_data (can contain keys) or usernames.
const mysqlScope = 'BINARY t.PROCESSLIST_DB = BINARY DATABASE() AND t.PROCESSLIST_ID <> CONNECTION_ID()';
const pgScope = `a.datname = pg_catalog.current_database() AND a.pid <> pg_catalog.pg_backend_pid()
  AND a.backend_type = 'client backend'`;

// Only the server inspects query text. Never send the first word of an unknown statement.
const pgOperation = `CASE pg_catalog.upper(pg_catalog.left(pg_catalog.ltrim(a.query), 7))
    WHEN 'SELECT ' THEN 'SELECT' WHEN 'UPDATE ' THEN 'UPDATE'
    WHEN 'INSERT ' THEN 'INSERT' WHEN 'DELETE ' THEN 'DELETE'
    ELSE 'OTHER' END`;

export const activityQueries = {
  mysql: {
    context: 'SELECT DATABASE() AS db, VERSION() AS server_version, @@performance_schema AS monitoring',
    consumers: `SELECT COUNT(*) AS enabled_count FROM performance_schema.setup_consumers
      WHERE NAME IN ('global_instrumentation','thread_instrumentation','events_statements_current') AND ENABLED = 'YES'`,
    queries: `SELECT t.PROCESSLIST_ID AS sid, FLOOR(s.TIMER_WAIT / 1000000000000) AS elapsed,
        s.EVENT_NAME AS op, 'active' AS status
      FROM performance_schema.events_statements_current s
      JOIN performance_schema.threads t ON t.THREAD_ID = s.THREAD_ID
      WHERE ${mysqlScope} AND s.END_EVENT_ID IS NULL AND t.PROCESSLIST_COMMAND <> 'Sleep'
      ORDER BY elapsed DESC, sid LIMIT 101`,
    transactions: `SELECT t.PROCESSLIST_ID AS sid, TIMESTAMPDIFF(SECOND, x.TRX_STARTED, NOW()) AS elapsed,
        CASE WHEN t.PROCESSLIST_COMMAND = 'Sleep' THEN 'idle in transaction' ELSE x.TRX_STATE END AS status
      FROM information_schema.INNODB_TRX x
      JOIN performance_schema.threads t ON t.PROCESSLIST_ID = x.TRX_MYSQL_THREAD_ID
      WHERE ${mysqlScope}
      ORDER BY elapsed DESC, sid LIMIT 101`,
    locks: `SELECT t.PROCESSLIST_ID AS sid, TIMESTAMPDIFF(SECOND, x.TRX_WAIT_STARTED, NOW()) AS elapsed,
        b.PROCESSLIST_ID AS blocker, 'data lock' AS status
      FROM performance_schema.data_lock_waits w
      JOIN performance_schema.threads t ON t.THREAD_ID = w.REQUESTING_THREAD_ID
      LEFT JOIN performance_schema.threads b ON b.THREAD_ID = w.BLOCKING_THREAD_ID
      LEFT JOIN information_schema.INNODB_TRX x ON x.TRX_MYSQL_THREAD_ID = t.PROCESSLIST_ID
      WHERE ${mysqlScope} AND w.ENGINE = 'INNODB'
      ORDER BY elapsed DESC, sid, blocker LIMIT 101`,
  },
  postgresql: {
    context: `SELECT pg_catalog.current_database() AS db,
      pg_catalog.current_setting('server_version_num') AS server_version,
      pg_catalog.current_setting('track_activities') AS monitoring,
      pg_catalog.pg_has_role('pg_read_all_stats', 'USAGE') AS broad`,
    queries: `SELECT a.pid AS sid, pg_catalog.floor(EXTRACT(EPOCH FROM
        (pg_catalog.statement_timestamp() - a.query_start))) AS elapsed,
        ${pgOperation} AS op, COALESCE(a.wait_event_type, 'active') AS status
      FROM pg_catalog.pg_stat_activity a
      WHERE ${pgScope} AND a.state = 'active'
      ORDER BY elapsed DESC NULLS LAST, sid LIMIT 101`,
    transactions: `SELECT a.pid AS sid, pg_catalog.floor(EXTRACT(EPOCH FROM
        (pg_catalog.statement_timestamp() - a.xact_start))) AS elapsed, a.state AS status
      FROM pg_catalog.pg_stat_activity a
      WHERE ${pgScope} AND a.xact_start IS NOT NULL
      ORDER BY elapsed DESC NULLS LAST, sid LIMIT 101`,
    locks: `SELECT a.pid AS sid, pg_catalog.floor(EXTRACT(EPOCH FROM
        (pg_catalog.statement_timestamp() - l.waitstart))) AS elapsed,
        b.pid AS blocker, l.locktype AS status
      FROM pg_catalog.pg_stat_activity a
      JOIN pg_catalog.pg_locks l ON l.pid = a.pid AND NOT l.granted
      CROSS JOIN LATERAL pg_catalog.unnest(pg_catalog.pg_blocking_pids(a.pid)) b(pid)
      WHERE ${pgScope} AND a.wait_event_type = 'Lock'
      ORDER BY elapsed DESC NULLS LAST, sid, blocker LIMIT 101`,
  },
} as const;
