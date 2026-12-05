"use strict";

/**
 * Oracle adapter (node-oracledb in Thin mode — pure JavaScript, no Oracle Client to install).
 *
 * In Oracle the thing that is copied is a SCHEMA (DB_NAME; defaults to the login user's own schema), on the database
 * service DB_SERVICE. The structure comes from Oracle itself (DBMS_METADATA): tables (columns, defaults, identity and
 * virtual columns, check / primary / unique constraints, partitions), sequences, indexes, foreign keys, views,
 * materialized views, procedures, functions, packages, object types, triggers, synonyms and comments — with the schema
 * name remapped when Backup FROM and Restore TO use different schemas.
 *
 * Safety: Oracle commits every DDL statement immediately, so a failed or cancelled run cannot be rolled back: Restore TO
 * may be partly restored and the message says so (run it again with Overwrite to finish).
 */

const oracledb = require("oracledb");

const { AppError } = require("../errors");
const {
  CLEARING_STEP,
  CONNECTING_STEP,
  assertTargetNotOlder,
  buildResult,
  connectionError,
  createTracker,
  failureMessage,
  log,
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
  "Creating sequences, types and tables",
  DATA_STEP,
  "Creating indexes",
  "Adding foreign keys (relationships)",
  "Creating views and code (procedures, functions, packages)",
  "Creating triggers",
  "Setting identity values",
];

const BATCH_ROWS = 2000;
const LOB_BATCH_ROWS = 200;

const q = (name) => `"${String(name).replace(/"/g, '""')}"`;
const qn = (schema, name) => `${q(schema)}.${q(name)}`;
const schemaOf = (credentials) => String(credentials.DB_NAME || credentials.DB_USER).toUpperCase();

// ---------------------------------------------------------------- connection

const describe = (error) => {
  const message = String(error?.message || "");
  if (/ORA-01017/.test(message)) return "the user name or password is wrong. Check DB_USER and DB_PASSWORD.";
  if (/ORA-28000/.test(message)) return "this account is locked. Ask the database administrator to unlock it.";
  if (/ORA-28001/.test(message)) return "the password has expired. Change it, then try again.";
  if (/ORA-12514|NJS-518|service .* is not registered|cannot connect to database\. Service/i.test(message)) {
    return "the service name was not found on that listener. Check DB_SERVICE (for example FREEPDB1 or ORCLPDB1).";
  }
  if (/ORA-12541|NJS-503|ECONNREFUSED/i.test(message)) return "nothing is listening on that host and port. Check DB_HOST and DB_PORT, and that Oracle is running.";
  if (/NJS-116|NJS-138|password verifier type/i.test(message)) {
    return "this database uses an old password format that Thin mode cannot read. Ask the administrator to reset the password (12c verifier).";
  }
  return null;
};

const connectString = (credentials) =>
  credentials.DB_SSL
    ? `tcps://${credentials.DB_HOST}:${credentials.DB_PORT}/${credentials.DB_SERVICE}?ssl_server_dn_match=false`
    : `${credentials.DB_HOST}:${credentials.DB_PORT}/${credentials.DB_SERVICE}`;

const connect = async (credentials, side) => {
  try {
    const connection = await oracledb.getConnection({
      user: credentials.DB_USER,
      password: credentials.DB_PASSWORD,
      connectString: connectString(credentials),
      connectTimeout: 30,
    });
    connection.callTimeout = 0;
    // Fixed formats so values travel as exact text, whatever the server's defaults are.
    await connection.execute(
      `ALTER SESSION SET NLS_NUMERIC_CHARACTERS = '.,' TIME_ZONE = '+00:00' NLS_DATE_FORMAT = 'SYYYY-MM-DD HH24:MI:SS' ` +
        `NLS_TIMESTAMP_FORMAT = 'SYYYY-MM-DD HH24:MI:SS.FF9' NLS_TIMESTAMP_TZ_FORMAT = 'SYYYY-MM-DD HH24:MI:SS.FF9 TZR'`
    );
    return connection;
  } catch (error) {
    throw connectionError(error, { side, credentials, engine: "oracle", secrets: secretsOf(credentials), describe });
  }
};

const close = async (connection) => {
  if (connection) await connection.close().catch(() => undefined);
};

const all = async (connection, text, binds = {}, options = {}) => (await connection.execute(text, binds, { outFormat: oracledb.OUT_FORMAT_OBJECT, ...options })).rows;

const serverInfo = async (connection) => {
  const [row] = await all(
    connection,
    `SELECT (SELECT MAX(version) FROM product_component_version WHERE product LIKE 'Oracle%') AS version,
            SYS_CONTEXT('USERENV', 'DB_UNIQUE_NAME') AS db_name, SYS_CONTEXT('USERENV', 'CON_NAME') AS con_name,
            SYS_CONTEXT('USERENV', 'SESSION_USER') AS session_user FROM dual`
  );
  let version = row.VERSION;
  try {
    const [full] = await all(connection, `SELECT MAX(version_full) AS v FROM product_component_version WHERE product LIKE 'Oracle%'`);
    if (full?.V) version = full.V;
  } catch {
    /* version_full exists from 18c */
  }
  return { version, identity: `${row.DB_NAME}/${row.CON_NAME}`, sessionUser: row.SESSION_USER };
};

