# Firestore Security Specification

## 1. Data Invariants
1. **User Profile Ownership & PII Isolation**: `/users/{userId}` documents contain user email PII and may only be read (`get`), created, or updated by the verified authenticated user whose `request.auth.uid == userId`. Collection-wide `list` and deletes on `/users` are strictly denied.
2. **Job Ownership & Lifecycle Integrity**: A `/clipJobs/{jobId}` document may only be created by a verified authenticated user with `userId == request.auth.uid`, `jobId == jobId`, initial `state == 'queued'`, and `createdAt == request.time`.
3. **Terminal State Locking**: Once a `ClipJob` reaches `'completed'` or `'failed'`, no further updates are permitted.
4. **Master Gate on Clips Subcollection**: A `/clipJobs/{jobId}/clips/{clipId}` document cannot exist without an existing parent `/clipJobs/{jobId}` owned by `request.auth.uid`. Single-document operations verify parent ownership via `get()`.
5. **Strict Schema & Bounds**: Every string and array enforces length/count bounds matching `firebase-blueprint.json`. Unknown/ghost fields are rejected via `hasOnly()`.

## 2. The "Dirty Dozen" Payloads (Expected: PERMISSION_DENIED)
1. **Unauthenticated Job Create**: `create /clipJobs/job-1` with `request.auth == null`.
2. **Unverified Email Write**: `create /clipJobs/job-1` with `request.auth.token.email_verified == false`.
3. **Identity Spoofing on Job Create**: `create /clipJobs/job-1` with `userId: "victim-uid"` when signed in as `"attacker-uid"`.
4. **Shadow / Ghost Field Injection**: `create /clipJobs/job-1` adding `"isAdmin": true` beyond allowed keys.
5. **Path ID Poisoning**: `create /clipJobs/job$invalid!id` with non-alphanumeric characters or >128 chars.
6. **Skip Initial State**: `create /clipJobs/job-1` with `state: "completed"` instead of `"queued"`.
7. **Fake Server Timestamp**: `create /clipJobs/job-1` with client-supplied `createdAt` not equal to `request.time`.
8. **Cross-User Job List Scraping**: `list /clipJobs` without filtering `where("userId", "==", auth.uid)`.
9. **Terminal State Tampering**: `update /clipJobs/job-1` when `existing.state == "completed"`.
10. **Immutable Owner Tampering**: `update /clipJobs/job-1` changing `userId` to another user.
11. **Oversized Array / Invalid Platform**: `create /clipJobs/job-1` with `publishPlatforms: ["UnsupportedPlatform"]` or 5 elements.
12. **Orphaned / Unauthorized Clip Subcollection Write**: `create /clipJobs/victims-job/clips/reel-001` where parent job is owned by another user or does not exist.
