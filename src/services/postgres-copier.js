"use strict";

const { Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { from: copyFrom, to: copyTo } = require("pg-copy-streams");

const USER_SCHEMA = `n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_%'`;

const notExtensionMember = (catalog, oidColumn) =>
  `NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend dep WHERE dep.classid = '${catalog}'::pg_catalog.regclass AND dep.objid = ${oidColumn} AND dep.deptype = 'e')`;

const quoteIdent = (name) => `"${String(name).replace(/"/g, '""')}"`;
const quoteLiteral = (value) => `'${String(value).replace(/'/g, "''")}'`;
const qualified = (schema, name) => `${quoteIdent(schema)}.${quoteIdent(name)}`;
const tableKey = (schema, name) => JSON.stringify([schema, name]);

const listSourceTables = async (source) => {
  const { rows } = await source.query(`
    SELECT n.nspname AS schema, c.relname AS name,
           GREATEST(c.reltuples, 0)::bigint::text AS estimated_rows,
           pg_total_relation_size(c.oid)::text AS total_bytes,
           COALESCE((
             SELECT json_agg(DISTINCT jsonb_build_object('schema', rn.nspname, 'name', rc.relname))
               FROM pg_constraint con
               JOIN pg_class rc ON rc.oid = con.confrelid
               JOIN pg_namespace rn ON rn.oid = rc.relnamespace
              WHERE con.conrelid = c.oid AND con.contype = 'f' AND con.confrelid <> c.oid
           ), '[]'::json) AS references
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind = 'r' AND ${USER_SCHEMA} AND ${notExtensionMember("pg_class", "c.oid")}
     ORDER BY n.nspname, c.relname
  `);
  return rows.map((row) => ({
    schema: row.schema,
    name: row.name,
    estimated_rows: Number(row.estimated_rows),
    total_bytes: Number(row.total_bytes),
    references: row.references,
  }));
};

const COPY_STEPS = [
  "Reading the source structure",
  "Reading sequence values",
  "Clearing the destination database",
  "Creating schemas",
  "Creating extensions",
  "Creating types (enums, domains, composites)",
  "Creating sequences",
  "Creating functions",
  "Creating tables",
  "Copying table data",
  "Adding primary keys, unique and check constraints",
  "Creating indexes",
  "Adding foreign keys (relationships)",
  "Creating views",
  "Finishing functions",
  "Creating triggers",
  "Setting sequence values",
];

class CopyStepError extends Error {
  constructor(step, object, cause) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.step = step;
    this.object = object;
    this.cause = cause;
  }
}

const unsupportedSourceFeatures = async (source) => {
  const { rows } = await source.query(`
    SELECT 'partitioned or inherited table ' || n.nspname || '.' || c.relname AS issue
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE ${USER_SCHEMA} AND ${notExtensionMember("pg_class", "c.oid")}
       AND (c.relkind = 'p' OR c.relispartition OR EXISTS (SELECT 1 FROM pg_inherits i WHERE i.inhrelid = c.oid))
    UNION ALL
    SELECT 'foreign table ' || n.nspname || '.' || c.relname
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE ${USER_SCHEMA} AND c.relkind = 'f' AND ${notExtensionMember("pg_class", "c.oid")}
    UNION ALL
    SELECT 'row level security on ' || n.nspname || '.' || c.relname
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE ${USER_SCHEMA} AND c.relrowsecurity AND ${notExtensionMember("pg_class", "c.oid")}
    UNION ALL
    SELECT 'rule ' || r.rulename || ' on ' || n.nspname || '.' || c.relname
      FROM pg_rewrite r JOIN pg_class c ON c.oid = r.ev_class JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE ${USER_SCHEMA} AND r.rulename <> '_RETURN' AND ${notExtensionMember("pg_class", "c.oid")}
    UNION ALL
    SELECT 'aggregate function ' || n.nspname || '.' || p.proname
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE ${USER_SCHEMA} AND p.prokind = 'a' AND ${notExtensionMember("pg_proc", "p.oid")}
    UNION ALL
    SELECT 'range type ' || n.nspname || '.' || t.typname
      FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
     WHERE ${USER_SCHEMA} AND t.typtype = 'r' AND ${notExtensionMember("pg_type", "t.oid")}
    LIMIT 20
  `);
  return rows.map((row) => row.issue);
};