const assertSchemaExists = async (connection, schema, side) => {
  const found = await all(connection, `SELECT username FROM all_users WHERE username = :s`, { s: schema });
  if (found.length === 0) {
    throw new AppError(
      `The ${side === "to" ? "Restore TO" : "Backup FROM"} schema "${schema}" does not exist (or this login cannot see it). ` +
        (side === "to" ? "Create the user/schema first, or leave the schema empty to use the login's own schema." : "Check the schema name."),
      400
    );
  }
};

// ---------------------------------------------------------------- contents & discovery

const TOP_LEVEL = ["TABLE", "VIEW", "SEQUENCE", "PROCEDURE", "FUNCTION", "PACKAGE", "TYPE", "TRIGGER", "SYNONYM", "MATERIALIZED VIEW"];

const contents = async (connection, schema) => {
  const list = await all(
    connection,
    `SELECT object_type, COUNT(*) AS n FROM all_objects
      WHERE owner = :s AND object_name NOT LIKE 'BIN$%' AND generated = 'N' AND object_type IN (${TOP_LEVEL.map((t) => `'${t}'`).join(", ")})
      GROUP BY object_type`,
    { s: schema }
  );
  const count = (type) => Number(list.find((row) => row.OBJECT_TYPE === type)?.N || 0);
  const objects = list.reduce((sum, row) => sum + Number(row.N), 0);
  return { tables: count("TABLE"), objects };
};

const errorFor = (error, credentials) => failureMessage(error, { secrets: secretsOf(credentials), engine: "oracle", touched: false });

const test = async ({ side, credentials }) => {
  const connection = await connect(credentials, side);
  try {
    const info = await serverInfo(connection);
    const schema = schemaOf(credentials);
    await assertSchemaExists(connection, schema, side);
    const found = await contents(connection, schema);
    return { side, database: schema, server_version: info.version, tables: found.tables, objects: found.objects, empty: found.objects === 0 };
  } catch (error) {
    throw errorFor(error, credentials);
  } finally {
    await close(connection);
  }
};

const listDatabases = async ({ side, credentials }) => {
  const connection = await connect(credentials, side);
  try {
    const info = await serverInfo(connection);
    let list;
    try {
      list = await all(connection, `SELECT username FROM all_users WHERE oracle_maintained = 'N' ORDER BY username`);
    } catch {
      list = await all(connection, `SELECT username FROM all_users ORDER BY username`);
    }
    return {
      server_version: info.version,
      databases: list.map((row) => ({ name: row.USERNAME, size_bytes: null })),
      note: "In Oracle a schema (user) is copied. Leave it empty to use the login's own schema.",
    };
  } catch (error) {
    throw errorFor(error, credentials);
  } finally {
    await close(connection);
  }
};

const foreignKeyEdges = async (connection, schema) => {
  const list = await all(
    connection,
    `SELECT c.table_name AS name, r.owner AS ref_owner, r.table_name AS ref_name
       FROM all_constraints c JOIN all_constraints r ON r.owner = c.r_owner AND r.constraint_name = c.r_constraint_name
      WHERE c.owner = :s AND c.constraint_type = 'R' AND c.table_name <> r.table_name`,
    { s: schema }
  );
  const references = new Map();
  for (const row of list) {
    if (row.REF_OWNER !== schema) continue;
    const key = tableKey(schema, row.NAME);
    if (!references.has(key)) references.set(key, []);
    if (!references.get(key).some((ref) => ref.name === row.REF_NAME)) references.get(key).push({ schema, name: row.REF_NAME });
  }
  return references;
};

const readTableList = async (connection, schema) => {
  const references = await foreignKeyEdges(connection, schema);
  const list = await all(
    connection,
    `SELECT t.table_name, t.num_rows, t.avg_row_len, t.temporary,
            (SELECT COUNT(*) FROM all_external_tables e WHERE e.owner = t.owner AND e.table_name = t.table_name) AS is_external
       FROM all_tables t
      WHERE t.owner = :s AND t.nested = 'NO' AND t.secondary = 'N' AND t.dropped = 'NO' AND (t.iot_type IS NULL OR t.iot_type = 'IOT')
        AND NOT EXISTS (SELECT 1 FROM all_mviews m WHERE m.owner = t.owner AND m.container_name = t.table_name)
      ORDER BY t.table_name`,
    { s: schema }
  );
  return list.map((row) => ({
    schema,
    name: row.TABLE_NAME,
    estimated_rows: Number(row.NUM_ROWS || 0),
    total_bytes: Number(row.NUM_ROWS || 0) * Number(row.AVG_ROW_LEN || 0),
    temporary: row.TEMPORARY === "Y",
    external: Number(row.IS_EXTERNAL) > 0,
    references: references.get(tableKey(schema, row.TABLE_NAME)) || [],
  }));
};

