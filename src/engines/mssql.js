"use strict";

/**
 * SQL Server adapter (pure JavaScript driver "mssql"/tedious — nothing to install).
 *
 * SQL Server has no "SHOW CREATE", so the structure is scripted from the system catalog: schemas, alias and table
 * types, sequences, tables (columns, types, collations, identity, computed and default values, primary keys, unique
 * and check constraints), indexes (incl. filtered, included columns, columnstore), foreign keys, views, procedures,
 * functions, triggers, synonyms and system-versioned (temporal) tables.
 *
 * Safety: everything on Restore TO happens inside ONE transaction (SQL Server DDL is transactional), so a failure or
 * a cancel rolls back every change — the destination is left exactly as it was.
 *
 * Data: every value travels in a lossless form — text for numbers, dates and strings (styles that keep every digit),
 * raw bytes for binary, spatial and hierarchyid values — is bulk-loaded into a temporary staging table and
 * converted back into the real column type by SQL Server itself (INSERT … SELECT CONVERT(...)).
 */

const sql = require("mssql");

const { AppError } = require("../errors");
const {
  CLEARING_STEP,
  CONNECTING_STEP,
  CancelledError,
  assertTargetNotOlder,
  buildResult,
  connectionError,
  createTracker,
  failureMessage,
  log,
  parseVersion,
  resolveSelection,
  rowBytes,
  secretsOf,
  tableKey,
} = require("./common");

const DATA_STEP = "Copying table data";
const STEPS = [
  CONNECTING_STEP,
  "Reading the source structure",
  CLEARING_STEP,
  "Creating schemas, types and sequences",
  "Creating tables, views and routines",
  DATA_STEP,
  "Creating indexes",
  "Adding constraints and foreign keys",
  "Creating triggers",
  "Setting identity values",
  "Saving the changes (commit)",
];

const BATCH_ROWS = 5000;
const BATCH_BYTES = 16 * 1024 * 1024;

const q = (name) => `[${String(name).replace(/]/g, "]]")}]`;
const qn = (schema, name) => `${q(schema)}.${q(name)}`;
const literal = (text) => `N'${String(text).replace(/'/g, "''")}'`;

// ---------------------------------------------------------------- connection

const describe = (error) => {
  const number = error?.originalError?.info?.number ?? error?.info?.number ?? error?.number;
  const message = String(error?.message || "");
  // "Cannot open database" also says "Login failed", so it is checked first.
  if (number === 4060 || /Cannot open database/i.test(message)) return "that database does not exist on the server, or this login cannot open it. Check DB_NAME.";
  if (number === 18456 || /Login failed/i.test(message)) {
    return "the user name or password is wrong (or SQL Server authentication is turned off for this server). Check DB_USER and DB_PASSWORD.";
  }
  if (/instance/i.test(message) && /(not found|Failed to (connect|get))/i.test(message)) {
    return "the SQL Server instance could not be found. Check DB_INSTANCE, and that the SQL Server Browser service is running (or leave DB_INSTANCE empty and use the port).";
  }
  if (/self[- ]signed|certificate/i.test(message)) return "the TLS certificate was refused. Check Use SSL.";
  return null;
};

const configFor = (credentials, database, { requestTimeout }) => ({
  server: credentials.DB_HOST,
  // With a named instance the port is found through the SQL Server Browser service.
  port: credentials.DB_INSTANCE ? undefined : credentials.DB_PORT,
  user: credentials.DB_USER,
  password: credentials.DB_PASSWORD,
  database: database || "master",
  connectionTimeout: 30_000,
  requestTimeout,
  pool: { max: 2, min: 0, idleTimeoutMillis: 30_000 },
  options: {
    encrypt: Boolean(credentials.DB_SSL),
    // Same as the other engines: TLS encrypts the traffic but the certificate is not checked against a CA.
    trustServerCertificate: true,
    instanceName: credentials.DB_INSTANCE || undefined,
    appName: "db-backup-local",
    enableArithAbort: true,
    useUTC: true,
  },
});

const connect = async (credentials, side, { database = credentials.DB_NAME, requestTimeout = 60_000 } = {}) => {
  const pool = new sql.ConnectionPool(configFor(credentials, database, { requestTimeout }));
  pool.on("error", () => undefined);
  try {
    await pool.connect();
    return pool;
  } catch (error) {
    await pool.close().catch(() => undefined);
    // SQL Server answers "Login failed" both for a wrong password and for a database the login cannot open. If the
    // same login works on master, it is the database.
    if (error?.code === "ELOGIN" && database && database.toLowerCase() !== "master") {
      const probe = new sql.ConnectionPool(configFor(credentials, "master", { requestTimeout: 15_000 }));
      probe.on("error", () => undefined);
      const loginWorks = await probe.connect().then(() => true, () => false);
      await probe.close().catch(() => undefined);
      if (loginWorks) error.number = 4060;
    }
    throw connectionError(error, { side, credentials, engine: "mssql", secrets: secretsOf(credentials), describe });
  }
};

const close = async (pool) => {
  if (pool) await pool.close().catch(() => undefined);
};

/** A request on a pool or a transaction. */
const req = (runner) => new sql.Request(runner);
const rows = async (runner, text) => (await req(runner).query(text)).recordset;
const exec = (runner, text) => req(runner).batch(text);

const serverInfo = async (runner) => {
  const [row] = await rows(
    runner,
    `SELECT CONVERT(nvarchar(128), SERVERPROPERTY('ProductVersion')) AS version,
            CONVERT(nvarchar(128), SERVERPROPERTY('Edition')) AS edition,
            CONVERT(int, SERVERPROPERTY('EngineEdition')) AS engine_edition,
            CONVERT(nvarchar(36), d.service_broker_guid) AS database_guid,
            CONVERT(nvarchar(256), @@SERVERNAME) AS server_name,
            d.snapshot_isolation_state AS snapshot_state
       FROM sys.databases d WHERE d.database_id = DB_ID()`
  );
  return {
    version: row.version,
    major: parseVersion(row.version)?.[0] ?? 0,
    edition: row.edition,
    databaseGuid: row.database_guid,
    serverName: row.server_name,
    snapshot: row.snapshot_state === 1,
  };
};

// ---------------------------------------------------------------- contents & discovery

const contents = async (runner) => {
  const [row] = await rows(
    runner,
    `SELECT (SELECT COUNT(*) FROM sys.tables WHERE is_ms_shipped = 0) AS tables,
            (SELECT COUNT(*) FROM sys.objects WHERE is_ms_shipped = 0 AND parent_object_id = 0
                AND type IN ('U','V','P','FN','IF','TF','SN','SO','PC','FS','FT','X'))
          + (SELECT COUNT(*) FROM sys.types WHERE is_user_defined = 1)
          + (SELECT COUNT(*) FROM sys.triggers WHERE parent_class = 0 AND is_ms_shipped = 0) AS objects`
  );
  return { tables: Number(row.tables), objects: Number(row.objects) };
};

const errorFor = (error, credentials) => failureMessage(error, { secrets: secretsOf(credentials), engine: "mssql", touched: false });

const test = async ({ side, credentials }) => {
  const pool = await connect(credentials, side);
  try {
    const info = await serverInfo(pool);
    const found = await contents(pool);
    return { side, database: credentials.DB_NAME, server_version: info.version, tables: found.tables, objects: found.objects, empty: found.objects === 0 };
  } catch (error) {
    throw errorFor(error, credentials);
  } finally {
    await close(pool);
  }
};

