#include "MigrationEngine.hpp"
#include "json_parser.hpp"
#include "SchemaRegistry.hpp"
#include "SalveMetadataManager.hpp"
#include "../sync/SyncContract.hpp"
#include "../sync/SyncDefinitionStore.hpp"
#include "../sync/SyncCursorStore.hpp"

#include <cctype>
#include <sstream>
#include <algorithm>
#include <stdexcept>
#include <unordered_set>

namespace margelo::nitro::salvedb {

MigrationEngine::MigrationEngine(std::shared_ptr<SQLiteConnection> conn)
  : _db(std::move(conn)) {}

namespace {

// Rolls back on scope exit unless commit() ran, so a mid-sequence throw can't leave a half-applied migration.
class TransactionGuard {
public:
  explicit TransactionGuard(SQLiteConnection& conn) : _db(conn) {
    _db.beginTransaction();
  }

  TransactionGuard(const TransactionGuard&) = delete;
  TransactionGuard& operator=(const TransactionGuard&) = delete;

  ~TransactionGuard() {
    if (!_committed) {
      try {
        _db.rollback();
      } catch (...) {
        // destructors must not throw
      }
    }
  }

  void commit() {
    _db.commit();
    _committed = true;
  }

private:
  SQLiteConnection& _db;
  bool _committed = false;
};

std::string formatDefaultLiteral(const json::Value& v) {
  if (v.isString()) {
    std::string escaped;
    for (char c : v.asString()) {
      if (c == '\'') escaped += "''";
      else escaped += c;
    }
    return "'" + escaped + "'";
  }
  if (v.isBool()) return v.asBool() ? "1" : "0";
  if (v.isNumber()) {
    double d = v.asNumber();
    if (d == static_cast<double>(static_cast<long long>(d))) {
      return std::to_string(static_cast<long long>(d));
    }
    std::ostringstream oss;
    oss.precision(17);
    oss << d;
    return oss.str();
  }
  return "NULL";
}

} // namespace

// ── Schema version table ─────────────────────────────────────────────────────

static constexpr auto kVersionTable = R"sql(
  CREATE TABLE IF NOT EXISTS _salve_schema_versions (
    name    TEXT PRIMARY KEY,
    version INTEGER NOT NULL
  );
)sql";

// ── Sync queue / apply lock (global, created once regardless of schema) ──────

static constexpr auto kSyncQueueTable = R"sql(
  CREATE TABLE IF NOT EXISTS sync_queue (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    operation  TEXT    NOT NULL,
    entity     TEXT    NOT NULL,
    entity_id  TEXT    NOT NULL,
    payload    TEXT    NOT NULL,
    updated_at INTEGER NOT NULL,
    status     TEXT    NOT NULL DEFAULT 'PENDING',
    retryCount INTEGER NOT NULL DEFAULT 0,
    lastError  TEXT
  );
)sql";

static constexpr auto kSyncQueueEntityIndex = R"sql(
  CREATE INDEX IF NOT EXISTS idx_sync_queue_entity_id ON sync_queue (entity, id);
)sql";

static constexpr auto kSyncApplyLockTable = R"sql(
  CREATE TABLE IF NOT EXISTS _sync_apply_lock (
    id INTEGER PRIMARY KEY CHECK (id = 1)
  );
)sql";

static constexpr auto kSyncCursorTable = R"sql(
  CREATE TABLE IF NOT EXISTS _salve_sync_cursors (
    entity TEXT PRIMARY KEY,
    cursor TEXT NOT NULL
  );
)sql";

static constexpr auto kSyncDefinitionTable = R"sql(
  CREATE TABLE IF NOT EXISTS _salve_sync_definitions (
    name       TEXT PRIMARY KEY,
    definition TEXT NOT NULL
  );
)sql";

static constexpr auto kSyncMetadataTable = R"sql(
  CREATE TABLE IF NOT EXISTS _salve_sync_metadata (
    tableName  TEXT NOT NULL,
    localId    TEXT NOT NULL,
    entityId   TEXT NOT NULL,
    remoteId   TEXT,
    operation  TEXT NOT NULL,
    status     TEXT NOT NULL,
    retryCount INTEGER DEFAULT 0,
    lastError  TEXT,
    version    INTEGER,
    createdAt  INTEGER NOT NULL,
    updatedAt  INTEGER NOT NULL,
    syncedAt   INTEGER,
    PRIMARY KEY (tableName, localId)
  );
)sql";

