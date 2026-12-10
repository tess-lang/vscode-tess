# Tess for Visual Studio Code

Syntax highlighting and Language Server (`tess lsp`) integration for the **Tess** programming language.

## Features

- TextMate syntax highlighting for `.tess` files and ```` ```tess ```` fenced Markdown code blocks
- Language Server Protocol integration via `tess lsp`:
  - Live diagnostics, hover types & docs, go-to-definition, rename, document symbols, completion, signature help, inlay hints, semantic tokens, and formatting

## Diagnostic Cadence (Typing vs Save)

To keep editing fast while still catching runtime lowering checks, `tess lsp` splits analysis into two phases:

- **While typing (`didOpen` / `didChange`, or with `tess.lsp.frontendOnly`):** runs frontend elaboration only, providing immediate diagnostics for syntax, UTF-8/tab encoding, imports, visibility, typechecking, effects, regions, exhaustiveness, and compile-time evaluation (`package.tess`, `*.bindgen.tess`), along with full-fidelity hover, go-to-definition, workspace references and rename, completion, signature help, inlay hints, and semantic tokens.
- **On save (`didSave`, unless `tess.lsp.frontendOnly` is enabled):** adds MIR lowering to report runtime lowering warnings and errors — such as runtime `range_int` > 64-bit width warnings, bitpacked field projection, runtime `/instr/*` cast constraints, and closure/handler coercion errors.

Backend codegen, SPIR-V, and linker diagnostics are not run by the language server; use `tess check` or `tess build` for those.

## Configuration

- `tess.lsp.enable`: enable or disable the Tess language server (default: `true`)
- `tess.lsp.path`: path to `tess` (default: `"tess"`, invoked as `tess lsp`)
- `tess.lsp.args`: extra arguments passed to the language server
- `tess.lsp.stdlibRoot`: optional override for `--stdlib-root`
- `tess.lsp.frontendOnly`: run frontend diagnostics only
- `tess.lsp.trace.server`: JSON-RPC trace verbosity (`"off"`, `"messages"`, `"verbose"`)

## Building from Source

```bash
npm ci
npm run compile
```

## License

Zlib — see [LICENSE](LICENSE).
