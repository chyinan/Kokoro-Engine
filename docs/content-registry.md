# Content registry

Kokoro Engine uses a static, versioned JSON registry. It has no accounts,
ratings, comments, creator payments, or marketplace service. The application
downloads the index and then validates each archive locally before it stages or
installs anything.

## Official endpoint and trust

The canonical index is:

```text
https://raw.githubusercontent.com/chyinan/Kokoro-Registry/main/registry/v1/index.json
```

The official registry identity is
`github.com/chyinan/Kokoro-Registry/registry-v1`. The `official` label is valid
only when the index was obtained from that exact endpoint and the entry carries
that identity. An entry cannot grant itself official status through its own
JSON, package manifest, or a different mirror. A custom HTTPS endpoint and an
install-from-URL package are treated as community or unverified content.

The index is a transport and discovery document, not a security boundary. A
checksum detects corrupted or replaced bytes; it does not make executable MOD
code trustworthy. Review the trust label, author, license, permissions, and
capabilities before installing.

## Registry entry contract

`registry/schema/registry-v1.schema.json` is the machine-readable schema. Each
entry has these fields:

| Field | Contract |
| --- | --- |
| `content_type` | `character` or `mod`. The two types use separate install and trust paths. |
| `id`, `version`, `name`, `author`, `description` | Stable package identity and display metadata. `id` is lowercase kebab-case; `version` is semantic versioning. |
| `preview` | Zero or more HTTPS or package-relative preview references. An empty list is valid. |
| `engine_version` | A semver requirement checked against the running engine and the package manifest. |
| `download_url` | HTTPS URL whose basename is exactly `<id>-<version>.zip`. |
| `archive_size` | Positive byte count for the published ZIP. |
| `sha256` | Lowercase SHA-256 digest of the complete ZIP, exactly 64 hexadecimal characters. |
| `trust`, `trust_source`, `registry_identity` | Trust metadata resolved from the source endpoint. Only the canonical endpoint may produce `official`. |
| `permissions` | Unique, known MOD permissions. Character entries normally leave this empty. |
| `recommendations` | Boolean `vision`/`memory` suggestions plus `mcp_servers` and `bot_platforms` names. Recommendations never enable capabilities. |

The index must contain `schema_version: 1`, `registry_version: 1`, and unique
`content_type:id` pairs. A registry entry and its archive must agree on ID,
version, engine range, manifest type, filename, byte size, and checksum.

## Package boundaries

Character archives are declarative. A character package contains a root
`character.json`, `LICENSE.md` (or another license-named file), optional
`cues.json`, and supported media or Live2D data. It must not contain JavaScript,
HTML components, shell scripts, native libraries, executables, secrets, or
arbitrary network endpoints. See
[Creating character packages](creating-character-packages.md).

MOD archives follow the existing MOD runtime and may contain HTML, CSS,
JavaScript, JSON, fonts, and media. They are executable content. Requested
permissions and capabilities are reviewed before installation, and a URL MOD
always shows an untrusted-code warning. See
[Creating MOD packages](creating-mod-packages.md).

Both paths reject absolute paths, parent-directory traversal, symlinks, missing
manifests, incompatible engine requirements, corrupt ZIPs, and oversized
archives. Failed extraction leaves the previous installed version in place.
Removing a package removes package resources only; character instances,
conversations, memories, settings, and global Live2D library models survive.

## Build and publish

The [Kokoro-Registry repository](https://github.com/chyinan/Kokoro-Registry)
owns the official catalog. Submit package sources there. Run
`node scripts/build-content-registry.mjs` in that repository with Node.js 22
to generate a local index and validate archive contents. Increment the
manifest version whenever archive bytes change.

After a reviewed merge to main, GitHub Actions uploads missing ZIPs to the
[packages release](https://github.com/chyinan/Kokoro-Registry/releases/tag/packages),
checks downloaded bytes, then promotes the index. The desktop client accepts a
single HTTPS redirect from these release assets to GitHub’s release asset host.
Custom sources and index requests use direct downloads.

The index in Kokoro-Engine serves legacy clients. Keep its Kokoro character
archive available. The engine's live market smoke test uses an isolated
temporary directory and the public download path:

```sh
cargo test --manifest-path src-tauri/Cargo.toml --lib published_market_installs -- --ignored --nocapture
```

## PR submission checklist

Creator submissions should include:

- One immutable package ID and semantic version.
- A manifest and license file that match the package contents.
- Compatibility range tested against the supported engine.
- A complete list of assets, source URLs, authors, and redistribution rights.
- The generated archive size and SHA-256.
- A short description and preview references with no secrets or private paths.
- Permission and capability rationale for every MOD request.
- Results for schema, archive, and install smoke tests.

Submit sources to Kokoro-Registry. Maintainers review permissions, compatibility, licensing and runtime behavior before merging.
