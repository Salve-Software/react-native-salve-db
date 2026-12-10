#include <catch2/catch_test_macros.hpp>
#include <catch2/matchers/catch_matchers_string.hpp>
#include "../../database/MigrationEngine.hpp"
#include "../../database/SQLiteConnection.hpp"
#include "../../platform/platform.hpp"
#include <algorithm>
#include <memory>
#include <string>
#include <utility>
#include <vector>

using namespace margelo::nitro::salvedb;
using Catch::Matchers::ContainsSubstring;

namespace {

std::string uniqueDbPath(const std::string& testName) {
  static int counter = 0;
  return platform::getDocumentsDirectory() + "/" + testName + "_" + std::to_string(++counter) + ".db";
}

int storedVersion(SQLiteConnection& conn, const std::string& name) {
  auto result = conn.execute("SELECT version FROM _salve_schema_versions WHERE name = ?", { name });
  if (result.rows.empty()) return 0;
  return static_cast<int>(std::get<double>(result.rows[0][0]));
}

std::vector<std::string> columnsOf(SQLiteConnection& conn, const std::string& table) {
  auto result = conn.execute("PRAGMA table_info(\"" + table + "\")", {});
  std::vector<std::string> cols;
  for (auto& row : result.rows) cols.push_back(std::get<std::string>(row[1]));
  return cols;
}

bool indexExists(SQLiteConnection& conn, const std::string& indexName) {
  auto result = conn.execute("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?", { indexName });
  return !result.rows.empty();
}

// Empty when the index doesn't exist.
std::string tableOfIndex(SQLiteConnection& conn, const std::string& indexName) {
  auto result = conn.execute("SELECT tbl_name FROM sqlite_master WHERE type = 'index' AND name = ?", { indexName });
  return result.rows.empty() ? std::string{} : std::get<std::string>(result.rows[0][0]);
}

std::vector<std::string> columnsOfIndex(SQLiteConnection& conn, const std::string& indexName) {
  // PRAGMA index_info columns: seqno, cid, name
  auto result = conn.execute("PRAGMA index_info(\"" + indexName + "\")", {});
  std::vector<std::string> cols;
  for (auto& row : result.rows) cols.push_back(std::get<std::string>(row[2]));
  return cols;
}

// The "detail" column of EXPLAIN QUERY PLAN for a single-step query.
std::string queryPlanOf(SQLiteConnection& conn, const std::string& sql) {
  auto result = conn.execute("EXPLAIN QUERY PLAN " + sql, {});
  REQUIRE(result.rows.size() == 1);
  return std::get<std::string>(result.rows[0][3]);
}

} // namespace

TEST_CASE("registerSchema creates table and indexes from a new schema", "[migration]") {
  auto conn = std::make_shared<SQLiteConnection>(uniqueDbPath("create"));
  MigrationEngine engine(conn);

  engine.registerSchema(MigrationEngine::parseSchemaJson(R"({
    "name": "widgets", "version": 1, "primaryKey": "id",
    "columns": {
      "id": { "type": "integer" },
      "label": { "type": "text", "nullable": false },
      "sku": { "type": "text", "unique": true },
      "status": { "type": "text", "default": "pending" }
    },
    "indexes": [{ "name": "idx_widgets_label", "columns": ["label"] }]
  })"));

  REQUIRE(columnsOf(*conn, "widgets") == std::vector<std::string>{"id", "label", "sku", "status", "deletedAt"});
  REQUIRE(indexExists(*conn, "idx_widgets_label"));

  conn->execute("INSERT INTO widgets (id, label, sku) VALUES (1, 'a', 'sku-1')", {});
  CHECK_THROWS(conn->execute("INSERT INTO widgets (id, label, sku) VALUES (2, 'b', 'sku-1')", {})); // unique
  CHECK_THROWS(conn->execute("INSERT INTO widgets (id, label, sku) VALUES (3, NULL, 'sku-3')", {})); // not null

  auto defaulted = conn->execute("SELECT status FROM widgets WHERE id = 1", {});
  REQUIRE(std::get<std::string>(defaulted.rows[0][0]) == "pending");

  REQUIRE(storedVersion(*conn, "widgets") == 1);
}

TEST_CASE("registerSchema is idempotent when version is unchanged", "[migration]") {
  auto conn = std::make_shared<SQLiteConnection>(uniqueDbPath("idempotent"));
  MigrationEngine engine(conn);
  std::string schemaJson = R"({
    "name": "widgets", "version": 1, "primaryKey": "id",
    "columns": { "id": { "type": "integer" }, "label": { "type": "text" } }
  })";

  engine.registerSchema(MigrationEngine::parseSchemaJson(schemaJson));
  conn->execute("INSERT INTO widgets (id, label) VALUES (1, 'a')", {});
  engine.registerSchema(MigrationEngine::parseSchemaJson(schemaJson));

  auto rows = conn->execute("SELECT COUNT(*) FROM widgets", {});
  REQUIRE(std::get<double>(rows.rows[0][0]) == 1.0);
  REQUIRE(storedVersion(*conn, "widgets") == 1);
}

TEST_CASE("version bump with a new column applies ADD COLUMN and preserves data", "[migration]") {
  auto conn = std::make_shared<SQLiteConnection>(uniqueDbPath("addcol"));
  MigrationEngine engine(conn);

  engine.registerSchema(MigrationEngine::parseSchemaJson(R"({
    "name": "widgets", "version": 1, "primaryKey": "id",
    "columns": { "id": { "type": "integer" }, "label": { "type": "text" } }
  })"));
  conn->execute("INSERT INTO widgets (id, label) VALUES (1, 'a')", {});

  engine.registerSchema(MigrationEngine::parseSchemaJson(R"({
    "name": "widgets", "version": 2, "primaryKey": "id",
    "columns": {
      "id": { "type": "integer" }, "label": { "type": "text" }, "price": { "type": "real" }
    }
  })"));

  REQUIRE(columnsOf(*conn, "widgets") == std::vector<std::string>{"id", "label", "deletedAt", "price"});
  auto row = conn->execute("SELECT label, price FROM widgets WHERE id = 1", {});
  REQUIRE(std::get<std::string>(row.rows[0][0]) == "a");
  REQUIRE(storedVersion(*conn, "widgets") == 2);
}