const unreadableSourceObjects = async (source) => {
  const { rows } = await source.query(`
    SELECT n.nspname || '.' || c.relname AS name
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE ${USER_SCHEMA} AND c.relkind IN ('r', 'S', 'v', 'm') AND ${notExtensionMember("pg_class", "c.oid")}
       AND NOT CASE WHEN c.relkind = 'S' THEN has_sequence_privilege(c.oid, 'SELECT')
                    ELSE has_table_privilege(c.oid, 'SELECT') END
     ORDER BY 1
     LIMIT 20
  `);
  return rows.map((row) => row.name);
};

const sourceExtensions = async (source) => {
  const { rows } = await source.query(
    `SELECT extname AS name FROM pg_extension WHERE extname <> 'plpgsql' ORDER BY oid`
  );
  return rows.map((row) => row.name);
};

const missingDestinationExtensions = async (destination, required) => {
  if (required.length === 0) return [];
  const { rows } = await destination.query(
    `SELECT name FROM pg_available_extensions WHERE name = ANY($1::text[])`,
    [required]
  );
  const available = new Set(rows.map((row) => row.name));
  return required.filter((name) => !available.has(name));
};

const destinationContents = async (destination) => {
  const schemas = await destination.query(`
    SELECT 'DROP SCHEMA IF EXISTS ' || quote_ident(n.nspname) || ' CASCADE' AS sql
      FROM pg_namespace n
     WHERE ${USER_SCHEMA} AND n.nspname <> 'public' AND ${notExtensionMember("pg_namespace", "n.oid")}
     ORDER BY n.nspname
  `);
  const objects = await destination.query(`
    SELECT sql FROM (
      SELECT 0 AS ord,
             'DROP ' || CASE c.relkind WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'MATERIALIZED VIEW'
                                       WHEN 'S' THEN 'SEQUENCE' WHEN 'f' THEN 'FOREIGN TABLE' ELSE 'TABLE' END
               || ' IF EXISTS ' || quote_ident(n.nspname) || '.' || quote_ident(c.relname) || ' CASCADE' AS sql
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f') AND NOT c.relispartition
         AND ${notExtensionMember("pg_class", "c.oid")}
         AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'i')
      UNION ALL
      SELECT 1, 'DROP ROUTINE IF EXISTS ' || quote_ident(n.nspname) || '.' || quote_ident(p.proname)
               || '(' || pg_get_function_identity_arguments(p.oid) || ') CASCADE'
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' AND ${notExtensionMember("pg_proc", "p.oid")}
      UNION ALL
      SELECT 2, 'DROP ' || CASE t.typtype WHEN 'd' THEN 'DOMAIN' ELSE 'TYPE' END || ' IF EXISTS '
               || quote_ident(n.nspname) || '.' || quote_ident(t.typname) || ' CASCADE'
        FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
       WHERE n.nspname = 'public' AND ${notExtensionMember("pg_type", "t.oid")}
         AND (t.typtype IN ('e', 'd', 'r')
              OR (t.typtype = 'c' AND EXISTS (SELECT 1 FROM pg_class tc WHERE tc.oid = t.typrelid AND tc.relkind = 'c')))
    ) objects
    ORDER BY ord
  `);
  const tableCount = await destination.query(`
    SELECT count(*)::int AS count
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE ${USER_SCHEMA} AND c.relkind IN ('r', 'p') AND ${notExtensionMember("pg_class", "c.oid")}
  `);
  const dropStatements = [...schemas.rows.map((row) => row.sql), ...objects.rows.map((row) => row.sql)];
  return {
    tables: Number(tableCount.rows[0]?.count ?? 0),
    objects: dropStatements.length,
    dropStatements,
  };
};

