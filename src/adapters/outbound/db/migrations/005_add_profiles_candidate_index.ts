import type { Kysely } from "kysely";

const INDEX_NAME = "profiles_is_active_updated_at_idx";

export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createIndex(INDEX_NAME)
    .on("profiles")
    .columns(["is_active", "updated_at desc"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropIndex(INDEX_NAME).execute();
}