const listTables = async (credentials) => {
  const connection = await connect(credentials, "from");
  try {
    const info = await serverInfo(connection);
    const schema = schemaOf(credentials);
    await assertSchemaExists(connection, schema, "from");
    const tables = (await readTableList(connection, schema)).filter((t) => !t.external).map(({ temporary, external, ...table }) => table);
    return {
      database: schema,
      server_version: info.version,
      tables,
      total_tables: tables.length,
      total_bytes: tables.reduce((sum, t) => sum + t.total_bytes, 0),
      estimated_rows: tables.reduce((sum, t) => sum + t.estimated_rows, 0),
    };
  } catch (error) {
    throw errorFor(error, credentials);
  } finally {
    await close(connection);
  }
};

// ---------------------------------------------------------------- column transport

/**
 * How a column is read (SELECT expression), bound (oracledb type) and written back (INSERT expression).
 * Everything exact: numbers as decimal text, dates/timestamps as full-precision text in fixed formats, LOBs whole.
 */
const DATE_FMT = "SYYYY-MM-DD HH24:MI:SS";
const TS_FMT = "SYYYY-MM-DD HH24:MI:SS.FF9";
const transportFor = (column) => {
  const type = column.DATA_TYPE;
  const c = q(column.COLUMN_NAME);
  if (type === "NUMBER" || type === "FLOAT") return { read: c, bind: oracledb.DB_TYPE_VARCHAR, write: (b) => b, asString: true };
  if (type === "BINARY_DOUBLE") return { read: c, bind: oracledb.DB_TYPE_BINARY_DOUBLE, write: (b) => b };
  if (type === "BINARY_FLOAT") return { read: c, bind: oracledb.DB_TYPE_BINARY_FLOAT, write: (b) => b };
  if (["VARCHAR2", "CHAR"].includes(type)) return { read: c, bind: oracledb.DB_TYPE_VARCHAR, write: (b) => b };
  if (["NVARCHAR2", "NCHAR"].includes(type)) return { read: c, bind: oracledb.DB_TYPE_NVARCHAR, write: (b) => b };
  if (type === "DATE") return { read: `TO_CHAR(${c}, '${DATE_FMT}')`, bind: oracledb.DB_TYPE_VARCHAR, write: (b) => `TO_DATE(${b}, '${DATE_FMT}')` };
  if (/^TIMESTAMP\(\d\) WITH LOCAL TIME ZONE$/.test(type) || type === "TIMESTAMP WITH LOCAL TIME ZONE") {
    // Shown in the session time zone (UTC on both sides), so the instant is kept.
    return { read: `TO_CHAR(${c}, '${TS_FMT}')`, bind: oracledb.DB_TYPE_VARCHAR, write: (b) => `TO_TIMESTAMP(${b}, '${TS_FMT}')` };
  }
  if (/^TIMESTAMP(\(\d\))? WITH TIME ZONE$/.test(type)) {
    return { read: `TO_CHAR(${c}, '${TS_FMT} TZR')`, bind: oracledb.DB_TYPE_VARCHAR, write: (b) => `TO_TIMESTAMP_TZ(${b}, '${TS_FMT} TZR')` };
  }
  if (/^TIMESTAMP(\(\d\))?$/.test(type)) return { read: `TO_CHAR(${c}, '${TS_FMT}')`, bind: oracledb.DB_TYPE_VARCHAR, write: (b) => `TO_TIMESTAMP(${b}, '${TS_FMT}')` };
  if (/^INTERVAL YEAR(\(\d\))? TO MONTH$/.test(type)) return { read: `TO_CHAR(${c})`, bind: oracledb.DB_TYPE_VARCHAR, write: (b) => `TO_YMINTERVAL(${b})` };
  if (/^INTERVAL DAY(\(\d\))? TO SECOND(\(\d\))?$/.test(type)) return { read: `TO_CHAR(${c})`, bind: oracledb.DB_TYPE_VARCHAR, write: (b) => `TO_DSINTERVAL(${b})` };
  if (type === "RAW") return { read: c, bind: oracledb.DB_TYPE_RAW, write: (b) => b };
  // CLOB/BLOB values are bound as LONG / LONG RAW: Oracle writes them straight into the LOB column — about 50× faster
  // than creating a temporary LOB per value (LONG cannot be used inside a function, so JSON/XML below keep CLOB binds).
  if (type === "CLOB") return { read: c, bind: oracledb.DB_TYPE_LONG, write: (b) => b, lob: true, fetch: oracledb.STRING };
  if (type === "NCLOB") return { read: c, bind: oracledb.DB_TYPE_NCLOB, write: (b) => b, lob: true, fetch: oracledb.STRING };
  if (type === "BLOB") return { read: c, bind: oracledb.DB_TYPE_LONG_RAW, write: (b) => b, lob: true, fetch: oracledb.BUFFER };
  if (type === "BOOLEAN") return { read: c, bind: oracledb.DB_TYPE_BOOLEAN, write: (b) => b };
  if (type === "JSON") {
    return { read: `JSON_SERIALIZE(${c} RETURNING CLOB)`, bind: oracledb.DB_TYPE_CLOB, write: (b) => `JSON(${b})`, lob: true, fetch: oracledb.STRING };
  }
  if (type === "XMLTYPE" && (column.DATA_TYPE_OWNER === "SYS" || column.DATA_TYPE_OWNER === "PUBLIC")) {
    return {
      read: `CASE WHEN ${c} IS NULL THEN NULL ELSE XMLSERIALIZE(CONTENT ${c} AS CLOB) END`,
      bind: oracledb.DB_TYPE_CLOB,
      write: (b) => `CASE WHEN ${b} IS NULL THEN NULL ELSE XMLTYPE(${b}) END`,
      lob: true,
      fetch: oracledb.STRING,
    };
  }
  if (type === "ROWID" || type === "UROWID") return { read: `ROWIDTOCHAR(${c})`, bind: oracledb.DB_TYPE_VARCHAR, write: (b) => `CHARTOROWID(${b})` };
  return null;
};

