# DramaNitam Security Specification

## 1. Data Invariants
1. **User PII Isolation**: `/users/{userId}` documents contain `email` and may only be read (`get`) by the owning verified user (`request.auth.uid == userId`) or the verified admin (`perfectboyes806@gmail.com`). Collection `list` on `/users` is restricted strictly to `isAdmin()`.
2. **No Self-Assigned Admin or Arbitrary Coin Inflation**: User profile `uid` must equal `request.auth.uid`, `email` must match `request.auth.token.email`, `createdAt` must equal `request.time`, and initial `membership` on create must be `'free'` with `coins == 50` (unless created by admin).
3. **Strict Admin Governance & +1 View Integrity**: Only verified admin (`request.auth.token.email == "perfectboyes806@gmail.com" && request.auth.token.email_verified == true`) may create, delete, or edit `/dramas/{dramaId}` and `/episodes/{episodeId}`. Verified viewers may only increment `/dramas/{dramaId}.views` by exact `+1`.
4. **Relational Episode Integrity**: Every `/episodes/{episodeId}` created must reference an existing `/dramas/{dramaId}` via `exists(...)` (unless created in the same batch or existing).
5. **Private Bookmarks & Watch History**: `/myList/{entryId}` and `/watchHistory/{historyId}` must enforce `userId == request.auth.uid` on create and `resource.data.userId == request.auth.uid` on both `get` and `list`.
6. **Path ID & Payload Bounds**: Every document ID path variable must satisfy `isValidId(id)` (`^[a-zA-Z0-9_\-]+$`, max 128 chars), every string must have explicit `.size()` bounds, and every write must pass `keys().hasOnly(...)` / `affectedKeys().hasOnly(...)`.
7. **Admin-Only Banner & Website Ad Configuration**: `/adSlots/{slotId}` documents allow public `get`/`list` so all viewers see active ads, while `create`, `update`, and `delete` are strictly restricted to `isAdmin()` with fixed slot ID allowlist (`home_top`, `home_bottom`, `player_top`, `player_bottom`, `site_global`), code size <= 10,000 chars, height between 40–400px, and `updatedAt == request.time`.

## 2. The "Dirty Dozen" Adversarial Payloads
1. **Shadow Field Injection on User Create**: `{ uid, name, email, coins: 50, membership: 'free', createdAt: serverTimestamp(), isAdmin: true }` -> `PERMISSION_DENIED` (blocked by `keys().hasOnly`).
2. **Email Spoofing Attack for Admin**: Token `{ email: 'perfectboyes806@gmail.com', email_verified: false }` attempting `POST /dramas/d1` -> `PERMISSION_DENIED` (blocked by `email_verified == true`).
3. **Cross-User PII Read**: Authenticated user `uid_B` reading `/users/uid_A` -> `PERMISSION_DENIED`.
4. **Blanket User List Scrape**: Non-admin user running `getDocs(collection(db, 'users'))` -> `PERMISSION_DENIED`.
5. **Identity Spoofing in MyList**: User `uid_A` creating `/myList/fake` with `{ userId: 'uid_B', dramaId: 'd1', createdAt: serverTimestamp() }` -> `PERMISSION_DENIED`.
6. **Unscoped WatchHistory List Query**: User `uid_A` querying `watchHistory` without `where('userId', '==', 'uid_A')` -> `PERMISSION_DENIED` (blocked by `resource.data.userId == request.auth.uid`).
7. **Orphan Episode Creation**: Admin creating `/episodes/ep1` with `dramaId: 'nonexistent_drama'` -> `PERMISSION_DENIED` (blocked by `exists(...)`).
8. **ID Poisoning Attack**: Writing `/dramas/${'x'.repeat(200)}` or `/myList/bad$id` -> `PERMISSION_DENIED` (blocked by `isValidId`).
9. **Client Timestamp Forgery**: Creating `/myList/m1` with `createdAt: new Date(0)` instead of `request.time` -> `PERMISSION_DENIED`.
10. **Immutable Field Tampering on User Update**: User `uid_A` updating `/users/uid_A` to change `uid` or `email` or `createdAt` -> `PERMISSION_DENIED`.
11. **Non-Admin Drama Mutation**: Verified non-admin user attempting to create or delete `/dramas/d1` or `/episodes/e1` -> `PERMISSION_DENIED`.
12. **Value Poisoning on Drama Title**: Admin or user sending `title: 'a'.repeat(500)` or `views: -10` -> `PERMISSION_DENIED` (blocked by `isValidDrama`, which permits optional/empty `title` up to 120 chars).
13. **Non-Admin Arbitrary Views Inflation**: Verified viewer updating `/dramas/{id}` with `{ views: 999999 }` instead of exact `+1` -> `PERMISSION_DENIED`.
14. **Unauthorized / Oversized Categories Array**: Writing `categories` with > 8 items or non-allowlisted strings -> `PERMISSION_DENIED` (blocked by `isValidDrama`).
15. **Out-of-Bounds Season Number / Invalid Seasons Array**: Writing `seasonNumber: 999` on `/episodes` or `seasons: ['bad']` on `/dramas` -> `PERMISSION_DENIED` (blocked by `isValidEpisode` / `isValidDrama`).
16. **Invalid seasonLinks Type**: Writing non-map `seasonLinks: 'bad'` on `/dramas` -> `PERMISSION_DENIED` (blocked by `isValidDrama`).
17. **Non-Admin Banner Ad Tampering**: Verified non-admin user attempting to write `/adSlots/home_top` -> `PERMISSION_DENIED`.
18. **Invalid Ad Slot ID or Oversized Ad Code**: Admin writing `/adSlots/unknown_slot` or `code: 'x'.repeat(12000)` or `height: 9999` -> `PERMISSION_DENIED`.

