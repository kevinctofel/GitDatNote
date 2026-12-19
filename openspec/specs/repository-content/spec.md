# repository-content Specification

## Purpose

Defines safe operations for browsing, reading, creating, and updating Markdown content in
authorized GitHub repositories. Establishes content-root boundaries — including the
editable, persistent, per-repository content-root setting and the server-resolved root
that all operations share — plus path validation, file-size limits, UTF-8 handling,
SHA-based conflict detection, commit attribution, and predictable handling of upstream
errors and permission failures.

## Requirements

### Requirement: Per-repository content root setting
The system SHALL persist an optional per-repository content root override on the server
(durable across restarts), keyed by repository. A repository without a saved override
SHALL use the built-in default content root (`src/posts`). The setting SHALL be
distinguished by provenance: a saved override (`source: "saved"`) versus the built-in
default (`source: "default"`).

#### Scenario: No override saved
- **GIVEN** an authorized repository with no saved content root override
- **WHEN** the content root setting is read
- **THEN** the service returns the built-in default root with `source: "default"`

#### Scenario: Override saved
- **GIVEN** an authorized repository with a saved content root override
- **WHEN** the content root setting is read
- **THEN** the service returns the saved root with `source: "saved"`

#### Scenario: Override survives a server restart
- **GIVEN** a saved content root override
- **WHEN** the server process restarts
- **THEN** the setting is still reported with the saved value and `source: "saved"`

### Requirement: Read the content root setting
The system SHALL expose `GET /api/repos/{owner}/{repo}/settings/content-root` for
authenticated sessions. Read access to the repository SHALL be sufficient (the setting
is server-side state and MUST NOT trigger an upstream content request). The response
body SHALL be `{ contentRoot, source, revision }`, where `revision` is the repository's
current configuration revision: a non-negative integer, `0` when only the built-in
default applies and incremented by one on every successful save.

#### Scenario: Authenticated read
- **GIVEN** an authenticated session with read access to the repository
- **WHEN** the setting is requested
- **THEN** the service returns `200` with `{ contentRoot, source, revision }` and
  issues no upstream content request

#### Scenario: Unauthenticated read
- **GIVEN** no authenticated session
- **WHEN** the setting is requested
- **THEN** the service returns `401 UNAUTHORIZED`

#### Scenario: Repository outside the authorized set
- **GIVEN** an authenticated session whose authorized repositories do not include the target
- **WHEN** the setting is requested
- **THEN** the service returns `403 REPO_NOT_ALLOWED`

### Requirement: Save the content root setting
The system SHALL expose `PUT /api/repos/{owner}/{repo}/settings/content-root` for
authenticated sessions. The request MUST carry a valid CSRF token and the session MUST
have write access to the repository.

#### Scenario: Unauthenticated or non-CSRF save
- **GIVEN** a save request without a session, or with a missing or wrong CSRF token
- **WHEN** the request is made
- **THEN** the service returns `401 UNAUTHORIZED` or `403 CSRF_INVALID` respectively,
  and persists nothing

#### Scenario: Save without write access
- **GIVEN** an authenticated session with only read access to the repository
- **WHEN** the candidate is saved
- **THEN** the service returns `403 REPO_NOT_ALLOWED` before any upstream content check
  and persists nothing

### Requirement: Validate the content root candidate
The candidate root MUST be validated with the shared path rules (non-empty, relative,
no traversal above the repository root, no null bytes) and MUST name an existing
**directory** in the repository, verified against the GitHub Contents API before
persistence.

#### Scenario: Save a valid directory
- **GIVEN** an authenticated session with write access and a valid CSRF token, a
  repository containing a directory `Articles`, and no saved override
- **WHEN** the candidate `Articles` is saved
- **THEN** the service verifies the directory upstream, persists the canonical value,
  and returns `200` with `{ contentRoot: "Articles", source: "saved", revision: 1 }`

#### Scenario: Save canonicalizes the value
- **GIVEN** a repository containing the directory `Articles/nested`
- **WHEN** the candidate `Articles/./nested/` is saved
- **THEN** the service persists `Articles/nested` and returns it with `source: "saved"`