static constexpr auto kSyncMetadataRemoteIdIndex = R"sql(
  CREATE INDEX IF NOT EXISTS idx_salve_sync_metadata_remote_id
    ON _salve_sync_metadata (tableName, remoteId);
)sql";

// ON CONFLICT target for the sync triggers below: a trigger only ever knows
// NEW/OLD's current PK, so upserts must key off entityId, not the frozen localId.
static constexpr auto kSyncMetadataEntityIdIndex = R"sql(
  CREATE UNIQUE INDEX IF NOT EXISTS idx_salve_sync_metadata_entity_id
    ON _salve_sync_metadata (tableName, entityId);
)sql";

static constexpr auto kRelationsTable = R"sql(
  CREATE TABLE IF NOT EXISTS _salve_relations (
    childTable  TEXT NOT NULL,
    fkColumn    TEXT NOT NULL,
    parentTable TEXT NOT NULL,
    PRIMARY KEY (childTable, fkColumn)
  );
)sql";

static constexpr auto kRelationsParentIndex = R"sql(
  CREATE INDEX IF NOT EXISTS idx_salve_relations_parent
    ON _salve_relations (parentTable);
)sql";

int MigrationEngine::storedVersion(const std::string& schemaName) {
  auto result = _db->execute(
    "SELECT version FROM _salve_schema_versions WHERE name = ?",
    { schemaName }
  );
  if (result.rows.empty()) return 0;
  return static_cast<int>(std::get<double>(result.rows[0][0]));
}

void MigrationEngine::setStoredVersion(const std::string& schemaName, int version) {
  _db->execute(
    "INSERT OR REPLACE INTO _salve_schema_versions (name, version) VALUES (?, ?)",
    { schemaName, static_cast<double>(version) }
  );
}

// ── Column type mapping ───────────────────────────────────────────────────────

std::string MigrationEngine::sqliteType(const std::string& colType) const {
  if (colType == "text")     return "TEXT";
  if (colType == "integer")  return "INTEGER";
  if (colType == "real")     return "REAL";
  if (colType == "boolean")  return "INTEGER"; // stored as 0/1
  if (colType == "datetime") return "INTEGER"; // stored as epoch millis
  if (colType == "blob")     return "BLOB";
  return "TEXT";
}

// ── Existing columns ──────────────────────────────────────────────────────────

std::vector<MigrationEngine::TableColumn> MigrationEngine::tableColumns(const std::string& tableName) {
  auto result = _db->execute("PRAGMA table_info(\"" + tableName + "\")", {});
  std::vector<TableColumn> cols;
  cols.reserve(result.rows.size());
  for (auto& row : result.rows) {
    // PRAGMA table_info columns: cid, name, type, notnull, dflt_value, pk
    if (row.size() < 6 || !std::holds_alternative<std::string>(row[1])) continue;
    TableColumn col;
    col.name = std::get<std::string>(row[1]);
    if (std::holds_alternative<std::string>(row[2])) col.type = std::get<std::string>(row[2]);
    if (std::holds_alternative<double>(row[5])) col.pkOrder = static_cast<int>(std::get<double>(row[5]));
    cols.push_back(std::move(col));
  }
  return cols;
}

std::vector<std::string> MigrationEngine::existingColumns(const std::string& tableName) {
  std::vector<std::string> names;
  for (auto& col : tableColumns(tableName)) names.push_back(std::move(col.name));
  return names;
}

bool MigrationEngine::tableExists(const std::string& tableName) {
  auto result = _db->execute(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
    { tableName }
  );
  return !result.rows.empty();
}

// ── CREATE TABLE ──────────────────────────────────────────────────────────────

void MigrationEngine::createTable(const SchemaDef& schema) {
  std::ostringstream ddl;
  ddl << "CREATE TABLE IF NOT EXISTS \"" << schema.name << "\" (\n";

  bool first = true;
  for (auto& [colName, col] : schema.columns) {
    if (!first) ddl << ",\n";
    first = false;
    ddl << "  \"" << colName << "\" " << sqliteType(col.type);
    if (!col.nullable) ddl << " NOT NULL";
    if (col.unique)    ddl << " UNIQUE";
    if (col.defaultLiteral) ddl << " DEFAULT " << *col.defaultLiteral;
    if (colName == schema.primaryKey) ddl << " PRIMARY KEY";
  }

  ddl << "\n);";
  _db->exec(ddl.str());
}

