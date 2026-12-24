import type { ExpressionBuilder, OnConflictBuilder } from "kysely";
import { db, type Database } from "./client.js";
import { Profile } from "../../../domain/entities/profile.js";
import type {
  CandidateQuery,
  IProfileRepository,
} from "../../../domain/ports/outbound/profile-repository.port.js";
import { logger } from "../../../shared/logger.js";

type ProfilesExpressionBuilder = ExpressionBuilder<Database, "profiles">;

function toRow(profile: Profile) {
  return {
    id: profile.id,
    is_active: profile.isActive,
    is_dm: profile.isDM,
    is_player: profile.isPlayer,
    is_remote: profile.isRemote,
    experience: profile.experience,
    latitude: profile.latitude,
    longitude: profile.longitude,
    created_at: profile.createdAt,
    updated_at: profile.updatedAt,
  };
}

function updateWhenNewer(conflict: OnConflictBuilder<Database, "profiles">) {
  return conflict
    .column("id")
    .doUpdateSet((eb) => ({
      is_active: eb.ref("excluded.is_active"),
      is_dm: eb.ref("excluded.is_dm"),
      is_player: eb.ref("excluded.is_player"),
      is_remote: eb.ref("excluded.is_remote"),
      experience: eb.ref("excluded.experience"),
      latitude: eb.ref("excluded.latitude"),
      longitude: eb.ref("excluded.longitude"),
      created_at: eb.ref("excluded.created_at"),
      updated_at: eb.ref("excluded.updated_at"),
    }))
    .whereRef("profiles.updated_at", "<", "excluded.updated_at");
}

function hasMatchWith(profileId: string) {
  return (eb: ProfilesExpressionBuilder) =>
    eb.exists(
      eb
        .selectFrom("matches")
        .select("matches.profile_id_1")
        .where((inner) =>
          inner.or([
            inner.and([
              inner("matches.profile_id_1", "=", profileId),
              inner("matches.profile_id_2", "=", inner.ref("profiles.id")),
            ]),
            inner.and([
              inner("matches.profile_id_2", "=", profileId),
              inner("matches.profile_id_1", "=", inner.ref("profiles.id")),
            ]),
          ]),
        ),
    );
}

function wasSwipedBy(profileId: string, dislikedBefore: Date) {
  return (eb: ProfilesExpressionBuilder) =>
    eb.exists(
      eb
        .selectFrom("swipes")
        .select("swipes.target_id")
        .where("swipes.requester_id", "=", profileId)
        .whereRef("swipes.target_id", "=", "profiles.id")
        .where((inner) =>
          inner.or([
            inner("swipes.liked", "=", true),
            inner("swipes.swiped_at", ">", dislikedBefore),
          ]),
        ),
    );
}

export class PostgresProfileRepository implements IProfileRepository {
  async saveIfNewer(profile: Profile): Promise<boolean> {
    const row = await db
      .insertInto("profiles")
      .values(toRow(profile))
      .onConflict(updateWhenNewer)
      .returning("id")
      .executeTakeFirst();

    logger.debug({ profileId: profile.id, saved: row !== undefined }, "Profile save attempted");
    return row !== undefined;
  }

  async findById(id: string): Promise<Profile | null> {
    const row = await db
      .selectFrom("profiles")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();

    logger.debug({ profileId: id, found: row !== undefined }, "Profile lookup complete");
    return row ? Profile.fromPersistence(row) : null;
  }

  async findMissingIds(ids: string[]): Promise<string[]> {
    if (ids.length === 0) return [];

    const rows = await db.selectFrom("profiles").select("id").where("id", "in", ids).execute();
    const existingIds = new Set(rows.map((row) => row.id));
    return ids.filter((id) => !existingIds.has(id));
  }

  async findCandidates({ profileId, limit, dislikedBefore }: CandidateQuery): Promise<string[]> {
    const rows = await db
      .selectFrom("profiles")
      .select("profiles.id")
      .where("profiles.is_active", "=", true)
      .where("profiles.id", "<>", profileId)
      .where((eb) => eb.not(hasMatchWith(profileId)(eb)))
      .where((eb) => eb.not(wasSwipedBy(profileId, dislikedBefore)(eb)))
      .orderBy("profiles.updated_at", "desc")
      .limit(limit)
      .execute();

    logger.debug({ profileId, candidateCount: rows.length }, "Candidates fetched");
    return rows.map((row) => row.id);
  }
}