const readPlan = async (source) => {
  const schemas = await source.query(`
    SELECT n.nspname AS name FROM pg_namespace n
     WHERE ${USER_SCHEMA} AND ${notExtensionMember("pg_namespace", "n.oid")}
     ORDER BY n.nspname
  `);
  const userSchemas = new Set(schemas.rows.map((row) => row.name));

  const extensions = await source.query(`
    SELECT e.extname AS name, n.nspname AS schema
      FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
     WHERE e.extname <> 'plpgsql'
     ORDER BY e.oid
  `);

  const enums = await source.query(`
    SELECT n.nspname AS schema, t.typname AS name, json_agg(e.enumlabel ORDER BY e.enumsortorder) AS labels
      FROM pg_type t
      JOIN pg_namespace n ON n.oid = t.typnamespace
      JOIN pg_enum e ON e.enumtypid = t.oid
     WHERE ${USER_SCHEMA} AND ${notExtensionMember("pg_type", "t.oid")}
     GROUP BY t.oid, n.nspname, t.typname
     ORDER BY t.oid
  `);

  const domains = await source.query(`
    SELECT n.nspname AS schema, t.typname AS name, format_type(t.typbasetype, t.typtypmod) AS base,
           t.typnotnull AS not_null, t.typdefault AS default_value,
           CASE WHEN t.typcollation <> 0 AND t.typcollation <> bt.typcollation THEN
             (SELECT quote_ident(cn.nspname) || '.' || quote_ident(co.collname)
                FROM pg_collation co JOIN pg_namespace cn ON cn.oid = co.collnamespace WHERE co.oid = t.typcollation)
           END AS collation,
           COALESCE((SELECT json_agg('CONSTRAINT ' || quote_ident(con.conname) || ' ' || pg_get_constraintdef(con.oid) ORDER BY con.conname)
                       FROM pg_constraint con WHERE con.contypid = t.oid AND con.contype = 'c'), '[]'::json) AS checks
      FROM pg_type t
      JOIN pg_namespace n ON n.oid = t.typnamespace
      JOIN pg_type bt ON bt.oid = t.typbasetype
     WHERE t.typtype = 'd' AND ${USER_SCHEMA} AND ${notExtensionMember("pg_type", "t.oid")}
     ORDER BY t.oid
  `);

  const composites = await source.query(`
    SELECT n.nspname AS schema, t.typname AS name,
           (SELECT json_agg(quote_ident(a.attname) || ' ' || format_type(a.atttypid, a.atttypmod) ORDER BY a.attnum)
              FROM pg_attribute a WHERE a.attrelid = t.typrelid AND a.attnum > 0 AND NOT a.attisdropped) AS columns
      FROM pg_type t
      JOIN pg_namespace n ON n.oid = t.typnamespace
      JOIN pg_class c ON c.oid = t.typrelid
     WHERE t.typtype = 'c' AND c.relkind = 'c' AND ${USER_SCHEMA} AND ${notExtensionMember("pg_type", "t.oid")}
     ORDER BY t.oid
  `);

  const sequences = await source.query(`
    SELECT n.nspname AS schema, c.relname AS name, format_type(s.seqtypid, NULL) AS data_type,
           s.seqstart::text AS start, s.seqincrement::text AS increment, s.seqmin::text AS min,
           s.seqmax::text AS max, s.seqcache::text AS cache, s.seqcycle AS cycle,
           (SELECT quote_ident(tn.nspname) || '.' || quote_ident(tc.relname) || '.' || quote_ident(ta.attname)
              FROM pg_depend d
              JOIN pg_class tc ON tc.oid = d.refobjid
              JOIN pg_namespace tn ON tn.oid = tc.relnamespace
              JOIN pg_attribute ta ON ta.attrelid = d.refobjid AND ta.attnum = d.refobjsubid
             WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.refclassid = 'pg_class'::regclass
               AND d.deptype = 'a' AND d.refobjsubid > 0 AND tc.relkind = 'r'
             LIMIT 1) AS owned_by
      FROM pg_sequence s
      JOIN pg_class c ON c.oid = s.seqrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE ${USER_SCHEMA} AND ${notExtensionMember("pg_class", "c.oid")}
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'i')
     ORDER BY c.oid
  `);

  const sequenceValues = await source.query(`
    SELECT n.nspname AS schema, c.relname AS name,
           (SELECT quote_ident(tn.nspname) || '.' || quote_ident(tc.relname)
              FROM pg_depend d JOIN pg_class tc ON tc.oid = d.refobjid JOIN pg_namespace tn ON tn.oid = tc.relnamespace
             WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'i' LIMIT 1) AS identity_table,
           (SELECT ta.attname
              FROM pg_depend d JOIN pg_attribute ta ON ta.attrelid = d.refobjid AND ta.attnum = d.refobjsubid
             WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'i' LIMIT 1) AS identity_column
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind = 'S' AND ${USER_SCHEMA} AND ${notExtensionMember("pg_class", "c.oid")}
     ORDER BY c.oid
  `);

  const functions = await source.query(`
    SELECT n.nspname || '.' || p.proname AS label, pg_get_functiondef(p.oid) AS sql
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE ${USER_SCHEMA} AND p.prokind IN ('f', 'p') AND ${notExtensionMember("pg_proc", "p.oid")}
     ORDER BY p.oid
  `);

  const tables = await source.query(`
    SELECT n.nspname AS schema, c.relname AS name, c.relpersistence = 'u' AS unlogged,
           GREATEST(c.reltuples, 0)::bigint::text AS estimated_rows,
           COALESCE((
             SELECT json_agg(json_build_object(
                      'name', a.attname,
                      'type', format_type(a.atttypid, a.atttypmod),
                      'not_null', a.attnotnull,
                      'default', pg_get_expr(ad.adbin, ad.adrelid),
                      'identity', a.attidentity,
                      'generated', a.attgenerated,
                      'collation', CASE WHEN a.attcollation <> 0 AND a.attcollation <> t.typcollation
                                        THEN quote_ident(cn.nspname) || '.' || quote_ident(co.collname) END,
                      'identity_options', (
                        SELECT 'START WITH ' || s.seqstart || ' INCREMENT BY ' || s.seqincrement
                               || ' MINVALUE ' || s.seqmin || ' MAXVALUE ' || s.seqmax || ' CACHE ' || s.seqcache
                               || CASE WHEN s.seqcycle THEN ' CYCLE' ELSE ' NO CYCLE' END
                          FROM pg_depend d JOIN pg_sequence s ON s.seqrelid = d.objid
                         WHERE d.classid = 'pg_class'::regclass AND d.refobjid = c.oid
                           AND d.refobjsubid = a.attnum AND d.deptype = 'i'
                         LIMIT 1)
                    ) ORDER BY a.attnum)
               FROM pg_attribute a
               JOIN pg_type t ON t.oid = a.atttypid
               LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
               LEFT JOIN pg_collation co ON co.oid = a.attcollation
               LEFT JOIN pg_namespace cn ON cn.oid = co.collnamespace
              WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
           ), '[]'::json) AS columns
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind = 'r' AND ${USER_SCHEMA} AND ${notExtensionMember("pg_class", "c.oid")}
     ORDER BY n.nspname, c.relname
  `);

  const constraints = await source.query(`
    SELECT n.nspname AS schema, c.relname AS table_name, con.conname AS name, con.contype AS type,
           pg_get_constraintdef(con.oid) AS definition,
           rn.nspname AS ref_schema, rc.relname AS ref_table
      FROM pg_constraint con
      JOIN pg_class c ON c.oid = con.conrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN pg_class rc ON rc.oid = con.confrelid
      LEFT JOIN pg_namespace rn ON rn.oid = rc.relnamespace
     WHERE c.relkind = 'r' AND ${USER_SCHEMA} AND ${notExtensionMember("pg_class", "c.oid")}
       AND con.contype IN ('p', 'u', 'x', 'c', 'f') AND con.conislocal
     ORDER BY CASE con.contype WHEN 'p' THEN 0 WHEN 'u' THEN 1 WHEN 'x' THEN 2 WHEN 'c' THEN 3 ELSE 4 END,
              n.nspname, c.relname, con.conname
  `);

  const indexes = await source.query(`
    SELECT n.nspname || '.' || ic.relname AS label, pg_get_indexdef(i.indexrelid) AS sql, tc.relkind = 'm' AS on_view
      FROM pg_index i
      JOIN pg_class ic ON ic.oid = i.indexrelid
      JOIN pg_class tc ON tc.oid = i.indrelid
      JOIN pg_namespace n ON n.oid = tc.relnamespace
     WHERE tc.relkind IN ('r', 'm') AND ${USER_SCHEMA} AND ${notExtensionMember("pg_class", "tc.oid")}
       AND i.indisvalid AND i.indislive
       AND NOT EXISTS (SELECT 1 FROM pg_constraint con WHERE con.conindid = i.indexrelid AND con.contype IN ('p', 'u', 'x'))
     ORDER BY n.nspname, tc.relname, ic.relname
  `);

  const views = await source.query(`
    SELECT n.nspname AS schema, c.relname AS name, c.relkind::text AS kind, pg_get_viewdef(c.oid) AS definition,
           c.reloptions::text[] AS options, c.relispopulated AS populated
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind IN ('v', 'm') AND ${USER_SCHEMA} AND ${notExtensionMember("pg_class", "c.oid")}
     ORDER BY c.oid
  `);

  const triggers = await source.query(`
    SELECT n.nspname || '.' || c.relname || ' → ' || t.tgname AS label, pg_get_triggerdef(t.oid) AS sql,
           t.tgenabled::text AS enabled, quote_ident(n.nspname) || '.' || quote_ident(c.relname) AS table_name,
           t.tgname AS name, c.relkind = 'r' AS on_table
      FROM pg_trigger t
      JOIN pg_class c ON c.oid = t.tgrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE NOT t.tgisinternal AND c.relkind IN ('r', 'v', 'm') AND ${USER_SCHEMA}
       AND ${notExtensionMember("pg_class", "c.oid")}
     ORDER BY n.nspname, c.relname, t.tgname
  `);

  const stripSemicolon = (sql) => sql.trim().replace(/;\s*$/, "");
  const withOptions = (options) => (options && options.length > 0 ? ` WITH (${options.join(", ")})` : "");

  const triggerStatements = [];
  for (const trigger of triggers.rows) {
    triggerStatements.push({ label: trigger.label, sql: trigger.sql });
    if (!trigger.on_table) continue;
    const toggle =
      trigger.enabled === "D" ? "DISABLE TRIGGER" :
      trigger.enabled === "R" ? "ENABLE REPLICA TRIGGER" :
      trigger.enabled === "A" ? "ENABLE ALWAYS TRIGGER" : null;
    if (toggle) {
      triggerStatements.push({
        label: trigger.label,
        sql: `ALTER TABLE ${trigger.table_name} ${toggle} ${quoteIdent(trigger.name)}`,
      });
    }
  }

  return {
    schemas: schemas.rows.map((row) => row.name),
    extensions: extensions.rows.map((row) => ({
      name: row.name,
      schema: userSchemas.has(row.schema) ? row.schema : null,
    })),
    enums: enums.rows.map((row) => ({
      label: `${row.schema}.${row.name}`,
      sql: `CREATE TYPE ${qualified(row.schema, row.name)} AS ENUM (${row.labels.map(quoteLiteral).join(", ")})`,
    })),
    domains: domains.rows.map((row) => ({
      label: `${row.schema}.${row.name}`,
      sql: [
        `CREATE DOMAIN ${qualified(row.schema, row.name)} AS ${row.base}`,
        row.collation ? `COLLATE ${row.collation}` : "",
        row.default_value !== null ? `DEFAULT ${row.default_value}` : "",
        row.not_null ? "NOT NULL" : "",
        ...row.checks,
      ]
        .filter(Boolean)
        .join(" "),
    })),
    composites: composites.rows.map((row) => ({
      label: `${row.schema}.${row.name}`,
      sql: `CREATE TYPE ${qualified(row.schema, row.name)} AS (${(row.columns ?? []).join(", ")})`,
    })),
    sequences: sequences.rows.map((row) => ({
      label: `${row.schema}.${row.name}`,
      sql:
        `CREATE SEQUENCE ${qualified(row.schema, row.name)} AS ${row.data_type}` +
        ` INCREMENT BY ${row.increment} MINVALUE ${row.min} MAXVALUE ${row.max}` +
        ` START WITH ${row.start} CACHE ${row.cache}${row.cycle ? " CYCLE" : " NO CYCLE"}`,
    })),
    sequenceOwners: sequences.rows
      .filter((row) => row.owned_by)
      .map((row) => ({
        label: `${row.schema}.${row.name}`,
        sql: `ALTER SEQUENCE ${qualified(row.schema, row.name)} OWNED BY ${row.owned_by}`,
      })),
    sequenceValues: sequenceValues.rows,
    functions: functions.rows,
    tables: tables.rows,
    constraints: constraints.rows
      .filter((row) => row.type !== "f")
      .map((row) => ({
        label: `${row.schema}.${row.table_name} → ${row.name}`,
        sql: `ALTER TABLE ${qualified(row.schema, row.table_name)} ADD CONSTRAINT ${quoteIdent(row.name)} ${row.definition}`,
      })),
    foreignKeys: constraints.rows
      .filter((row) => row.type === "f")
      .map((row) => ({
        label: `${row.schema}.${row.table_name} → ${row.name}`,
        sql: `ALTER TABLE ${qualified(row.schema, row.table_name)} ADD CONSTRAINT ${quoteIdent(row.name)} ${row.definition}`,
      })),
    foreignKeyEdges: constraints.rows
      .filter((row) => row.type === "f" && row.ref_schema && row.ref_table)
      .map((row) => ({
        from: tableKey(row.schema, row.table_name),
        to: tableKey(row.ref_schema, row.ref_table),
      })),
    tableIndexes: indexes.rows.filter((row) => !row.on_view).map(({ label, sql }) => ({ label, sql })),
    viewIndexes: indexes.rows.filter((row) => row.on_view).map(({ label, sql }) => ({ label, sql })),
    views: views.rows
      .filter((row) => row.kind === "v")
      .map((row) => ({
        label: `${row.schema}.${row.name}`,
        sql: `CREATE VIEW ${qualified(row.schema, row.name)}${withOptions(row.options)} AS ${stripSemicolon(row.definition)}`,
      })),
    materializedViews: views.rows
      .filter((row) => row.kind === "m")
      .map((row) => ({
        label: `${row.schema}.${row.name}`,
        sql:
          `CREATE MATERIALIZED VIEW ${qualified(row.schema, row.name)}${withOptions(row.options)}` +
          ` AS ${stripSemicolon(row.definition)} WITH ${row.populated ? "DATA" : "NO DATA"}`,
      })),
    triggers: triggerStatements,
  };
};

