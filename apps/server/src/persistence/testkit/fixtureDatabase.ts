import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * A file database for test fixtures. Replaying the migrations is one commit each, and a raw
 * connection fsyncs every commit, so a fixture took 5-30 s of disk waits. Other connections and
 * killed processes still see every commit; only a power cut could lose one.
 */
export const layerFixtureDatabase = (filename: string) =>
  Layer.effectDiscard(
    Effect.flatMap(SqlClient.SqlClient, (sql) => sql`PRAGMA synchronous = OFF`),
  ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename })));
