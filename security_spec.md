# Security Specification — GaConPro Cloud Vault & AI Channel Intelligence

## 1. Data Invariants
1. **Strict Owner Isolation (Zero Cross-User Access)**: All documents under `/users/{userId}` and its subcollections (`geminiAccounts`, `poolSettings`, `ciProjects`, `ciAiTasks`, `ciRecommendations`, `ciSettings`, `ciAuditLogs`) are strictly private to the authenticated, email-verified user whose `request.auth.uid == userId`.
2. **Master Gate & Relational Sync**:
   - No subcollection document under `/users/{userId}/...` may be read or written unless `/users/{userId}` exists and belongs to `request.auth.uid`.
   - No nested project subcollection (`memory`, `strategies`, `tasks`) may be created, read, updated, or deleted unless `/users/{userId}/ciProjects/{projectId}` exists and has `ownerId == userId`.
3. **Immutable Ownership & Timestamps**: `uid`, `ownerId`, `id`, `projectId`, and `createdAt` are immutable after creation; `createdAt` (on create) and `updatedAt` (on create/update) MUST equal `request.time`.
4. **Strict Schema, Array Guarding & Bounds**: Every string has explicit `.size()` bounds matching `firebase-blueprint.json`; IDs match `^[a-zA-Z0-9_\-]+$`; arrays enforce strict `.size() <= MAX` and element-0 type checks; no shadow fields permitted.
5. **Terminal State Locking & Append-Only Audit**:
   - Approved `ciProjects/{projectId}/strategies/{strategyId}` documents are immutable (`existing().approvalStatus != 'approved'`) to prevent silent strategy tampering after user approval.
   - `ciAuditLogs/{logId}` documents are strictly append-only (`allow update, delete: if false;`).
6. **Query Enforcement**: Every `allow list` rule explicitly enforces `isOwner(userId) && resource.data.ownerId == request.auth.uid`.

## 2. The "Dirty Dozen" Adversarial Payloads (Must Return PERMISSION_DENIED)
1. **Unauthenticated Read**: `GET /users/uid_A/ciProjects/proj_1` with `auth == null`.
2. **Cross-User Read**: `GET /users/uid_A/ciProjects/proj_1` signed in as `uid_B`.
3. **Unverified Email Write**: `CREATE /users/uid_A/ciProjects/proj_1` signed in as `uid_A` with `email_verified: false`.
4. **Identity Spoofing on Create**: `CREATE /users/uid_A/ciProjects/proj_1` with `ownerId: "uid_B"`.
5. **Shadow Field Injection on Create**: `CREATE /users/uid_A/ciProjects/proj_1` including extra field `"isAdmin": true`.
6. **Oversized ID Poisoning**: `CREATE /users/uid_A/ciProjects/<200-char-invalid-id>` with characters outside `^[a-zA-Z0-9_\-]+$`.
7. **Orphaned Project Subcollection Write**: `CREATE /users/uid_A/ciProjects/nonexistent/memory/mem_1` when parent project does not exist.
8. **Client-Forged Timestamp**: `CREATE /users/uid_A/ciProjects/proj_1` with `createdAt` != `request.time`.
9. **Approved Strategy Tampering (Terminal State Bypass)**: `UPDATE /users/uid_A/ciProjects/proj_1/strategies/str_1` when `existing().approvalStatus == 'approved'`.
10. **Audit Log Tampering**: `UPDATE` or `DELETE /users/uid_A/ciAuditLogs/log_1` by the owner.
11. **Value Poisoning on Update**: `UPDATE /users/uid_A/ciProjects/proj_1` setting `name` to a 500-character string or non-string boolean, or `platforms` with > 5 elements.
12. **Unscoped List Query**: `LIST /users/uid_B/ciProjects` or `LIST /users/uid_B/geminiAccounts` signed in as `uid_A`.