TEST_CASE("ADD COLUMN with a declared default backfills existing rows on a non-empty table", "[migration]") {
  auto conn = std::make_shared<SQLiteConnection>(uniqueDbPath("addcol_default"));
  MigrationEngine engine(conn);

  engine.registerSchema(MigrationEngine::parseSchemaJson(R"({
    "name": "widgets", "version": 1, "primaryKey": "id",
    "columns": { "id": { "type": "integer" }, "label": { "type": "text" } }
  })"));
  conn->execute("INSERT INTO widgets (id, label) VALUES (1, 'a')", {});

  // SQLite rejects ADD COLUMN ... NOT NULL on a non-empty table unless the
  // ALTER statement itself carries a literal DEFAULT — this must not throw,
  // and the declared default (42), not a synthetic placeholder, must land.
  engine.registerSchema(MigrationEngine::parseSchemaJson(R"({
    "name": "widgets", "version": 2, "primaryKey": "id",
    "columns": {
      "id": { "type": "integer" }, "label": { "type": "text" },
      "priority": { "type": "integer", "nullable": false, "default": 42 }
    }
  })"));

  auto existingRow = conn->execute("SELECT priority FROM widgets WHERE id = 1", {});
  REQUIRE(std::get<double>(existingRow.rows[0][0]) == 42.0);

  conn->execute("INSERT INTO widgets (id, label) VALUES (2, 'b')", {});
  auto newRow = conn->execute("SELECT priority FROM widgets WHERE id = 2", {});
  REQUIRE(std::get<double>(newRow.rows[0][0]) == 42.0);
}

TEST_CASE("ADD COLUMN respects unique: true", "[migration]") {
  auto conn = std::make_shared<SQLiteConnection>(uniqueDbPath("addcol_unique"));
  MigrationEngine engine(conn);

  engine.registerSchema(MigrationEngine::parseSchemaJson(R"({
    "name": "widgets", "version": 1, "primaryKey": "id",
    "columns": { "id": { "type": "integer" } }
  })"));
  engine.registerSchema(MigrationEngine::parseSchemaJson(R"({
    "name": "widgets", "version": 2, "primaryKey": "id",
    "columns": { "id": { "type": "integer" }, "email": { "type": "text", "unique": true } }
  })"));

  conn->execute("INSERT INTO widgets (id, email) VALUES (1, 'a@a.com')", {});
  CHECK_THROWS(conn->execute("INSERT INTO widgets (id, email) VALUES (2, 'a@a.com')", {}));
}

TEST_CASE("an index declared in a newer version is created on the existing table", "[migration]") {
  auto conn = std::make_shared<SQLiteConnection>(uniqueDbPath("addindex"));
  MigrationEngine engine(conn);

  engine.registerSchema(MigrationEngine::parseSchemaJson(R"({
    "name": "items", "version": 2, "primaryKey": "Id",
    "columns": { "Id": { "type": "integer" }, "A": { "type": "text" } }
  })"));
  conn->execute("INSERT INTO items (Id, A) VALUES (1, 'x')", {});
  REQUIRE_FALSE(indexExists(*conn, "idx_items_a"));
  REQUIRE_THAT(queryPlanOf(*conn, "SELECT Id FROM items WHERE A = 'x'"), ContainsSubstring("SCAN"));

  std::string v3 = R"({
    "name": "items", "version": 3, "primaryKey": "Id",
    "columns": { "Id": { "type": "integer" }, "A": { "type": "text" } },
    "indexes": [{ "name": "idx_items_a", "columns": ["A"] }]
  })";
  engine.registerSchema(MigrationEngine::parseSchemaJson(v3));

  REQUIRE(tableOfIndex(*conn, "idx_items_a") == "items");
  REQUIRE(columnsOfIndex(*conn, "idx_items_a") == std::vector<std::string>{"A"});
  // The planner picks it up, which is the whole point of declaring it.
  REQUIRE_THAT(queryPlanOf(*conn, "SELECT Id FROM items WHERE A = 'x'"), ContainsSubstring("idx_items_a"));

  auto row = conn->execute("SELECT A FROM items WHERE Id = 1", {});
  REQUIRE(std::get<std::string>(row.rows[0][0]) == "x");
  REQUIRE(storedVersion(*conn, "items") == 3);

  // Registering the same schema again is a no-op for the index.
  REQUIRE_NOTHROW(engine.registerSchema(MigrationEngine::parseSchemaJson(v3)));
  REQUIRE(columnsOfIndex(*conn, "idx_items_a") == std::vector<std::string>{"A"});
}

TEST_CASE("an index over a column added in the same version bump is created after the column", "[migration]") {
  auto conn = std::make_shared<SQLiteConnection>(uniqueDbPath("addindex_newcol"));
  MigrationEngine engine(conn);

  engine.registerSchema(MigrationEngine::parseSchemaJson(R"({
    "name": "widgets", "version": 1, "primaryKey": "id",
    "columns": { "id": { "type": "integer" }, "label": { "type": "text" } }
  })"));
  conn->execute("INSERT INTO widgets (id, label) VALUES (1, 'a')", {});

  engine.registerSchema(MigrationEngine::parseSchemaJson(R"({
    "name": "widgets", "version": 2, "primaryKey": "id",
    "columns": {
      "id": { "type": "integer" }, "label": { "type": "text" }, "sku": { "type": "text" }
    },
    "indexes": [{ "name": "idx_widgets_label_sku", "columns": ["label", "sku"] }]
  })"));

  REQUIRE(tableOfIndex(*conn, "idx_widgets_label_sku") == "widgets");
  REQUIRE(columnsOfIndex(*conn, "idx_widgets_label_sku") == std::vector<std::string>{"label", "sku"});
  REQUIRE(storedVersion(*conn, "widgets") == 2);
}