const columnDefinition = (column) => {
  const parts = [quoteIdent(column.name), column.type];
  if (column.collation) parts.push(`COLLATE ${column.collation}`);
  if (column.generated === "s" && column.default) {
    parts.push(`GENERATED ALWAYS AS (${column.default}) STORED`);
  } else if (column.generated === "v" && column.default) {
    parts.push(`GENERATED ALWAYS AS (${column.default}) VIRTUAL`);
  } else if (column.identity === "a" || column.identity === "d") {
    const mode = column.identity === "a" ? "ALWAYS" : "BY DEFAULT";
    parts.push(`GENERATED ${mode} AS IDENTITY${column.identity_options ? ` (${column.identity_options})` : ""}`);
  } else if (column.default !== null) {
    parts.push(`DEFAULT ${column.default}`);
  }
  if (column.not_null) parts.push("NOT NULL");
  return parts.join(" ");
};

const emptySummary = () => ({
  schemas: 0,
  extensions: 0,
  enums: 0,
  domains: 0,
  composite_types: 0,
  sequences: 0,
  functions: 0,
  tables: 0,
  rows: 0,
  constraints: 0,
  foreign_keys: 0,
  indexes: 0,
  views: 0,
  materialized_views: 0,
  triggers: 0,
});

class PostgresCopier {
  constructor(
    source,
    destination,
    {
      onStep = () => {},
      onProgress = () => {},
      onTable = () => {},
      onBytes = () => {},
      releaseSource = async () => {},
      signal = null,
    } = {}
  ) {
    this.signal = signal;
    this.source = source;
    this.destination = destination;
    this.onStep = onStep;
    this.onProgress = onProgress;
    this.onTable = onTable;
    this.onBytes = onBytes;
    this.releaseSource = releaseSource;
    this.steps = [];
    this.currentStep = "starting";
    this.currentObject = null;
  }