#### Scenario: Reject an invalid candidate
- **GIVEN** an authenticated session with write access and a valid CSRF token
- **WHEN** the candidate is empty, the repository root itself, a traversal path, an
  absolute path, or contains a null byte
- **THEN** the service returns `422 PATH_INVALID` without contacting the GitHub
  Contents API and without persisting anything

#### Scenario: Reject a candidate that does not exist upstream
- **GIVEN** a validly shaped candidate that does not exist in the repository
- **WHEN** the candidate is saved
- **THEN** the service returns `404 FILE_NOT_FOUND` and persists nothing

#### Scenario: Reject a candidate that is a file
- **GIVEN** a candidate naming a file (not a directory) in the repository
- **WHEN** the candidate is saved
- **THEN** the service returns `422 PATH_INVALID` and persists nothing

### Requirement: Persist the content root setting
A rejected save MUST NOT write or clear a previously saved value and MUST NOT change
the configuration revision. The persisted value SHALL be the canonicalized candidate.
A successful save SHALL increment the repository's configuration revision by one and
return it.

#### Scenario: A failed save leaves a previous value intact
- **GIVEN** a saved content root override
- **WHEN** a later save is rejected (invalid candidate, missing directory, or
  permission failure)
- **THEN** the previously saved value is unchanged and is still reported with
  `source: "saved"`

#### Scenario: Definitive upstream failure invalidates the session
- **GIVEN** a save whose upstream directory verification fails with a definitive
  authentication error (HTTP 401)
- **WHEN** the request is processed
- **THEN** the service returns `401 UNAUTHORIZED`, invalidates the session, and
  persists nothing

### Requirement: Server-resolved root is the single source of truth
Every content operation and the repository picker SHALL use the server-resolved content
root for the target repository (the saved override when one exists, otherwise the
built-in default). The repository listing SHALL stamp each repository with its
resolved `contentRoot` and its `contentRootRevision`.

#### Scenario: Picker shows the resolved root
- **GIVEN** one repository with a saved override and one without
- **WHEN** the authenticated session requests the repository list
- **THEN** each entry carries the server-resolved `contentRoot` (the override for the
  first, the built-in default for the second) and its `contentRootRevision`

#### Scenario: Article operations use the resolved root
- **GIVEN** a repository with a saved content root override
- **WHEN** any article operation (list, read, create, update, rename) targets the
  repository
- **THEN** the operation resolves paths against the saved override, not the built-in
  default

### Requirement: Stale-write rejection after a root change
Article write operations (create, update, rename) SHALL carry the
`contentRootRevision` the client observed (from the repository listing or the
setting read). The server SHALL read the repository's `{ contentRoot, revision }`
exactly once per write — a single snapshot — and validate the carried revision
against that snapshot. When the carried value differs from the snapshot's
revision, the server SHALL reject the write with `409` (`CONTENT_ROOT_CHANGED`)
carrying the snapshot's revision — before any upstream write. The write
destination SHALL be the snapshot's `contentRoot` (the exact root the client
observed), so a setting change between an older check and a destination lookup
can never redirect the write to a newly configured root.

#### Scenario: Reject a stale write after the root changed
- **GIVEN** a client that observed `contentRootRevision` `1`, then the repository's
  content root is saved again (current revision `2`)
- **WHEN** the client submits a create, update, or rename carrying
  `contentRootRevision` `1`
- **THEN** the service returns `409 CONTENT_ROOT_CHANGED` with the current revision
  (`2`) and performs no upstream write

#### Scenario: Accept a write at the current revision
- **GIVEN** a client that observed the current `contentRootRevision`
- **WHEN** the client submits a write carrying that value
- **THEN** the service processes the write against the snapshot's content root

#### Scenario: A write never lands in a concurrently reconfigured root
- **GIVEN** a client that observed `contentRootRevision` `1` (root `Articles`),
  and the stored setting changes to `NewRoot` (revision `2`) after the write's
  snapshot read