TEST_CASE("an index added without a version bump is still created", "[migration]") {
  auto conn = std::make_shared<SQLiteConnection>(uniqueDbPath("addindex_sameversion"));
  MigrationEngine engine(conn);

  engine.registerSchema(MigrationEngine::parseSchemaJson(R"({
    "name": "widgets", "version": 1, "primaryKey": "id",
    "columns": { "id": { "type": "integer" }, "label": { "type": "text" } }
  })"));
  REQUIRE_FALSE(indexExists(*conn, "idx_widgets_label"));

  // Same version: covers a table whose version was already bumped by a build that skipped the index.
  engine.registerSchema(MigrationEngine::parseSchemaJson(R"({
    "name": "widgets", "version": 1, "primaryKey": "id",
    "columns": { "id": { "type": "integer" }, "label": { "type": "text" } },
    "indexes": [{ "name": "idx_widgets_label", "columns": ["label"] }]
  })"));

  REQUIRE(tableOfIndex(*conn, "idx_widgets_label") == "widgets");
  REQUIRE(columnsOfIndex(*conn, "idx_widgets_label") == std::vector<std::string>{"label"});
  REQUIRE(storedVersion(*conn, "widgets") == 1);
}

TEST_CASE("a unique index declared in a newer version is enforced on the existing table", "[migration]") {
  auto conn = std::make_shared<SQLiteConnection>(uniqueDbPath("addindex_unique"));
  MigrationEngine engine(conn);

  engine.registerSchema(MigrationEngine::parseSchemaJson(R"({
    "name": "widgets", "version": 1, "primaryKey": "id",
    "columns": { "id": { "type": "integer" }, "label": { "type": "text" } }
  })"));
  conn->execute("INSERT INTO widgets (id, label) VALUES (1, 'a')", {});
  conn->execute("INSERT INTO widgets (id, label) VALUES (2, 'b')", {});

  engine.registerSchema(MigrationEngine::parseSchemaJson(R"({
    "name": "widgets", "version": 2, "primaryKey": "id",
    "columns": { "id": { "type": "integer" }, "label": { "type": "text" } },
    "indexes": [{ "name": "idx_widgets_label_unique", "columns": ["label"], "unique": true }]
  })"));

  REQUIRE(tableOfIndex(*conn, "idx_widgets_label_unique") == "widgets");
  CHECK_THROWS_WITH(
    conn->execute("INSERT INTO widgets (id, label) VALUES (3, 'a')", {}),
    ContainsSubstring("SQLITE_CONSTRAINT"));
  REQUIRE_NOTHROW(conn->execute("INSERT INTO widgets (id, label) VALUES (3, 'c')", {}));
}

TEST_CASE("a unique index that existing rows violate fails registration and rolls the migration back", "[migration]") {
  auto conn = std::make_shared<SQLiteConnection>(uniqueDbPath("addindex_unique_violation"));
  MigrationEngine engine(conn);

  engine.registerSchema(MigrationEngine::parseSchemaJson(R"({
    "name": "widgets", "version": 1, "primaryKey": "id",
    "columns": { "id": { "type": "integer" }, "label": { "type": "text" } }
  })"));
  conn->execute("INSERT INTO widgets (id, label) VALUES (1, 'dup')", {});
  conn->execute("INSERT INTO widgets (id, label) VALUES (2, 'dup')", {});

  CHECK_THROWS_WITH(
    engine.registerSchema(MigrationEngine::parseSchemaJson(R"({
      "name": "widgets", "version": 2, "primaryKey": "id",
      "columns": {
        "id": { "type": "integer" }, "label": { "type": "text" }, "price": { "type": "real" }
      },
      "indexes": [{ "name": "idx_widgets_label_unique", "columns": ["label"], "unique": true }]
    })")),
    ContainsSubstring("SQLITE_CONSTRAINT"));

  // The column added earlier in the same registration goes away with the rollback.
  REQUIRE_FALSE(indexExists(*conn, "idx_widgets_label_unique"));
  REQUIRE(columnsOf(*conn, "widgets") == std::vector<std::string>{"id", "label", "deletedAt"});
  REQUIRE(storedVersion(*conn, "widgets") == 1);
  auto rows = conn->execute("SELECT COUNT(*) FROM widgets", {});
  REQUIRE(std::get<double>(rows.rows[0][0]) == 2.0);
}

namespace {

// Names of the primary key columns, in key order.
std::vector<std::string> primaryKeyOf(SQLiteConnection& conn, const std::string& table) {
  // PRAGMA table_info columns: cid, name, type, notnull, dflt_value, pk
  auto result = conn.execute("PRAGMA table_info(\"" + table + "\")", {});
  std::vector<std::pair<int, std::string>> keyed;
  for (auto& row : result.rows) {
    int order = static_cast<int>(std::get<double>(row[5]));
    if (order > 0) keyed.emplace_back(order, std::get<std::string>(row[1]));
  }
  std::sort(keyed.begin(), keyed.end());
  std::vector<std::string> names;
  for (auto& [order, name] : keyed) names.push_back(name);
  return names;
}

const char* kLinksKeyedOnId = R"({
  "name": "links", "version": 1, "primaryKey": "Id",
  "columns": { "Id": { "type": "integer" }, "A": { "type": "text" } }
})";

const char* kLinksKeyedOnKey = R"({
  "name": "links", "version": 2, "primaryKey": "Key",
  "columns": { "Key": { "type": "text" }, "Id": { "type": "integer" }, "A": { "type": "text" } }
})";

const char* kUpsertOnKey =
  "INSERT INTO \"links\" (\"Key\", \"Id\", \"A\") VALUES (?, 1, ?) "
  "ON CONFLICT(\"Key\") DO UPDATE SET \"A\" = excluded.\"A\"";

} // namespace

TEST_CASE("changing primaryKey on an existing table fails registration, naming the table and both keys", "[migration]") {
  auto conn = std::make_shared<SQLiteConnection>(uniqueDbPath("pk_change"));
  MigrationEngine engine(conn);

  engine.registerSchema(MigrationEngine::parseSchemaJson(kLinksKeyedOnId));
  conn->execute("INSERT INTO links (Id, A) VALUES (1, 'x')", {});

  CHECK_THROWS_WITH(
    engine.registerSchema(MigrationEngine::parseSchemaJson(kLinksKeyedOnKey)),
    ContainsSubstring("table 'links'") && ContainsSubstring("primary key 'Id'") && ContainsSubstring("primaryKey 'Key'"));

  // Nothing of the rejected version was applied, and the table still works as before.
  REQUIRE(primaryKeyOf(*conn, "links") == std::vector<std::string>{"Id"});
  REQUIRE(columnsOf(*conn, "links") == std::vector<std::string>{"Id", "A", "deletedAt"});
  REQUIRE(storedVersion(*conn, "links") == 1);
  auto row = conn->execute("SELECT A FROM links WHERE Id = 1", {});
  REQUIRE(std::get<std::string>(row.rows[0][0]) == "x");
  REQUIRE_NOTHROW(engine.registerSchema(MigrationEngine::parseSchemaJson(kLinksKeyedOnId)));
}