const listDatabases = async ({ side, credentials }) => {
  const pool = await connect(credentials, side, { database: credentials.DB_NAME || "master" });
  try {
    const info = await serverInfo(pool);
    const list = await rows(
      pool,
      `SELECT d.name, SUM(CAST(f.size AS bigint)) * 8192 AS size_bytes
         FROM sys.databases d LEFT JOIN sys.master_files f ON f.database_id = d.database_id AND f.type = 0
        WHERE d.database_id > 4 AND d.state = 0 AND HAS_DBACCESS(d.name) = 1
        GROUP BY d.name ORDER BY d.name`
    ).catch(() =>
      rows(pool, `SELECT name, NULL AS size_bytes FROM sys.databases WHERE database_id > 4 AND state = 0 AND HAS_DBACCESS(name) = 1 ORDER BY name`)
    );
    return {
      server_version: info.version,
      databases: list.map((row) => ({ name: row.name, size_bytes: row.size_bytes === null ? null : Number(row.size_bytes) })),
    };
  } catch (error) {
    throw errorFor(error, credentials);
  } finally {
    await close(pool);
  }
};

const foreignKeyEdges = async (runner) => {
  const list = await rows(
    runner,
    `SELECT DISTINCT OBJECT_SCHEMA_NAME(parent_object_id) AS [schema], OBJECT_NAME(parent_object_id) AS name,
            OBJECT_SCHEMA_NAME(referenced_object_id) AS ref_schema, OBJECT_NAME(referenced_object_id) AS ref_name
       FROM sys.foreign_keys WHERE parent_object_id <> referenced_object_id`
  );
  const references = new Map();
  for (const row of list) {
    const key = tableKey(row.schema, row.name);
    if (!references.has(key)) references.set(key, []);
    references.get(key).push({ schema: row.ref_schema, name: row.ref_name });
  }
  return references;
};

const readTableList = async (runner) => {
  const references = await foreignKeyEdges(runner);
  const list = await rows(
    runner,
    `SELECT SCHEMA_NAME(t.schema_id) AS [schema], t.name,
            (SELECT SUM(p.rows) FROM sys.partitions p WHERE p.object_id = t.object_id AND p.index_id IN (0, 1)) AS estimated_rows,
            (SELECT SUM(a.total_pages) * 8192 FROM sys.partitions p JOIN sys.allocation_units a ON a.container_id = p.partition_id
              WHERE p.object_id = t.object_id) AS total_bytes
       FROM sys.tables t WHERE t.is_ms_shipped = 0 ORDER BY 1, 2`
  );
  return list.map((row) => ({
    schema: row.schema,
    name: row.name,
    estimated_rows: Number(row.estimated_rows || 0),
    total_bytes: Number(row.total_bytes || 0),
    references: references.get(tableKey(row.schema, row.name)) || [],
  }));
};

const listTables = async (credentials) => {
  const pool = await connect(credentials, "from");
  try {
    const info = await serverInfo(pool);
    const tables = await readTableList(pool);
    return {
      database: credentials.DB_NAME,
      server_version: info.version,
      tables,
      total_tables: tables.length,
      total_bytes: tables.reduce((sum, table) => sum + table.total_bytes, 0),
      estimated_rows: tables.reduce((sum, table) => sum + table.estimated_rows, 0),
    };
  } catch (error) {
    throw errorFor(error, credentials);
  } finally {
    await close(pool);
  }
};

// ---------------------------------------------------------------- types

const CHAR_TYPES = new Set(["char", "varchar", "text", "nchar", "nvarchar", "ntext"]);
/**
 * How each base type is read and written back losslessly.
 *   kind "text": read as nvarchar(max) (CONVERT style "out" keeps every digit), written back with CONVERT (style "in").
 *   kind "bin":  read as varbinary(max) (the exact bytes), written back with CONVERT.
 */
const TRANSPORT = {
  bigint: { kind: "text" },
  int: { kind: "text" },
  smallint: { kind: "text" },
  tinyint: { kind: "text" },
  bit: { kind: "text" },
  decimal: { kind: "text" },
  numeric: { kind: "text" },
  money: { kind: "text", out: 2 },
  smallmoney: { kind: "text", out: 2 },
  // Style 3 = every significant digit (17 for float, 9 for real), so the value reads back bit-for-bit.
  float: { kind: "text", out: 3 },
  real: { kind: "text", out: 3 },
  date: { kind: "text", out: 23, in: 23 },
  time: { kind: "text" },
  datetime2: { kind: "text", out: 121, in: 121 },
  datetimeoffset: { kind: "text" },
  datetime: { kind: "text", out: 121, in: 121 },
  smalldatetime: { kind: "text", out: 120, in: 120 },
  char: { kind: "text" },
  varchar: { kind: "text" },
  text: { kind: "text" },
  nchar: { kind: "text" },
  nvarchar: { kind: "text" },
  ntext: { kind: "text" },
  xml: { kind: "text" },
  json: { kind: "text" },
  uniqueidentifier: { kind: "text" },
  binary: { kind: "bin" },
  varbinary: { kind: "bin" },
  image: { kind: "bin" },
  hierarchyid: { kind: "bin" },
  geometry: { kind: "bin" },
  geography: { kind: "bin" },
};

/** The type with its length/precision, e.g. nvarchar(50), decimal(18,2), datetime2(3), varbinary(max). */
const baseTypeSql = (name, { max_length: length, precision, scale }) => {
  switch (name) {
    case "char":
    case "varchar":
    case "binary":
    case "varbinary":
      return `${name}(${length === -1 ? "max" : length})`;
    case "nchar":
    case "nvarchar":
      return `${name}(${length === -1 ? "max" : length / 2})`;
    case "decimal":
    case "numeric":
      return `${name}(${precision},${scale})`;
    case "datetime2":
    case "time":
    case "datetimeoffset":
      return `${name}(${scale})`;
    case "float":
      return `float(${precision})`;
    default:
      return name;
  }
};

const declaredType = (column) =>
  column.is_user_defined ? qn(column.type_schema, column.type_name) : baseTypeSql(column.type_name, column);

const columnDefinition = (column, { forTableType = false } = {}) => {
  if (column.is_computed) {
    return `${q(column.name)} AS ${column.computed_definition}${column.is_persisted ? " PERSISTED" : ""}${column.is_persisted && !column.is_nullable ? " NOT NULL" : ""}`;
  }
  const parts = [q(column.name)];
  if (column.generated_always_type === 1 || column.generated_always_type === 2) {
    // Period columns of a temporal table: plain columns while the data is loaded; the period is added afterwards.
    parts.push(baseTypeSql(column.base_type, column), "NOT NULL");
    return parts.join(" ");
  }
  parts.push(declaredType(column));
  if (column.collation_name && CHAR_TYPES.has(column.base_type) && !column.is_user_defined) parts.push(`COLLATE ${column.collation_name}`);
  if (column.is_sparse) parts.push("SPARSE");
  if (column.is_rowguidcol) parts.push("ROWGUIDCOL");
  if (column.is_identity) parts.push(`IDENTITY(${column.seed_value}, ${column.increment_value})${column.identity_nfr ? " NOT FOR REPLICATION" : ""}`);
  parts.push(column.is_nullable ? "NULL" : "NOT NULL");
  if (column.default_definition) {
    parts.push(`${column.default_system_named || forTableType ? "" : `CONSTRAINT ${q(column.default_name)} `}DEFAULT ${column.default_definition}`);
  }
  return parts.join(" ");
};