// ── CREATE INDEX ──────────────────────────────────────────────────────────────

// Runs on every registration, not only on CREATE TABLE, so an index declared
// in a later schema version also lands on the table that already exists.
void MigrationEngine::createIndexes(const SchemaDef& schema) {
  for (auto& idx : schema.indexes) {
    std::ostringstream idxDdl;
    idxDdl << "CREATE " << (idx.unique ? "UNIQUE " : "") << "INDEX IF NOT EXISTS \""
           << idx.name << "\" ON \"" << schema.name << "\" (";
    for (size_t i = 0; i < idx.columns.size(); ++i) {
      if (i) idxDdl << ", ";
      idxDdl << "\"" << idx.columns[i] << "\"";
    }
    idxDdl << ");";
    _db->exec(idxDdl.str());
  }
}

// ── Compatibility with the table already on disk ─────────────────────────────

namespace {

enum class Affinity { Integer, Text, Blob, Real, Numeric };

// SQLite's own rule for deriving a column's affinity from its declared type.
Affinity affinityOf(const std::string& declaredType) {
  std::string t;
  t.reserve(declaredType.size());
  for (char c : declaredType) t += static_cast<char>(std::toupper(static_cast<unsigned char>(c)));

  auto has = [&t](const char* needle) { return t.find(needle) != std::string::npos; };
  if (has("INT")) return Affinity::Integer;
  if (has("CHAR") || has("CLOB") || has("TEXT")) return Affinity::Text;
  if (t.empty() || has("BLOB")) return Affinity::Blob;
  if (has("REAL") || has("FLOA") || has("DOUB")) return Affinity::Real;
  return Affinity::Numeric;
}

template <typename Column>
const Column* findColumn(const std::vector<Column>& columns, const std::string& name) {
  auto it = std::find_if(columns.begin(), columns.end(), [&](const Column& c) { return c.name == name; });
  return it == columns.end() ? nullptr : &*it;
}

} // namespace

void MigrationEngine::assertCompatible(const SchemaDef& schema, const std::vector<TableColumn>& existing) const {
  std::vector<const TableColumn*> pk;
  for (auto& col : existing) {
    if (col.pkOrder > 0) pk.push_back(&col);
  }
  std::sort(pk.begin(), pk.end(), [](const TableColumn* a, const TableColumn* b) { return a->pkOrder < b->pkOrder; });

  if (pk.size() != 1 || pk.front()->name != schema.primaryKey) {
    std::string current = "no primary key";
    if (!pk.empty()) {
      current = "primary key ";
      for (size_t i = 0; i < pk.size(); ++i) current += (i ? ", '" : "'") + pk[i]->name + "'";
    }
    throw std::runtime_error(
      "registerSchema: table '" + schema.name + "' already exists with " + current +
      ", but the schema declares primaryKey '" + schema.primaryKey +
      "'. The primary key of an existing table can't be changed: keep the original primaryKey, "
      "or drop the table before register() to have it recreated (its rows are lost)."
    );
  }

  for (auto& [colName, col] : schema.columns) {
    const TableColumn* current = findColumn(existing, colName);
    if (current == nullptr) continue; // new column, added by migrateTable

    std::string declared = sqliteType(col.type);
    if (affinityOf(current->type) == affinityOf(declared)) continue;

    throw std::runtime_error(
      "registerSchema: column '" + colName + "' of table '" + schema.name + "' already exists as " +
      (current->type.empty() ? std::string("an untyped column") : current->type) +
      ", but the schema declares type '" + col.type + "' (" + declared +
      "). The type of an existing column can't be changed: keep the original type, add a new column, "
      "or drop the table before register() to have it recreated (its rows are lost)."
    );
  }
}

// ── ALTER TABLE ADD COLUMN (migration) ───────────────────────────────────────