TEST_CASE("dropping the table before register() recreates it with the new primary key", "[migration]") {
  auto conn = std::make_shared<SQLiteConnection>(uniqueDbPath("pk_change_recreate"));
  MigrationEngine engine(conn);

  engine.registerSchema(MigrationEngine::parseSchemaJson(kLinksKeyedOnId));
  REQUIRE_THROWS(engine.registerSchema(MigrationEngine::parseSchemaJson(kLinksKeyedOnKey)));

  // The way out the error message points to.
  conn->exec("DROP TABLE links");
  REQUIRE_NOTHROW(engine.registerSchema(MigrationEngine::parseSchemaJson(kLinksKeyedOnKey)));

  REQUIRE(primaryKeyOf(*conn, "links") == std::vector<std::string>{"Key"});
  REQUIRE(storedVersion(*conn, "links") == 2);

  conn->execute(kUpsertOnKey, { std::string("2:1"), std::string("x") });
  conn->execute(kUpsertOnKey, { std::string("2:1"), std::string("y") });
  auto rows = conn->execute("SELECT A FROM links", {});
  REQUIRE(rows.rows.size() == 1);
  REQUIRE(std::get<std::string>(rows.rows[0][0]) == "y");
}

TEST_CASE("the primary key is checked even when the stored version is gone, as after reset()", "[migration]") {
  auto conn = std::make_shared<SQLiteConnection>(uniqueDbPath("pk_change_after_reset"));
  MigrationEngine engine(conn);

  engine.registerSchema(MigrationEngine::parseSchemaJson(kLinksKeyedOnId));
  // reset() empties _salve_schema_versions but keeps the tables.
  conn->exec("DELETE FROM _salve_schema_versions");
  REQUIRE(storedVersion(*conn, "links") == 0);

  CHECK_THROWS_WITH(
    engine.registerSchema(MigrationEngine::parseSchemaJson(kLinksKeyedOnKey)),
    ContainsSubstring("primary key 'Id'") && ContainsSubstring("primaryKey 'Key'"));
  REQUIRE(primaryKeyOf(*conn, "links") == std::vector<std::string>{"Id"});
  REQUIRE(storedVersion(*conn, "links") == 0);
}

TEST_CASE("a table kept by reset() still gets the columns it is missing", "[migration]") {
  auto conn = std::make_shared<SQLiteConnection>(uniqueDbPath("addcol_after_reset"));
  MigrationEngine engine(conn);

  engine.registerSchema(MigrationEngine::parseSchemaJson(kLinksKeyedOnId));
  conn->exec("DELETE FROM _salve_schema_versions");

  engine.registerSchema(MigrationEngine::parseSchemaJson(R"({
    "name": "links", "version": 2, "primaryKey": "Id",
    "columns": { "Id": { "type": "integer" }, "A": { "type": "text" }, "B": { "type": "text" } }
  })"));

  REQUIRE(columnsOf(*conn, "links") == std::vector<std::string>{"Id", "A", "deletedAt", "B"});
  REQUIRE(storedVersion(*conn, "links") == 2);
}

TEST_CASE("registering over a table that has no primary key fails registration", "[migration]") {
  auto conn = std::make_shared<SQLiteConnection>(uniqueDbPath("pk_missing"));
  MigrationEngine engine(conn);
  conn->exec("CREATE TABLE links (Id INTEGER, A TEXT)");

  CHECK_THROWS_WITH(
    engine.registerSchema(MigrationEngine::parseSchemaJson(kLinksKeyedOnId)),
    ContainsSubstring("table 'links'") && ContainsSubstring("no primary key") && ContainsSubstring("primaryKey 'Id'"));
}

TEST_CASE("changing a column's type on an existing table fails registration, naming the column and both types", "[migration]") {
  auto conn = std::make_shared<SQLiteConnection>(uniqueDbPath("type_change"));
  MigrationEngine engine(conn);

  engine.registerSchema(MigrationEngine::parseSchemaJson(kLinksKeyedOnId));
  conn->execute("INSERT INTO links (Id, A) VALUES (1, 'x')", {});

  CHECK_THROWS_WITH(
    engine.registerSchema(MigrationEngine::parseSchemaJson(R"({
      "name": "links", "version": 2, "primaryKey": "Id",
      "columns": { "Id": { "type": "integer" }, "A": { "type": "integer" }, "B": { "type": "text" } }
    })")),
    ContainsSubstring("column 'A' of table 'links'") && ContainsSubstring("TEXT") && ContainsSubstring("type 'integer'"));

  REQUIRE(columnsOf(*conn, "links") == std::vector<std::string>{"Id", "A", "deletedAt"}); // B was not added
  REQUIRE(storedVersion(*conn, "links") == 1);
  auto row = conn->execute("SELECT A FROM links WHERE Id = 1", {});
  REQUIRE(std::get<std::string>(row.rows[0][0]) == "x");
}