// ---------------------------------------------------------------- reading the plan

const unsupported = (what, names) =>
  new AppError(
    `Backup FROM uses ${what}, which this tool cannot copy: ${names.slice(0, 10).join(", ")}${names.length > 10 ? " …" : ""}. ` +
      "Use Oracle Data Pump (expdp / impdp) for this schema.",
    422
  );

const setTransforms = (connection) =>
  connection.execute(`BEGIN
    DBMS_METADATA.SET_TRANSFORM_PARAM(DBMS_METADATA.SESSION_TRANSFORM, 'SEGMENT_ATTRIBUTES', FALSE);
    DBMS_METADATA.SET_TRANSFORM_PARAM(DBMS_METADATA.SESSION_TRANSFORM, 'STORAGE', FALSE);
    DBMS_METADATA.SET_TRANSFORM_PARAM(DBMS_METADATA.SESSION_TRANSFORM, 'TABLESPACE', FALSE);
    DBMS_METADATA.SET_TRANSFORM_PARAM(DBMS_METADATA.SESSION_TRANSFORM, 'SQLTERMINATOR', FALSE);
    DBMS_METADATA.SET_TRANSFORM_PARAM(DBMS_METADATA.SESSION_TRANSFORM, 'PRETTY', TRUE);
    DBMS_METADATA.SET_TRANSFORM_PARAM(DBMS_METADATA.SESSION_TRANSFORM, 'CONSTRAINTS', TRUE);
    DBMS_METADATA.SET_TRANSFORM_PARAM(DBMS_METADATA.SESSION_TRANSFORM, 'REF_CONSTRAINTS', FALSE);
  END;`);

const ddlOf = async (connection, type, name, schema, { dependent = false } = {}) => {
  const fn = dependent ? "GET_DEPENDENT_DDL" : "GET_DDL";
  const result = await connection.execute(`SELECT DBMS_METADATA.${fn}(:t, :n, :s) AS ddl FROM dual`, { t: type, n: name, s: schema }, { fetchInfo: { DDL: { type: oracledb.STRING } } });
  return String(result.rows[0][0] || "").trim();
};

/**
 * Splits what DBMS_METADATA returns for one object into single statements, only at statements it is known to append
 * (ALTER TRIGGER … ENABLE after a trigger, one COMMENT / ALTER TABLE per line) — never inside a PL/SQL body.
 */
const SPLIT = {
  trigger: /\n(?=\s*ALTER TRIGGER\s)/i,
  comment: /\n(?=\s*COMMENT ON\s)/i,
  constraint: /\n(?=\s*ALTER TABLE\s)/i,
};
const splitStatements = (text, kind) => (SPLIT[kind] ? text.split(SPLIT[kind]) : [text]).map((statement) => statement.trim()).filter(Boolean);