  async copy(dropStatements, { selectTables = null } = {}) {
    const summary = emptySummary();
    const copiedTables = [];
    let dataTables = null;

    try {
      const plan = await this.step("Reading the source structure", () => readPlan(this.source));
      if (selectTables) dataTables = selectTables(plan);
      const sequenceStates = await this.step("Reading sequence values", () =>
        this.readSequenceStates(plan.sequenceValues)
      );

      if (dropStatements.length > 0) {
        await this.step("Clearing the destination database", async () => {
          for (const sql of dropStatements) {
            await this.run(sql, sql.replace(/^DROP \w+( \w+)? IF EXISTS /, "").replace(/ CASCADE$/, ""));
          }
        });
      }

      await this.step("Creating schemas", async () => {
        for (const schema of plan.schemas) {
          await this.run(`CREATE SCHEMA IF NOT EXISTS ${quoteIdent(schema)}`, schema);
        }
        summary.schemas = plan.schemas.length;
      });

      await this.step("Creating extensions", async () => {
        for (const extension of plan.extensions) {
          const target = extension.schema ? ` WITH SCHEMA ${quoteIdent(extension.schema)}` : "";
          await this.run(`CREATE EXTENSION IF NOT EXISTS ${quoteIdent(extension.name)}${target}`, extension.name);
        }
        summary.extensions = plan.extensions.length;
      });

      await this.step("Creating types (enums, domains, composites)", async () => {
        await this.runAll(plan.enums);
        await this.runAll(plan.domains);
        await this.runAll(plan.composites);
        summary.enums = plan.enums.length;
        summary.domains = plan.domains.length;
        summary.composite_types = plan.composites.length;
      });

      await this.step("Creating sequences", async () => {
        await this.runAll(plan.sequences);
        summary.sequences = plan.sequenceValues.length;
      });

      let deferredFunctions = [];
      await this.step("Creating functions", async () => {
        deferredFunctions = (await this.runWithRetries(plan.functions)).map((failure) => failure.statement);
      });

      await this.step("Creating tables", async () => {
        for (const table of plan.tables) {
          const columns = table.columns.map(columnDefinition).join(",\n  ");
          await this.run(
            `CREATE ${table.unlogged ? "UNLOGGED " : ""}TABLE ${qualified(table.schema, table.name)} (\n  ${columns}\n)`,
            `${table.schema}.${table.name}`
          );
        }
        await this.runAll(plan.sequenceOwners);
        summary.tables = plan.tables.length;
      });

      await this.step("Copying table data", async () => {
        const toCopy = plan.tables.filter((table) => !dataTables || dataTables.has(tableKey(table.schema, table.name)));
        let done = 0;
        for (const table of plan.tables) {
          const label = `${table.schema}.${table.name}`;
          if (dataTables && !dataTables.has(tableKey(table.schema, table.name))) {
            copiedTables.push({ table: label, rows: 0, skipped: true });
            continue;
          }
          this.checkCancelled();
          this.onTable({ table: label, index: done, total: toCopy.length, estimated_rows: Number(table.estimated_rows || 0) });
          const rows = await this.copyTable(table);
          done += 1;
          copiedTables.push({ table: label, rows, skipped: false });
          summary.rows += rows;
          this.onProgress(`Copied ${label} (${rows.toLocaleString("en-US")} rows) — ${done}/${toCopy.length}`);
        }
        this.onTable({ table: null, index: done, total: toCopy.length, estimated_rows: 0 });
      });

      await this.releaseSource();

      await this.step("Adding primary keys, unique and check constraints", async () => {
        await this.runAll(plan.constraints);
        summary.constraints = plan.constraints.length;
      });

      await this.step("Creating indexes", async () => {
        await this.runAll(plan.tableIndexes);
      });

      await this.step("Adding foreign keys (relationships)", async () => {
        await this.runAll(plan.foreignKeys);
        summary.foreign_keys = plan.foreignKeys.length;
      });

      await this.step("Creating views", async () => {
        const failures = await this.runWithRetries([...plan.views, ...plan.materializedViews]);
        if (failures.length > 0) {
          throw new CopyStepError("Creating views", failures[0].statement.label, failures[0].error);
        }
        await this.runAll(plan.viewIndexes);
        summary.views = plan.views.length;
        summary.materialized_views = plan.materializedViews.length;
        summary.indexes = plan.tableIndexes.length + plan.viewIndexes.length;
      });

      await this.step("Finishing functions", async () => {
        const failures = await this.runWithRetries(deferredFunctions);
        if (failures.length > 0) {
          throw new CopyStepError("Creating functions", failures[0].statement.label, failures[0].error);
        }
        summary.functions = plan.functions.length;
      });

      await this.step("Creating triggers", async () => {
        await this.runAll(plan.triggers);
        summary.triggers = plan.triggers.filter((statement) => statement.sql.startsWith("CREATE")).length;
      });

      await this.step("Setting sequence values", () => this.restoreSequenceValues(sequenceStates));
    } catch (error) {
      if (error instanceof CopyStepError || typeof error?.statusCode === "number") throw error;
      throw new CopyStepError(this.currentStep, this.currentObject, error);
    }

    return { summary, tables: copiedTables, steps: this.steps };
  }

