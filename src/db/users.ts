import { db, isDbConfigured, redactDbError } from './index.ts';
import { users } from './schema.ts';

export type DbUser = typeof users.$inferSelect;

const memUsers = new Map<string, DbUser>();
let nextMemUserId = 1;

export async function getOrCreateUser(
  uid: string,
  email: string,
  displayName?: string | null,
  photoUrl?: string | null,
): Promise<DbUser> {
  if (!isDbConfigured) {
    const existing = memUsers.get(uid);
    const now = new Date();
    if (existing) {
      const updated: DbUser = {
        ...existing,
        email,
        displayName: displayName ?? existing.displayName ?? null,
        photoUrl: photoUrl ?? existing.photoUrl ?? null,
        updatedAt: now,
      };
      memUsers.set(uid, updated);
      return updated;
    }
    const created: DbUser = {
      id: nextMemUserId++,
      uid,
      email,
      displayName: displayName ?? null,
      photoUrl: photoUrl ?? null,
      role: 'analyst',
      createdAt: now,
      updatedAt: now,
    };
    memUsers.set(uid, created);
    return created;
  }

  try {
    const result = await db
      .insert(users)
      .values({
        uid,
        email,
        displayName: displayName ?? null,
        photoUrl: photoUrl ?? null,
      })
      .onConflictDoUpdate({
        target: users.uid,
        set: {
          email,
          displayName: displayName ?? null,
          photoUrl: photoUrl ?? null,
          updatedAt: new Date(),
        },
      })
      .returning();
    if (!result[0]) {
      throw new Error('User upsert returned no record.');
    }
    return result[0];
  } catch (error) {
    console.error('Database user upsert failed:', redactDbError(error));
    throw new Error('Database operation failed. Please try again later.', { cause: error });
  }
}