bool MigrationEngine::migrateTable(const SchemaDef& schema, const std::vector<TableColumn>& existing) {
  bool added = false;

  for (auto& [colName, col] : schema.columns) {
    if (findColumn(existing, colName) == nullptr) {
      added = true;
      std::ostringstream alter;
      alter << "ALTER TABLE \"" << schema.name << "\" ADD COLUMN \""
            << colName << "\" " << sqliteType(col.type);
      if (col.defaultLiteral) {
        alter << " DEFAULT " << *col.defaultLiteral;
      } else if (!col.nullable) {
        // No declared default, but NOT NULL needs one to backfill existing rows.
        const std::string& t = col.type;
        if (t == "integer" || t == "boolean" || t == "datetime" || t == "real")
          alter << " DEFAULT 0";
        else if (t == "blob")
          alter << " DEFAULT (X'')";
        else
          alter << " DEFAULT ''";
      }
      _db->exec(alter.str());

      // ALTER TABLE ADD COLUMN can't carry a UNIQUE constraint directly.
      if (col.unique) {
        _db->exec("CREATE UNIQUE INDEX IF NOT EXISTS \"" + schema.name + "_" + colName +
                    "_unique\" ON \"" + schema.name + "\" (\"" + colName + "\")");
      }
    }
  }

  return added;
}

// ── Sync triggers ──────────────────────────────────────────────────────────

namespace {

std::string buildJsonObjectArgs(const SchemaDef& schema, const std::string& rowAlias) {
  std::ostringstream args;
  bool first = true;
  for (auto& [colName, col] : schema.columns) {
    if (!first) args << ", ";
    first = false;
    args << "'" << colName << "', " << rowAlias << ".\"" << colName << "\"";
  }
  return args.str();
}

} // namespace

void MigrationEngine::createSyncTriggers(const SchemaDef& schema) {
  const std::string& t  = schema.name;
  const std::string& pk = schema.primaryKey;
  std::string rowCols = buildJsonObjectArgs(schema, "NEW");

  std::ostringstream insertTrig;
  insertTrig << "CREATE TRIGGER IF NOT EXISTS \"" << t << "_sync_after_insert\"\n"
             << "AFTER INSERT ON \"" << t << "\"\n"
             << "WHEN NOT EXISTS (SELECT 1 FROM _sync_apply_lock)\n"
             << "BEGIN\n"
             << "  INSERT INTO sync_queue (operation, entity, entity_id, payload, updated_at)\n"
             << "  VALUES ('insert', '" << t << "', NEW.\"" << pk << "\",\n"
             << "    json_object(" << rowCols << "),\n"
             << "    CAST(strftime('%s','now') * 1000 AS INTEGER));\n"
             << "  INSERT INTO _salve_sync_metadata\n"
             << "    (tableName, localId, entityId, remoteId, operation, status, retryCount, version, createdAt, updatedAt, syncedAt)\n"
             << "  VALUES ('" << t << "', NEW.\"" << pk << "\", NEW.\"" << pk << "\", NULL, 'insert', 'PENDING', 0, NULL,\n"
             << "    CAST(strftime('%s','now') * 1000 AS INTEGER),\n"
             << "    CAST(strftime('%s','now') * 1000 AS INTEGER), NULL)\n"
             << "  ON CONFLICT(tableName, entityId) DO UPDATE SET\n"
             << "    operation = excluded.operation,\n"
             << "    status    = excluded.status,\n"
             << "    updatedAt = excluded.updatedAt;\n"
             << "END;";
  _db->exec(insertTrig.str());

  std::ostringstream updateTrig;
  updateTrig << "CREATE TRIGGER IF NOT EXISTS \"" << t << "_sync_after_update\"\n"
             << "AFTER UPDATE ON \"" << t << "\"\n"
             << "WHEN NOT EXISTS (SELECT 1 FROM _sync_apply_lock)\n"
             << "BEGIN\n"
             << "  INSERT INTO sync_queue (operation, entity, entity_id, payload, updated_at)\n"
             << "  VALUES ('update', '" << t << "', NEW.\"" << pk << "\",\n"
             << "    json_object(" << rowCols << "),\n"
             << "    CAST(strftime('%s','now') * 1000 AS INTEGER));\n"
             << "  INSERT INTO _salve_sync_metadata\n"
             << "    (tableName, localId, entityId, remoteId, operation, status, retryCount, version, createdAt, updatedAt, syncedAt)\n"
             << "  VALUES ('" << t << "', NEW.\"" << pk << "\", NEW.\"" << pk << "\", NULL,\n"
             << "    CASE WHEN NEW.\"deletedAt\" IS NOT NULL THEN 'delete' ELSE 'update' END,\n"
             << "    CASE WHEN NEW.\"deletedAt\" IS NOT NULL THEN 'DELETED' ELSE 'PENDING' END,\n"
             << "    0, NULL,\n"
             << "    CAST(strftime('%s','now') * 1000 AS INTEGER),\n"
             << "    CAST(strftime('%s','now') * 1000 AS INTEGER), NULL)\n"
             << "  ON CONFLICT(tableName, entityId) DO UPDATE SET\n"
             << "    operation = excluded.operation,\n"
             << "    status    = excluded.status,\n"
             << "    updatedAt = excluded.updatedAt;\n"
             << "END;";
  _db->exec(updateTrig.str());

  // PK-only payload: the row is already gone by the time AFTER DELETE fires.
  std::ostringstream deleteTrig;
  deleteTrig << "CREATE TRIGGER IF NOT EXISTS \"" << t << "_sync_after_delete\"\n"
             << "AFTER DELETE ON \"" << t << "\"\n"
             << "WHEN NOT EXISTS (SELECT 1 FROM _sync_apply_lock)\n"
             << "BEGIN\n"
             << "  INSERT INTO sync_queue (operation, entity, entity_id, payload, updated_at)\n"
             << "  VALUES ('delete', '" << t << "', OLD.\"" << pk << "\",\n"
             << "    json_object('" << pk << "', OLD.\"" << pk << "\"),\n"
             << "    CAST(strftime('%s','now') * 1000 AS INTEGER));\n"
             << "  INSERT INTO _salve_sync_metadata\n"
             << "    (tableName, localId, entityId, remoteId, operation, status, retryCount, version, createdAt, updatedAt, syncedAt)\n"
             << "  VALUES ('" << t << "', OLD.\"" << pk << "\", OLD.\"" << pk << "\", NULL, 'delete', 'DELETED', 0, NULL,\n"
             << "    CAST(strftime('%s','now') * 1000 AS INTEGER),\n"
             << "    CAST(strftime('%s','now') * 1000 AS INTEGER), NULL)\n"
             << "  ON CONFLICT(tableName, entityId) DO UPDATE SET\n"
             << "    operation = excluded.operation,\n"
             << "    status    = excluded.status,\n"
             << "    updatedAt = excluded.updatedAt;\n"
             << "END;";
  _db->exec(deleteTrig.str());
}