  checkCancelled() {
    if (this.signal?.aborted) {
      const error = new Error("Cancelled");
      error.cancelled = true;
      throw error;
    }
  }

  async step(name, work) {
    this.checkCancelled();
    this.currentStep = name;
    this.currentObject = null;
    this.onStep(name);
    const started = Date.now();
    const result = await work();
    this.steps.push({ step: name, duration_ms: Date.now() - started });
    return result;
  }

  async run(sql, label) {
    this.currentObject = label;
    await this.destination.query(sql);
  }

  async runAll(statements) {
    for (const statement of statements) {
      await this.run(statement.sql, statement.label);
    }
  }

  async runWithRetries(statements) {
    let pending = statements;
    let failures = [];
    while (pending.length > 0) {
      failures = [];
      for (const statement of pending) {
        this.currentObject = statement.label;
        await this.destination.query("SAVEPOINT db_backup_local_attempt");
        try {
          await this.destination.query(statement.sql);
          await this.destination.query("RELEASE SAVEPOINT db_backup_local_attempt");
        } catch (error) {
          await this.destination.query("ROLLBACK TO SAVEPOINT db_backup_local_attempt");
          await this.destination.query("RELEASE SAVEPOINT db_backup_local_attempt");
          failures.push({ statement, error });
        }
      }
      if (failures.length === pending.length) return failures;
      pending = failures.map((failure) => failure.statement);
    }
    return [];
  }