TEST_CASE("column types that share a storage class can replace each other", "[migration]") {
  auto conn = std::make_shared<SQLiteConnection>(uniqueDbPath("type_same_affinity"));
  MigrationEngine engine(conn);

  engine.registerSchema(MigrationEngine::parseSchemaJson(R"({
    "name": "widgets", "version": 1, "primaryKey": "id",
    "columns": { "id": { "type": "integer" }, "active": { "type": "integer" }, "seenAt": { "type": "integer" } }
  })"));

  // integer, boolean and datetime are all stored as INTEGER.
  REQUIRE_NOTHROW(engine.registerSchema(MigrationEngine::parseSchemaJson(R"({
    "name": "widgets", "version": 2, "primaryKey": "id",
    "columns": { "id": { "type": "integer" }, "active": { "type": "boolean" }, "seenAt": { "type": "datetime" } }
  })")));
  REQUIRE(storedVersion(*conn, "widgets") == 2);
}

TEST_CASE("a table created outside the library is compared by type affinity, not by type name", "[migration]") {
  auto conn = std::make_shared<SQLiteConnection>(uniqueDbPath("type_affinity_external"));
  MigrationEngine engine(conn);
  conn->exec("CREATE TABLE widgets (id BIGINT PRIMARY KEY, label VARCHAR(40), price DOUBLE, photo)");

  REQUIRE_NOTHROW(engine.registerSchema(MigrationEngine::parseSchemaJson(R"({
    "name": "widgets", "version": 1, "primaryKey": "id",
    "columns": {
      "id": { "type": "integer" }, "label": { "type": "text" },
      "price": { "type": "real" }, "photo": { "type": "blob" }
    }
  })")));
  REQUIRE(columnsOf(*conn, "widgets") == std::vector<std::string>{"id", "label", "price", "photo", "deletedAt"});

  CHECK_THROWS_WITH(
    engine.registerSchema(MigrationEngine::parseSchemaJson(R"({
      "name": "widgets", "version": 2, "primaryKey": "id",
      "columns": {
        "id": { "type": "integer" }, "label": { "type": "text" },
        "price": { "type": "text" }, "photo": { "type": "blob" }
      }
    })")),
    ContainsSubstring("column 'price' of table 'widgets'") && ContainsSubstring("DOUBLE"));
}

TEST_CASE("removing a column from the schema leaves it orphaned with data intact", "[migration]") {
  auto conn = std::make_shared<SQLiteConnection>(uniqueDbPath("dropcol"));
  MigrationEngine engine(conn);

  engine.registerSchema(MigrationEngine::parseSchemaJson(R"({
    "name": "widgets", "version": 1, "primaryKey": "id",
    "columns": {
      "id": { "type": "integer" }, "label": { "type": "text" }, "legacyNote": { "type": "text" }
    }
  })"));
  conn->execute("INSERT INTO widgets (id, label, legacyNote) VALUES (1, 'a', 'keep-me')", {});

  engine.registerSchema(MigrationEngine::parseSchemaJson(R"({
    "name": "widgets", "version": 2, "primaryKey": "id",
    "columns": { "id": { "type": "integer" }, "label": { "type": "text" } }
  })"));

  REQUIRE(columnsOf(*conn, "widgets") == std::vector<std::string>{"id", "label", "legacyNote", "deletedAt"});
  auto row = conn->execute("SELECT legacyNote FROM widgets WHERE id = 1", {});
  REQUIRE(std::get<std::string>(row.rows[0][0]) == "keep-me");
  REQUIRE(storedVersion(*conn, "widgets") == 2);
}

TEST_CASE("registerSchema recreates a table dropped externally, even though _salve_schema_versions still has a stored version", "[migration]") {
  auto conn = std::make_shared<SQLiteConnection>(uniqueDbPath("recreate_after_external_drop"));
  MigrationEngine engine(conn);
  std::string schemaJson = R"({
    "name": "widgets", "version": 1, "primaryKey": "id",
    "columns": { "id": { "type": "integer" }, "label": { "type": "text" } }
  })";

  engine.registerSchema(MigrationEngine::parseSchemaJson(schemaJson));
  conn->execute("INSERT INTO widgets (id, label) VALUES (1, 'a')", {});

  // Simulates the Studio's "delete table" action: DROP TABLE without touching
  // _salve_schema_versions.
  conn->exec("DROP TABLE widgets");
  REQUIRE(storedVersion(*conn, "widgets") == 1); // still stale

  // Must not throw (previously fell through to ALTER TABLE on a table that
  // no longer existed) and must fully recreate the table.
  REQUIRE_NOTHROW(engine.registerSchema(MigrationEngine::parseSchemaJson(schemaJson)));

  REQUIRE(columnsOf(*conn, "widgets") == std::vector<std::string>{"id", "label", "deletedAt"});
  auto rows = conn->execute("SELECT COUNT(*) FROM widgets", {});
  REQUIRE(std::get<double>(rows.rows[0][0]) == 0.0); // fresh table, old row is gone
  REQUIRE(storedVersion(*conn, "widgets") == 1);

  conn->execute("INSERT INTO widgets (id, label) VALUES (2, 'b')", {});
  auto row = conn->execute("SELECT label FROM widgets WHERE id = 2", {});
  REQUIRE(std::get<std::string>(row.rows[0][0]) == "b");
}

TEST_CASE("opening at version N with a schema at N+2 applies all pending columns at once", "[migration]") {
  auto conn = std::make_shared<SQLiteConnection>(uniqueDbPath("multijump"));
  MigrationEngine engine(conn);

  engine.registerSchema(MigrationEngine::parseSchemaJson(R"({
    "name": "widgets", "version": 1, "primaryKey": "id",
    "columns": { "id": { "type": "integer" }, "label": { "type": "text" } }
  })"));
  conn->execute("INSERT INTO widgets (id, label) VALUES (1, 'a')", {});

  engine.registerSchema(MigrationEngine::parseSchemaJson(R"({
    "name": "widgets", "version": 3, "primaryKey": "id",
    "columns": {
      "id": { "type": "integer" }, "label": { "type": "text" },
      "price": { "type": "real" }, "active": { "type": "boolean" }
    }
  })"));

  // ALTER-added columns append after the original CREATE TABLE columns, in the
  // order they're declared in the schema — the physical layout isn't re-sorted.
  REQUIRE(columnsOf(*conn, "widgets") == std::vector<std::string>{"id", "label", "deletedAt", "price", "active"});
  auto row = conn->execute("SELECT label FROM widgets WHERE id = 1", {});
  REQUIRE(std::get<std::string>(row.rows[0][0]) == "a");
  REQUIRE(storedVersion(*conn, "widgets") == 3);
}