const readPlan = async (source, schema, tracker) => {
  await setTransforms(source);
  const tables = await readTableList(source, schema);
  const externals = tables.filter((t) => t.external);
  const regular = tables.filter((t) => !t.external);

  tracker.object = "columns";
  const columnRows = await all(
    source,
    `SELECT table_name, column_name, data_type, data_type_owner, virtual_column, hidden_column, column_id
       FROM all_tab_cols WHERE owner = :s AND (hidden_column = 'NO' OR (virtual_column = 'NO' AND user_generated = 'YES'))
      ORDER BY table_name, internal_column_id`,
    { s: schema }
  );
  const identities = await all(
    source,
    `SELECT i.table_name, i.column_name, i.generation_type, i.sequence_name, c.default_on_null
       FROM all_tab_identity_cols i JOIN all_tab_columns c ON c.owner = i.owner AND c.table_name = i.table_name AND c.column_name = i.column_name
      WHERE i.owner = :s`,
    { s: schema }
  ).catch(() => []);
  const sequenceNext = new Map(
    (await all(source, `SELECT sequence_name, last_number FROM all_sequences WHERE sequence_owner = :s`, { s: schema })).map((row) => [row.SEQUENCE_NAME, String(row.LAST_NUMBER)])
  );
  const problems = [];
  const columnsOf = new Map();
  for (const column of columnRows) {
    if (column.VIRTUAL_COLUMN === "YES") continue;
    const transport = transportFor(column);
    if (!transport) {
      problems.push(`${column.TABLE_NAME}.${column.COLUMN_NAME} (${column.DATA_TYPE_OWNER ? `${column.DATA_TYPE_OWNER}.` : ""}${column.DATA_TYPE})`);
      continue;
    }
    if (!columnsOf.has(column.TABLE_NAME)) columnsOf.set(column.TABLE_NAME, []);
    columnsOf.get(column.TABLE_NAME).push({ name: column.COLUMN_NAME, transport });
  }
  const regularNames = new Set(regular.map((t) => t.name));
  const relevant = problems.filter((p) => regularNames.has(p.split(".")[0]));
  if (relevant.length) throw unsupported("column types such as LONG, LONG RAW, BFILE or object / collection types", relevant);

  const plan = { tables: [], sequences: [], types: [], indexes: [], foreignKeys: [], views: [], code: [], triggers: [], synonyms: [], mviews: [], comments: [], identities: [], notes: [] };

  tracker.object = "sequences";
  const identitySequences = new Set(identities.map((row) => row.SEQUENCE_NAME));
  for (const row of await all(source, `SELECT sequence_name FROM all_sequences WHERE sequence_owner = :s ORDER BY sequence_name`, { s: schema })) {
    if (identitySequences.has(row.SEQUENCE_NAME)) continue;
    tracker.object = row.SEQUENCE_NAME;
    plan.sequences.push({ label: row.SEQUENCE_NAME, sql: await ddlOf(source, "SEQUENCE", row.SEQUENCE_NAME, schema) });
  }

  for (const table of regular) {
    tracker.object = table.name;
    let ddl = await ddlOf(source, "TABLE", table.name, schema);
    // GENERATED ALWAYS identity columns cannot be given values: created BY DEFAULT, switched back after the data.
    const always = identities.filter((row) => row.TABLE_NAME === table.name && row.GENERATION_TYPE === "ALWAYS");
    if (always.length) ddl = ddl.replace(/GENERATED ALWAYS AS IDENTITY/g, "GENERATED BY DEFAULT AS IDENTITY");
    for (const row of identities.filter((r) => r.TABLE_NAME === table.name)) {
      plan.identities.push({
        table: table.name,
        column: row.COLUMN_NAME,
        generation: row.GENERATION_TYPE === "ALWAYS" ? "ALWAYS" : row.DEFAULT_ON_NULL === "YES" ? "BY DEFAULT ON NULL" : "BY DEFAULT",
        next: sequenceNext.get(row.SEQUENCE_NAME) ?? null,
      });
    }
    plan.tables.push({
      schema,
      name: table.name,
      estimated_rows: table.estimated_rows,
      references: table.references,
      temporary: table.temporary,
      create: ddl,
      columns: columnsOf.get(table.name) || [],
    });
    try {
      for (const statement of splitStatements(await ddlOf(source, "COMMENT", table.name, schema, { dependent: true }), "comment")) plan.comments.push({ label: table.name, sql: statement });
    } catch {
      /* ORA-31608: no comments */
    }
  }

  tracker.object = "indexes";
  const indexRows = await all(
    source,
    `SELECT i.index_name, i.table_name FROM all_indexes i
      WHERE i.owner = :s AND i.table_owner = :s AND i.index_type NOT IN ('LOB', 'IOT - TOP', 'CLUSTER') AND i.generated = 'N'
        AND i.dropped = 'NO' AND i.index_name NOT LIKE 'BIN$%'
        AND NOT EXISTS (SELECT 1 FROM all_constraints c WHERE c.owner = i.table_owner AND c.index_name = i.index_name AND c.constraint_type IN ('P', 'U'))
        AND NOT EXISTS (SELECT 1 FROM all_mviews m WHERE m.owner = i.table_owner AND m.container_name = i.table_name)
      ORDER BY i.table_name, i.index_name`,
    { s: schema }
  );
  for (const row of indexRows.filter((r) => regularNames.has(r.TABLE_NAME))) {
    tracker.object = row.INDEX_NAME;
    plan.indexes.push({ label: `${row.TABLE_NAME}.${row.INDEX_NAME}`, sql: await ddlOf(source, "INDEX", row.INDEX_NAME, schema) });
  }

  tracker.object = "foreign keys";
  const fkTables = await all(source, `SELECT DISTINCT table_name FROM all_constraints WHERE owner = :s AND constraint_type = 'R'`, { s: schema });
  for (const row of fkTables.filter((r) => regularNames.has(r.TABLE_NAME))) {
    tracker.object = row.TABLE_NAME;
    for (const statement of splitStatements(await ddlOf(source, "REF_CONSTRAINT", row.TABLE_NAME, schema, { dependent: true }), "constraint")) {
      plan.foreignKeys.push({ label: row.TABLE_NAME, sql: statement });
    }
  }

  tracker.object = "views and code";
  const objects = await all(
    source,
    `SELECT object_name, object_type FROM all_objects
      WHERE owner = :s AND object_name NOT LIKE 'BIN$%' AND generated = 'N'
        AND object_type IN ('VIEW', 'MATERIALIZED VIEW', 'PROCEDURE', 'FUNCTION', 'PACKAGE', 'PACKAGE BODY', 'TYPE', 'TYPE BODY', 'TRIGGER', 'SYNONYM')
      ORDER BY object_type, object_name`,
    { s: schema }
  );
  const metadataType = {
    VIEW: "VIEW",
    "MATERIALIZED VIEW": "MATERIALIZED_VIEW",
    PROCEDURE: "PROCEDURE",
    FUNCTION: "FUNCTION",
    PACKAGE: "PACKAGE_SPEC",
    "PACKAGE BODY": "PACKAGE_BODY",
    TYPE: "TYPE_SPEC",
    "TYPE BODY": "TYPE_BODY",
    TRIGGER: "TRIGGER",
    SYNONYM: "SYNONYM",
  };
  for (const object of objects) {
    tracker.object = object.OBJECT_NAME;
    const statements = splitStatements(await ddlOf(source, metadataType[object.OBJECT_TYPE], object.OBJECT_NAME, schema), object.OBJECT_TYPE === "TRIGGER" ? "trigger" : null);
    const items = statements.map((sql) => ({ label: object.OBJECT_NAME, sql }));
    if (object.OBJECT_TYPE === "VIEW") plan.views.push(...items);
    else if (object.OBJECT_TYPE === "MATERIALIZED VIEW") plan.mviews.push(...items);
    else if (object.OBJECT_TYPE === "TRIGGER") plan.triggers.push(...items);
    else if (object.OBJECT_TYPE === "SYNONYM") plan.synonyms.push(...items);
    else if (object.OBJECT_TYPE === "TYPE") plan.types.push(...items);
    else plan.code.push(...items);
  }

  plan.notes.push("Users, roles and grants are not copied — create them on Restore TO if needed.");
  if (externals.length) plan.notes.push(`External tables were not copied: ${externals.slice(0, 5).map((t) => t.name).join(", ")}.`);
  if (regular.some((t) => t.temporary)) plan.notes.push("Global temporary tables were created without rows (their rows only exist inside a session).");
  return plan;
};

