import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  type QueryResult,
} from "kysely";
import { Profile } from "../../../../src/domain/entities/profile.js";
import { Swipe } from "../../../../src/domain/entities/swipe.js";

interface RecordingState {
  queries: CompiledQuery[];
  nextRows: unknown[];
}

const recording = vi.hoisted<RecordingState>(() => ({ queries: [], nextRows: [] }));

class RecordingConnection implements DatabaseConnection {
  async executeQuery<Row>(compiledQuery: CompiledQuery): Promise<QueryResult<Row>> {
    recording.queries.push(compiledQuery);
    return { rows: recording.nextRows as Row[] };
  }

  async *streamQuery<Row>(): AsyncIterableIterator<QueryResult<Row>> {
    throw new Error("Streaming is not supported in tests");
  }
}

class RecordingDriver implements Driver {
  async init(): Promise<void> {}
  async acquireConnection(): Promise<DatabaseConnection> {
    return new RecordingConnection();
  }
  async beginTransaction(): Promise<void> {}
  async commitTransaction(): Promise<void> {}
  async rollbackTransaction(): Promise<void> {}
  async releaseConnection(): Promise<void> {}
  async destroy(): Promise<void> {}
}

vi.mock("../../../../src/shared/logger.js", () => ({
  logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
}));

vi.mock("../../../../src/adapters/outbound/db/client.js", () => ({
  db: new Kysely({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new RecordingDriver(),
      createIntrospector: (database) => new PostgresIntrospector(database),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  }),
}));

const { PostgresProfileRepository } = await import(
  "../../../../src/adapters/outbound/db/postgres-profile.repository.js"
);
const { PostgresSwipeRepository } = await import(
  "../../../../src/adapters/outbound/db/postgres-swipe.repository.js"
);

const PROFILE_A = "00000000-0000-0000-0000-00000000000a";
const PROFILE_B = "00000000-0000-0000-0000-00000000000b";

function lastSql(): string {
  return recording.queries[recording.queries.length - 1].sql;
}

describe("Postgres repositories (compiled SQL)", () => {
  beforeEach(() => {
    recording.queries = [];
    recording.nextRows = [];
  });

  describe("PostgresProfileRepository.saveIfNewer", () => {
    const profile = Profile.create({ id: PROFILE_A });

    it("upserts in a single statement guarded by updated_at", async () => {
      await new PostgresProfileRepository().saveIfNewer(profile);

      expect(recording.queries).toHaveLength(1);
      expect(lastSql()).toContain('on conflict ("id") do update set');
      expect(lastSql()).toContain('"created_at" = "excluded"."created_at"');
      expect(lastSql()).toContain('where "profiles"."updated_at" < "excluded"."updated_at"');
      expect(lastSql()).toContain('returning "id"');
    });

    it("returns true when a row was written and false otherwise", async () => {
      const repository = new PostgresProfileRepository();

      recording.nextRows = [{ id: PROFILE_A }];
      expect(await repository.saveIfNewer(profile)).toBe(true);
      recording.nextRows = [];
      expect(await repository.saveIfNewer(profile)).toBe(false);
    });
  });

  describe("PostgresProfileRepository.findMissingIds", () => {
    it("returns the ids not found in the table", async () => {
      recording.nextRows = [{ id: PROFILE_A }];

      const missing = await new PostgresProfileRepository().findMissingIds([PROFILE_A, PROFILE_B]);

      expect(missing).toEqual([PROFILE_B]);
    });
  });

  describe("PostgresProfileRepository.findCandidates", () => {
    it("runs one query with two NOT EXISTS, ordering and limit", async () => {
      const dislikedBefore = new Date("2026-01-01T00:00:00.000Z");
      recording.nextRows = [{ id: PROFILE_B }];

      const candidates = await new PostgresProfileRepository().findCandidates({
        profileId: PROFILE_A,
        limit: 50,
        dislikedBefore,
      });

      expect(candidates).toEqual([PROFILE_B]);
      expect(recording.queries).toHaveLength(1);
      const sqlText = lastSql();
      expect(sqlText.match(/not exists/g)).toHaveLength(2);
      expect(sqlText).toContain('from "matches"');
      expect(sqlText).toContain('from "swipes"');
      expect(sqlText).toContain('"swipes"."target_id" = "profiles"."id"');
      expect(sqlText).toContain('order by "profiles"."updated_at" desc limit $');
      expect(recording.queries[0].parameters).toContain(dislikedBefore);
    });
  });

  describe("PostgresSwipeRepository.save", () => {
    it("upserts on the primary key updating liked and swiped_at", async () => {
      const swipedAt = new Date("2026-01-01T00:00:00.000Z");
      recording.nextRows = [
        { requester_id: PROFILE_A, target_id: PROFILE_B, liked: false, swiped_at: swipedAt },
      ];

      const saved = await new PostgresSwipeRepository().save(
        Swipe.create({ requesterId: PROFILE_A, targetId: PROFILE_B, liked: false, swipedAt }),
      );

      expect(saved.liked).toBe(false);
      expect(lastSql()).toContain('on conflict ("requester_id", "target_id") do update set');
      expect(lastSql()).toContain('"liked" = "excluded"."liked"');
      expect(lastSql()).toContain('"swiped_at" = "excluded"."swiped_at"');
    });
  });
});