  async copyTable(table) {
    const target = qualified(table.schema, table.name);
    this.currentObject = `${table.schema}.${table.name}`;
    const columns = table.columns.filter((column) => !column.generated);

    if (columns.length === 0) {
      const { rows } = await this.source.query(`SELECT count(*)::text AS count FROM ${target}`);
      const count = Number(rows[0]?.count ?? 0);
      for (let i = 0; i < count; i += 1) {
        await this.destination.query(`INSERT INTO ${target} DEFAULT VALUES`);
      }
      return count;
    }

    const columnList = columns.map((column) => quoteIdent(column.name)).join(", ");
    const reader = this.source.query(copyTo(`COPY ${target} (${columnList}) TO STDOUT`));
    const writer = this.destination.query(copyFrom(`COPY ${target} (${columnList}) FROM STDIN`));
    const onBytes = this.onBytes;
    const counter = new Transform({
      transform(chunk, _encoding, callback) {
        onBytes(chunk.length);
        callback(null, chunk);
      },
    });
    // Cancelling destroys the streams (the destination transaction is then rolled back).
    await pipeline(reader, counter, writer, ...(this.signal ? [{ signal: this.signal }] : []));
    return writer.rowCount;
  }

  async readSequenceStates(sequences) {
    if (sequences.length === 0) return [];
    this.currentObject = null;
    const sql = sequences
      .map(
        (sequence, index) =>
          `SELECT ${index} AS idx, last_value::text AS last_value, is_called FROM ${qualified(sequence.schema, sequence.name)}`
      )
      .join("\nUNION ALL\n");
    const { rows } = await this.source.query(sql);
    return rows.map((row) => {
      const sequence = sequences[Number(row.idx)];
      return {
        name: qualified(sequence.schema, sequence.name),
        identity_table: sequence.identity_table,
        identity_column: sequence.identity_column,
        last_value: row.last_value,
        is_called: row.is_called,
      };
    });
  }

  async restoreSequenceValues(states) {
    if (states.length === 0) return;
    this.currentObject = `${states.length} sequences`;
    await this.destination.query(
      `SELECT count(pg_catalog.setval(s.target::pg_catalog.regclass, s.last_value::bigint, s.is_called))::int AS restored
         FROM (
           SELECT CASE WHEN x.identity_table IS NOT NULL AND x.identity_column IS NOT NULL
                       THEN pg_catalog.pg_get_serial_sequence(x.identity_table, x.identity_column)
                       ELSE x.name END AS target,
                  x.last_value, x.is_called
             FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::boolean[])
                  AS x(name, identity_table, identity_column, last_value, is_called)
         ) s
        WHERE s.target IS NOT NULL`,
      [
        states.map((state) => state.name),
        states.map((state) => state.identity_table),
        states.map((state) => state.identity_column),
        states.map((state) => state.last_value),
        states.map((state) => state.is_called),
      ]
    );
  }
}

module.exports = {
  COPY_STEPS,
  CopyStepError,
  PostgresCopier,
  destinationContents,
  listSourceTables,
  missingDestinationExtensions,
  sourceExtensions,
  tableKey,
  unreadableSourceObjects,
  unsupportedSourceFeatures,
};