// ---------------------------------------------------------------- writing

/** Points DDL at the Restore TO schema ("SRC"."T" → "DST"."T"). */
const remap = (sql, from, to) => (from === to ? sql : sql.split(`${q(from)}.`).join(`${q(to)}.`));

// Already dropped together with its parent: table/view, object, sequence, synonym, materialized view, trigger,
// IOT overflow and nested-table storage tables.
const IGNORABLE_DROP = /ORA-(00942|04043|02289|01434|01432|12003|04080|38307|25191|22914)/;

const clearDestination = async (destination, schema, tracker) => {
  const list = await all(
    destination,
    `SELECT object_name, object_type FROM all_objects
      WHERE owner = :s AND object_name NOT LIKE 'BIN$%' AND object_type IN ('MATERIALIZED VIEW', 'TABLE', 'VIEW', 'SEQUENCE', 'SYNONYM',
            'PROCEDURE', 'FUNCTION', 'PACKAGE', 'TYPE', 'TRIGGER')`,
    { s: schema }
  );
  const rank = { "MATERIALIZED VIEW": 0, TRIGGER: 1, VIEW: 2, SYNONYM: 3, PROCEDURE: 4, FUNCTION: 4, PACKAGE: 4, TABLE: 5, SEQUENCE: 6, TYPE: 7 };
  list.sort((a, b) => rank[a.OBJECT_TYPE] - rank[b.OBJECT_TYPE]);
  for (const object of list) {
    tracker.check();
    tracker.object = object.OBJECT_NAME;
    const target = qn(schema, object.OBJECT_NAME);
    const sql =
      object.OBJECT_TYPE === "TABLE"
        ? `DROP TABLE ${target} CASCADE CONSTRAINTS PURGE`
        : object.OBJECT_TYPE === "TYPE"
          ? `DROP TYPE ${target} FORCE`
          : `DROP ${object.OBJECT_TYPE} ${target}`;
    try {
      await destination.execute(sql);
    } catch (error) {
      // Already gone with its table (e.g. a trigger, or a materialized view's container table).
      if (!IGNORABLE_DROP.test(String(error.message))) throw error;
    }
  }
};