TEST_CASE("a failure mid-registration rolls back the whole migration", "[migration]") {
  auto conn = std::make_shared<SQLiteConnection>(uniqueDbPath("rollback"));
  MigrationEngine engine(conn);

  engine.registerSchema(MigrationEngine::parseSchemaJson(R"({
    "name": "existing", "version": 1, "primaryKey": "id",
    "columns": { "id": { "type": "integer" } }
  })"));

  // Index name collides with the already-registered "existing" table — SQLite
  // errors on the type mismatch even with IF NOT EXISTS, unlike a merely
  // nonexistent column (which SQLite silently accepts under IF NOT EXISTS).
  CHECK_THROWS(engine.registerSchema(MigrationEngine::parseSchemaJson(R"({
    "name": "widgets", "version": 1, "primaryKey": "id",
    "columns": { "id": { "type": "integer" } },
    "indexes": [{ "name": "existing", "columns": ["id"] }]
  })")));

  CHECK_THROWS(conn->execute("SELECT * FROM widgets", {}));
  REQUIRE(storedVersion(*conn, "widgets") == 0);
  REQUIRE(storedVersion(*conn, "existing") == 1); // unrelated, already-committed schema is untouched
}

namespace {

bool tableExists(SQLiteConnection& conn, const std::string& name) {
  auto r = conn.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", { name });
  return !r.rows.empty();
}

// Counts only the sync-queue triggers (name-prefixed "<table>_sync_..."),
// excluding the always-on "<table>_change_notify_delete" trigger (#63) so
// existing sync-trigger assertions don't need to know about it.
int triggerCount(SQLiteConnection& conn, const std::string& tableName) {
  auto r = conn.execute(
    "SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ? AND name LIKE ?",
    { tableName, tableName + "_sync_%" });
  return static_cast<int>(std::get<double>(r.rows[0][0]));
}

bool changeNotifyTriggerExists(SQLiteConnection& conn, const std::string& tableName) {
  auto r = conn.execute(
    "SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = ?",
    { tableName + "_change_notify_delete" });
  return !r.rows.empty();
}

std::string triggerSql(SQLiteConnection& conn, const std::string& name) {
  auto r = conn.execute("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?", { name });
  REQUIRE(!r.rows.empty());
  return std::get<std::string>(r.rows[0][0]);
}

} // namespace

TEST_CASE("sync_queue and _sync_apply_lock are created once and survive repeated registerSchema", "[migration][sync]") {
  auto conn = std::make_shared<SQLiteConnection>(uniqueDbPath("sync_tables_once"));
  MigrationEngine engine(conn);
  std::string schemaJson = R"({
    "name": "widgets", "version": 1, "primaryKey": "id",
    "columns": { "id": { "type": "integer" } }
  })";

  engine.registerSchema(MigrationEngine::parseSchemaJson(schemaJson));
  REQUIRE(tableExists(*conn, "sync_queue"));
  REQUIRE(tableExists(*conn, "_sync_apply_lock"));

  conn->execute(
    "INSERT INTO sync_queue (operation, entity, entity_id, payload, updated_at) VALUES ('insert','widgets','1','{}',0)", {});
  engine.registerSchema(MigrationEngine::parseSchemaJson(schemaJson));

  auto rows = conn->execute("SELECT COUNT(*) FROM sync_queue", {});
  REQUIRE(std::get<double>(rows.rows[0][0]) == 1.0);
}

TEST_CASE("sync.enabled: true creates 3 triggers matching schema.columns", "[migration][sync]") {
  auto conn = std::make_shared<SQLiteConnection>(uniqueDbPath("sync_triggers"));
  MigrationEngine engine(conn);

  engine.registerSchema(MigrationEngine::parseSchemaJson(R"({
    "name": "customers", "version": 1, "primaryKey": "id",
    "columns": { "id": { "type": "integer" }, "name": { "type": "text" }, "phone": { "type": "text" }, "updatedAt": { "type": "datetime", "nullable": false } },
    "sync": { "enabled": true, "endpoint": { "basePath": "/customers", "listQueryTemplate": "since={since}&limit={limit}" } }
  })"));

  REQUIRE(triggerCount(*conn, "customers") == 3);

  auto insertSql = triggerSql(*conn, "customers_sync_after_insert");
  REQUIRE(insertSql.find("json_object('id', NEW.\"id\", 'name', NEW.\"name\", 'phone', NEW.\"phone\", 'updatedAt', NEW.\"updatedAt\", 'deletedAt', NEW.\"deletedAt\")") != std::string::npos);

  auto updateSql = triggerSql(*conn, "customers_sync_after_update");
  REQUIRE(updateSql.find("json_object('id', NEW.\"id\", 'name', NEW.\"name\", 'phone', NEW.\"phone\", 'updatedAt', NEW.\"updatedAt\", 'deletedAt', NEW.\"deletedAt\")") != std::string::npos);

  auto deleteSql = triggerSql(*conn, "customers_sync_after_delete");
  REQUIRE(deleteSql.find("json_object('id', OLD.\"id\")") != std::string::npos);
  REQUIRE(deleteSql.find("'name'") == std::string::npos); // delete payload is PK-only
}

TEST_CASE("sync.enabled: false or absent creates no sync triggers, but keeps the change-notification trigger", "[migration][sync]") {
  auto conn = std::make_shared<SQLiteConnection>(uniqueDbPath("sync_disabled"));
  MigrationEngine engine(conn);

  engine.registerSchema(MigrationEngine::parseSchemaJson(R"({
    "name": "no_sync_field", "version": 1, "primaryKey": "id",
    "columns": { "id": { "type": "integer" } }
  })"));
  REQUIRE(triggerCount(*conn, "no_sync_field") == 0);
  REQUIRE(changeNotifyTriggerExists(*conn, "no_sync_field"));

  engine.registerSchema(MigrationEngine::parseSchemaJson(R"({
    "name": "sync_off", "version": 1, "primaryKey": "id",
    "columns": { "id": { "type": "integer" } },
    "sync": { "enabled": false }
  })"));
  REQUIRE(triggerCount(*conn, "sync_off") == 0);
  REQUIRE(changeNotifyTriggerExists(*conn, "sync_off"));
}