- **WHEN** the client submits a write carrying `contentRootRevision` `1`
- **THEN** the write lands in `Articles` (the snapshot's root) and never in
  `NewRoot`; the check and the destination come from the same single read

#### Scenario: Fail closed when the configuration store is unavailable
- **GIVEN** a write request whose `contentRootRevision` the server cannot
  verify because the content-root configuration store is unavailable, or a
  saved row fails revalidation
- **WHEN** the request is processed
- **THEN** the service rejects the write with `500 INTERNAL_ERROR` and performs no
  upstream write; the built-in `src/posts` default is applied only when a healthy
  store confirms that no override is saved

### Requirement: The content root revision is a staleness token only
The revision is a staleness token: the write destination is always the
snapshot's content root (the server-resolved root) and MUST NOT be selectable
by the client. A malformed value (non-integer or negative) SHALL be rejected
with `422 PATH_INVALID`. A MISSING token SHALL ALSO be rejected with `422
PATH_INVALID` — the token is required, and its absence is rejected before any
upstream write (it is indistinguishable from a malformed token: both fail the
non-negative-integer shape check).

#### Scenario: Reject a malformed revision token
- **GIVEN** a write request whose `contentRootRevision` is a string or a negative
  number
- **WHEN** the request is processed
- **THEN** the service returns `422 PATH_INVALID` and performs no upstream write

#### Scenario: Reject a missing revision token
- **GIVEN** a write request that omits `contentRootRevision`
- **WHEN** the request is processed
- **THEN** the service returns `422 PATH_INVALID` and performs no upstream write

#### Scenario: The client never chooses the destination
- **GIVEN** any write request
- **WHEN** the request is processed
- **THEN** the destination root is the snapshot's content root (the saved
  override, or the built-in default); no request field selects the root

### Requirement: List directory contents
The system SHALL list the contents of a directory within the configured content root of an authorized repository. The response SHALL include each child's name, type (file or directory), blob SHA, and size.

#### Scenario: List content root directory
- **GIVEN** an authorized repository and an empty or root path
- **WHEN** the user requests the directory listing
- **THEN** the service returns a list of children (name, type, sha, size) without modifying the repository

#### Scenario: List nested directory
- **GIVEN** an authorized repository with a content root of `Journal` and a subdirectory `2024/December/`
- **WHEN** the user requests the listing for path `2024/December`
- **THEN** the service returns the children of that nested directory

### Requirement: Read approved repository file
The system SHALL read files only from permitted repositories and within the configured content root. The response SHALL include the file content (UTF-8 decoded), the git blob SHA (version identifier), and the file size.

#### Scenario: Read permitted Markdown file
- **GIVEN** an authorized repository and a valid relative Markdown path under the content root
- **WHEN** the user requests the file
- **THEN** the service returns content and the blob SHA without modifying the repository

#### Scenario: Read non-existent file
- **GIVEN** an authorized repository and a path that does not exist
- **WHEN** the user requests the file
- **THEN** the service returns `404 FILE_NOT_FOUND`

### Requirement: Path validation
The system SHALL validate all file paths against the configured content root. Paths MUST be canonicalized, and requests containing absolute paths, traversal sequences that escape the content root, or null bytes MUST be rejected without contacting the GitHub API.

#### Scenario: Reject absolute path
- **GIVEN** an authenticated user
- **WHEN** the request includes an absolute path (starting with `/`)
- **THEN** the service rejects the request with `422 PATH_INVALID` without contacting GitHub

#### Scenario: Reject traversal path
- **GIVEN** an authenticated user with content root `Journal`
- **WHEN** the request includes a path like `../../etc/passwd` or `../config.yaml` that escapes the content root after canonicalization
- **THEN** the service rejects the request with `422 PATH_INVALID` without contacting GitHub

#### Scenario: Reject null byte in path
- **GIVEN** an authenticated user
- **WHEN** the request includes a path containing a null byte
- **THEN** the service rejects the request with `422 PATH_INVALID`

#### Scenario: Allow legitimate nested paths
- **GIVEN** an authenticated user with content root `Journal`
- **WHEN** the request includes a path like `2024/December/my-post.md`
- **THEN** the path is accepted and resolved to `Journal/2024/December/my-post.md`