/** Runs statements whose order may depend on each other (e.g. views on views): retries while each round makes progress. */
const runWithRetries = async (destination, statements, tracker) => {
  let pending = statements;
  while (pending.length > 0) {
    const failed = [];
    for (const statement of pending) {
      tracker.check();
      tracker.object = statement.label;
      try {
        await destination.execute(statement.sql);
      } catch (error) {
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

const copyTable = async (source, destination, table, targetSchema, { onBytes, tracker }) => {
  const columns = table.columns;
  if (columns.length === 0 || table.temporary) return 0;
  const hasLob = columns.some((c) => c.transport.lob);
  const fetchInfo = {};
  columns.forEach((c, i) => {
    if (c.transport.asString) fetchInfo[`C${i}`] = { type: oracledb.STRING };
    if (c.transport.fetch) fetchInfo[`C${i}`] = { type: c.transport.fetch };
  });
  const result = await source.execute(
    `SELECT ${columns.map((c, i) => `${c.transport.read} AS "C${i}"`).join(", ")} FROM ${qn(table.schema, table.name)}`,
    {},
    { resultSet: true, fetchInfo, fetchArraySize: hasLob ? LOB_BATCH_ROWS : BATCH_ROWS }
  );
  const resultSet = result.resultSet;
  const insert =
    `INSERT INTO ${qn(targetSchema, table.name)} (${columns.map((c) => q(c.name)).join(", ")}) ` +
    `VALUES (${columns.map((c, i) => c.transport.write(`:b${i}`)).join(", ")})`;
  let total = 0;
  try {
    for (;;) {
      tracker.check();
      const rows = await resultSet.getRows(hasLob ? LOB_BATCH_ROWS : BATCH_ROWS);
      if (rows.length === 0) break;
      const bindDefs = {};
      columns.forEach((c, i) => {
        const def = { type: c.transport.bind };
        if ([oracledb.DB_TYPE_VARCHAR, oracledb.DB_TYPE_NVARCHAR, oracledb.DB_TYPE_RAW, oracledb.DB_TYPE_LONG, oracledb.DB_TYPE_LONG_RAW].includes(c.transport.bind)) {
          let max = 1;
          for (const row of rows) {
            const value = row[i];
            if (value !== null && value !== undefined) max = Math.max(max, Buffer.isBuffer(value) ? value.length : Buffer.byteLength(String(value)));
          }
          def.maxSize = max;
        }
        bindDefs[`b${i}`] = def;
      });
      const binds = rows.map((row) => Object.fromEntries(columns.map((_c, i) => [`b${i}`, row[i] ?? null])));
      await destination.executeMany(insert, binds, { bindDefs, autoCommit: false });
      total += rows.length;
      onBytes(rows.reduce((sum, row) => sum + rowBytes(row), 0));
    }
  } finally {
    await resultSet.close().catch(() => undefined);
  }
  await destination.commit();
  return total;
};

// ---------------------------------------------------------------- run

const run = async (body, { signal = null, onStep = () => {}, onProgress = () => {}, onTable = () => {}, onBytes = () => {}, onSelection = () => {} } = {}) => {
  const { from, to } = body;
  const secrets = secretsOf(from, to);
  const tracker = createTracker({ onStep, signal });
  const startedAt = new Date();
  const sourceSchema = schemaOf(from);
  const targetSchema = schemaOf(to);
  const report = (message) => {
    log(`[${sourceSchema} → ${targetSchema}] ${message}`);
    onProgress(message);
  };
  let source = null;
  let destination = null;
  let touched = false;
  let selection = null;
  const onAbort = () => {
    // Interrupts a long statement right away; the run then stops with "Cancelled.".
    source?.break().catch(() => undefined);
    destination?.break().catch(() => undefined);
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    let sourceInfo;
    let destinationInfo;
    await tracker.step(CONNECTING_STEP, async () => {
      report("Connecting to Backup FROM");
      source = await connect(from, "from");
      report("Connecting to Restore TO");
      destination = await connect(to, "to");
      sourceInfo = await serverInfo(source);
      destinationInfo = await serverInfo(destination);
      await assertSchemaExists(source, sourceSchema, "from");
      await assertSchemaExists(destination, targetSchema, "to");
    });
    assertTargetNotOlder("oracle", sourceInfo.version, destinationInfo.version);
    if (sourceInfo.identity === destinationInfo.identity && sourceSchema === targetSchema) {
      throw new AppError("Backup FROM and Restore TO are the same schema on the same database. Choose a different destination schema.", 422);
    }

    const existing = await contents(destination, targetSchema);
    if (existing.objects > 0 && !body.overwrite_destination) {
      throw new AppError(
        `The Restore TO schema "${targetSchema}" is not empty (${existing.tables} tables, ${existing.objects} objects). ` +
          'Everything in it would be replaced. To continue, tick "Overwrite the destination" and run again.',
        409
      );
    }

    const plan = await tracker.step("Reading the source structure", () => readPlan(source, sourceSchema, tracker));
    if (body.mode === "SELECTED") {
      selection = resolveSelection(plan.tables, body.selected_tables);
      onSelection({ data_tables: selection.keys.size, auto_included: selection.autoIncluded });
    }
    const map = (statement) => ({ ...statement, sql: remap(statement.sql, sourceSchema, targetSchema) });

    if (existing.objects > 0) {
      await tracker.step(CLEARING_STEP, async () => {
        touched = true;
        await clearDestination(destination, targetSchema, tracker);
      });
    }
    touched = true;
    await tracker.step("Creating sequences, types and tables", async () => {
      for (const statement of plan.sequences.map(map)) {
        tracker.object = statement.label;
        await destination.execute(statement.sql);
      }
      await runWithRetries(destination, plan.types.map(map), tracker);
      for (const table of plan.tables) {
        tracker.check();
        tracker.object = table.name;
        await destination.execute(remap(table.create, sourceSchema, targetSchema));
      }
      for (const statement of plan.comments.map(map)) {
        tracker.object = statement.label;
        await destination.execute(statement.sql);
      }
    });

    // One consistent moment for all tables of the source (must start a fresh transaction).
    await source.commit();
    await source.execute("SET TRANSACTION READ ONLY");
    const copiedTables = [];
    let totalRows = 0;
    await tracker.step(DATA_STEP, async () => {
      const toCopy = plan.tables.filter((t) => !selection || selection.keys.has(tableKey(t.schema, t.name)));
      let done = 0;
      for (const table of plan.tables) {
        if (selection && !selection.keys.has(tableKey(table.schema, table.name))) {
          copiedTables.push({ table: table.name, rows: 0, skipped: true });
          continue;
        }
        tracker.check();
        tracker.object = table.name;
        onTable({ table: table.name, index: done, total: toCopy.length, estimated_rows: table.estimated_rows });
        const copied = await copyTable(source, destination, table, targetSchema, { onBytes, tracker });
        done += 1;
        totalRows += copied;
        copiedTables.push({ table: table.name, rows: copied, skipped: false });
        report(`Copied ${table.name} (${copied.toLocaleString("en-US")} rows) — ${done}/${toCopy.length}`);
      }
      onTable({ table: null, index: done, total: toCopy.length, estimated_rows: 0 });
    });
    await source.commit().catch(() => undefined);

    await tracker.step("Creating indexes", async () => {
      for (const statement of plan.indexes.map(map)) {
        tracker.check();
        tracker.object = statement.label;
        await destination.execute(statement.sql);
      }
    });
    await tracker.step("Adding foreign keys (relationships)", async () => {
      for (const statement of plan.foreignKeys.map(map)) {
        tracker.check();
        tracker.object = statement.label;
        await destination.execute(statement.sql);
      }
    });
    await tracker.step("Creating views and code (procedures, functions, packages)", async () => {
      // PL/SQL that does not compile yet is still created (Oracle reports a warning); it is recompiled at the end.
      await runWithRetries(destination, [...plan.views, ...plan.code, ...plan.synonyms].map(map), tracker);
      await runWithRetries(destination, plan.mviews.map(map), tracker);
    });
    await tracker.step("Creating triggers", () => runWithRetries(destination, plan.triggers.map(map), tracker));
    let invalid = [];
    await tracker.step("Setting identity values", async () => {
      for (const identity of plan.identities) {
        tracker.object = `${identity.table}.${identity.column}`;
        const start = identity.next ? `START WITH ${identity.next}` : "START WITH LIMIT VALUE";
        await destination.execute(
          `ALTER TABLE ${qn(targetSchema, identity.table)} MODIFY (${q(identity.column)} GENERATED ${identity.generation} AS IDENTITY (${start}))`
        );
      }
      await destination.execute(`BEGIN DBMS_UTILITY.COMPILE_SCHEMA(schema => :s, compile_all => FALSE); END;`, { s: targetSchema }).catch(() => undefined);
      invalid = await all(destination, `SELECT object_type || ' ' || object_name AS name FROM all_objects WHERE owner = :s AND status = 'INVALID'`, { s: targetSchema });
    });
    if (invalid.length) {
      plan.notes.push(`${invalid.length} object(s) are INVALID on Restore TO (they did not compile there, as on Backup FROM they may also be): ${invalid.slice(0, 5).map((row) => row.NAME).join(", ")}.`);
    }
    if (sourceSchema !== targetSchema) {
      plan.notes.push(`Schema names written inside code and view queries (e.g. ${sourceSchema}.TABLE) still point to "${sourceSchema}" — only quoted object names were remapped.`);
    }

    const copied = {
      tables: plan.tables.length,
      rows: totalRows,
      sequences: plan.sequences.length,
      indexes: plan.indexes.length,
      foreign_keys: plan.foreignKeys.length,
      views: plan.views.length + plan.mviews.length,
      code: plan.code.length + plan.types.length,
      triggers: plan.triggers.filter((t) => /^\s*CREATE/i.test(t.sql)).length,
      synonyms: plan.synonyms.length,
    };
    return buildResult({
      engine: "oracle",
      body: { ...body, from: { ...from, DB_NAME: sourceSchema }, to: { ...to, DB_NAME: targetSchema } },
      startedAt,
      source: { database: sourceSchema, server_version: sourceInfo.version },
      destination: { database: targetSchema, server_version: destinationInfo.version, was_empty: existing.objects === 0, replaced_tables: existing.tables },
      copied,
      items: [
        { label: "Tables", value: copied.tables, primary: true },
        { label: "Rows", value: copied.rows, primary: true },
        { label: "Indexes", value: copied.indexes },
        { label: "Relationships", value: copied.foreign_keys },
        { label: "Sequences", value: copied.sequences },
        { label: "Views", value: copied.views },
        { label: "Procedures, functions, packages & types", value: copied.code },
        { label: "Triggers", value: copied.triggers },
        { label: "Synonyms", value: copied.synonyms },
      ],
      tables: copiedTables,
      steps: tracker.steps,
      selection,
      notes: plan.notes,
    });
  } catch (rawError) {
    if (destination) await destination.rollback().catch(() => undefined);
    throw failureMessage(tracker.wrap(rawError), { secrets, engine: "oracle", touched, signal });
  } finally {
    signal?.removeEventListener("abort", onAbort);
    await close(source);
    await close(destination);
  }
};

module.exports = { STEPS, dataStep: DATA_STEP, listDatabases, listTables, run, test };
