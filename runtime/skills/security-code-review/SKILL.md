---
name: security-code-review
description: Comprehensive offline security code review checklist and methodology covering OWASP Top 10, SQL injection, XSS, SSRF, path traversal and symlink escape, fail-closed authentication and authorization, concurrency races and TOCTOU, and secret leak prevention. Use when reviewing pull requests, auditing backend or frontend code, hardening APIs, or verifying security-critical changes.
license: MIT
---

# Security Code Review

Perform a structured, evidence-backed security audit of source code, configuration, and build/packaging pipelines. Report concrete, actionable findings with exact file paths, line numbers, exploit preconditions, severity, and minimal safe fixes.

## Core Review Principles

1. **Trace Untrusted Input End-to-End**: Start at every trust boundary (HTTP params, headers, cookies, WebSockets, IPC, CLI args, uploaded files, environment variables, third-party payloads, LLM tool output) and trace data to every sink (SQL, shell, filesystem, HTML/DOM, URL fetch, deserialization, template engine, regex).
2. **Enforce Fail-Closed Defaults**: Missing config, unavailable auth/policy services, parse failures, or unexpected exceptions MUST deny access or abort safely — never silently fall through to "allow".
3. **Prefer Structural Defenses Over Blocklists**: Use parameterized queries, allowlists, strict containment checks, typed schemas, and output-context escaping instead of ad-hoc regex denylists.
4. **Verify Both Code and Tests**: Every security fix should have a regression test exercising the malicious input or failure mode (e.g., auth service missing/throwing, `../` escape, symlink escape, race retry).

---

## 1. Injection & OWASP Top 10

### SQL / NoSQL / ORM Injection
- Verify all queries use bound parameters (`?`, `$1`, named placeholders). Flag string concatenation, template literals, or `fmt.Sprintf` interpolated into SQL clauses.
- Pay special attention to dynamic `ORDER BY`, `GROUP BY`, table/column names, and `LIMIT` — these cannot be parameterized and MUST be validated against an explicit static allowlist.
- Check ORM raw helpers (`raw`, `whereRaw`, `Exec`, `$where`, `$regex`) for unescaped user input.

### Command, Argument, and Code Injection
- Prefer `execFile` / `spawn` / `exec.Command` with argument arrays (`shell: false`) over shell strings (`exec`, `sh -c`, `cmd /c`, `os.system`).
- Guard against **argument injection** when passing user strings to CLI tools (e.g., `--` end-of-options separator before filenames/refs, rejecting leading `-`).
- Flag `eval`, `new Function`, unsafe `yaml.load`, `pickle`, `Marshal`, or dynamic `import()` / `require()` paths derived from untrusted data.

### Cross-Site Scripting (XSS) & HTML/SVG Injection
- Audit `innerHTML`, `outerHTML`, `document.write`, `dangerouslySetInnerHTML`, `v-html`, unescaped template interpolation, and `href`/`src` attributes (`javascript:`, `data:text/html`).
- Validate URL protocols against explicit allowlists (`https:`, `http:`, `mailto:` — or relative paths).
- SVG files served inline or via HTTP must set `Content-Security-Policy: script-src 'none'` and reject embedded `<script>` or event handler attributes (`onload`, `onerror`) when accepting untrusted SVG.
- Ensure CSP, `HttpOnly`, `SameSite`, and `Secure` cookie attributes are configured appropriately for the transport.

---

## 2. Server-Side Request Forgery (SSRF) & Network Boundaries

- Validate user-supplied URLs by parsing into structured components (never regex alone): enforce explicit scheme allowlist (`http:`/`https:`), reject embedded credentials (`user:pass@`), and block link-local/cloud metadata (`169.254.169.254`, `fd00::/8`), loopback (`127.0.0.0/8`, `::1`), and RFC 1918 private ranges unless explicitly intended.
- Check for **DNS rebinding** and **HTTP redirects**: resolve DNS once, validate the resolved IP before connecting, and re-validate on every redirect hop (or disable redirects).
- For local desktop/loopback services: verify listeners bind strictly to `127.0.0.1` / `::1` (never `0.0.0.0`), check `Host` and `Origin` headers to prevent DNS rebinding and cross-site request attacks, and verify no unexpected outbound network calls exist in offline-mode components.

