import { TtlCache } from "../../lib/resilience.js";

/**
 * Hot public answers every app open asks for (ratings, job counts), kept in memory briefly instead of
 * hitting the database each time. Cleared when a new review comes in, so ratings are never stale.
 */
export const catalogCache = new TtlCache<unknown>(30_000, 20);