TEST_CASE("enabling sync.enabled with no column change still creates triggers", "[migration][sync]") {
  auto conn = std::make_shared<SQLiteConnection>(uniqueDbPath("sync_enable_no_version_bump"));
  MigrationEngine engine(conn);

  engine.registerSchema(MigrationEngine::parseSchemaJson(R"({
    "name": "customers", "version": 1, "primaryKey": "id",
    "columns": { "id": { "type": "integer" }, "name": { "type": "text" }, "updatedAt": { "type": "datetime", "nullable": false } }
  })"));
  REQUIRE(triggerCount(*conn, "customers") == 0);

  // Version bump when enabling sync to add the status column.
  engine.registerSchema(MigrationEngine::parseSchemaJson(R"({
    "name": "customers", "version": 2, "primaryKey": "id",
    "columns": { "id": { "type": "integer" }, "name": { "type": "text" }, "updatedAt": { "type": "datetime", "nullable": false } },
    "sync": { "enabled": true, "endpoint": { "basePath": "/customers", "listQueryTemplate": "since={since}&limit={limit}" } }
  })"));

  REQUIRE(triggerCount(*conn, "customers") == 3);

  conn->execute("INSERT INTO customers (id, name, updatedAt) VALUES (1, 'a', 100)", {});
  auto rows = conn->execute("SELECT COUNT(*) FROM sync_queue WHERE entity = 'customers'", {});
  REQUIRE(std::get<double>(rows.rows[0][0]) == 1.0);
}

TEST_CASE("migrating a sync-enabled schema with a new column regenerates triggers", "[migration][sync]") {
  auto conn = std::make_shared<SQLiteConnection>(uniqueDbPath("sync_migrate_regen"));
  MigrationEngine engine(conn);

  engine.registerSchema(MigrationEngine::parseSchemaJson(R"({
    "name": "customers", "version": 1, "primaryKey": "id",
    "columns": { "id": { "type": "integer" }, "name": { "type": "text" }, "updatedAt": { "type": "datetime", "nullable": false } },
    "sync": { "enabled": true, "endpoint": { "basePath": "/customers", "listQueryTemplate": "since={since}&limit={limit}" } }
  })"));

  engine.registerSchema(MigrationEngine::parseSchemaJson(R"({
    "name": "customers", "version": 2, "primaryKey": "id",
    "columns": { "id": { "type": "integer" }, "name": { "type": "text" }, "phone": { "type": "text" }, "updatedAt": { "type": "datetime", "nullable": false } },
    "sync": { "enabled": true, "endpoint": { "basePath": "/customers", "listQueryTemplate": "since={since}&limit={limit}" } }
  })"));

  REQUIRE(triggerCount(*conn, "customers") == 3);
  auto insertSql = triggerSql(*conn, "customers_sync_after_insert");
  REQUIRE(insertSql.find("'phone', NEW.\"phone\"") != std::string::npos);
}

TEST_CASE("turning sync.enabled off across versions drops orphaned triggers", "[migration][sync]") {
  auto conn = std::make_shared<SQLiteConnection>(uniqueDbPath("sync_toggle_off"));
  MigrationEngine engine(conn);

  engine.registerSchema(MigrationEngine::parseSchemaJson(R"({
    "name": "customers", "version": 1, "primaryKey": "id",
    "columns": { "id": { "type": "integer" }, "updatedAt": { "type": "datetime", "nullable": false } },
    "sync": { "enabled": true, "endpoint": { "basePath": "/customers", "listQueryTemplate": "since={since}&limit={limit}" } }
  })"));
  REQUIRE(triggerCount(*conn, "customers") == 3);

  engine.registerSchema(MigrationEngine::parseSchemaJson(R"({
    "name": "customers", "version": 2, "primaryKey": "id",
    "columns": { "id": { "type": "integer" }, "note": { "type": "text" } },
    "sync": { "enabled": false }
  })"));
  REQUIRE(triggerCount(*conn, "customers") == 0);
}

TEST_CASE("sync.enabled: true without a datetime 'updatedAt' column throws", "[migration][sync]") {
  CHECK_THROWS_AS(MigrationEngine::parseSchemaJson(R"({
    "name": "customers", "version": 1, "primaryKey": "id",
    "columns": { "id": { "type": "integer" }, "name": { "type": "text" } },
    "sync": { "enabled": true, "endpoint": { "basePath": "/customers", "listQueryTemplate": "since={since}&limit={limit}" } }
  })"), std::runtime_error);

  CHECK_THROWS_AS(MigrationEngine::parseSchemaJson(R"({
    "name": "customers", "version": 1, "primaryKey": "id",
    "columns": { "id": { "type": "integer" }, "updatedAt": { "type": "integer" } },
    "sync": { "enabled": true, "endpoint": { "basePath": "/customers", "listQueryTemplate": "since={since}&limit={limit}" } }
  })"), std::runtime_error);

  // datetime type but nullable (default), no explicit "nullable": false
  CHECK_THROWS_AS(MigrationEngine::parseSchemaJson(R"({
    "name": "customers", "version": 1, "primaryKey": "id",
    "columns": { "id": { "type": "integer" }, "updatedAt": { "type": "datetime" } },
    "sync": { "enabled": true, "endpoint": { "basePath": "/customers", "listQueryTemplate": "since={since}&limit={limit}" } }
  })"), std::runtime_error);

  CHECK_NOTHROW(MigrationEngine::parseSchemaJson(R"({
    "name": "customers", "version": 1, "primaryKey": "id",
    "columns": { "id": { "type": "integer" }, "updatedAt": { "type": "datetime", "nullable": false } },
    "sync": { "enabled": true, "endpoint": { "basePath": "/customers", "listQueryTemplate": "since={since}&limit={limit}" } }
  })"));
}

TEST_CASE("sync.conflict.strategy 'lastWriteWins' with a custom field requires that column, not 'updatedAt'", "[migration][sync]") {
  // Custom field declared, but the actual column is still named "updatedAt" — must throw.
  CHECK_THROWS_AS(MigrationEngine::parseSchemaJson(R"({
    "name": "customers", "version": 1, "primaryKey": "id",
    "columns": { "id": { "type": "integer" }, "updatedAt": { "type": "datetime", "nullable": false } },
    "sync": { "enabled": true, "conflict": { "strategy": "lastWriteWins", "field": "modifiedAt" }, "endpoint": { "basePath": "/customers", "listQueryTemplate": "since={since}&limit={limit}" } }
  })"), std::runtime_error);

  CHECK_NOTHROW(MigrationEngine::parseSchemaJson(R"({
    "name": "customers", "version": 1, "primaryKey": "id",
    "columns": { "id": { "type": "integer" }, "modifiedAt": { "type": "datetime", "nullable": false } },
    "sync": { "enabled": true, "conflict": { "strategy": "lastWriteWins", "field": "modifiedAt" }, "endpoint": { "basePath": "/customers", "listQueryTemplate": "since={since}&limit={limit}" } }
  })"));
}