---

## 3. Path Traversal, Containment & Symlink Escape

- Normalize and resolve both the allowed root and candidate path with realpath/canonicalization (`realpathSync`, `filepath.EvalSymlinks`, `Path.resolve(strict=True)`), then verify containment via `path.relative` / `Path.relative_to` (never naive `startsWith(root)` without a path separator boundary, which allows `/app/data-evil` to bypass `/app/data`).
- Check **archive extraction** (Zip Slip / Tar Slip): reject entries containing `..`, absolute paths, drive prefixes (`C:\`), Windows backslash separators on POSIX, or symlinks/hardlinks pointing outside the extraction root.
- Check **build/packaging & copy trees**: audit `copytree`, `tar`, `zip`, and dereferencing loops for broken symlinks, out-of-root symlink targets, and cyclic directory symlinks.
- Enforce bounded read/upload sizes (streaming with byte counters rather than buffering unbounded payloads into memory).

---

## 4. Fail-Closed Authentication, Authorization & Access Control

- **Auth Middleware & Route Guards**:
  - Verify EVERY mutating or sensitive route runs authentication/origin verification before parsing or acting on the body.
  - Inspect error-handling branches: if the auth service/provider is `null`/`undefined`, uninitialized, or throws an exception, the handler MUST return `401`/`403`/`503` (fail-closed) — NEVER catch-and-ignore to allow the request through!
- **Object-Level Authorization (IDOR / BOLA)**:
  - Verify ownership/tenant scope on every resource lookup (`WHERE id = ? AND owner_id = ?`), not just at login or route entry.
- **Token & Session Hygiene**:
  - Use constant-time comparison (`crypto.timingSafeEqual`, `subtle.ConstantTimeCompare`) for secrets, HMACs, and bearer tokens.
  - Never expose session tokens in URLs stored in browser history, Referer headers, or unredacted log lines.

---

## 5. Concurrency, Race Conditions & TOCTOU

- **Filesystem TOCTOU**: Checking `exists`/`lstat`/`access` and later opening/writing the path creates a race window for symlink swaps. Prefer `O_NOFOLLOW`, `O_CREAT | O_EXCL`, atomic temp-file + `rename` in the same directory, or file-descriptor operations.
- **State & Locking Races**:
  - Look for read-modify-write sequences on shared files, caches, counters, or balance/quota records without atomic transactions, file locks (`flock`), or compare-and-swap / optimistic locking.
  - Check double-submit / idempotency on financial, destructive, or credential-provisioning endpoints.
  - Audit Go code with `go test -race` for unsynchronized map/slice access, leaked goroutines, and channel close races.
- **Async Cleanup & Cancellation**: Verify timeouts, abort signals, and `finally`/`defer` cleanup on child processes, file handles, and network connections to prevent DoS / FD exhaustion.

---

## 6. Secret & Credential Leak Prevention

- Search diffs, configs, tests, fixtures, and build artifacts for hardcoded API keys, bearer tokens, private keys (`-----BEGIN ... PRIVATE KEY-----`), connection strings with passwords, or accidental `.env` / credential files.
- Verify logs, error messages, telemetry, crash reports, and serialized state redact tokens, `Authorization` headers, cookies, and query secrets (`?token=...`).
- Check file permissions on newly created credential stores (`0600` for files, `0700` for directories on POSIX) and ensure secrets are not passed via world-readable command-line arguments (`ps aux` exposure).

---

## Reporting Format

For each finding, report:
- **Severity**: `Critical` / `High` / `Medium` / `Low`
- **Location**: `<path>:<line>`
- **Category**: e.g., Fail-Closed Auth, Path Traversal, SQLi, TOCTOU, Secret Exposure
- **Issue & Exploit Path**: Concise technical explanation of what fails and how an attacker or fault triggers it.
- **Recommended Fix**: Minimal, idiomatic patch plus the exact regression test case to add.

If no issues are found in a reviewed scope, explicitly list the categories checked and any residual assumptions or unverified boundaries.