// ---------------------------------------------------------------- reading the plan

const unsupported = (what, names) =>
  new AppError(
    `Backup FROM uses ${what}, which this tool cannot copy: ${names.slice(0, 10).join(", ")}${names.length > 10 ? " …" : ""}. ` +
      "Use SQL Server's own backup (BACKUP DATABASE / RESTORE) for this database.",
    422
  );

const readPlan = async (source, info, tracker) => {
  const v2016 = info.major >= 13;
  const v2017 = info.major >= 14;
  const v2022 = info.major >= 16;

  tracker.object = "tables";
  const tableRows = await rows(
    source,
    `SELECT t.object_id, SCHEMA_NAME(t.schema_id) AS [schema], t.name, t.is_memory_optimized, t.is_filetable,
            ${v2016 ? "t.temporal_type, t.history_table_id, t.is_external" : "0 AS temporal_type, NULL AS history_table_id, 0 AS is_external"},
            ${v2017 ? "t.is_node, t.is_edge" : "0 AS is_node, 0 AS is_edge"},
            ${v2022 ? "t.ledger_type" : "0 AS ledger_type"},
            (SELECT SUM(p.rows) FROM sys.partitions p WHERE p.object_id = t.object_id AND p.index_id IN (0, 1)) AS estimated_rows
       FROM sys.tables t WHERE t.is_ms_shipped = 0 ORDER BY 2, 3`
  );
  const refuse = (filter, what) => {
    const bad = tableRows.filter(filter).map((t) => `${t.schema}.${t.name}`);
    if (bad.length > 0) throw unsupported(what, bad);
  };
  refuse((t) => t.is_memory_optimized, "memory-optimized tables");
  refuse((t) => t.is_filetable, "FileTables");
  refuse((t) => t.is_node || t.is_edge, "graph tables");
  refuse((t) => t.ledger_type && t.ledger_type !== 0, "ledger tables");
  const externals = tableRows.filter((t) => t.is_external);
  const tablesRaw = tableRows.filter((t) => !t.is_external);

  const typeTables = await rows(
    source,
    `SELECT tt.type_table_object_id AS object_id, SCHEMA_NAME(tt.schema_id) AS [schema], tt.name, tt.is_memory_optimized
       FROM sys.table_types tt WHERE tt.is_user_defined = 1`
  );
  if (typeTables.some((t) => t.is_memory_optimized)) throw unsupported("memory-optimized table types", typeTables.filter((t) => t.is_memory_optimized).map((t) => `${t.schema}.${t.name}`));

  tracker.object = "columns";
  const columnRows = await rows(
    source,
    `SELECT c.object_id, c.column_id, c.name, c.max_length, c.precision, c.scale, c.is_nullable, c.is_identity, c.is_computed,
            c.is_rowguidcol, c.is_sparse, c.is_filestream, c.collation_name, c.xml_collection_id,
            ${v2016 ? "c.generated_always_type, c.is_hidden" : "0 AS generated_always_type, 0 AS is_hidden"},
            ty.name AS type_name, SCHEMA_NAME(ty.schema_id) AS type_schema, ty.is_user_defined, ty.is_assembly_type,
            CASE WHEN ty.is_user_defined = 1 THEN TYPE_NAME(c.system_type_id) ELSE ty.name END AS base_type,
            CONVERT(nvarchar(40), ic.seed_value) AS seed_value, CONVERT(nvarchar(40), ic.increment_value) AS increment_value,
            CONVERT(nvarchar(40), ic.last_value) AS last_value, ic.is_not_for_replication AS identity_nfr,
            cc.definition AS computed_definition, cc.is_persisted,
            dc.name AS default_name, dc.definition AS default_definition, dc.is_system_named AS default_system_named
       FROM sys.columns c
       JOIN sys.types ty ON ty.user_type_id = c.user_type_id
       LEFT JOIN sys.identity_columns ic ON ic.object_id = c.object_id AND ic.column_id = c.column_id
       LEFT JOIN sys.computed_columns cc ON cc.object_id = c.object_id AND cc.column_id = c.column_id
       LEFT JOIN sys.default_constraints dc ON dc.parent_object_id = c.object_id AND dc.parent_column_id = c.column_id
      WHERE c.object_id IN (SELECT object_id FROM sys.tables WHERE is_ms_shipped = 0)
         OR c.object_id IN (SELECT type_table_object_id FROM sys.table_types WHERE is_user_defined = 1)
      ORDER BY c.object_id, c.column_id`
  );
  const columnsOf = new Map();
  for (const column of columnRows) {
    if (!columnsOf.has(column.object_id)) columnsOf.set(column.object_id, []);
    columnsOf.get(column.object_id).push(column);
  }
  const nameOfObject = new Map([...tablesRaw, ...typeTables].map((t) => [t.object_id, `${t.schema}.${t.name}`]));
  const problems = { variant: [], filestream: [], typedXml: [], clr: [], unknown: [] };
  for (const column of columnRows) {
    const where = `${nameOfObject.get(column.object_id) ?? "?"}.${column.name}`;
    if (column.is_computed) continue;
    if (column.base_type === "sql_variant") problems.variant.push(where);
    else if (column.is_filestream) problems.filestream.push(where);
    else if (column.xml_collection_id) problems.typedXml.push(where);
    else if (column.is_assembly_type && column.is_user_defined) problems.clr.push(where);
    else if (!TRANSPORT[column.base_type] && column.base_type !== "timestamp") problems.unknown.push(`${where} (${column.base_type})`);
  }
  if (problems.variant.length) throw unsupported("sql_variant columns", problems.variant);
  if (problems.filestream.length) throw unsupported("FILESTREAM columns", problems.filestream);
  if (problems.typedXml.length) throw unsupported("typed XML columns (XML schema collections)", problems.typedXml);
  if (problems.clr.length) throw unsupported("CLR user-defined type columns", problems.clr);
  if (problems.unknown.length) throw unsupported("column types", problems.unknown);

  tracker.object = "keys and indexes";
  const indexColumns = await rows(
    source,
    `SELECT ic.object_id, ic.index_id, COL_NAME(ic.object_id, ic.column_id) AS name, ic.key_ordinal, ic.is_descending_key, ic.is_included_column, ic.index_column_id
       FROM sys.index_columns ic JOIN sys.objects o ON o.object_id = ic.object_id
      WHERE o.is_ms_shipped = 0 OR o.type = 'TT'
      ORDER BY ic.object_id, ic.index_id, ic.key_ordinal, ic.index_column_id`
  );
  const columnsOfIndex = new Map();
  for (const column of indexColumns) {
    const key = `${column.object_id}:${column.index_id}`;
    if (!columnsOfIndex.has(key)) columnsOfIndex.set(key, []);
    columnsOfIndex.get(key).push(column);
  }
  const keyList = (objectId, indexId) =>
    (columnsOfIndex.get(`${objectId}:${indexId}`) || [])
      .filter((c) => !c.is_included_column && c.key_ordinal > 0)
      .map((c) => `${q(c.name)}${c.is_descending_key ? " DESC" : " ASC"}`)
      .join(", ");
  const includedList = (objectId, indexId) =>
    (columnsOfIndex.get(`${objectId}:${indexId}`) || []).filter((c) => c.is_included_column).map((c) => q(c.name));

  const keyConstraints = await rows(
    source,
    `SELECT kc.parent_object_id, kc.name, RTRIM(kc.type) AS type, kc.is_system_named, i.index_id, i.type AS index_type, i.ignore_dup_key
       FROM sys.key_constraints kc JOIN sys.indexes i ON i.object_id = kc.parent_object_id AND i.index_id = kc.unique_index_id`
  );
  const checkConstraints = await rows(
    source,
    `SELECT cc.parent_object_id, cc.name, cc.definition, cc.is_disabled, cc.is_not_trusted, cc.is_system_named, cc.is_not_for_replication
       FROM sys.check_constraints cc`
  );
  const keysOf = (objectId, { forTableType }) =>
    keyConstraints
      .filter((k) => k.parent_object_id === objectId)
      .map((k) => {
        const name = k.is_system_named || forTableType ? "" : `CONSTRAINT ${q(k.name)} `;
        const kind = k.type === "PK" ? "PRIMARY KEY" : "UNIQUE";
        const clustering = k.index_type === 1 ? "CLUSTERED" : "NONCLUSTERED";
        return `${name}${kind} ${clustering} (${keyList(objectId, k.index_id)})${k.ignore_dup_key ? " WITH (IGNORE_DUP_KEY = ON)" : ""}`;
      });

  // Table types (used by procedures' table-valued parameters).
  const tableTypes = typeTables.map((tt) => {
    const columns = (columnsOf.get(tt.object_id) || []).map((c) => columnDefinition(c, { forTableType: true }));
    const checks = checkConstraints.filter((c) => c.parent_object_id === tt.object_id).map((c) => `CHECK ${c.definition}`);
    return `CREATE TYPE ${qn(tt.schema, tt.name)} AS TABLE (\n  ${[...columns, ...keysOf(tt.object_id, { forTableType: true }), ...checks].join(",\n  ")}\n)`;
  });

  tracker.object = "periods";
  const periods = v2016
    ? await rows(source, `SELECT object_id, COL_NAME(object_id, start_column_id) AS start_col, COL_NAME(object_id, end_column_id) AS end_col FROM sys.periods`)
    : [];
  const periodOf = new Map(periods.map((p) => [p.object_id, p]));
  const byId = new Map(tablesRaw.map((t) => [t.object_id, t]));

  const tables = tablesRaw.map((t) => {
    const columns = columnsOf.get(t.object_id) || [];
    const copyColumns = columns.filter((c) => !c.is_computed && c.base_type !== "timestamp");
    const definition = [...columns.map((c) => columnDefinition(c)), ...keysOf(t.object_id, { forTableType: false })];
    const identity = columns.find((c) => c.is_identity);
    const period = periodOf.get(t.object_id);
    const history = t.temporal_type === 2 && t.history_table_id ? byId.get(t.history_table_id) : null;
    return {
      object_id: t.object_id,
      schema: t.schema,
      name: t.name,
      estimated_rows: Number(t.estimated_rows || 0),
      create: `CREATE TABLE ${qn(t.schema, t.name)} (\n  ${definition.join(",\n  ")}\n)`,
      copyColumns,
      identity: identity ? { column: identity.name, last: identity.last_value, increment: identity.increment_value, inCopy: copyColumns.includes(identity) } : null,
      temporal:
        t.temporal_type === 2 && period
          ? {
              start: period.start_col,
              end: period.end_col,
              hidden: columns.filter((c) => c.is_hidden && (c.name === period.start_col || c.name === period.end_col)).map((c) => c.name),
              history: history ? qn(history.schema, history.name) : null,
            }
          : null,
    };
  });
  const tableById = new Map(tables.map((t) => [t.object_id, t]));

  // Indexes that are not primary keys / unique constraints.
  const indexRows = await rows(
    source,
    `SELECT i.object_id, i.index_id, i.name, i.type, i.is_unique, i.filter_definition, i.is_disabled, i.ignore_dup_key,
            SCHEMA_NAME(o.schema_id) AS [schema], o.name AS object_name
       FROM sys.indexes i JOIN sys.objects o ON o.object_id = i.object_id
      WHERE o.is_ms_shipped = 0 AND o.type IN ('U', 'V') AND i.is_primary_key = 0 AND i.is_unique_constraint = 0
        AND i.is_hypothetical = 0 AND i.type > 0`
  );
  const skippedIndexes = indexRows.filter((i) => ![1, 2, 5, 6].includes(i.type));
  const indexes = indexRows
    .filter((i) => [1, 2, 5, 6].includes(i.type))
    .sort((a, b) => a.type - b.type || a.index_id - b.index_id) // clustered first
    .map((i) => {
      const target = qn(i.schema, i.object_name);
      let statement;
      if (i.type === 5) statement = `CREATE CLUSTERED COLUMNSTORE INDEX ${q(i.name)} ON ${target}`;
      else if (i.type === 6) {
        const cols = (columnsOfIndex.get(`${i.object_id}:${i.index_id}`) || []).map((c) => q(c.name)).join(", ");
        statement = `CREATE NONCLUSTERED COLUMNSTORE INDEX ${q(i.name)} ON ${target} (${cols})`;
      } else {
        const included = includedList(i.object_id, i.index_id);
        statement =
          `CREATE ${i.is_unique ? "UNIQUE " : ""}${i.type === 1 ? "CLUSTERED" : "NONCLUSTERED"} INDEX ${q(i.name)} ON ${target} (${keyList(i.object_id, i.index_id)})` +
          (included.length ? ` INCLUDE (${included.join(", ")})` : "") +
          (i.filter_definition ? ` WHERE ${i.filter_definition}` : "") +
          (i.ignore_dup_key ? " WITH (IGNORE_DUP_KEY = ON)" : "");
      }
      return { sql: statement, label: `${i.schema}.${i.object_name}.${i.name}`, disable: i.is_disabled ? `ALTER INDEX ${q(i.name)} ON ${target} DISABLE` : null };
    });

  // Check constraints and foreign keys are added after the data.
  const constraints = [];
  for (const c of checkConstraints.filter((c) => tableById.has(c.parent_object_id))) {
    const t = tableById.get(c.parent_object_id);
    const target = qn(t.schema, t.name);
    const name = c.is_system_named ? "" : `CONSTRAINT ${q(c.name)} `;
    const trusted = !c.is_not_trusted && !c.is_disabled;
    constraints.push({ label: `${t.schema}.${t.name}.${c.name}`, sql: `ALTER TABLE ${target} WITH ${trusted ? "CHECK" : "NOCHECK"} ADD ${name}CHECK${c.is_not_for_replication ? " NOT FOR REPLICATION" : ""} ${c.definition}` });
    if (c.is_disabled && !c.is_system_named) constraints.push({ label: c.name, sql: `ALTER TABLE ${target} NOCHECK CONSTRAINT ${q(c.name)}` });
  }
  const fkRows = await rows(
    source,
    `SELECT fk.object_id, fk.parent_object_id, fk.referenced_object_id, fk.name, fk.is_disabled, fk.is_not_trusted, fk.is_not_for_replication,
            fk.delete_referential_action_desc AS on_delete, fk.update_referential_action_desc AS on_update, fk.is_system_named
       FROM sys.foreign_keys fk`
  );
  const fkColumns = await rows(
    source,
    `SELECT constraint_object_id, constraint_column_id, COL_NAME(parent_object_id, parent_column_id) AS col,
            COL_NAME(referenced_object_id, referenced_column_id) AS ref_col
       FROM sys.foreign_key_columns ORDER BY constraint_object_id, constraint_column_id`
  );
  const action = (desc) => String(desc).replace(/_/g, " ");
  let foreignKeys = 0;
  for (const fk of fkRows) {
    const t = tableById.get(fk.parent_object_id);
    const r = tableById.get(fk.referenced_object_id);
    if (!t || !r) continue;
    const cols = fkColumns.filter((c) => c.constraint_object_id === fk.object_id);
    const target = qn(t.schema, t.name);
    const trusted = !fk.is_not_trusted && !fk.is_disabled;
    constraints.push({
      label: `${t.schema}.${t.name}.${fk.name}`,
      sql:
        `ALTER TABLE ${target} WITH ${trusted ? "CHECK" : "NOCHECK"} ADD ${fk.is_system_named ? "" : `CONSTRAINT ${q(fk.name)} `}FOREIGN KEY (${cols.map((c) => q(c.col)).join(", ")}) ` +
        `REFERENCES ${qn(r.schema, r.name)} (${cols.map((c) => q(c.ref_col)).join(", ")}) ON DELETE ${action(fk.on_delete)} ON UPDATE ${action(fk.on_update)}` +
        (fk.is_not_for_replication ? " NOT FOR REPLICATION" : ""),
    });
    if (fk.is_disabled && !fk.is_system_named) constraints.push({ label: fk.name, sql: `ALTER TABLE ${target} NOCHECK CONSTRAINT ${q(fk.name)}` });
    foreignKeys += 1;
  }

  // Temporal tables: add the period and turn system versioning back on (after the data and constraints).
  const temporal = [];
  for (const t of tables.filter((x) => x.temporal)) {
    const target = qn(t.schema, t.name);
    temporal.push({ label: `${t.schema}.${t.name}`, sql: `ALTER TABLE ${target} ADD PERIOD FOR SYSTEM_TIME (${q(t.temporal.start)}, ${q(t.temporal.end)})` });
    for (const column of t.temporal.hidden) temporal.push({ label: `${t.schema}.${t.name}`, sql: `ALTER TABLE ${target} ALTER COLUMN ${q(column)} ADD HIDDEN` });
    temporal.push({
      label: `${t.schema}.${t.name}`,
      sql: `ALTER TABLE ${target} SET (SYSTEM_VERSIONING = ON (${t.temporal.history ? `HISTORY_TABLE = ${t.temporal.history}, ` : ""}DATA_CONSISTENCY_CHECK = ON))`,
    });
  }

  tracker.object = "schemas and types";
  const schemas = (await rows(source, `SELECT name FROM sys.schemas WHERE schema_id BETWEEN 5 AND 16383 ORDER BY name`)).map((row) => row.name);
  const aliasTypes = (
    await rows(
      source,
      `SELECT SCHEMA_NAME(schema_id) AS [schema], name, TYPE_NAME(system_type_id) AS base_type, max_length, precision, scale, is_nullable
         FROM sys.types WHERE is_user_defined = 1 AND is_table_type = 0 AND is_assembly_type = 0`
    )
  ).map((t) => `CREATE TYPE ${qn(t.schema, t.name)} FROM ${baseTypeSql(t.base_type, t)} ${t.is_nullable ? "NULL" : "NOT NULL"}`);
  if ((await rows(source, `SELECT COUNT(*) AS n FROM sys.types WHERE is_user_defined = 1 AND is_assembly_type = 1`))[0].n > 0) {
    throw unsupported("CLR user-defined types", ["(CLR assemblies)"]);
  }

  const sequenceRows = await rows(
    source,
    `SELECT SCHEMA_NAME(s.schema_id) AS [schema], s.name, TYPE_NAME(s.user_type_id) AS type_name, TYPE_NAME(s.system_type_id) AS base_type,
            s.precision, s.scale, s.is_cycling, s.is_cached, s.cache_size,
            CONVERT(nvarchar(40), s.start_value) AS start_value, CONVERT(nvarchar(40), s.increment) AS increment,
            CONVERT(nvarchar(40), s.minimum_value) AS minimum_value, CONVERT(nvarchar(40), s.maximum_value) AS maximum_value,
            CONVERT(nvarchar(40), s.current_value) AS current_value,
            ${v2017 ? "CONVERT(nvarchar(40), s.last_used_value)" : "NULL"} AS last_used_value, s.is_exhausted
       FROM sys.sequences s`
  );
  const sequences = sequenceRows.map((s) => {
    const used = v2017 ? s.last_used_value !== null : s.current_value !== s.start_value;
    let start = s.start_value;
    if (used && !s.is_exhausted) {
      const next = BigInt(s.current_value) + BigInt(s.increment);
      const inRange = next >= BigInt(s.minimum_value) && next <= BigInt(s.maximum_value);
      start = inRange ? next.toString() : s.is_cycling ? (BigInt(s.increment) > 0n ? s.minimum_value : s.maximum_value) : s.current_value;
    } else if (s.is_exhausted) start = s.current_value;
    const type = s.type_name === s.base_type ? baseTypeSql(s.base_type, s) : qn(s.schema, s.type_name);
    return (
      `CREATE SEQUENCE ${qn(s.schema, s.name)} AS ${type} START WITH ${start} INCREMENT BY ${s.increment} ` +
      `MINVALUE ${s.minimum_value} MAXVALUE ${s.maximum_value} ${s.is_cycling ? "CYCLE" : "NO CYCLE"} ` +
      (s.is_cached ? (s.cache_size ? `CACHE ${s.cache_size}` : "CACHE") : "NO CACHE")
    );
  });

  tracker.object = "views and routines";
  const moduleRows = await rows(
    source,
    `SELECT o.object_id, SCHEMA_NAME(o.schema_id) AS [schema], o.name, RTRIM(o.type) AS type, o.parent_object_id, m.definition,
            m.uses_ansi_nulls, m.uses_quoted_identifier, tr.is_disabled AS trigger_disabled
       FROM sys.sql_modules m JOIN sys.objects o ON o.object_id = m.object_id
       LEFT JOIN sys.triggers tr ON tr.object_id = o.object_id
      WHERE o.is_ms_shipped = 0 AND o.type IN ('V', 'P', 'FN', 'IF', 'TF', 'TR')
      ORDER BY o.object_id`
  );
  const encrypted = moduleRows.filter((m) => m.definition === null).map((m) => `${m.schema}.${m.name}`);
  if (encrypted.length) throw unsupported("encrypted views/procedures/functions/triggers (WITH ENCRYPTION)", encrypted);
  const moduleOf = (m) => ({ id: m.object_id, label: `${m.schema}.${m.name}`, sql: m.definition.trim(), ansiNulls: m.uses_ansi_nulls, quotedIdentifier: m.uses_quoted_identifier });
  const functions = moduleRows.filter((m) => ["FN", "IF", "TF"].includes(m.type)).map(moduleOf);
  const views = moduleRows.filter((m) => m.type === "V").map(moduleOf);
  const procedures = moduleRows.filter((m) => m.type === "P").map(moduleOf);
  const triggers = [];
  for (const m of moduleRows.filter((x) => x.type === "TR")) {
    triggers.push(moduleOf(m));
    if (m.trigger_disabled) {
      const parent = await rows(source, `SELECT OBJECT_SCHEMA_NAME(${Number(m.parent_object_id)}) AS s, OBJECT_NAME(${Number(m.parent_object_id)}) AS n`);
      triggers.push({ label: `${m.schema}.${m.name}`, sql: `DISABLE TRIGGER ${qn(m.schema, m.name)} ON ${qn(parent[0].s, parent[0].n)}` });
    }
  }
  const synonyms = (await rows(source, `SELECT SCHEMA_NAME(schema_id) AS [schema], name, base_object_name FROM sys.synonyms`)).map((s) => ({
    label: `${s.schema}.${s.name}`,
    sql: `CREATE SYNONYM ${qn(s.schema, s.name)} FOR ${s.base_object_name}`,
  }));
  const databaseTriggers = (await rows(source, `SELECT COUNT(*) AS n FROM sys.triggers WHERE parent_class = 0 AND is_ms_shipped = 0`))[0].n;

  const notes = ["Logins, users, roles and permissions are not copied — they belong to the server, not the database."];
  if (skippedIndexes.length) notes.push(`${skippedIndexes.length} XML/spatial/hash index(es) were not copied — recreate them if needed: ${skippedIndexes.slice(0, 5).map((i) => i.name).join(", ")}.`);
  if (externals.length) notes.push(`External tables were not copied: ${externals.slice(0, 5).map((t) => `${t.schema}.${t.name}`).join(", ")}.`);
  if (databaseTriggers > 0) notes.push(`${databaseTriggers} database-level (DDL) trigger(s) were not copied.`);
  if (columnRows.some((c) => c.base_type === "timestamp" && !c.is_computed)) notes.push("rowversion (timestamp) columns get new values — SQL Server always generates them.");

  // Creation order: every object after the objects it references (tables ↔ functions ↔ views), so no CREATE fails.
  const dependencies = await rows(
    source,
    `SELECT DISTINCT referencing_id, referenced_id FROM sys.sql_expression_dependencies
      WHERE referenced_id IS NOT NULL AND referencing_id <> referenced_id`
  );
  const creatable = [
    ...tables.map((t) => ({ id: t.object_id, label: `${t.schema}.${t.name}`, sql: t.create })),
    ...functions,
    ...views,
    ...procedures,
  ];
  const ids = new Set(creatable.map((item) => item.id));
  const needs = new Map(creatable.map((item) => [item.id, new Set()]));
  for (const d of dependencies) if (ids.has(d.referencing_id) && ids.has(d.referenced_id)) needs.get(d.referencing_id).add(d.referenced_id);
  const creates = [];
  const placed = new Set();
  let pending = creatable;
  while (pending.length > 0) {
    let ready = pending.filter((item) => [...needs.get(item.id)].every((id) => placed.has(id)));
    if (ready.length === 0) ready = pending; // a cycle: the retry loop sorts it out
    for (const item of ready) {
      creates.push(item);
      placed.add(item.id);
    }
    pending = pending.filter((item) => !placed.has(item.id));
  }
  creates.push(...synonyms);

  const references = await foreignKeyEdges(source);
  for (const t of tables) t.references = references.get(tableKey(t.schema, t.name)) || [];

  return { schemas, aliasTypes, tableTypes, sequences, tables, creates, functions, views, procedures, synonyms, indexes, constraints, temporal, triggers, foreignKeys, notes };
};