// A no-op AFTER DELETE trigger. Its only purpose is presence: SQLite's
// "truncate optimization" (a bare `DELETE FROM t` with no WHERE drops the
// btree instead of visiting rows) skips sqlite3_update_hook entirely, and it's
// only disabled by the table having a DELETE trigger. Schemas without
// sync.enabled otherwise get no triggers at all, so table-change
// notifications for their bare deletes were silently lost (#63).
void MigrationEngine::createChangeNotificationTrigger(const SchemaDef& schema) {
  const std::string& t = schema.name;
  _db->exec(
    "CREATE TRIGGER IF NOT EXISTS \"" + t + "_change_notify_delete\"\n"
    "AFTER DELETE ON \"" + t + "\"\n"
    "BEGIN SELECT 1; END;"
  );
}

void MigrationEngine::createRelationIndexes(const SchemaDef& schema) {
  for (auto& rel : schema.relations) {
    _db->exec(
      "CREATE INDEX IF NOT EXISTS \"" + schema.name + "_" + rel.column + "_fk_idx\""
      " ON \"" + schema.name + "\" (\"" + rel.column + "\")"
    );
  }
}

void MigrationEngine::dropSyncTriggers(const SchemaDef& schema) {
  const std::string& t = schema.name;
  _db->exec("DROP TRIGGER IF EXISTS \"" + t + "_sync_after_insert\";");
  _db->exec("DROP TRIGGER IF EXISTS \"" + t + "_sync_after_update\";");
  _db->exec("DROP TRIGGER IF EXISTS \"" + t + "_sync_after_delete\";");
}

// ── Public: registerSchema ────────────────────────────────────────────────────

