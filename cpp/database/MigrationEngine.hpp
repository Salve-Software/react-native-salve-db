#pragma once

#include "SQLiteConnection.hpp"
#include "json_parser.hpp"
#include "OrderedMap.hpp"
#include "../sync/RelationStore.hpp"
#include <memory>
#include <string>
#include <vector>
#include <optional>

namespace margelo::nitro::salvedb {

struct ColumnDef {
  std::string type;
  bool nullable = true;
  bool unique   = false;
  bool hasDef   = false;
  // SQL-ready literal for `default` (e.g. "'x'", "42", "1"), set iff hasDef.
  std::optional<std::string> defaultLiteral;
};

struct IndexDef {
  std::string name;
  std::vector<std::string> columns;
  bool unique = false;
};

struct SyncSettings {
  bool enabled = false;
  json::Value definition; // full `sync` JSON object, unparsed
};

struct SchemaDef {
  std::string name;
  int version = 1;
  std::string primaryKey;
  OrderedMap<ColumnDef> columns;
  std::vector<IndexDef> indexes;
  std::vector<RelationDef> relations;
  SyncSettings sync;
};

/**
 * Owns schema lifecycle for one SQLite connection: creates tables on first
 * registration, adds missing columns on version bumps (ADD COLUMN only, no
 * DROP/RENAME), creates the declared indexes that are missing, and keeps sync
 * triggers/relation indexes in sync with the declared schema. Called once per
 * schema via `registerSchema`.
 */
class MigrationEngine {
public:
  explicit MigrationEngine(std::shared_ptr<SQLiteConnection> conn);

  // Idempotent: creates table if absent, adds missing columns, bumps version.
  void registerSchema(const SchemaDef& schema);

  static SchemaDef parseSchemaJson(const std::string& json);

private:
  std::shared_ptr<SQLiteConnection> _db;

  // One row of PRAGMA table_info.
  struct TableColumn {
    std::string name;
    std::string type; // as declared in the table's DDL, e.g. "INTEGER"
    int pkOrder = 0;  // 1-based position in the primary key, 0 if not part of it
  };

  void createTable(const SchemaDef& schema);
  // Throws if the table can't become `schema` through ADD COLUMN alone (primary key or column type changed).
  void assertCompatible(const SchemaDef& schema, const std::vector<TableColumn>& existing) const;
  bool migrateTable(const SchemaDef& schema, const std::vector<TableColumn>& existing); // true if a column was added
  void createIndexes(const SchemaDef& schema); // IF NOT EXISTS, safe to repeat

  int storedVersion(const std::string& schemaName);
  void setStoredVersion(const std::string& schemaName, int version);

  std::string sqliteType(const std::string& colType) const;
  std::vector<TableColumn> tableColumns(const std::string& tableName);
  std::vector<std::string> existingColumns(const std::string& tableName);
  bool tableExists(const std::string& tableName);

  void createSyncTriggers(const SchemaDef& schema);
  void dropSyncTriggers(const SchemaDef& schema);
  void createChangeNotificationTrigger(const SchemaDef& schema);

  void createRelationIndexes(const SchemaDef& schema);
};

} // namespace margelo::nitro::salvedb