// ---------------------------------------------------------------- writing

/** Runs one statement under a savepoint, so a failure (e.g. "not created yet, retry later") does not end the transaction. */
const attempt = async (tx, statement) => {
  await exec(tx, "SAVE TRANSACTION dbbr_step");
  try {
    if (statement.ansiNulls !== undefined) {
      await exec(tx, `SET ANSI_NULLS ${statement.ansiNulls ? "ON" : "OFF"}; SET QUOTED_IDENTIFIER ${statement.quotedIdentifier ? "ON" : "OFF"};`);
    }
    await exec(tx, statement.sql);
  } catch (error) {
    const [state] = await rows(tx, "SELECT XACT_STATE() AS s").catch(() => [{ s: -1 }]);
    if (state.s === 1) await exec(tx, "ROLLBACK TRANSACTION dbbr_step");
    else error.fatal = true;
    throw error;
  } finally {
    if (statement.ansiNulls !== undefined) await exec(tx, "SET ANSI_NULLS ON; SET QUOTED_IDENTIFIER ON;").catch(() => undefined);
  }
};

/** Runs statements whose order depends on each other: retries the failed ones while each round makes progress. */
const runWithRetries = async (tx, statements, tracker) => {
  let pending = statements;
  while (pending.length > 0) {
    const failed = [];
    for (const statement of pending) {
      tracker.check();
      tracker.object = statement.label;
      try {
        await attempt(tx, statement);
      } catch (error) {
        if (error.fatal) throw error;
        failed.push({ statement, error });
      }
    }
    if (failed.length === pending.length) {
      tracker.object = failed[0].statement.label;
      throw failed[0].error;
    }
    pending = failed.map((failure) => failure.statement);
  }
};