void MigrationEngine::registerSchema(const SchemaDef& schema) {
  TransactionGuard txn(*_db);

  // Ensure version tracking / sync queue tables exist
  _db->exec(kVersionTable);
  _db->exec(kSyncQueueTable);
  _db->exec(kSyncQueueEntityIndex);
  _db->exec(kSyncApplyLockTable);
  _db->exec(kSyncCursorTable);
  _db->exec(kSyncDefinitionTable);
  _db->exec(kSyncMetadataTable);
  _db->exec(kSyncMetadataRemoteIdIndex);

  // Retro-migration for installs created before entityId existed (#77):
  // split the frozen localId from the mutable "current PK" tracking column.
  auto metadataColumns = existingColumns("_salve_sync_metadata");
  if (std::find(metadataColumns.begin(), metadataColumns.end(), "entityId") == metadataColumns.end()) {
    _db->exec("ALTER TABLE _salve_sync_metadata ADD COLUMN entityId TEXT NOT NULL DEFAULT ''");
    _db->exec("UPDATE _salve_sync_metadata SET entityId = localId WHERE entityId = ''");
  }
  _db->exec(kSyncMetadataEntityIdIndex);

  // Retro-migration: sync_queue gains status/retryCount/lastError (#84).
  auto queueColumns = existingColumns("sync_queue");
  if (std::find(queueColumns.begin(), queueColumns.end(), "status") == queueColumns.end()) {
    _db->exec("ALTER TABLE sync_queue ADD COLUMN status     TEXT    NOT NULL DEFAULT 'PENDING'");
    _db->exec("ALTER TABLE sync_queue ADD COLUMN retryCount INTEGER NOT NULL DEFAULT 0");
    _db->exec("ALTER TABLE sync_queue ADD COLUMN lastError  TEXT");
  }

  // Engine migration (#84): cursor format changed, reset once so pull restarts from since=0.
  constexpr int kSyncEngineVersion = 2;
  constexpr auto kSyncEngineVersionKey = "_salve_sync_engine";
  if (storedVersion(kSyncEngineVersionKey) < kSyncEngineVersion) {
    SyncCursorStore(_db).removeAll();
    setStoredVersion(kSyncEngineVersionKey, kSyncEngineVersion);
  }

  _db->exec(kRelationsTable);
  _db->exec(kRelationsParentIndex);

  int stored = storedVersion(schema.name);
  bool columnsChanged = false;

  if (!tableExists(schema.name)) {
    createTable(schema);
    columnsChanged = true;
  } else {
    // Any version, even the same or none stored (reset() keeps the tables): reserved
    // columns from a library upgrade still have to land.
    auto existing = tableColumns(schema.name);
    assertCompatible(schema, existing);
    columnsChanged = migrateTable(schema, existing) || stored == 0;
  }

  createIndexes(schema);
  createChangeNotificationTrigger(schema);

  if (schema.sync.enabled) {
    if (columnsChanged) {
      dropSyncTriggers(schema);
    }
    createSyncTriggers(schema);
    // Backfill only once (first time metadata table is used for this schema).
    auto backfillCheck = _db->execute(
      "SELECT 1 FROM _salve_sync_metadata WHERE tableName = ? LIMIT 1",
      { schema.name }
    );
    if (backfillCheck.rows.empty()) {
      SalveMetadataManager(_db).backfillSyncedRows(schema.name, schema.primaryKey);
    }
  } else {
    dropSyncTriggers(schema);
  }

  if (schema.version != stored) {
    setStoredVersion(schema.name, schema.version);
  }

  SyncDefinitionStore defStore(_db);
  if (schema.sync.enabled) {
    defStore.save(schema.name, schema.sync.definition);
  } else {
    defStore.remove(schema.name);
  }

  RelationStore(_db).replaceForChild(schema.name, schema.relations);
  createRelationIndexes(schema);

  txn.commit();

  std::unordered_set<std::string> booleanColumns;
  for (auto& [colName, col] : schema.columns) {
    if (col.type == "boolean") booleanColumns.insert(colName);
  }
  SchemaRegistry::shared().registerBooleanColumns(schema.name, std::move(booleanColumns));
}

// ── JSON parsing ──────────────────────────────────────────────────────────────