TEST_CASE("the missing-column error explains 'updatedAt' is only the default, when 'field' was never set", "[migration][sync]") {
  REQUIRE_THROWS_WITH(
    MigrationEngine::parseSchemaJson(R"({
      "name": "customers", "version": 1, "primaryKey": "id",
      "columns": { "id": { "type": "integer" } },
      "sync": { "enabled": true, "endpoint": { "basePath": "/customers", "listQueryTemplate": "since={since}&limit={limit}" } }
    })"),
    ContainsSubstring("is the default when sync.conflict.field is not set")
  );
}

TEST_CASE("the missing-column error does not suggest a default when 'field' was explicitly set", "[migration][sync]") {
  REQUIRE_THROWS_WITH(
    MigrationEngine::parseSchemaJson(R"({
      "name": "customers", "version": 1, "primaryKey": "id",
      "columns": { "id": { "type": "integer" } },
      "sync": { "enabled": true, "conflict": { "strategy": "lastWriteWins", "field": "modifiedAt" }, "endpoint": { "basePath": "/customers", "listQueryTemplate": "since={since}&limit={limit}" } }
    })"),
    !ContainsSubstring("is the default when sync.conflict.field is not set")
  );
}

TEST_CASE("sync.conflict.strategy 'serverWins'/'clientWins' require no timestamp column at all", "[migration][sync]") {
  CHECK_NOTHROW(MigrationEngine::parseSchemaJson(R"({
    "name": "customers", "version": 1, "primaryKey": "id",
    "columns": { "id": { "type": "integer" }, "name": { "type": "text" } },
    "sync": { "enabled": true, "conflict": { "strategy": "serverWins" }, "endpoint": { "basePath": "/customers", "listQueryTemplate": "since={since}&limit={limit}" } }
  })"));

  CHECK_NOTHROW(MigrationEngine::parseSchemaJson(R"({
    "name": "customers", "version": 1, "primaryKey": "id",
    "columns": { "id": { "type": "integer" }, "name": { "type": "text" } },
    "sync": { "enabled": true, "conflict": { "strategy": "clientWins" }, "endpoint": { "basePath": "/customers", "listQueryTemplate": "since={since}&limit={limit}" } }
  })"));
}

TEST_CASE("sync.conflict.strategy with an unsupported value throws", "[migration][sync]") {
  CHECK_THROWS_AS(MigrationEngine::parseSchemaJson(R"({
    "name": "customers", "version": 1, "primaryKey": "id",
    "columns": { "id": { "type": "integer" } },
    "sync": { "enabled": true, "conflict": { "strategy": "yoloWins" }, "endpoint": { "basePath": "/customers", "listQueryTemplate": "since={since}&limit={limit}" } }
  })"), std::runtime_error);
}

TEST_CASE("register() rejects a sync-enabled schema with no endpoint at all — consolidation with SyncContract::fromDefinition (#115)", "[migration][sync]") {
  REQUIRE_THROWS_WITH(
    MigrationEngine::parseSchemaJson(R"({
      "name": "customers", "version": 1, "primaryKey": "id",
      "columns": { "id": { "type": "integer" } },
      "sync": { "enabled": true }
    })"),
    ContainsSubstring("sync.endpoint is required")
  );
}

TEST_CASE("register() rejects a sync-enabled schema whose listQueryTemplate is malformed", "[migration][sync]") {
  REQUIRE_THROWS_WITH(
    MigrationEngine::parseSchemaJson(R"({
      "name": "customers", "version": 1, "primaryKey": "id",
      "columns": { "id": { "type": "integer" } },
      "sync": { "enabled": true, "endpoint": { "basePath": "/customers", "listQueryTemplate": "id={id}" } }
    })"),
    ContainsSubstring("references unknown token")
  );
}

TEST_CASE("register() rejects legacy sinceParam/limitParam — the fallback is only for persisted background-wake reads, not fresh schema registration", "[migration][sync]") {
  REQUIRE_THROWS_WITH(
    MigrationEngine::parseSchemaJson(R"({
      "name": "customers", "version": 1, "primaryKey": "id",
      "columns": { "id": { "type": "integer" } },
      "sync": { "enabled": true, "endpoint": { "basePath": "/customers", "sinceParam": "updatedAfter", "limitParam": "limit" } }
    })"),
    ContainsSubstring("sync.endpoint.listQueryTemplate is required")
  );
}

TEST_CASE("a bare DELETE FROM with no WHERE on a schema without sync still notifies subscribers (#63)", "[migration][notify]") {
  auto conn = std::make_shared<SQLiteConnection>(uniqueDbPath("bare_delete_no_sync"));
  MigrationEngine engine(conn);

  // No "sync" field at all — the case from the issue repro.
  engine.registerSchema(MigrationEngine::parseSchemaJson(R"({
    "name": "items", "version": 1, "primaryKey": "id",
    "columns": { "id": { "type": "integer" }, "title": { "type": "text" } }
  })"));

  conn->execute("INSERT INTO items (id, title) VALUES (1, 'a')", {});
  conn->execute("INSERT INTO items (id, title) VALUES (2, 'b')", {});

  std::vector<std::vector<std::string>> received;
  conn->subscribe([&](std::vector<std::string> tables) { received.push_back(tables); });

  // Without the always-on change-notification trigger, SQLite's truncate
  // optimization would skip sqlite3_update_hook entirely for this statement.
  conn->execute("DELETE FROM items", {});

  auto countRows = conn->execute("SELECT COUNT(*) FROM items", {});
  REQUIRE(std::get<double>(countRows.rows[0][0]) == 0.0);

  REQUIRE(received.size() == 1);
  REQUIRE(received[0] == std::vector<std::string>{"items"});
}