### Requirement: Create without overwriting
The system SHALL create a new file in an approved directory within the content root and SHALL reject a conflicting pre-existing target. The foundation content API exposes only list, read, create, and update; **file deletion is not part of this API** (deferred to the article editor change).

#### Scenario: Create new file
- **GIVEN** an authorized repository and a path that does not exist
- **WHEN** the user requests a file creation with valid content
- **THEN** the file is created, a commit is made with an operation-derived message, and the response returns the new blob SHA

#### Scenario: Duplicate file
- **GIVEN** a file already exists at the selected path
- **WHEN** a create operation targets that path
- **THEN** the service returns `409 FILE_EXISTS`, preserving the existing file

#### Scenario: Content too large
- **GIVEN** an authorized repository
- **WHEN** a create operation includes content exceeding 1 MB
- **THEN** the service returns `422 CONTENT_TOO_LARGE` without contacting GitHub

### Requirement: Update with version conflict detection
The system SHALL require an expected file blob SHA for an update and SHALL not silently overwrite a concurrent change.

#### Scenario: Successful update
- **GIVEN** a file with known blob SHA
- **WHEN** the user submits an update with the correct expected SHA
- **THEN** the file is updated, a commit is made, and the response returns the new blob SHA

#### Scenario: Stale version on update
- **GIVEN** a file changed in GitHub since the user loaded it
- **WHEN** the user submits an update using the original SHA
- **THEN** the service rejects the update with `409 SHA_CONFLICT`, preserves the newer repository content, and includes the current SHA in the response

#### Scenario: Update non-existent file
- **GIVEN** a path that does not exist
- **WHEN** the user submits an update
- **THEN** the service returns `404 FILE_NOT_FOUND`

### Requirement: UTF-8 encoding
All file content SHALL be encoded as UTF-8 in API requests and responses. Non-ASCII content (accented characters, CJK, emoji) MUST round-trip correctly.

#### Scenario: Non-ASCII content round-trip
- **GIVEN** an authorized repository
- **WHEN** a file containing accented characters, CJK text, and emoji is created
- **THEN** reading the file back returns the exact original content

### Requirement: Commit metadata
Commit messages SHALL be derived from the operation type and file path. Committer identity SHALL NOT be invented, hardcoded, or fabricated, and the authenticated user's profile name or email MUST NOT be embedded as the committer (a profile email can be missing or private). The application SHALL rely on GitHub's commit attribution (omitting the committer field, or setting only the user's public login and, when publicly visible, their email) and MUST NOT embed a personal email address.

#### Scenario: Default commit message
- **GIVEN** a create operation for path `2024/December/my-post.md`
- **WHEN** no custom message is provided
- **THEN** the commit message is `Create 2024/December/my-post.md`

#### Scenario: Committer identity uses GitHub attribution
- **GIVEN** an authenticated GitHub user whose profile email is private or absent
- **WHEN** a file operation is committed
- **THEN** the application does not fabricate or embed an email; it omits the committer email and lets GitHub attribute the commit to the authenticated user (the author name may be set to the public login only)

#### Scenario: No hardcoded identity
- **GIVEN** any create or update operation
- **WHEN** the commit is made
- **THEN** no personal name, email address, or repository identifier is hardcoded in source code or the commit

### Requirement: Reliable operation status
The system SHALL distinguish successful repository writes from permission, validation, rate-limit, and connectivity failures. All errors SHALL use the standard error response format with a machine-readable code, human-readable message, and retryable flag.

#### Scenario: GitHub API is temporarily unavailable
- **GIVEN** a valid request
- **WHEN** GitHub responds with a transient error or rate limit
- **THEN** the UI reports that the save did not succeed and provides safe next steps with a retry option

#### Scenario: Rate limit
- **GIVEN** a valid request
- **WHEN** GitHub responds with HTTP 429
- **THEN** the server returns `429 RATE_LIMITED` with a retryable flag and the `Retry-After` value (if available)

#### Scenario: Permission denied
- **GIVEN** a valid request
- **WHEN** GitHub responds with HTTP 403
- **THEN** the server returns `403 REPO_NOT_ALLOWED` with a non-retryable flag
