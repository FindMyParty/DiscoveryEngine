import { z } from "zod";
import { Experience } from "../../../domain/entities/profile.js";

export const profileUpdatedSchema = z.object({
  id: z.string().uuid(),
  isActive: z.boolean(),
  isDM: z.boolean(),
  isPlayer: z.boolean(),
  isRemote: z.boolean(),
  experience: z.nativeEnum(Experience),
  latitude: z.number().nullable(),
  longitude: z.number().nullable(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

export const profilesMatchedSchema = z.object({
  id_profile1: z.string().uuid(),
  id_profile2: z.string().uuid(),
  data: z.coerce.date().optional(),
});

export const profileSwipedSchema = z.object({
  requesterId: z.string().uuid(),
  targetId: z.string().uuid(),
  liked: z.boolean(),
});

export const suggestionsDepletedSchema = z.object({
  profileId: z.string().uuid(),
});

export const discoveryTriggeredSchema = z.object({
  profileId: z.string().uuid(),
});

export type ProfileUpdatedMessage = z.infer<typeof profileUpdatedSchema>;
export type ProfilesMatchedMessage = z.infer<typeof profilesMatchedSchema>;
export type ProfileSwipedMessage = z.infer<typeof profileSwipedSchema>;
export type SuggestionsDepletedMessage = z.infer<typeof suggestionsDepletedSchema>;
export type DiscoveryTriggeredMessage = z.infer<typeof discoveryTriggeredSchema>;
