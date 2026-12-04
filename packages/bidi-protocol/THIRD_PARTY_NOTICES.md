# Third-party notices

This package is licensed under the [MIT license](LICENSE).

## W3C WebDriver BiDi and Permissions CDDL definitions

The vendored CDDL snapshots under `spec/` and the generated TypeScript module
definitions and command/event descriptors under `src/` are derived from pinned
upstream W3C specifications via `@ibsen/bidi-generator`:

1. **W3C WebDriver BiDi**
   ([w3c/webdriver-bidi](https://github.com/w3c/webdriver-bidi), commit
   `5931e506984a03207b8c1e9829643cb9aa6b6b15`, file `index.bs`, source SHA-256
   `7ac1e1f504c17b56e452b62d546c5af951354c5c9101ecdf7fbacd0ef71fc163`):
   - `spec/webdriver-bidi-remote.cddl` (`data-cddl-module="remote-cddl"`)
   - `spec/webdriver-bidi-local.cddl` (`data-cddl-module="local-cddl"`)

2. **W3C Permissions**
   ([w3c/permissions](https://github.com/w3c/permissions), commit
   `46a8959bd9e4639ac6dc45f13d74a08235985ca8`, file `index.html`, source SHA-256
   `a09354e5de0f76ffdcf182de78b59a1beeebaf199a097344a38702aa12156383`):
   - `spec/permissions-remote.cddl` (`data-cddl-module="remote-cddl"`)
   - `spec/permissions-local.cddl` (`data-cddl-module="local-cddl"`)

To regenerate `src/` after updating the vendored `.cddl` files, run:

```sh
pnpm --filter @ibsen/bidi-protocol codegen
```

### W3C Software and Document Notice and License

The upstream W3C specifications are Copyright © World Wide Web Consortium
(W3C®) and distributed under the W3C Software and Document Notice and License
(<https://www.w3.org/copyright/software-license-2023/>). Permission to use,
copy, modify, and distribute the CDDL definitions is granted provided the
copyright notice, license URL, and notice of any modifications are retained.
