import type { Profile } from "../../entities/profile.js";

export interface CandidateQuery {
  profileId: string;
  limit: number;
  dislikedBefore: Date;
}

export interface IProfileRepository {
  saveIfNewer(profile: Profile): Promise<boolean>;
  findById(id: string): Promise<Profile | null>;
  findMissingIds(ids: string[]): Promise<string[]>;
  findCandidates(query: CandidateQuery): Promise<string[]>;
}