const clearDestination = async (tx, tracker) => {
  for (const trigger of await rows(tx, `SELECT name FROM sys.triggers WHERE parent_class = 0 AND is_ms_shipped = 0`)) {
    tracker.object = trigger.name;
    await exec(tx, `DROP TRIGGER ${q(trigger.name)} ON DATABASE`);
  }
  const temporal = await rows(tx, `SELECT SCHEMA_NAME(schema_id) AS s, name FROM sys.tables WHERE temporal_type = 2`).catch(() => []);
  for (const t of temporal) {
    tracker.object = `${t.s}.${t.name}`;
    await exec(tx, `ALTER TABLE ${qn(t.s, t.name)} SET (SYSTEM_VERSIONING = OFF)`);
  }
  for (const fk of await rows(tx, `SELECT OBJECT_SCHEMA_NAME(parent_object_id) AS s, OBJECT_NAME(parent_object_id) AS t, name FROM sys.foreign_keys`)) {
    tracker.object = fk.name;
    await exec(tx, `ALTER TABLE ${qn(fk.s, fk.t)} DROP CONSTRAINT ${q(fk.name)}`);
  }
  // A DROP that is blocked by a reference aborts the whole transaction in SQL Server, so objects are dropped in
  // dependency order: an object goes only after every object that is schema-bound to it (schema-bound views and
  // functions, computed columns, CHECK and DEFAULT constraints — e.g. a table whose computed column uses a function).
  const objects = await rows(
    tx,
    `SELECT object_id, SCHEMA_NAME(schema_id) AS s, name, RTRIM(type) AS type FROM sys.objects
      WHERE is_ms_shipped = 0 AND parent_object_id = 0 AND type IN ('V', 'P', 'FN', 'IF', 'TF', 'SN', 'U', 'SO')`
  );
  const dependencies = await rows(
    tx,
    `SELECT DISTINCT referencing_id, referenced_id FROM sys.sql_expression_dependencies
      WHERE referenced_id IS NOT NULL AND referencing_id <> referenced_id AND is_schema_bound_reference = 1`
  );
  const order = { SN: 0, P: 1, V: 2, IF: 3, TF: 3, FN: 3, U: 4, SO: 5 };
  const keyword = { V: "VIEW", P: "PROCEDURE", FN: "FUNCTION", IF: "FUNCTION", TF: "FUNCTION", SN: "SYNONYM", U: "TABLE", SO: "SEQUENCE" };
  let remaining = [...objects].sort((a, b) => order[a.type] - order[b.type]);
  while (remaining.length > 0) {
    const alive = new Set(remaining.map((o) => o.object_id));
    const blocked = new Set(dependencies.filter((d) => alive.has(d.referencing_id)).map((d) => d.referenced_id));
    let ready = remaining.filter((o) => !blocked.has(o.object_id));
    if (ready.length === 0) ready = remaining; // a reference cycle: let SQL Server report it
    for (const o of ready) {
      tracker.check();
      tracker.object = `${o.s}.${o.name}`;
      await exec(tx, `DROP ${keyword[o.type]} ${qn(o.s, o.name)}`);
    }
    const dropped = new Set(ready.map((o) => o.object_id));
    remaining = remaining.filter((o) => !dropped.has(o.object_id));
  }
  // Types last: table types were only used by procedures and alias types by columns, all gone now.
  for (const t of await rows(tx, `SELECT SCHEMA_NAME(schema_id) AS s, name FROM sys.types WHERE is_user_defined = 1 ORDER BY is_table_type DESC`)) {
    tracker.object = `${t.s}.${t.name}`;
    await exec(tx, `DROP TYPE ${qn(t.s, t.name)}`);
  }
};