SchemaDef MigrationEngine::parseSchemaJson(const std::string& jsonStr) {
  auto root = json::parse(jsonStr);
  if (!root.isObject())
    throw std::runtime_error("registerSchema: JSON must be an object");

  SchemaDef schema;
  schema.name       = root.getString("name");
  schema.version    = static_cast<int>(root.getNumber("version", 1));
  schema.primaryKey = root.getString("primaryKey");

  if (schema.name.empty())
    throw std::runtime_error("registerSchema: 'name' is required");
  if (schema.name.rfind("_salve", 0) == 0)
    throw std::runtime_error("registerSchema: schema names starting with '_salve' are reserved for system tables");
  if (schema.primaryKey.empty())
    throw std::runtime_error("registerSchema: 'primaryKey' is required");

  auto columnsVal = root.get("columns");
  if (columnsVal && columnsVal->get().isObject()) {
    for (auto& [colName, colVal] : columnsVal->get().asObject()) {
      ColumnDef col;
      col.type     = colVal.getString("type", "text");
      col.nullable = colVal.getBool("nullable", true);
      col.unique   = colVal.getBool("unique", false);
      col.hasDef   = colVal.has("default");
      if (col.hasDef) {
        col.defaultLiteral = formatDefaultLiteral(colVal.get("default")->get());
      }
      schema.columns[colName] = col;
    }
  }

  auto indexesVal = root.get("indexes");
  if (indexesVal && indexesVal->get().isArray()) {
    for (auto& idxVal : indexesVal->get().asArray()) {
      if (!idxVal.isObject()) continue;
      IndexDef idx;
      idx.name   = idxVal.getString("name");
      idx.unique = idxVal.getBool("unique", false);
      auto colsVal = idxVal.get("columns");
      if (colsVal && colsVal->get().isArray()) {
        for (auto& c : colsVal->get().asArray()) {
          if (c.isString()) idx.columns.push_back(c.asString());
        }
      }
      if (!idx.name.empty() && !idx.columns.empty()) {
        schema.indexes.push_back(std::move(idx));
      }
    }
  }

  auto relationsVal = root.get("relations");
  if (relationsVal && relationsVal->get().isArray()) {
    for (auto& relVal : relationsVal->get().asArray()) {
      if (!relVal.isObject()) continue;
      RelationDef rel;
      rel.column     = relVal.getString("column");
      rel.references = relVal.getString("references");
      if (rel.references.empty())
        throw std::runtime_error("registerSchema: relation 'references' is required");
      if (!schema.columns.count(rel.column))
        throw std::runtime_error("registerSchema: relation column '" + rel.column + "' is not a declared column");
      bool duplicate = std::any_of(schema.relations.begin(), schema.relations.end(),
        [&](const RelationDef& r) { return r.column == rel.column; });
      if (duplicate)
        throw std::runtime_error("registerSchema: relation column '" + rel.column + "' is already declared");
      schema.relations.push_back(std::move(rel));
    }
  }

  auto syncVal = root.get("sync");
  if (syncVal && syncVal->get().isObject()) {
    const json::Value& syncObj = syncVal->get();
    schema.sync.enabled    = syncObj.getBool("enabled", false);
    schema.sync.definition = syncObj;

    if (schema.sync.enabled) {
      SyncContract contract = SyncContract::fromDefinition(syncObj);

      if (contract.conflict.strategy == "lastWriteWins") {
        auto field = schema.columns.find(contract.conflict.field);
        bool valid = field != schema.columns.end()
          && field->second.type == "datetime"
          && !field->second.nullable;
        if (!valid) {
          std::string hint = contract.conflict.fieldExplicit
            ? "" // the developer already chose this name — nothing more to suggest
            : " ('" + contract.conflict.field + "' is the default when sync.conflict.field is not set — "
              "pass a different sync.conflict.field to use another column instead)";
          throw std::runtime_error(
            "registerSchema: sync.conflict.strategy 'lastWriteWins' requires a NOT NULL 'datetime' column named '" +
            contract.conflict.field + "'" + hint
          );
        }
      }
    }
  }

  if (schema.columns.count("deletedAt")) {
    throw std::runtime_error("registerSchema: 'deletedAt' is a reserved column managed by SalveDb");
  }
  ColumnDef deletedAtCol;
  deletedAtCol.type = "datetime";
  deletedAtCol.nullable = true;
  schema.columns["deletedAt"] = deletedAtCol;

  return schema;
}

} // namespace margelo::nitro::salvedb
