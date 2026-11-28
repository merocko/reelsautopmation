import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

/**
 * Security test suite verifying that firestore.rules encodes all Dirty Dozen
 * protections from security_spec.md and conforms to firebase-blueprint.json.
 * For full emulator execution, run with @firebase/rules-unit-testing against
 * the Firestore Emulator (`firebase emulators:exec --only firestore`).
 */
const rulesText = fs.readFileSync(path.resolve("firestore.rules"), "utf8");
const blueprint = JSON.parse(fs.readFileSync(path.resolve("firebase-blueprint.json"), "utf8")) as {
  entities: Record<string, { properties: Record<string, { maxLength?: number }> }>;
  firestore: Record<string, unknown>;
};

// 1. Default-deny safety net
assert.match(rulesText, /match \/\{document=\*\*\} \{\s*allow read, write: if false;\s*\}/);

// 2. Email verification requirement for writes
assert.match(rulesText, /request\.auth\.token\.email_verified == true/);

// 3. Identity & path variable hardening
assert.match(rulesText, /isValidId\(id\)/);
assert.match(rulesText, /data\.userId == request\.auth\.uid/);

// 4. Strict schema key checks (hasAll + hasOnly)
assert.match(rulesText, /data\.keys\(\)\.hasAll\(/);
assert.match(rulesText, /data\.keys\(\)\.hasOnly\(/);

// 5. Terminal state locking on clipJobs updates
assert.match(rulesText, /!\(existing\(\)\.state in \['completed', 'failed'\]\)/);

// 6. Server timestamp integrity
assert.match(rulesText, /incoming\(\)\.createdAt == request\.time/);
assert.match(rulesText, /incoming\(\)\.updatedAt == request\.time/);

// 7. Secure list queries without client-only trust or get() inside list
assert.match(rulesText, /allow list: if isSignedIn\(\) && existing\(\)\.userId == request\.auth\.uid;/);

// 8. PII isolation on /users/{userId}
assert.match(rulesText, /match \/users\/\{userId\}[\s\S]*allow list: if false;/);

// 9. Master Gate on clips subcollection
assert.match(rulesText, /function isParentJobOwner\(jobId\)/);
assert.match(rulesText, /get\(\/databases\/\$\(database\)\/documents\/clipJobs\/\$\(jobId\)\)\.data\.userId == request\.auth\.uid/);

// 10. Blueprint synchronicity checks
assert.ok(blueprint.firestore["/users/{userId}"]);
assert.ok(blueprint.firestore["/clipJobs/{jobId}"]);
assert.ok(blueprint.firestore["/clipJobs/{jobId}/clips/{clipId}"]);
assert.equal(blueprint.entities.ClipJob.properties.topic.maxLength, 200);
assert.equal(blueprint.entities.ClipJob.properties.sourceLabel.maxLength, 500);

console.log("All 10 Firestore rules & Dirty Dozen structural assertions passed.");