const sourceExpression = (column) => {
  const transport = TRANSPORT[column.base_type];
  const name = q(column.name);
  if (transport.kind === "bin") return `CONVERT(varbinary(max), ${name})`;
  if (column.base_type === "text") return `CONVERT(nvarchar(max), CONVERT(varchar(max), ${name}))`;
  return transport.out === undefined ? `CONVERT(nvarchar(max), ${name})` : `CONVERT(nvarchar(max), ${name}, ${transport.out})`;
};

const targetExpression = (column, index) => {
  const transport = TRANSPORT[column.base_type];
  const value = `s.[c${index}]`;
  // Strings arrive as Unicode and are assigned as-is: SQL Server converts them with the target COLUMN's collation
  // (a CONVERT would use the database's default code page instead).
  if (CHAR_TYPES.has(column.base_type)) return value;
  // image cannot be a CONVERT target: go through varbinary(max).
  const type = { image: "varbinary(max)", text: "varchar(max)", ntext: "nvarchar(max)" }[column.base_type] ?? baseTypeSql(column.base_type, column);
  if (transport.kind === "bin") return `CONVERT(${type}, ${value})`;
  return transport.in === undefined ? `CONVERT(${type}, ${value})` : `CONVERT(${type}, ${value}, ${transport.in})`;
};

/** Streams one table from the source in batches; onBatch(rows) runs with the source paused. */
const streamTable = (source, text, onBatch, signal) =>
  new Promise((resolve, reject) => {
    const request = req(source);
    request.stream = true;
    request.arrayRowMode = true;
    let batch = [];
    let bytes = 0;
    let failed = null;
    let pending = Promise.resolve();
    const flush = () => {
      const current = batch;
      batch = [];
      bytes = 0;
      request.pause();
      pending = pending
        .then(() => onBatch(current))
        .then(
          () => request.resume(),
          (error) => {
            failed = failed || error;
            request.cancel();
            request.resume();
          }
        );
    };
    const onAbort = () => {
      failed = failed || new CancelledError();
      request.cancel();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    request.on("row", (row) => {
      if (failed) return;
      batch.push(row);
      bytes += rowBytes(row);
      if (batch.length >= BATCH_ROWS || bytes >= BATCH_BYTES) flush();
    });
    request.on("error", (error) => {
      failed = failed || error;
    });
    request.on("done", async () => {
      signal?.removeEventListener("abort", onAbort);
      try {
        await pending;
        if (failed) throw failed;
        if (batch.length > 0) await onBatch(batch);
        resolve();
      } catch (error) {
        reject(failed || error);
      }
    });
    request.query(text);
  });

const copyTable = async (source, tx, table, index, { onBytes, signal, tracker }) => {
  const columns = table.copyColumns;
  if (columns.length === 0) return 0;
  const target = qn(table.schema, table.name);
  const stage = `#dbbr_stage_${index}`;
  await exec(tx, `CREATE TABLE ${stage} (${columns.map((c, i) => `[c${i}] ${TRANSPORT[c.base_type].kind === "bin" ? "varbinary(max)" : "nvarchar(max)"} NULL`).join(", ")})`);
  const identityInsert = table.identity?.inCopy;
  if (identityInsert) await exec(tx, `SET IDENTITY_INSERT ${target} ON`);
  const insert =
    `INSERT INTO ${target} WITH (TABLOCK) (${columns.map((c) => q(c.name)).join(", ")}) ` +
    `SELECT ${columns.map((c, i) => targetExpression(c, i)).join(", ")} FROM ${stage} s; TRUNCATE TABLE ${stage};`;
  let total = 0;
  try {
    await streamTable(
      source,
      `SELECT ${columns.map((c, i) => `${sourceExpression(c)} AS [c${i}]`).join(", ")} FROM ${target}`,
      async (batch) => {
        tracker.check();
        const bulk = new sql.Table(stage);
        bulk.create = false;
        columns.forEach((c, i) => bulk.columns.add(`c${i}`, TRANSPORT[c.base_type].kind === "bin" ? sql.VarBinary(sql.MAX) : sql.NVarChar(sql.MAX), { nullable: true }));
        let bytes = 0;
        for (const row of batch) {
          bulk.rows.add(...row);
          bytes += rowBytes(row);
        }
        await req(tx).bulk(bulk);
        await exec(tx, insert);
        total += batch.length;
        onBytes(bytes);
      },
      signal
    );
  } finally {
    if (identityInsert) await exec(tx, `SET IDENTITY_INSERT ${target} OFF`).catch(() => undefined);
    await exec(tx, `DROP TABLE IF EXISTS ${stage}`).catch(() => undefined);
  }
  return total;
};

// ---------------------------------------------------------------- run

const run = async (body, { signal = null, onStep = () => {}, onProgress = () => {}, onTable = () => {}, onBytes = () => {}, onSelection = () => {} } = {}) => {
  const { from, to } = body;
  const secrets = secretsOf(from, to);
  const tracker = createTracker({ onStep, signal });
  const startedAt = new Date();
  const report = (message) => {
    log(`[${from.DB_NAME} → ${to.DB_NAME}] ${message}`);
    onProgress(message);
  };
  let sourcePool = null;
  let destinationPool = null;
  let tx = null;
  let sourceTx = null;
  let touched = false;
  let selection = null;

  try {
    let sourceInfo;
    let destinationInfo;
    await tracker.step(CONNECTING_STEP, async () => {
      report("Connecting to Backup FROM");
      sourcePool = await connect(from, "from", { requestTimeout: 0 });
      report("Connecting to Restore TO");
      destinationPool = await connect(to, "to", { requestTimeout: 0 });
      sourceInfo = await serverInfo(sourcePool);
      destinationInfo = await serverInfo(destinationPool);
    });
    if (sourceInfo.major < 13) {
      throw new AppError(`Backup FROM runs SQL Server ${sourceInfo.version}. SQL Server 2016 (13.x) or newer is needed — older versions are out of support.`, 422);
    }
    assertTargetNotOlder("mssql", sourceInfo.version, destinationInfo.version);
    if (sourceInfo.databaseGuid && sourceInfo.databaseGuid === destinationInfo.databaseGuid) {
      throw new AppError("Backup FROM and Restore TO are the same database. Choose a different destination.", 422);
    }

    tx = new sql.Transaction(destinationPool);
    await tx.begin();
    await exec(tx, "SET XACT_ABORT OFF; SET ANSI_NULLS ON; SET QUOTED_IDENTIFIER ON; SET ANSI_WARNINGS ON; SET ARITHABORT ON;");

    const existing = await contents(tx);
    if (existing.objects > 0 && !body.overwrite_destination) {
      throw new AppError(
        `The Restore TO database "${to.DB_NAME}" is not empty (${existing.tables} tables, ${existing.objects} objects). ` +
          'Everything in it would be replaced. To continue, tick "Overwrite the destination" and run again.',
        409
      );
    }

    // A consistent view of the source when the database allows snapshot isolation.
    let reader = sourcePool;
    if (sourceInfo.snapshot) {
      sourceTx = new sql.Transaction(sourcePool);
      await sourceTx.begin(sql.ISOLATION_LEVEL.SNAPSHOT);
      reader = sourceTx;
    }
    const plan = await tracker.step("Reading the source structure", () => readPlan(reader, sourceInfo, tracker));
    if (!sourceInfo.snapshot) plan.notes.push("Backup FROM does not allow snapshot isolation, so tables were read one after another (not all at the same instant).");
    if (body.mode === "SELECTED") {
      selection = resolveSelection(plan.tables, body.selected_tables);
      onSelection({ data_tables: selection.keys.size, auto_included: selection.autoIncluded });
    }

    if (existing.objects > 0) {
      await tracker.step(CLEARING_STEP, async () => {
        touched = true;
        await clearDestination(tx, tracker);
      });
    }
    touched = true;
    await tracker.step("Creating schemas, types and sequences", async () => {
      for (const schema of plan.schemas) {
        tracker.object = schema;
        await exec(tx, `IF SCHEMA_ID(${literal(schema)}) IS NULL EXEC(${literal(`CREATE SCHEMA ${q(schema)}`)})`);
      }
      await runWithRetries(
        tx,
        [...plan.aliasTypes, ...plan.tableTypes, ...plan.sequences].map((statement) => ({ label: /^CREATE \w+ (\S+)/.exec(statement)?.[1] ?? null, sql: statement })),
        tracker
      );
    });
    await tracker.step("Creating tables, views and routines", () =>
      runWithRetries(tx, plan.creates, tracker)
    );

    const copiedTables = [];
    let totalRows = 0;
    await tracker.step(DATA_STEP, async () => {
      const toCopy = plan.tables.filter((t) => !selection || selection.keys.has(tableKey(t.schema, t.name)));
      let done = 0;
      for (const [index, table] of plan.tables.entries()) {
        const label = `${table.schema}.${table.name}`;
        if (selection && !selection.keys.has(tableKey(table.schema, table.name))) {
          copiedTables.push({ table: label, rows: 0, skipped: true });
          continue;
        }
        tracker.check();
        tracker.object = label;
        onTable({ table: label, index: done, total: toCopy.length, estimated_rows: table.estimated_rows });
        const copied = await copyTable(reader, tx, table, index, { onBytes, signal, tracker });
        table.copied = copied;
        done += 1;
        totalRows += copied;
        copiedTables.push({ table: label, rows: copied, skipped: false });
        report(`Copied ${label} (${copied.toLocaleString("en-US")} rows) — ${done}/${toCopy.length}`);
      }
      onTable({ table: null, index: done, total: toCopy.length, estimated_rows: 0 });
    });
    if (sourceTx) {
      await sourceTx.commit().catch(() => undefined);
      sourceTx = null;
    }

    await tracker.step("Creating indexes", async () => {
      for (const index of plan.indexes) {
        tracker.check();
        tracker.object = index.label;
        await exec(tx, index.sql);
        if (index.disable) await exec(tx, index.disable);
      }
    });
    await tracker.step("Adding constraints and foreign keys", async () => {
      for (const statement of [...plan.constraints, ...plan.temporal]) {
        tracker.check();
        tracker.object = statement.label;
        await exec(tx, statement.sql);
      }
    });
    await tracker.step("Creating triggers", () => runWithRetries(tx, plan.triggers, tracker));
    await tracker.step("Setting identity values", async () => {
      for (const table of plan.tables.filter((t) => t.identity && t.identity.last !== null)) {
        tracker.object = `${table.schema}.${table.name}`;
        // A table that never received a row starts AT the reseed value; one that did continues AFTER it.
        const last = BigInt(table.identity.last);
        const value = table.copied ? last : last + BigInt(table.identity.increment);
        await exec(tx, `DBCC CHECKIDENT (${literal(qn(table.schema, table.name))}, RESEED, ${value}) WITH NO_INFOMSGS`);
      }
    });
    await tracker.step("Saving the changes (commit)", async () => {
      tracker.check();
      await tx.commit();
      tx = null;
    });

    const copied = {
      tables: plan.tables.length,
      rows: totalRows,
      schemas: plan.schemas.length,
      types: plan.aliasTypes.length + plan.tableTypes.length,
      sequences: plan.sequences.length,
      indexes: plan.indexes.length,
      foreign_keys: plan.foreignKeys,
      views: plan.views.length,
      procedures: plan.procedures.length,
      functions: plan.functions.length,
      triggers: plan.triggers.filter((t) => /^\s*CREATE/i.test(t.sql)).length,
      synonyms: plan.synonyms.length,
    };
    return buildResult({
      engine: "mssql",
      body,
      startedAt,
      source: { database: from.DB_NAME, server_version: sourceInfo.version },
      destination: { database: to.DB_NAME, server_version: destinationInfo.version, was_empty: existing.objects === 0, replaced_tables: existing.tables },
      copied,
      items: [
        { label: "Tables", value: copied.tables, primary: true },
        { label: "Rows", value: copied.rows, primary: true },
        { label: "Schemas", value: copied.schemas },
        { label: "Indexes", value: copied.indexes },
        { label: "Relationships", value: copied.foreign_keys },
        { label: "Views", value: copied.views },
        { label: "Procedures", value: copied.procedures },
        { label: "Functions", value: copied.functions },
        { label: "Triggers", value: copied.triggers },
        { label: "Sequences", value: copied.sequences },
        { label: "Types", value: copied.types },
        { label: "Synonyms", value: copied.synonyms },
      ],
      tables: copiedTables,
      steps: tracker.steps,
      selection,
      notes: plan.notes,
    });
  } catch (rawError) {
    if (tx) await tx.rollback().catch(() => undefined);
    throw failureMessage(tracker.wrap(rawError), { secrets, engine: "mssql", touched, signal });
  } finally {
    if (sourceTx) await sourceTx.rollback().catch(() => undefined);
    await close(sourcePool);
    await close(destinationPool);
  }
};

module.exports = { STEPS, dataStep: DATA_STEP, listDatabases, listTables, run, test };
