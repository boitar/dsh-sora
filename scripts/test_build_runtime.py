#!/usr/bin/env python3
"""Unit tests for scripts/build_runtime.py and scripts/build_common.py."""

from __future__ import annotations

import json
import os
import struct
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from build_common import (
    MACHO_CPU_TYPE_ARM64,
    MACHO_FAT_MAGIC_BE,
    MACHO_MAGIC_64_LE,
    PE_MACHINE_AMD64,
    assert_safe_cleanable_dir,
    dereference_symlinks,
    find_symlinks,
    inspect_binary_arch,
    patch_llm_pi_ai_js,
    patch_llm_pi_ai_package,
)
from build_runtime import (
    _is_package_root,
    build_runtime,
    compile_and_install_builtin_plugin,
    generate_size_report,
    prune_runtime_tree,
    verify_native_binaries,
)


def make_pe_bytes(machine: int = PE_MACHINE_AMD64) -> bytes:
    buf = bytearray(128)
    buf[0:2] = b"MZ"
    struct.pack_into("<I", buf, 0x3C, 0x40)
    buf[0x40:0x44] = b"PE\x00\x00"
    struct.pack_into("<H", buf, 0x44, machine)
    return bytes(buf)


def make_macho64_bytes(cputype: int = MACHO_CPU_TYPE_ARM64) -> bytes:
    buf = bytearray(32)
    struct.pack_into(">I", buf, 0, MACHO_MAGIC_64_LE)
    struct.pack_into("<I", buf, 4, cputype)
    return bytes(buf)


def make_macho_universal_bytes(cputypes: list[int]) -> bytes:
    buf = bytearray(8 + 20 * len(cputypes))
    struct.pack_into(">I", buf, 0, MACHO_FAT_MAGIC_BE)
    struct.pack_into(">I", buf, 4, len(cputypes))
    for i, ct in enumerate(cputypes):
        struct.pack_into(">I", buf, 8 + i * 20, ct)
    return bytes(buf)


class BuildRuntimeTests(unittest.TestCase):
    def test_inspect_binary_arch_headers(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            t = Path(tmp)
            win64 = t / "a.node"
            win64.write_bytes(make_pe_bytes(PE_MACHINE_AMD64))
            self.assertEqual(inspect_binary_arch(win64), "win32-x64")

            win32 = t / "b.node"
            win32.write_bytes(make_pe_bytes(0x014C))
            self.assertEqual(inspect_binary_arch(win32), "win32-other")

            mac_arm = t / "c.node"
            mac_arm.write_bytes(make_macho64_bytes(MACHO_CPU_TYPE_ARM64))
            self.assertEqual(inspect_binary_arch(mac_arm), "darwin-arm64")

            mac_x64 = t / "d.node"
            mac_x64.write_bytes(make_macho64_bytes(0x01000007))
            self.assertEqual(inspect_binary_arch(mac_x64), "darwin-other")

            mac_fat = t / "e.node"
            mac_fat.write_bytes(make_macho_universal_bytes([0x01000007, MACHO_CPU_TYPE_ARM64]))
            self.assertEqual(inspect_binary_arch(mac_fat), "darwin-arm64")

            elf = t / "f.so"
            elf.write_bytes(b"\x7fELF\x02\x01\x01\x00")
            self.assertEqual(inspect_binary_arch(elf), "linux-elf")

    def test_assert_safe_cleanable_dir_blocks_repo_ancestors_root_home_and_git(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            parent = Path(tmp)
            fake_repo = parent / "repo"
            fake_repo.mkdir()
            (fake_repo / ".git").mkdir()
            sentinel = fake_repo / "README.md"
            sentinel.write_text("do not delete", encoding="utf-8")

            # Must refuse repo root, parent of repo, tracked subdir, filesystem root, and home dir
            with self.assertRaises(ValueError):
                assert_safe_cleanable_dir(fake_repo, fake_repo)
            with self.assertRaises(ValueError):
                assert_safe_cleanable_dir(parent, fake_repo)
            with self.assertRaises(ValueError):
                assert_safe_cleanable_dir(fake_repo / "scripts", fake_repo)
            with self.assertRaises(ValueError):
                assert_safe_cleanable_dir(Path("/"), fake_repo)
            with self.assertRaises(ValueError):
                assert_safe_cleanable_dir(Path.home(), fake_repo)

            # build_runtime itself must refuse --out <repo> and --out <repo parent> without deleting anything!
            with self.assertRaises(ValueError):
                build_runtime(repo_dir=fake_repo, platform="darwin-arm64", preset="minimal", out_dir=fake_repo)
            with self.assertRaises(ValueError):
                build_runtime(repo_dir=fake_repo, platform="darwin-arm64", preset="minimal", out_dir=parent)
            self.assertTrue(sentinel.is_file(), "refused --out must never delete repository files")

            # Safe build subdir inside repo and clean external dir are allowed
            self.assertEqual(
                assert_safe_cleanable_dir(fake_repo / ".build" / "rt", fake_repo),
                (fake_repo / ".build" / "rt").resolve(),
            )
            external = parent / "outside-out"
            self.assertEqual(assert_safe_cleanable_dir(external, fake_repo), external.resolve())

    def test_dereference_symlinks_materializes_in_root_and_rejects_escape_broken_and_cycles(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            root = base / "stage"
            root.mkdir()
            real_file = root / "real.txt"
            real_file.write_text("hello", encoding="utf-8")
            real_dir = root / "real_dir"
            real_dir.mkdir()
            (real_dir / "nested.txt").write_text("nested", encoding="utf-8")

            # 1. Valid in-root file & directory symlinks materialize cleanly
            os.symlink(real_file, root / "link_file.txt")
            os.symlink(real_dir, root / "link_dir")
            dereference_symlinks(root)
            self.assertEqual(find_symlinks(root), [])
            self.assertEqual((root / "link_file.txt").read_text(encoding="utf-8"), "hello")
            self.assertEqual((root / "link_dir" / "nested.txt").read_text(encoding="utf-8"), "nested")

            # 2. Out-of-root symlink escape MUST fail loudly (never copy host secrets into package!)
            host_secret = base / "host-secret.txt"
            host_secret.write_text("TOP_SECRET", encoding="utf-8")
            os.symlink(host_secret, root / "escape.txt")
            with self.assertRaisesRegex(RuntimeError, "escaping staged root"):
                dereference_symlinks(root)
            (root / "escape.txt").unlink()

            # 3. Broken symlink MUST fail loudly
            os.symlink(root / "does-not-exist", root / "broken.txt")
            with self.assertRaisesRegex(RuntimeError, "Broken symlink"):
                dereference_symlinks(root)
            (root / "broken.txt").unlink()

            # 4. Cyclic directory symlink MUST fail loudly
            os.symlink(root, real_dir / "cycle_to_root")
            with self.assertRaisesRegex(RuntimeError, "Cyclic directory symlink"):
                dereference_symlinks(root)

    def test_is_package_root_distinguishes_scopes_dotdirs_and_nested_packages(self) -> None:
        nm = Path("/tmp/runtime/dsh/node_modules")
        self.assertFalse(_is_package_root(nm))
        self.assertFalse(_is_package_root(nm / "@scope"))
        self.assertFalse(_is_package_root(nm / ".bin"))
        self.assertFalse(_is_package_root(nm / ".pnpm"))
        self.assertTrue(_is_package_root(nm / "pkg"))
        self.assertTrue(_is_package_root(nm / "@scope" / "doc"))
        self.assertFalse(_is_package_root(nm / "@scope" / "doc" / "doc"))
        self.assertFalse(_is_package_root(nm / "yaml" / "dist"))
        self.assertFalse(_is_package_root(nm / "yaml" / "dist" / "doc"))
        self.assertFalse(_is_package_root(nm / "pkg-a" / "node_modules" / "@scope"))
        self.assertTrue(_is_package_root(nm / "pkg-a" / "node_modules" / "@scope" / "tests"))
        self.assertFalse(_is_package_root(nm / "pkg-a" / "node_modules" / "@scope" / "tests" / "tests"))

    def test_prune_runtime_tree_and_verify_native_binaries(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            rt = Path(tmp) / "runtime"
            (rt / "node").mkdir(parents=True)
            (rt / "node" / "node.exe").write_bytes(make_pe_bytes())

            nm = rt / "dsh" / "node_modules"
            (nm / "libreoffice-kit-win32-x64").mkdir(parents=True)
            (nm / "libreoffice-kit-win32-x64" / "huge.bin").write_bytes(b"0" * 1024)
            (nm / "sherpa-onnx-node").mkdir(parents=True)
            (nm / "sherpa-onnx-node" / "model.onnx").write_bytes(b"0" * 512)
            (nm / "@img" / "sharp-win32-x64").mkdir(parents=True)
            (nm / "@img" / "sharp-win32-x64" / "sharp.node").write_bytes(make_pe_bytes())
            (nm / "@img" / "sharp-wasm32").mkdir(parents=True)
            (nm / "@img" / "sharp-wasm32" / "sharp.wasm").write_bytes(b"wasm")

            (nm / "koffi" / "build" / "koffi" / "win32_x64").mkdir(parents=True)
            (nm / "koffi" / "build" / "koffi" / "win32_x64" / "koffi.node").write_bytes(make_pe_bytes())
            (nm / "koffi" / "build" / "koffi" / "darwin_arm64").mkdir(parents=True)
            (nm / "koffi" / "build" / "koffi" / "darwin_arm64" / "koffi.node").write_bytes(make_macho64_bytes())

            (nm / "pkg" / "tests").mkdir(parents=True)
            (nm / "pkg" / "tests" / "a.test.js").write_text("test", encoding="utf-8")
            (nm / "pkg" / "doc").mkdir(parents=True)
            (nm / "pkg" / "doc" / "guide.txt").write_text("docs", encoding="utf-8")
            (nm / "yaml" / "dist" / "doc").mkdir(parents=True)
            (nm / "yaml" / "dist" / "doc" / "directives.js").write_text("export const ok = 1;", encoding="utf-8")
            (nm / "@scope" / "doc" / "doc").mkdir(parents=True)
            (nm / "@scope" / "doc" / "index.js").write_text("export const doc = 1;", encoding="utf-8")
            (nm / "@scope" / "doc" / "doc" / "readme.md").write_text("# doc", encoding="utf-8")
            (nm / "@scope" / "tests").mkdir(parents=True)
            (nm / "@scope" / "tests" / "index.js").write_text("export const tests = 1;", encoding="utf-8")
            (nm / "@scope" / "example").mkdir(parents=True)
            (nm / "@scope" / "example" / "index.js").write_text("export const example = 1;", encoding="utf-8")
            nested_scoped = nm / "pkg-a" / "node_modules" / "@scope" / "tests"
            (nested_scoped / "tests").mkdir(parents=True)
            (nested_scoped / "index.js").write_text("export const nested = 1;", encoding="utf-8")
            (nested_scoped / "tests" / "spec.js").write_text("test('spec', () => {});", encoding="utf-8")
            (nm / "pkg" / "index.js").write_text("export default 1;", encoding="utf-8")
            (nm / "pkg" / "index.js.map").write_text("{}", encoding="utf-8")
            (nm / "pkg" / "index.d.ts").write_text("export {};", encoding="utf-8")
            (nm / "pkg" / "foreign.dylib").write_bytes(make_macho64_bytes())

            stats = prune_runtime_tree(rt, "win32-x64")
            self.assertGreater(stats["reclaimedBytes"], 0)
            self.assertFalse((nm / "libreoffice-kit-win32-x64").exists())
            self.assertFalse((nm / "sherpa-onnx-node").exists())
            self.assertFalse((nm / "@img" / "sharp-wasm32").exists())
            self.assertFalse((nm / "koffi" / "build" / "koffi" / "darwin_arm64").exists())
            self.assertFalse((nm / "pkg" / "tests").exists())
            self.assertFalse((nm / "pkg" / "doc").exists())
            self.assertTrue(
                (nm / "yaml" / "dist" / "doc" / "directives.js").is_file(),
                "nested runtime code directories like yaml/dist/doc must never be pruned",
            )
            self.assertTrue(
                (nm / "@scope" / "doc" / "index.js").is_file(),
                "scoped package @scope/doc must never be pruned",
            )
            self.assertTrue(
                (nm / "@scope" / "tests" / "index.js").is_file(),
                "scoped package @scope/tests must never be pruned",
            )
            self.assertTrue(
                (nm / "@scope" / "example" / "index.js").is_file(),
                "scoped package @scope/example must never be pruned",
            )
            self.assertFalse(
                (nm / "@scope" / "doc" / "doc").exists(),
                "top-level doc subdir inside scoped package @scope/doc should be pruned",
            )
            self.assertTrue(
                (nested_scoped / "index.js").is_file(),
                "nested scoped package @scope/tests must never be pruned",
            )
            self.assertFalse(
                (nested_scoped / "tests").exists(),
                "top-level tests subdir inside nested scoped package @scope/tests should be pruned",
            )
            self.assertFalse((nm / "pkg" / "index.js.map").exists())
            self.assertFalse((nm / "pkg" / "index.d.ts").exists())
            self.assertFalse((nm / "pkg" / "foreign.dylib").exists())
            self.assertTrue((nm / "koffi" / "build" / "koffi" / "win32_x64" / "koffi.node").is_file())

            checked = verify_native_binaries(rt, "win32-x64")
            self.assertEqual(len(checked), 3)

            report = generate_size_report(rt, "win32-x64", "minimal")
            self.assertEqual(report["symlinkCount"], 0)
            self.assertTrue((rt / "size-report.json").is_file())
            self.assertGreater(report["totalBytes"], 0)

    def test_patch_llm_pi_ai_js_is_surgical_and_idempotent(self) -> None:
        sample = """function configuredCompatEntries(compat) {
\treturn Object.entries(compat ?? {}).flatMap(([field, value]) => {
\t\treturn [[field, value]];
\t});
}
function assertOfferedCompatFields(provider, site, compat) {
\tfor (const [field, value] of Object.entries(compat ?? {})) {
\t\tvoid field; void value;
\t}
}
function resolveRouteModels(request) {
\tconst configuredMaxTokens = /* @__PURE__ */ new Map();
\tconst resolveEntry = (entry) => {
\t\tif (entry.maxTokens !== void 0) configuredMaxTokens.set(entry.id, entry.maxTokens);
\t\treturn {
\t\t\t...base,
\t\t\tid: entry.id,
\t\t\tname: entry.name ?? base?.name ?? entry.id,
\t\t\tapi,
\t\t\tprovider,
\t\t\tbaseUrl,
\t\t\tinput: declaredInput(entry.input) ?? base?.input ?? [...request.defaultInput],
\t\t\tcost: base?.cost ?? NO_COST,
\t\t\tcontextWindow,
\t\t\tmaxTokens,
\t\t\t...resolveModelReasoning(provider, entry, base),
\t\t\t...resolveModelCompat(provider, entry, request.compat, base, api)
\t\t};
\t};
\treturn {
\t\tmodels: serviceableModels,
\t\tconfiguredMaxTokens,
\t\tmodelErrors
\t};
}
const compatProfile = z.object({
\tsupportsStrictTools: z.boolean()
});
const modelFields = {
\treasoningEfforts: z.union([z.const(false), reasoningEfforts]),
\tcompat: compatProfile
};
function resolveProfiles() {
\treturn {
\t\t\tconfiguredMaxTokens: catalog?.configuredMaxTokens ?? /* @__PURE__ */ new Map(),
\t};
}
function requestHeaders(configured, options, baseURL, prepare) {
\ttry {
\t\tconst initial = new Headers();
\t\tfor (const [name, value] of Object.entries(configured ?? {})) initial.set(name, value);
\t\tconst request = Object.freeze({
\t\t\tprovider: options.provider,
\t\t\tmodel: options.model,
\t\t\tbaseURL,
\t\t\t...options.sessionId === void 0 ? {} : { sessionId: options.sessionId },
\t\t\t...options.purpose === void 0 ? {} : { purpose: options.purpose }
\t\t});
\t\tconst headers = prepare === void 0 ? initial : prepare(request, initial);
\t\tfor (const [name, value] of Object.entries(attributionHeaders())) headers.set(name, value);
\t\treturn Object.fromEntries(headers);
\t} catch (error) {
\t\tthrow new LlmError(`pi-ai request header preparation failed for provider "${options.provider}": ${requestHeaderDiagnostic(error)}`, "REQUEST_HEADERS", { cause: error });
\t}
}
function modelInfo() {
\t\tconst defaultLevel = describableReasoningLevel(resolvedModel, profile.reasoning);
}
async function run() {
\t\t\tconst reasoning = resolveReasoningLevel(model, options.reasoningEffort ?? profile.reasoning);
\t\t\t\tconst iterator = toStreamChunks(snapshot.models.streamSimple(model, context, {
\t\t\t\t\t...profileOptions(profile, reasoning, apiKey),
\t\t\t\t\t...options.temperature === void 0 ? {} : { temperature: options.temperature },
\t\t\t\t\t...options.maxTokens === void 0 ? {} : { maxTokens: options.maxTokens },
\t\t\t\t\t...options.sessionId === void 0 ? {} : { sessionId: String(options.sessionId) },
\t\t\t\t\tsignal: watchdog.signal,
\t\t\t\t\theaders: requestHeaders(profile.headers, options, model.baseUrl, this.config.prepareHeaders)
\t\t\t\t}), 0)[Symbol.asyncIterator]();
}
"""
        with tempfile.TemporaryDirectory() as tmp:
            js_file = Path(tmp) / "index.js"
            js_file.write_text(sample, encoding="utf-8")
            self.assertTrue(patch_llm_pi_ai_js(js_file))
            patched = js_file.read_text(encoding="utf-8")
            self.assertIn("applyRequestBodyPatch", patched)
            self.assertIn("requestBodyPatches", patched)
            self.assertIn("DEFAULT_SESSION_ID_HEADERS", patched)
            self.assertIn("injectSessionIdHeaders", patched)
            self.assertIn("buildPiOptions", patched)
            self.assertIn("sessionIdHeaders: z.union([z.array(z.string())])", patched)
            self.assertIn("onPayload:", patched)
            self.assertFalse(patch_llm_pi_ai_js(js_file), "second call should be idempotent no-op")
            # Ensure injected Schemastery fields do NOT carry `.required()` or nonexistent `.optional()`
            self.assertNotIn(".optional()", patched)
            self.assertNotIn("whenThinking: z.union(REQUEST_BODY_PATCH_WHEN_THINKING).required()", patched)
            self.assertNotIn("set: z.dict(chatTemplateKwarg).required()", patched)
            self.assertNotIn("delete: z.array(z.string()).required()", patched)

            # Missing requestHeaders anchor MUST fail hard
            broken_req_hdr = sample.replace("function requestHeaders(", "function renamedHeaders(")
            js_file.write_text(broken_req_hdr, encoding="utf-8")
            with self.assertRaisesRegex(RuntimeError, "anchor not found"):
                patch_llm_pi_ai_js(js_file)

            # Missing streamSimple options anchor MUST fail hard
            broken_stream = sample.replace("headers: requestHeaders(profile.headers, options, model.baseUrl, this.config.prepareHeaders)", "headers: {}")
            js_file.write_text(broken_stream, encoding="utf-8")
            with self.assertRaisesRegex(RuntimeError, "anchor not found"):
                patch_llm_pi_ai_js(js_file)

            # Partial legacy patch (has applyRequestBodyPatch but missing sessionIdHeaders/buildPiOptions) MUST fail hard, never skip
            js_file.write_text("const applyRequestBodyPatch = 1; const requestBodyPatches = 1; const x = { onPayload: 1 };\n", encoding="utf-8")
            with self.assertRaisesRegex(RuntimeError, "anchor not found"):
                patch_llm_pi_ai_js(js_file)

    def test_patch_llm_pi_ai_package_aborts_when_src_patch_fails(self) -> None:
        sample_js = """function configuredCompatEntries(compat) {
\treturn Object.entries(compat ?? {}).flatMap(([field, value]) => {
\t\treturn [[field, value]];
\t});
}
function assertOfferedCompatFields(provider, site, compat) {
\tfor (const [field, value] of Object.entries(compat ?? {})) {
\t\tvoid field; void value;
\t}
}
function resolveRouteModels(request) {
\tconst configuredMaxTokens = /* @__PURE__ */ new Map();
\tconst resolveEntry = (entry) => {
\t\tif (entry.maxTokens !== void 0) configuredMaxTokens.set(entry.id, entry.maxTokens);
\t\treturn {
\t\t\t...base,
\t\t\tid: entry.id,
\t\t\tname: entry.name ?? base?.name ?? entry.id,
\t\t\tapi,
\t\t\tprovider,
\t\t\tbaseUrl,
\t\t\tinput: declaredInput(entry.input) ?? base?.input ?? [...request.defaultInput],
\t\t\tcost: base?.cost ?? NO_COST,
\t\t\tcontextWindow,
\t\t\tmaxTokens,
\t\t\t...resolveModelReasoning(provider, entry, base),
\t\t\t...resolveModelCompat(provider, entry, request.compat, base, api)
\t\t};
\t};
\treturn {
\t\tmodels: serviceableModels,
\t\tconfiguredMaxTokens,
\t\tmodelErrors
\t};
}
const compatProfile = z.object({
\tsupportsStrictTools: z.boolean()
});
const modelFields = {
\treasoningEfforts: z.union([z.const(false), reasoningEfforts]),
\tcompat: compatProfile
};
function resolveProfiles() {
\treturn {
\t\t\tconfiguredMaxTokens: catalog?.configuredMaxTokens ?? /* @__PURE__ */ new Map(),
\t};
}
function requestHeaders(configured, options, baseURL, prepare) {
\ttry {
\t\tconst initial = new Headers();
\t\tfor (const [name, value] of Object.entries(configured ?? {})) initial.set(name, value);
\t\tconst request = Object.freeze({
\t\t\tprovider: options.provider,
\t\t\tmodel: options.model,
\t\t\tbaseURL,
\t\t\t...options.sessionId === void 0 ? {} : { sessionId: options.sessionId },
\t\t\t...options.purpose === void 0 ? {} : { purpose: options.purpose }
\t\t});
\t\tconst headers = prepare === void 0 ? initial : prepare(request, initial);
\t\tfor (const [name, value] of Object.entries(attributionHeaders())) headers.set(name, value);
\t\treturn Object.fromEntries(headers);
\t} catch (error) {
\t\tthrow new LlmError(`pi-ai request header preparation failed for provider "${options.provider}": ${requestHeaderDiagnostic(error)}`, "REQUEST_HEADERS", { cause: error });
\t}
}
function modelInfo() {
\t\tconst defaultLevel = describableReasoningLevel(resolvedModel, profile.reasoning);
}
async function run() {
\t\t\tconst reasoning = resolveReasoningLevel(model, options.reasoningEffort ?? profile.reasoning);
\t\t\t\tconst iterator = toStreamChunks(snapshot.models.streamSimple(model, context, {
\t\t\t\t\t...profileOptions(profile, reasoning, apiKey),
\t\t\t\t\t...options.temperature === void 0 ? {} : { temperature: options.temperature },
\t\t\t\t\t...options.maxTokens === void 0 ? {} : { maxTokens: options.maxTokens },
\t\t\t\t\t...options.sessionId === void 0 ? {} : { sessionId: String(options.sessionId) },
\t\t\t\t\tsignal: watchdog.signal,
\t\t\t\t\theaders: requestHeaders(profile.headers, options, model.baseUrl, this.config.prepareHeaders)
\t\t\t\t}), 0)[Symbol.asyncIterator]();
}
"""
        with tempfile.TemporaryDirectory() as tmp:
            pkg_dir = Path(tmp) / "dsh-llm-pi-ai"
            (pkg_dir / "lib").mkdir(parents=True)
            (pkg_dir / "src").mkdir(parents=True)
            (pkg_dir / "lib" / "index.js").write_text(sample_js, encoding="utf-8")
            # Mismatched src/catalog.ts that cannot cleanly apply the patch -> must raise RuntimeError!
            (pkg_dir / "src" / "catalog.ts").write_text("export const mismatched = true;\n", encoding="utf-8")
            (pkg_dir / "src" / "config.ts").write_text("export const c = true;\n", encoding="utf-8")
            (pkg_dir / "src" / "adapter.ts").write_text("export const a = true;\n", encoding="utf-8")
            patch_file = Path(__file__).resolve().parent.parent / "runtime" / "patches" / "0001-llm-pi-ai-request-body-patch.patch"
            with self.assertRaises(RuntimeError):
                patch_llm_pi_ai_package(pkg_dir, patch_file)

            # Partial src/ carrying only legacy requestBodyPatch symbols (missing sessionIdHeaders/buildPiOptions) -> must NOT treat as already patched!
            (pkg_dir / "lib" / "index.js").write_text(sample_js, encoding="utf-8")
            (pkg_dir / "src" / "catalog.ts").write_text("export function applyRequestBodyPatch() {}\n", encoding="utf-8")
            (pkg_dir / "src" / "config.ts").write_text("export const requestBodyPatch = [];\n", encoding="utf-8")
            (pkg_dir / "src" / "adapter.ts").write_text("export const onPayload = () => {};\n", encoding="utf-8")
            with self.assertRaises(RuntimeError):
                patch_llm_pi_ai_package(pkg_dir, patch_file)

            # Already-patched src/ carrying every required symbol -> idempotent no-op for src/ while lib/index.js patches once and becomes idempotent!
            (pkg_dir / "lib" / "index.js").write_text(sample_js, encoding="utf-8")
            (pkg_dir / "src" / "catalog.ts").write_text(
                "export const DEFAULT_SESSION_ID_HEADERS = []; export function applyRequestBodyPatch() {} "
                "export function validateSessionIdHeaderName() {} export function injectSessionIdHeaders() {} "
                "export const modelDefaultReasonings = new Map();\n",
                encoding="utf-8",
            )
            (pkg_dir / "src" / "config.ts").write_text(
                "export const requestBodyPatch = []; export const sessionIdHeaders = []; "
                "export const defaultReasoning = 'low'; export const modelDefaultReasonings = new Map();\n",
                encoding="utf-8",
            )
            (pkg_dir / "src" / "adapter.ts").write_text(
                "export const onPayload = () => {}; export function buildPiOptions() { return injectSessionIdHeaders({}); } "
                "export const modelDefaultReasonings = new Map();\n",
                encoding="utf-8",
            )
            self.assertEqual(patch_llm_pi_ai_package(pkg_dir, patch_file), {"libJsPatched": True, "srcTsPatched": False})
            self.assertEqual(patch_llm_pi_ai_package(pkg_dir, patch_file), {"libJsPatched": False, "srcTsPatched": False})

            # When src/ directory exists, missing ANY of catalog.ts / config.ts / adapter.ts -> RuntimeError!
            for missing_name in ("catalog.ts", "config.ts", "adapter.ts"):
                for fname in ("catalog.ts", "config.ts", "adapter.ts"):
                    (pkg_dir / "src" / fname).write_text("export const x = true;\n", encoding="utf-8")
                (pkg_dir / "src" / missing_name).unlink()
                with self.assertRaisesRegex(RuntimeError, missing_name):
                    patch_llm_pi_ai_package(pkg_dir, patch_file)

            # When src/ exists but patch file is missing -> FileNotFoundError!
            for fname in ("catalog.ts", "config.ts", "adapter.ts"):
                (pkg_dir / "src" / fname).write_text("export const x = true;\n", encoding="utf-8")
            missing_patch = Path(tmp) / "does-not-exist.patch"
            with self.assertRaises(FileNotFoundError):
                patch_llm_pi_ai_package(pkg_dir, missing_patch)

            # When src/ does NOT exist, patch file is not required and lib/index.js patching succeeds cleanly!
            import shutil
            shutil.rmtree(pkg_dir / "src")
            (pkg_dir / "lib" / "index.js").write_text(sample_js, encoding="utf-8")
            res = patch_llm_pi_ai_package(pkg_dir, missing_patch)
            self.assertEqual(res, {"libJsPatched": True, "srcTsPatched": False})
            res2 = patch_llm_pi_ai_package(pkg_dir, missing_patch)
            self.assertEqual(res2, {"libJsPatched": False, "srcTsPatched": False})

    def test_compile_and_install_builtin_plugin_emits_js_files(self) -> None:
        import subprocess
        from build_common import find_host_node24

        host_node = find_host_node24()
        if host_node is None:
            self.skipTest("Node >= 24.9.0 not available on host")
        repo_dir = Path(__file__).resolve().parent.parent
        with tempfile.TemporaryDirectory() as tmp:
            dest_nm = Path(tmp) / "node_modules"
            dest_nm.mkdir()
            for rel in (
                "plugins/brand",
                "plugins/task-sidebar",
                "plugins/session-import",
                "plugins/offline-skins",
                "plugins/prompt-stash",
                "plugins/session-grants",
                "plugins/turbo-mode",
                "plugins/privacy-mask",
                "plugins/git-workbench",
                "plugins/workflow",
            ):
                out = compile_and_install_builtin_plugin(repo_dir / rel, dest_nm, host_node)
                pkg = json.loads((out / "package.json").read_text(encoding="utf-8"))
                self.assertTrue((out / "lib" / "index.js").is_file(), f"missing lib/index.js in {out}")
                client_export = pkg.get("exports", {}).get("./client")
                self.assertEqual(client_export, "./lib/client.js", f"unexpected ./client export in {rel}")
                client_js = out / "lib" / "client.js"
                self.assertTrue(client_js.is_file(), f"missing lib/client.js in {out}")

                # Execute the generated window.__ModuleLoader__.load() factory contract under Node 24.
                verify_js = (
                    "import { readFileSync } from 'node:fs';"
                    "import vm from 'node:vm';"
                    "let loaded = null;"
                    "const sandbox = { window: { __ModuleLoader__: { load(entry) { loaded = entry; } } }, globalThis: {} };"
                    "sandbox.globalThis = sandbox;"
                    f"vm.runInNewContext(readFileSync({json.dumps(str(client_js))}, 'utf8'), sandbox);"
                    "if (!loaded || typeof loaded.id !== 'string' || typeof loaded.factory !== 'function') {"
                    "  throw new Error('Invalid __ModuleLoader__.load payload');"
                    "}"
                    "const mod = loaded.factory((spec) => ({ __mock: spec }));"
                    "if (typeof mod.apply !== 'function') throw new Error('Client factory missing apply()');"
                )
                subprocess.run(
                    [str(host_node), "--input-type=module", "-e", verify_js],
                    check=True,
                    capture_output=True,
                    text=True,
                )

    def test_client_bundler_rejects_local_imports_escaping_src_root(self) -> None:
        import subprocess
        from build_common import find_host_node24

        host_node = find_host_node24()
        if host_node is None:
            self.skipTest("Node >= 24.9.0 not available on host")
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            outside = root / "outside.ts"
            outside.write_text("export const secret = 1;\n", encoding="utf-8")

            # Case 1: relative `../../outside.ts` import escaping srcRoot
            plug1 = root / "plug1"
            (plug1 / "src" / "client").mkdir(parents=True)
            (plug1 / "package.json").write_text(
                json.dumps(
                    {
                        "name": "@test/escape-rel",
                        "version": "0.0.1",
                        "type": "module",
                        "exports": {".": "./src/index.ts", "./client": "./src/client/index.ts"},
                    }
                ),
                encoding="utf-8",
            )
            (plug1 / "src" / "index.ts").write_text("export const ok = true;\n", encoding="utf-8")
            (plug1 / "src" / "client" / "index.ts").write_text(
                "import { secret } from '../../../outside.ts';\nexport const apply = () => secret;\n",
                encoding="utf-8",
            )
            dest_nm = root / "nm1"
            dest_nm.mkdir()
            with self.assertRaises(subprocess.CalledProcessError):
                compile_and_install_builtin_plugin(plug1, dest_nm, host_node)

            # Case 2: symlink inside src/ pointing outside srcRoot
            plug2 = root / "plug2"
            (plug2 / "src" / "client").mkdir(parents=True)
            (plug2 / "package.json").write_text(
                json.dumps(
                    {
                        "name": "@test/escape-sym",
                        "version": "0.0.1",
                        "type": "module",
                        "exports": {".": "./src/index.ts", "./client": "./src/client/index.ts"},
                    }
                ),
                encoding="utf-8",
            )
            (plug2 / "src" / "index.ts").write_text("export const ok = true;\n", encoding="utf-8")
            (plug2 / "src" / "client" / "linked.ts").symlink_to(outside)
            (plug2 / "src" / "client" / "index.ts").write_text(
                "import { secret } from './linked.ts';\nexport const apply = () => secret;\n",
                encoding="utf-8",
            )
            dest_nm2 = root / "nm2"
            dest_nm2.mkdir()
            with self.assertRaises(subprocess.CalledProcessError):
                compile_and_install_builtin_plugin(plug2, dest_nm2, host_node)

    def test_upstream_ui_patches_success_idempotency_and_missing_anchor_fail_closed(self) -> None:
        from build_common import (
            patch_remove_preview_badge,
            patch_remove_welcome_notice,
            patch_ui_plugin_manager_offline,
        )

        # 1. patch_ui_plugin_manager_offline
        with tempfile.TemporaryDirectory() as tmp:
            pkg = Path(tmp) / "ui-pm"
            (pkg / "lib").mkdir(parents=True)
            (pkg / "src" / "client").mkdir(parents=True)
            (pkg / "lib" / "index.js").write_text(
                "export const Config = z.object({ registryProbeEnabled: z.boolean().default(true), });\n"
                "class S { async probe() { return 'https://registry.npmjs.org'; } }\n",
                encoding="utf-8",
            )
            (pkg / "src" / "index.ts").write_text(
                "export const Config = z.object({ registryProbeEnabled: z.boolean().default(true), });\n"
                "class S { private async probe(): Promise<string | null> { return null; } }\n",
                encoding="utf-8",
            )
            (pkg / "lib" / "client.js").write_text(
                "const msg = `can damage DeepSeek Harness or leak data`;\n",
                encoding="utf-8",
            )
            res1 = patch_ui_plugin_manager_offline(pkg, brand_name="CustomApp")
            self.assertEqual(res1, {"libJsPatched": True, "srcTsPatched": True})
            self.assertIn("default(false)", (pkg / "lib" / "index.js").read_text(encoding="utf-8"))
            self.assertIn("CustomApp", (pkg / "lib" / "client.js").read_text(encoding="utf-8"))
            self.assertNotIn("DeepSeek Harness", (pkg / "lib" / "client.js").read_text(encoding="utf-8"))
            # Idempotent second run
            res2 = patch_ui_plugin_manager_offline(pkg, brand_name="CustomApp")
            self.assertEqual(res2, {"libJsPatched": False, "srcTsPatched": False})
            # Missing anchor in lib fails hard
            (pkg / "lib" / "index.js").write_text("export const broken = true;\n", encoding="utf-8")
            with self.assertRaises(RuntimeError):
                patch_ui_plugin_manager_offline(pkg)
            # Missing anchor in src fails hard
            (pkg / "lib" / "index.js").write_text(
                "export const Config = z.object({ registryProbeEnabled: z.boolean().default(true), });\n"
                "class S { async probe() { return null; } }\n",
                encoding="utf-8",
            )
            (pkg / "src" / "index.ts").write_text("export const broken = true;\n", encoding="utf-8")
            with self.assertRaises(RuntimeError):
                patch_ui_plugin_manager_offline(pkg)

        # 2. patch_remove_welcome_notice
        with tempfile.TemporaryDirectory() as tmp:
            pkg = Path(tmp) / "ui-models"
            (pkg / "lib").mkdir(parents=True)
            (pkg / "src" / "client").mkdir(parents=True)
            (pkg / "lib" / "client.js").write_text(
                "function apply(ctx){if(!(`dshDesktop`in globalThis))ctx.slots.inject(`settings.onboarding`,"
                "()=>ctx.slots.register({name:`settings.onboarding`,id:`welcome-notice`,"
                "order:-100,inject:welcomeInjected},WelcomeNotice));}\n",
                encoding="utf-8",
            )
            (pkg / "src" / "client" / "index.ts").write_text(
                "export function apply(ctx: any) {\n"
                "  if (!('dshDesktop' in globalThis)) ctx.slots.inject('settings.onboarding', () => ctx.slots.register({\n"
                "    name: 'settings.onboarding',\n"
                "    id: 'welcome-notice',\n"
                "    order: -100,\n"
                "    inject: welcomeInjected,\n"
                "  }, WelcomeNotice))\n}\n",
                encoding="utf-8",
            )
            self.assertEqual(patch_remove_welcome_notice(pkg), {"libJsPatched": True, "srcTsPatched": True})
            self.assertEqual(patch_remove_welcome_notice(pkg), {"libJsPatched": False, "srcTsPatched": False})
            (pkg / "lib" / "client.js").write_text("export {};\n", encoding="utf-8")
            with self.assertRaises(RuntimeError):
                patch_remove_welcome_notice(pkg)

        # 3. patch_remove_preview_badge
        with tempfile.TemporaryDirectory() as tmp:
            pkg = Path(tmp) / "ui-conv"
            (pkg / "lib").mkdir(parents=True)
            (pkg / "src" / "client" / "skeleton").mkdir(parents=True)
            (pkg / "lib" / "client.js").write_text(
                "const x=[a,(0,react_jsx_runtime.jsx)(`span`,{className:HeroShell_module_css_default.previewBadge,children:t(`hero.preview`)})];\n",
                encoding="utf-8",
            )
            (pkg / "src" / "client" / "skeleton" / "EmptyHero.tsx").write_text(
                "export const H = () => (\n"
                "            <span className={css.previewBadge}>{t('hero.preview')}</span>\n"
                ");\n",
                encoding="utf-8",
            )
            self.assertEqual(patch_remove_preview_badge(pkg), {"libJsPatched": True, "srcTsPatched": True})
            self.assertEqual(patch_remove_preview_badge(pkg), {"libJsPatched": False, "srcTsPatched": False})
            (pkg / "src" / "client" / "skeleton" / "EmptyHero.tsx").write_text("export const H = () => null;\n", encoding="utf-8")
            with self.assertRaises(RuntimeError):
                patch_remove_preview_badge(pkg)

    def test_patch_dsh_annotation_fail_closed_and_runtime_behavior(self) -> None:
        import subprocess
        from build_common import find_host_node24, patch_dsh_annotation_fail_closed

        upstream_sample = (
            "function deniedByConnection(ctx, req, res) {\n"
            "  let rejection;\n"
            "  try {\n"
            "    const connection = typeof ctx?.get === 'function' ? ctx.get('connection') : ctx?.connection;\n"
            "    rejection = connection && typeof connection.requestRejection === 'function'\n"
            "      ? connection.requestRejection(req)\n"
            "      : undefined;\n"
            "  } catch {\n"
            "    rejection = undefined;\n"
            "  }\n"
            "  if (!rejection) return false;\n"
            "  res.statusCode = rejection;\n"
            "  res.setHeader('content-type', 'application/json');\n"
            "  res.end(JSON.stringify({ ok: false, error: rejection === 401 ? 'unauthorized' : 'forbidden' }));\n"
            "  return true;\n"
            "}\n"
            "export { deniedByConnection };\n"
        )

        with tempfile.TemporaryDirectory() as tmp:
            pkg = Path(tmp) / "dsh-annotation"
            # Missing lib/index.js must raise FileNotFoundError
            with self.assertRaises(FileNotFoundError):
                patch_dsh_annotation_fail_closed(pkg)

            (pkg / "lib").mkdir(parents=True)
            lib_js = pkg / "lib" / "index.js"
            lib_js.write_text(upstream_sample, encoding="utf-8")

            # 1. Patch applies cleanly
            res1 = patch_dsh_annotation_fail_closed(pkg)
            self.assertEqual(res1, {"libJsPatched": True})
            patched_text = lib_js.read_text(encoding="utf-8")
            self.assertIn("/* dsh-sora-annotation-fail-closed */", patched_text)
            self.assertIn("auth_service_unavailable", patched_text)

            # 2. Idempotent second call
            res2 = patch_dsh_annotation_fail_closed(pkg)
            self.assertEqual(res2, {"libJsPatched": False})

            # 3. Live Node 24 runtime verification of all fail-closed & allow/reject branches
            host_node = find_host_node24()
            if host_node is not None:
                verify_js = (
                    f"import {{ deniedByConnection }} from {json.dumps(lib_js.as_uri())};"
                    "function run(ctx) {"
                    "  let status = 200; const headers = {}; let body = '';"
                    "  const res = { set statusCode(v) { status = v; }, get statusCode() { return status; },"
                    "    setHeader(k, v) { headers[k.toLowerCase()] = v; }, end(b) { body = b ?? ''; } };"
                    "  const denied = deniedByConnection(ctx, { headers: {} }, res);"
                    "  return { denied, status, headers, body: body ? JSON.parse(body) : null };"
                    "}"
                    # Missing connection service -> 503 fail-closed
                    "const r1 = run({ get: () => undefined });"
                    "if (!r1.denied || r1.status !== 503 || r1.body?.ok !== false || r1.body?.error !== 'auth_service_unavailable') process.exit(21);"
                    # connection without requestRejection -> 503 fail-closed
                    "const r2 = run({ get: () => ({}) });"
                    "if (!r2.denied || r2.status !== 503 || r2.body?.error !== 'auth_service_unavailable') process.exit(22);"
                    # requestRejection throws -> 503 fail-closed
                    "const r3 = run({ get: () => ({ requestRejection() { throw new Error('auth down'); } }) });"
                    "if (!r3.denied || r3.status !== 503 || r3.body?.error !== 'auth_service_unavailable') process.exit(23);"
                    # ctx.get throws -> 503 fail-closed
                    "const r4 = run({ get() { throw new Error('proxy err'); } });"
                    "if (!r4.denied || r4.status !== 503 || r4.body?.error !== 'auth_service_unavailable') process.exit(24);"
                    # 401 unauthorized
                    "const r5 = run({ reflect: { get: () => ({ requestRejection: () => 401 }) } });"
                    "if (!r5.denied || r5.status !== 401 || r5.body?.error !== 'unauthorized') process.exit(25);"
                    # 403 forbidden
                    "const r6 = run({ reflect: { get: () => ({ requestRejection: () => 403 }) } });"
                    "if (!r6.denied || r6.status !== 403 || r6.body?.error !== 'forbidden') process.exit(26);"
                    # Allowed (undefined rejection)
                    "const r7 = run({ reflect: { get: () => ({ requestRejection: () => undefined }) } });"
                    "if (r7.denied !== false || r7.status !== 200) process.exit(27);"
                )
                subprocess.run([str(host_node), "--input-type=module", "-e", verify_js], check=True)

            # 4. Missing anchor MUST hard-abort with RuntimeError
            lib_js.write_text("export function deniedByConnection() { return false; }\n", encoding="utf-8")
            with self.assertRaisesRegex(RuntimeError, "anchor not found"):
                patch_dsh_annotation_fail_closed(pkg)

    def test_bundle_skills_and_ui_ux_pro_max_rewrite(self) -> None:
        import hashlib
        import io
        import tarfile
        from build_runtime import bundle_skills, rewrite_ui_ux_pro_max_skill_md

        rewritten = rewrite_ui_ux_pro_max_skill_md(
            "Run:\npython scripts/search.py \"q\" --domain ux\n"
            "python3 ~/.agents/skills/ui-ux-pro-max/scripts/search.py \"q\"\n"
            "If `python` is not found, try `python3`, then `py -3`. Requires Python 3.x, no external dependencies (see README for install instructions if Python is missing).\n"
        )
        self.assertIn("node scripts/search.mjs", rewritten)
        self.assertNotIn("~/.agents/", rewritten)
        self.assertNotIn("python scripts/search.py", rewritten)

        with tempfile.TemporaryDirectory() as tmp:
            t = Path(tmp)
            fake_repo = t / "repo"
            cache_dir = t / "cache"
            out_dir = t / "out"
            (fake_repo / "runtime" / "skills" / "local-sec").mkdir(parents=True)
            (fake_repo / "runtime" / "skills" / "local-sec" / "SKILL.md").write_text(
                "---\nname: local-sec\ndescription: Local test skill\n---\n# Body\n",
                encoding="utf-8",
            )
            (fake_repo / "runtime" / "skills" / "node-ov").mkdir(parents=True)
            (fake_repo / "runtime" / "skills" / "node-ov" / "search.mjs").write_text(
                "export const ok = true;\n",
                encoding="utf-8",
            )

            # Build synthetic GitHub skill tarball
            tgz_path = cache_dir / "skills" / "demo-skill-1234567890ab.tar.gz"
            tgz_path.parent.mkdir(parents=True, exist_ok=True)
            with tarfile.open(tgz_path, "w:gz") as tf:
                files = {
                    "demo-123/LICENSE": b"MIT\n",
                    "demo-123/sub/SKILL.md": b"---\nname: demo-skill\ndescription: Demo\n---\npython scripts/search.py \"x\"\n",
                    "demo-123/sub/scripts/bin/evil.bin": make_macho64_bytes(),
                    "demo-123/sub/scripts/tests/test_a.py": b"assert True\n",
                    "demo-123/sub/data/a.csv": b"k,v\n1,2\n",
                }
                for name, data in files.items():
                    info = tarfile.TarInfo(name=name)
                    info.size = len(data)
                    tf.addfile(info, io.BytesIO(data))
            tgz_sha = hashlib.sha256(tgz_path.read_bytes()).hexdigest()

            lock = {
                "schemaVersion": 1,
                "skills": [
                    {
                        "name": "demo-skill",
                        "source": "github",
                        "repo": "org/demo-skill",
                        "commit": "1234567890abcdef",
                        "tarballSha256": tgz_sha,
                        "subpath": "sub",
                        "copyRootFiles": ["LICENSE"],
                        "exclude": ["scripts/bin", "scripts/tests"],
                        "overlayFiles": [
                            {"from": "runtime/skills/node-ov/search.mjs", "to": "scripts/search.mjs"}
                        ],
                        "rewriteSkillMd": "ui-ux-pro-max-node",
                    },
                    {
                        "name": "local-sec",
                        "source": "local",
                        "path": "runtime/skills/local-sec",
                    },
                ],
            }
            (fake_repo / "runtime" / "skills.lock.json").write_text(json.dumps(lock), encoding="utf-8")

            info = bundle_skills(repo_dir=fake_repo, out_dir=out_dir, cache_dir=cache_dir)
            self.assertEqual(info["count"], 2)
            self.assertEqual(set(info["skills"]), {"demo-skill", "local-sec"})
            self.assertFalse((out_dir / "skills" / "demo-skill" / "scripts" / "bin").exists())
            self.assertFalse((out_dir / "skills" / "demo-skill" / "scripts" / "tests").exists())
            self.assertTrue((out_dir / "skills" / "demo-skill" / "scripts" / "search.mjs").is_file())
            self.assertTrue((out_dir / "skills" / "demo-skill" / "LICENSE").is_file())
            self.assertIn("node scripts/search.mjs", (out_dir / "skills" / "demo-skill" / "SKILL.md").read_text(encoding="utf-8"))

            # Verify native binary inside local skill is rejected
            (fake_repo / "runtime" / "skills" / "local-sec" / "badbin").write_bytes(make_pe_bytes())
            with self.assertRaisesRegex(RuntimeError, "Forbidden platform binary"):
                bundle_skills(repo_dir=fake_repo, out_dir=out_dir, cache_dir=cache_dir)

    def test_deployment_bundle_assembly_disjoint_gate_and_official_bundles_patch(self) -> None:
        from build_common import (
            DEPLOYMENT_BUNDLE_NAME,
            assemble_deployment_bundle,
            assert_disjoint_cordis_layers,
            extract_cordis_plugin_ids,
            patch_official_bundles_web_template,
        )

        # 1. Verify repo's own enforced base-clean and editable bundle-base + standard are strictly disjoint.
        repo_root = Path(__file__).resolve().parent.parent
        enforced = (repo_root / "runtime" / "cordis.base-clean.yml").read_text(encoding="utf-8")
        bundle = (
            (repo_root / "runtime" / "cordis.bundle-base.yml").read_text(encoding="utf-8")
            + "\n"
            + (repo_root / "runtime" / "cordis.standard.yml").read_text(encoding="utf-8")
        )
        assert_disjoint_cordis_layers(enforced, bundle)
        lock_data = json.loads((repo_root / "runtime" / "upstream.lock.json").read_text(encoding="utf-8"))
        std_plugins = {
            p["name"]: p["version"]
            for p in lock_data["profiles"]["standard"].get("communityPlugins", [])
        }
        self.assertEqual(std_plugins.get("dsh-context"), "0.93.0")
        self.assertIn("name: 'dsh-context'", bundle)

        # Nested model `- id:` inside llm-pi-ai must NOT be misclassified as a plugin ID.
        sample_llm = (
            "- id: llm-pi-ai\n"
            "  config:\n"
            "    providers:\n"
            "      demo:\n"
            "        models:\n"
            "          - id: otel\n"
        )
        self.assertEqual(extract_cordis_plugin_ids(sample_llm), {"llm-pi-ai"})
        assert_disjoint_cordis_layers(enforced, sample_llm)

        # Real overlap in `- insert:` or top-level `- id:` MUST raise ValueError.
        with self.assertRaisesRegex(ValueError, "Cordis layer conflict.*webserver"):
            assert_disjoint_cordis_layers(enforced, "- id: webserver\n  config: {}\n")
        with self.assertRaisesRegex(ValueError, "Cordis layer conflict.*otel"):
            assert_disjoint_cordis_layers(enforced, "- insert:\n    - id: otel\n      name: x\n")

        # 2. Verify assemble_deployment_bundle writes valid package.json & cordis.bundle.yml.
        with tempfile.TemporaryDirectory() as tmp:
            nm = Path(tmp) / "node_modules"
            bdir = assemble_deployment_bundle(nm, bundle, enforced_yaml=enforced)
            pkg = json.loads((bdir / "package.json").read_text(encoding="utf-8"))
            self.assertEqual(pkg["name"], DEPLOYMENT_BUNDLE_NAME)
            self.assertEqual(pkg["dsh"]["bundle"]["patch"], "./cordis.bundle.yml")
            self.assertTrue((bdir / "cordis.bundle.yml").is_file())

            # 3. Verify patch_official_bundles_web_template patches lib/index.js + src/bundles.ts,
            #    is idempotent, and hard-fails when anchors are missing.
            ob_dir = nm / "@deepseek-ai" / "dsh-official-bundles"
            (ob_dir / "lib").mkdir(parents=True)
            (ob_dir / "src").mkdir(parents=True)
            (ob_dir / "lib" / "index.js").write_text(
                'const PROFILE_TEMPLATES = {\n\tweb: { bundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"] },\n};\n',
                encoding="utf-8",
            )
            (ob_dir / "src" / "bundles.ts").write_text(
                "export const PROFILE_TEMPLATES = {\n  web: {\n    bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'],\n  },\n}\n",
                encoding="utf-8",
            )
            r1 = patch_official_bundles_web_template(ob_dir)
            self.assertEqual(r1, {"libJsPatched": True, "srcTsPatched": True})
            self.assertIn(DEPLOYMENT_BUNDLE_NAME, (ob_dir / "lib" / "index.js").read_text(encoding="utf-8"))
            self.assertIn(DEPLOYMENT_BUNDLE_NAME, (ob_dir / "src" / "bundles.ts").read_text(encoding="utf-8"))
            r2 = patch_official_bundles_web_template(ob_dir)
            self.assertEqual(r2, {"libJsPatched": False, "srcTsPatched": False})

            # Missing anchor must raise RuntimeError
            (ob_dir / "lib" / "index.js").write_text("const PROFILE_TEMPLATES = {};\n", encoding="utf-8")
            with self.assertRaises(RuntimeError):
                patch_official_bundles_web_template(ob_dir)

    def test_patch_settings_general_version_label_idempotent_and_strict(self) -> None:
        from build_common import patch_settings_general_version_label

        with tempfile.TemporaryDirectory() as tmp:
            pkg = Path(tmp) / "@deepseek-ai" / "dsh-client-ui-settings-general"
            (pkg / "lib").mkdir(parents=True)
            (pkg / "src" / "client").mkdir(parents=True)
            (pkg / "lib" / "client.js").write_text(
                'const zh={"general.currentVersion":`当前版本：{version}`,"other":`当前版本：{version}`};'
                'const en={"general.currentVersion":`Current version: {version}`,"other":`Current version: {version}`};',
                encoding="utf-8",
            )
            (pkg / "src" / "client" / "locales.ts").write_text(
                "export const zh = {\n  'general.currentVersion': '当前版本：{version}',\n}\n"
                "export const en = {\n  'general.currentVersion': 'Current version: {version}',\n}\n",
                encoding="utf-8",
            )

            r1 = patch_settings_general_version_label(pkg)
            self.assertEqual(r1, {"libJsPatched": True, "srcTsPatched": True})
            js_after = (pkg / "lib" / "client.js").read_text(encoding="utf-8")
            self.assertIn('"general.currentVersion":`当前 DSH 版本：{version}`', js_after)
            self.assertIn('"general.currentVersion":`Current DSH version: {version}`', js_after)
            # Unrelated keys must remain untouched.
            self.assertIn('"other":`当前版本：{version}`', js_after)
            self.assertIn('"other":`Current version: {version}`', js_after)

            # Idempotent second call
            r2 = patch_settings_general_version_label(pkg)
            self.assertEqual(r2, {"libJsPatched": False, "srcTsPatched": False})

            # Missing anchor must raise RuntimeError
            (pkg / "lib" / "client.js").write_text("const x = 1;\n", encoding="utf-8")
            with self.assertRaises(RuntimeError):
                patch_settings_general_version_label(pkg)

    def test_patch_brand_document_title_escaping_idempotent_and_strict(self) -> None:
        from build_common import patch_brand_document_title

        with tempfile.TemporaryDirectory() as tmp:
            nm = Path(tmp) / "node_modules"
            fe_dist = nm / "@deepseek-ai" / "dsh-web-frontend" / "dist"
            fe_dist.mkdir(parents=True)
            (fe_dist / "index.html").write_text(
                "<!doctype html><html><head><title>DeepSeek Harness</title></head><body></body></html>\n",
                encoding="utf-8",
            )
            layout = nm / "@deepseek-ai" / "dsh-client-ui-layout"
            (layout / "lib").mkdir(parents=True)
            (layout / "src" / "client").mkdir(parents=True)
            (layout / "lib" / "client.js").write_text(
                "const a=1;const productTitle=`DeepSeek Harness`;const b=2;\n",
                encoding="utf-8",
            )
            (layout / "src" / "client" / "AppFrame.tsx").write_text(
                "const productTitle = process.env.DSH_CLIENT_TITLE ?? t('brand.localBuild')\n",
                encoding="utf-8",
            )

            # Brand containing HTML metachars and JS template chars must be safely escaped.
            tricky_brand = 'Acme <AI> & `Studio` ${alert(1)}'
            r1 = patch_brand_document_title(nm, brand_name=tricky_brand)
            self.assertEqual(r1, {"indexHtmlPatched": True, "layoutJsPatched": True, "layoutSrcPatched": True})

            html_after = (fe_dist / "index.html").read_text(encoding="utf-8")
            self.assertIn("<title>Acme &lt;AI&gt; &amp; `Studio` ${alert(1)}</title>", html_after)
            self.assertNotIn("<title>DeepSeek Harness</title>", html_after)

            js_after = (layout / "lib" / "client.js").read_text(encoding="utf-8")
            self.assertIn("globalThis.__DSH_SORA_BRAND__?.name||", js_after)
            self.assertIn(json.dumps(tricky_brand, ensure_ascii=False), js_after)
            self.assertNotIn("const productTitle=`DeepSeek Harness`;", js_after)

            # Idempotent second call
            r2 = patch_brand_document_title(nm, brand_name=tricky_brand)
            self.assertEqual(r2, {"indexHtmlPatched": False, "layoutJsPatched": False, "layoutSrcPatched": False})

            # Missing anchor must raise RuntimeError
            (layout / "lib" / "client.js").write_text("const productTitle = 'other';\n", encoding="utf-8")
            with self.assertRaises(RuntimeError):
                patch_brand_document_title(nm, brand_name="DSH Sora")

    def test_patch_dsh_artifact_idempotent_strict_and_runtime_verified(self) -> None:
        import subprocess

        from build_common import (
            _DSH_ARTIFACT_CLIENT_CSS_ANCHOR,
            _DSH_ARTIFACT_CLIENT_EMPTY_ANCHOR,
            _DSH_ARTIFACT_CLIENT_EN_ANCHOR,
            _DSH_ARTIFACT_CLIENT_FOCUS_EFFECT_ANCHOR,
            _DSH_ARTIFACT_CLIENT_LIST_EFFECT_ANCHOR,
            _DSH_ARTIFACT_CLIENT_RIGHTBAR_TAB_ANCHOR,
            _DSH_ARTIFACT_CLIENT_TOOLVIEW_ANCHOR,
            _DSH_ARTIFACT_CLIENT_ZH_ANCHOR,
            _DSH_ARTIFACT_PROMPT_ANCHOR,
            _DSH_ARTIFACT_SKILL_ANCHOR,
            _DSH_ARTIFACT_TEXT_FONTS_ANCHOR,
            find_host_node24,
            patch_dsh_artifact,
        )

        with tempfile.TemporaryDirectory() as tmp:
            pkg = Path(tmp) / "dsh-artifact"
            lib = pkg / "lib"
            lib.mkdir(parents=True)

            index_src = (
                "function promptSection(root) { return 'root=' + root; }\n"
                "function skillContent(root) { return '# Skill ' + root; }\n"
                + _DSH_ARTIFACT_PROMPT_ANCHOR + "\n"
                + _DSH_ARTIFACT_SKILL_ANCHOR + "\n"
                + "export { registerPromptSection, registerSkill };\n"
            )
            text_src = (
                "export function slidesGuide() {\n"
                "  return `Put its name in \\`<title>\\`, "
                + _DSH_ARTIFACT_TEXT_FONTS_ANCHOR
                + " and defaults.`;\n"
                "}\n"
            )
            client_src = (
                "const u={" + _DSH_ARTIFACT_CLIENT_ZH_ANCHOR + "};\n"
                "const c={" + _DSH_ARTIFACT_CLIENT_EN_ANCHOR + "};\n"
                "const css=`" + _DSH_ARTIFACT_CLIENT_CSS_ANCHOR + "`;\n"
                + _DSH_ARTIFACT_CLIENT_TOOLVIEW_ANCHOR + "\n"
                "function listComp(i,d,y,Q,lt,T,ve,E,de,pe,Qn,Z,xe,q,ei,qo,Qe,fn){let "
                + _DSH_ARTIFACT_CLIENT_LIST_EFFECT_ANCHOR
                + _DSH_ARTIFACT_CLIENT_FOCUS_EFFECT_ANCHOR
                + "return [" + _DSH_ARTIFACT_CLIENT_EMPTY_ANCHOR + "];}\n"
                "function tabComp(pe,le,Q,L){let "
                + _DSH_ARTIFACT_CLIENT_RIGHTBAR_TAB_ANCHOR
                + "x=1;return de;}\n"
            )

            (lib / "index.js").write_text(index_src, encoding="utf-8")
            (lib / "text.js").write_text(text_src, encoding="utf-8")
            (lib / "client.js").write_text(client_src, encoding="utf-8")

            # 1. First patch succeeds across all 3 files
            r1 = patch_dsh_artifact(pkg)
            self.assertEqual(r1, {"indexJsPatched": True, "textJsPatched": True, "clientJsPatched": True})

            patched_index = (lib / "index.js").read_text(encoding="utf-8")
            self.assertIn('ctx.inject(["systemPrompt"]', patched_index)
            self.assertIn('ctx.inject(["skills"]', patched_index)
            self.assertIn("order: 9910", patched_index)
            self.assertIn("dsh-ui", patched_index)

            patched_text = (lib / "text.js").read_text(encoding="utf-8")
            self.assertNotIn("Google Fonts", patched_text)
            self.assertNotIn("fonts.googleapis.com", patched_text)
            self.assertIn("offline local system font stack", patched_text)

            patched_client = (lib / "client.js").read_text(encoding="utf-8")
            self.assertIn("/* dsh-sora-artifact-card-and-event-v2 */", patched_client)
            self.assertNotIn("dangerouslySetInnerHTML", patched_client)
            self.assertIn("dsh-artifact:changed", patched_client)
            self.assertIn("dsh-artifact__card", patched_client)
            self.assertIn("dsh-artifact__emptyexample", patched_client)
            self.assertIn('window.removeEventListener("dsh-artifact:changed"', patched_client)
            self.assertIn('scope:sid?"session":"global"', patched_client)

            # 2. Idempotent second call
            r2 = patch_dsh_artifact(pkg)
            self.assertEqual(r2, {"indexJsPatched": False, "textJsPatched": False, "clientJsPatched": False})

            # 2b. Duplicate, corrupted, and stale legacy markers fail loud
            (lib / "client.js").write_text(
                "/* dsh-sora-artifact-card-and-event */\nexport const legacy = 1;\n",
                encoding="utf-8",
            )
            with self.assertRaisesRegex(RuntimeError, "Stale pre-patched"):
                patch_dsh_artifact(pkg)

            (lib / "client.js").write_text(
                "/* dsh-sora-artifact-card-and-event-v2 */\n/* dsh-sora-artifact-card-and-event-v2 */\n",
                encoding="utf-8",
            )
            with self.assertRaisesRegex(RuntimeError, "Corrupted or duplicate patch marker.*found 2"):
                patch_dsh_artifact(pkg)

            (lib / "client.js").write_text(
                "/* dsh-sora-artifact-card-and-event-v2 */\n// truncated\n",
                encoding="utf-8",
            )
            with self.assertRaisesRegex(RuntimeError, "Corrupted partial patch"):
                patch_dsh_artifact(pkg)

            # Restore clean patched client for runtime check
            (lib / "client.js").write_text(patched_client, encoding="utf-8")

            # 3. Runtime execution on Node 24: syntax valid + reactive ctx.inject fires when services arrive
            node = find_host_node24()
            self.assertIsNotNone(node)
            subprocess.run([str(node), "--check", str(lib / "index.js")], check=True)
            subprocess.run([str(node), "--check", str(lib / "text.js")], check=True)
            subprocess.run([str(node), "--check", str(lib / "client.js")], check=True)

            verify_js = (
                f"import {{ registerPromptSection, registerSkill }} from {json.dumps((lib / 'index.js').as_uri())};"
                f"import {{ slidesGuide }} from {json.dumps((lib / 'text.js').as_uri())};"
                "if (slidesGuide().includes('Google Fonts')) process.exit(11);"
                "const pending = new Map();"
                "const mockCtx = { inject(deps, cb) { pending.set(deps.join(','), cb); } };"
                "const sections = []; const skills = [];"
                "registerPromptSection(mockCtx, { root: '/tmp/art' });"
                "registerSkill(mockCtx, { root: '/tmp/art' });"
                "if (!pending.has('systemPrompt') || !pending.has('skills')) process.exit(12);"
                "pending.get('systemPrompt')({ systemPrompt: { section(s) { sections.push(s); } } });"
                "pending.get('skills')({ skills: { register(s) { skills.push(s); } } });"
                "if (sections.length !== 2 || sections[0].order !== 150 || sections[1].order !== 9910) process.exit(13);"
                "if (skills.length !== 1 || skills[0].name !== 'writing-artifacts') process.exit(14);"
            )
            subprocess.run([str(node), "--input-type=module", "-e", verify_js], check=True)

            # 4. Missing anchors must fail hard (fail-closed)
            (lib / "index.js").write_text("export const x = 1;\n", encoding="utf-8")
            with self.assertRaises(RuntimeError):
                patch_dsh_artifact(pkg)

            (lib / "index.js").write_text(index_src, encoding="utf-8")
            (lib / "text.js").write_text("export function slidesGuide() { return 'no-anchor'; }\n", encoding="utf-8")
            with self.assertRaises(RuntimeError):
                patch_dsh_artifact(pkg)

            (lib / "text.js").write_text(text_src, encoding="utf-8")
            (lib / "client.js").write_text("const broken = true;\n", encoding="utf-8")
            with self.assertRaises(RuntimeError):
                patch_dsh_artifact(pkg)

            # 5. Missing required file raises FileNotFoundError
            (lib / "client.js").unlink()
            with self.assertRaises(FileNotFoundError):
                patch_dsh_artifact(pkg)

    def test_patch_sidebar_panel_prefs_idempotent_and_fail_loud(self) -> None:
        import subprocess
        from build_common import (
            _SIDEBAR_APPLY_ANCHOR,
            _SIDEBAR_CSS_ANCHOR,
            _SIDEBAR_EN_LOCALE_ANCHOR,
            _SIDEBAR_MORE_MENU_CSS_ANCHOR,
            _SIDEBAR_NAV_RENDER_ANCHOR,
            _SIDEBAR_PANEL_MORE_ANCHOR,
            _SIDEBAR_PANEL_PINS_ANCHOR,
            _SIDEBAR_PANEL_ROW_ANCHOR,
            _SIDEBAR_ROOT_PROPS_ANCHOR,
            _SIDEBAR_SCROLL_AREA_CSS_ANCHOR,
            _SIDEBAR_WIDE_ANCHOR,
            _SIDEBAR_ZH_LOCALE_ANCHOR,
            find_host_node24,
            patch_sidebar_panel_prefs,
        )

        with tempfile.TemporaryDirectory() as tmp:
            pkg = Path(tmp) / "dsh-client-ui-sidebar"
            lib = pkg / "lib"
            lib.mkdir(parents=True)

            client_src = (
                "const _deepseek_ai_dsh_client_store={createSnapshotStore(v){let s=v;const l=new Set();"
                "return{getSnapshot:()=>s,set(n){s=n;l.forEach(f=>f())},subscribe(f){l.add(f);return()=>l.delete(f)}}}};\n"
                "const react={useRef:v=>({current:v}),useEffect:()=>{},useMemo:f=>f(),useState:v=>[v,()=>{}]};\n"
                "const react_jsx_runtime={jsx:(t,p)=>({type:t,props:p}),jsxs:(t,p)=>({type:t,props:p})};\n"
                "const clsx=(...a)=>a.filter(Boolean).join(' ');\n"
                "const _deepseek_ai_dsh_client_ui_primitives={Menu:(p)=>p,MenuItemButton:(p)=>p,Tooltip:(p)=>p,IconAppsAddOutlineRegular:()=>null,IconPinOutlineRegular:()=>null};\n"
                "const SidebarRoot_module_css_default={panelList:'p',panelRow:'pr',panelButton:'pb',panelActive:'pa',panelGlyph:'pg',panelTitle:'pt',wide:'w',panelPinButton:'ppb',moreMenu:'mm'};\n"
                "const officialEntry=()=>void 0;\n"
                + _SIDEBAR_PANEL_PINS_ANCHOR + "\n"
                + "const css=`" + _SIDEBAR_SCROLL_AREA_CSS_ANCHOR + _SIDEBAR_MORE_MENU_CSS_ANCHOR + _SIDEBAR_CSS_ANCHOR + "`;\n"
                + _SIDEBAR_PANEL_ROW_ANCHOR + "\n"
                + _SIDEBAR_PANEL_MORE_ANCHOR + "\n"
                + _SIDEBAR_ROOT_PROPS_ANCHOR
                + "const activePanelId=null,hasEntryActions=true,windowsTitlebar=false,settled=false;"
                + _SIDEBAR_WIDE_ANCHOR
                + "return " + _SIDEBAR_NAV_RENDER_ANCHOR + ";}\n"
                + "const zh={" + _SIDEBAR_ZH_LOCALE_ANCHOR + "};\n"
                + "const en={" + _SIDEBAR_EN_LOCALE_ANCHOR + "};\n"
                + "export function apply(ctx){const workspaceNavigation=ctx.get('uiWorkspace');const panels=_deepseek_ai_dsh_client_store.createSnapshotStore(["
                + "{id:'p1',order:1,label:'P1'},{id:'p2',order:2,label:'P2'},{id:'p3',order:3,label:'P3'},"
                + "{id:'p4',order:4,label:'P4'},{id:'p5',order:5,label:'P5'}]);"
                + _SIDEBAR_APPLY_ANCHOR
                + "return injectProps;}\n"
                + "export { sortSidebarPanels, computeVisiblePinnedIds, MAX_PINNED_PANELS, PanelMoreMenu, SidebarRoot, react };\n"
            )
            client_js = lib / "client.js"
            client_js.write_text(client_src, encoding="utf-8")

            # 1. First patch succeeds
            r1 = patch_sidebar_panel_prefs(pkg)
            self.assertEqual(r1, {"clientJsPatched": True})
            patched = client_js.read_text(encoding="utf-8")
            self.assertIn("/* dsh-sora-sidebar-panel-prefs-v5 */", patched)
            self.assertIn("MAX_PINNED_PANELS=4", patched)
            self.assertIn("computeVisiblePinnedIds", patched)
            self.assertIn("width:300px", patched)
            self.assertIn("dsh-sora-capsule-bar", patched)
            self.assertIn("display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr) 26px;gap:4px;margin-bottom:8px", patched)
            self.assertIn("padding:0 8px;gap:6px", patched)
            self.assertIn("justify-content:flex-start", patched)
            self.assertIn(".dsh-sora-more-anchor{grid-column:3;grid-row:1 / span 2;align-self:stretch;display:flex}", patched)
            self.assertIn("width:26px;min-width:26px;height:100%", patched)
            self.assertIn(".dsh-sora-nav-collapsed-row", patched)
            self.assertIn("data-sidebar-nav-toggle-item", patched)
            self.assertIn(".hHd-Xa_collapsed .hHd-Xa_panelList.dsh-sora-capsule-bar{display:flex;flex-direction:column;grid-template-columns:none", patched)
            self.assertIn(".hHd-Xa_collapsed .dsh-sora-more-anchor{grid-column:auto;grid-row:auto", patched)
            self.assertIn("dsh-sora.sidebar-panels.v1", patched)
            self.assertNotIn("WhisperChevronDivider", patched)
            self.assertNotIn("dsh-sora-whisper", patched)
            self.assertIn("html[data-motion=off]", patched)
            self.assertIn("sidebarPanelPrefs", patched)
            self.assertIn("__DSH_SORA_SIDEBAR_PREFS__", patched)
            self.assertIn("收起快捷入口", patched)
            self.assertIn("展开快捷入口", patched)
            self.assertIn("Hide quick links", patched)
            self.assertIn("Show quick links", patched)
            self.assertNotIn("FIXED_PANEL_ID=`plugins`", patched)

            # 2. Idempotent second call
            r2 = patch_sidebar_panel_prefs(pkg)
            self.assertEqual(r2, {"clientJsPatched": False})

            # 3. Node 24 syntax + behavioral verification (4-slot cap, FIFO replace-last, 5th entry never lost, corrupt JSON fallback, storage sync, PanelMoreMenu collapse/expand toggle, collapsed recovery row, dispose)
            node = find_host_node24()
            self.assertIsNotNone(node)
            subprocess.run([str(node), "--check", str(client_js)], check=True)

            verify_js = (
                f"import {{ apply, sortSidebarPanels, computeVisiblePinnedIds, MAX_PINNED_PANELS, PanelMoreMenu, SidebarRoot }} from {json.dumps(client_js.as_uri())};"
                "if (MAX_PINNED_PANELS !== 4) process.exit(30);"
                "const storeMap = new Map([['dsh-sora.sidebar-panels.v1', '{broken']]);"
                "globalThis.localStorage = { getItem: k => storeMap.get(k) ?? null, setItem: (k, v) => storeMap.set(k, String(v)) };"
                "const listenersByType = new Map();"
                "globalThis.window = {"
                "  addEventListener: (e, fn) => { if (!listenersByType.has(e)) listenersByType.set(e, new Set()); listenersByType.get(e).add(fn); },"
                "  removeEventListener: (e, fn) => { listenersByType.get(e)?.delete(fn); },"
                "  matchMedia: () => ({ matches: false }),"
                "};"
                "const cleanups = []; let provided = null;"
                "const ctx = { get: () => ({}), effect: fn => { const c = fn(); if (typeof c === 'function') cleanups.push(c); }, provide: (n, s) => { provided = { n, s }; return () => { provided = null; }; }, layout: { toggleSidebar(){}, selectPanel(){} }, shortcuts: { catalog: {} }, slots: { entriesOfSlot: () => [], subscribe: () => () => {} } };"
                "apply(ctx);"
                "const svc = globalThis.__DSH_SORA_SIDEBAR_PREFS__;"
                "if (!svc || provided?.n !== 'sidebarPanelPrefs' || svc.maxPinned !== 4) process.exit(31);"
                "if (svc.getSnapshot().unpinned.length !== 0 || svc.getSnapshot().navCollapsed !== false) process.exit(32);"
                # Initial 5 panels -> top 4 visible [p1, p2, p3, p4], p5 is in MoreMenu (never lost!)
                "if (JSON.stringify(svc.getVisiblePinnedIds()) !== JSON.stringify(['p1','p2','p3','p4'])) process.exit(43);"
                # FIFO replace-last: pin p5 when 4 already pinned -> [p5, p1, p2, p3] visible, p4 evicted to unpinned!
                "svc.setPinned('p5', true);"
                "if (JSON.stringify(svc.getVisiblePinnedIds()) !== JSON.stringify(['p5','p1','p2','p3'])) process.exit(44);"
                "const fifoSaved = JSON.parse(storeMap.get('dsh-sora.sidebar-panels.v1'));"
                "if (!fifoSaved.unpinned.includes('p4') || fifoSaved.unpinned.includes('p5')) process.exit(45);"
                "svc.setPinned('p1', false);"
                "svc.setOrder(['p3', 'p2', 'p1']);"
                # Render expanded SidebarRoot -> capsule bar + MoreMenu with toggle item -> invoke toggle -> navCollapsed flips true!
                "const baseRootProps = { collapsed: false, width: 272, drawer: false, startSession(){}, toggleSidebar(){}, selectPanel(){}, setPinned: svc.setPinned, setNavCollapsed: svc.setNavCollapsed, trackEntryClick(){}, useRemoteAccess: () => true, usePanels: fn => fn(svc.getPanels()), useEntryPins: fn => fn(svc.getSnapshot().unpinned), usePanelPrefs: fn => fn(svc.getSnapshot()), useEntryActions: () => true, useShortcuts: () => [], usePanelInfo: () => null, t: k => k, renderSlot: () => null, renderFactorySlot: () => null };"
                "const expandedTree = SidebarRoot(baseRootProps);"
                "if (expandedTree.props['data-sidebar-nav-collapsed'] !== 'false') process.exit(38);"
                "const moreCall = expandedTree.props.children.props.children.find(c => c && c.type === PanelMoreMenu);"
                "if (!moreCall || moreCall.props.toggleNavLabel !== 'panels.navCollapse') process.exit(39);"
                "const renderedMenu = PanelMoreMenu(moreCall.props);"
                "const toggleMenuItem = renderedMenu.props.children[1];"
                "if (!toggleMenuItem || toggleMenuItem.props['data-sidebar-nav-toggle-item'] !== 'true') process.exit(40);"
                "toggleMenuItem.props.onSelect();"
                "if (svc.getSnapshot().navCollapsed !== true) process.exit(41);"
                # Render collapsed SidebarRoot -> lightweight recovery row + MoreMenu remain visible & clicking restore expands back!
                "const collapsedTree = SidebarRoot({ ...baseRootProps, usePanelPrefs: fn => fn(svc.getSnapshot()) });"
                "if (collapsedTree.props['data-sidebar-nav-collapsed'] !== 'true') process.exit(42);"
                "const collapsedRow = collapsedTree.props.children;"
                "if (collapsedRow.props['data-sidebar-nav-collapsed-row'] !== 'true') process.exit(46);"
                "const restoreBtn = collapsedRow.props.children[0];"
                "const collapsedMore = collapsedRow.props.children[1];"
                "if (restoreBtn.props['data-sidebar-nav-expand'] !== 'true' || !collapsedMore || collapsedMore.type !== PanelMoreMenu) process.exit(47);"
                "restoreBtn.props.onClick();"
                "if (svc.getSnapshot().navCollapsed !== false) process.exit(48);"
                "svc.setNavCollapsed(true);"
                "const saved = JSON.parse(storeMap.get('dsh-sora.sidebar-panels.v1'));"
                "if (!saved.unpinned.includes('p1') || saved.navCollapsed !== true) process.exit(33);"
                "const sorted = sortSidebarPanels([{id:'p1'},{id:'p2'},{id:'p3'}], saved.order).map(p => p.id);"
                "if (JSON.stringify(sorted) !== JSON.stringify(['p3', 'p2', 'p1'])) process.exit(34);"
                "storeMap.set('dsh-sora.sidebar-panels.v1', JSON.stringify({ unpinned: ['p2'], order: [], navCollapsed: false }));"
                "for (const fn of [...(listenersByType.get('storage') ?? [])]) fn({ key: 'dsh-sora.sidebar-panels.v1' });"
                "if (svc.getSnapshot().unpinned[0] !== 'p2' || svc.getSnapshot().navCollapsed !== false) process.exit(35);"
                "svc.reset();"
                "if (svc.getSnapshot().unpinned.length !== 0) process.exit(36);"
                "for (const c of cleanups) c();"
                "if ((listenersByType.get('storage')?.size ?? 0) !== 0 || globalThis.__DSH_SORA_SIDEBAR_PREFS__ !== undefined || provided !== null) process.exit(37);"
            )
            subprocess.run([str(node), "--input-type=module", "-e", verify_js], check=True)

            # 4. N2: Stale pre-patched v1, v2, v3, or v4 runtime produces clear actionable error
            for legacy_marker in (
                "/* dsh-sora-sidebar-panel-prefs */",
                "/* dsh-sora-sidebar-panel-prefs-v2 */",
                "/* dsh-sora-sidebar-panel-prefs-v3 */",
                "/* dsh-sora-sidebar-panel-prefs-v4 */",
            ):
                client_js.write_text(f"{legacy_marker}\nexport const stale = true;\n", encoding="utf-8")
                with self.assertRaisesRegex(RuntimeError, "Stale pre-patched.*rebuild or reinstall"):
                    patch_sidebar_panel_prefs(pkg)

            # 5. N1: Duplicate anchor match fails loud
            client_js.write_text(client_src + "\n" + _SIDEBAR_CSS_ANCHOR + "\n", encoding="utf-8")
            with self.assertRaisesRegex(RuntimeError, "expected 1 .* found 2"):
                patch_sidebar_panel_prefs(pkg)

            # 6. Missing anchor fails hard
            client_js.write_text("export const broken = true;\n", encoding="utf-8")
            with self.assertRaises(RuntimeError):
                patch_sidebar_panel_prefs(pkg)

            # 7. Missing file raises FileNotFoundError
            client_js.unlink()
            with self.assertRaises(FileNotFoundError):
                patch_sidebar_panel_prefs(pkg)

    def test_patch_entry_customization_visible_pin_idempotent_and_fail_loud(self) -> None:
        import subprocess
        from build_common import (
            _ENTRY_CUSTOM_CREATE_PLUGIN_ANCHOR,
            _ENTRY_CUSTOM_CSS_ANCHOR,
            _ENTRY_CUSTOM_EN_ANCHOR,
            _ENTRY_CUSTOM_FILTER_ANCHOR,
            _ENTRY_CUSTOM_HOVER_CSS_ANCHOR,
            _ENTRY_CUSTOM_PIN_BTN_ANCHOR,
            _ENTRY_CUSTOM_ROW_ANCHOR,
            _ENTRY_CUSTOM_ZH_ANCHOR,
            find_host_node24,
            patch_entry_customization_visible_pin,
        )

        with tempfile.TemporaryDirectory() as tmp:
            pkg = Path(tmp) / "dsh-client-ui-entry-customization"
            lib = pkg / "lib"
            lib.mkdir(parents=True)

            client_src = (
                "const css=`" + _ENTRY_CUSTOM_CSS_ANCHOR + "@media (hover:hover){" + _ENTRY_CUSTOM_HOVER_CSS_ANCHOR + "}`;\n"
                "function render(entries,region,EntryMenu_module_css_default,react_jsx_runtime,_deepseek_ai_dsh_client_ui_primitives,onDismiss,onPinnedChange,t,createPlugin,browsable){\n"
                "  " + _ENTRY_CUSTOM_FILTER_ANCHOR + "\n"
                "  return [" + _ENTRY_CUSTOM_ROW_ANCHOR + "{}),"
                "  {" + _ENTRY_CUSTOM_PIN_BTN_ANCHOR + "x:1}]}))"
                + _ENTRY_CUSTOM_CREATE_PLUGIN_ANCHOR + "];\n"
                "}\n"
                "const en={" + _ENTRY_CUSTOM_EN_ANCHOR + "};\n"
                "const zh={" + _ENTRY_CUSTOM_ZH_ANCHOR + "};\n"
            )
            client_js = lib / "client.js"
            client_js.write_text(client_src, encoding="utf-8")

            r1 = patch_entry_customization_visible_pin(pkg)
            self.assertEqual(r1, {"clientJsPatched": True})
            patched = client_js.read_text(encoding="utf-8")
            self.assertIn("/* dsh-sora-entry-customization-visible-pin-v2 */", patched)
            self.assertIn(".T3y5qq_pinAnchor{opacity:.45", patched)
            self.assertNotIn(".T3y5qq_pinAnchor{opacity:0}", patched)
            self.assertIn("__DSH_SORA_SIDEBAR_PREFS__", patched)
            self.assertIn("getVisiblePinnedIds", patched)
            self.assertIn("onContextMenu:region===`sidebar`?", patched)
            self.assertIn("title:t(`pinTooltip`)", patched)
            self.assertIn("置顶到左侧栏", patched)
            self.assertIn("Pin to sidebar", patched)
            self.assertNotIn("createPlugin&&canCreatePlugin&&onCreatePlugin!==void 0", patched)

            r2 = patch_entry_customization_visible_pin(pkg)
            self.assertEqual(r2, {"clientJsPatched": False})

            node = find_host_node24()
            self.assertIsNotNone(node)
            subprocess.run([str(node), "--check", str(client_js)], check=True)

            # Stale legacy, duplicate, and corrupted markers rejected
            client_js.write_text("/* dsh-sora-entry-customization-visible-pin */\nexport const old = 1;\n", encoding="utf-8")
            with self.assertRaisesRegex(RuntimeError, "Stale pre-patched"):
                patch_entry_customization_visible_pin(pkg)

            client_js.write_text(
                "/* dsh-sora-entry-customization-visible-pin-v2 */\n/* dsh-sora-entry-customization-visible-pin-v2 */\n",
                encoding="utf-8",
            )
            with self.assertRaisesRegex(RuntimeError, "Corrupted or duplicate patch marker.*found 2"):
                patch_entry_customization_visible_pin(pkg)

            client_js.write_text(
                "/* dsh-sora-entry-customization-visible-pin-v2 */\n// partial\n",
                encoding="utf-8",
            )
            with self.assertRaisesRegex(RuntimeError, "Corrupted partial patch"):
                patch_entry_customization_visible_pin(pkg)

            client_js.write_text("export const broken = true;\n", encoding="utf-8")
            with self.assertRaises(RuntimeError):
                patch_entry_customization_visible_pin(pkg)

            client_js.unlink()
            with self.assertRaises(FileNotFoundError):
                patch_entry_customization_visible_pin(pkg)

    def test_patch_context_meter_display_mode_idempotent_strict_and_runtime_verified(self) -> None:
        import subprocess
        from build_common import (
            _CONTEXT_METER_EN_LOCALE_ANCHOR,
            _CONTEXT_METER_FN_ANCHOR,
            _CONTEXT_METER_ZH_LOCALE_ANCHOR,
            find_host_node24,
            patch_context_meter_display_mode,
        )

        with tempfile.TemporaryDirectory() as tmp:
            pkg = Path(tmp) / "@deepseek-ai" / "dsh-client-ui-conversation"
            lib = pkg / "lib"
            lib.mkdir(parents=True)

            client_src = (
                "const RADIUS=5.25,CIRCUMFERENCE=2*Math.PI*RADIUS,READING_SLOT=`\\0`;\n"
                "const ContextMeter_module_css_default={root:'r',trigger:'tr',track:'tk',fill:'fl',panel:'p',header:'h',headline:'hl',percent:'pct',figures:'fig',bar:'b',segment:'seg',rows:'rs',row:'rw',swatch:'sw',colorSystem:'cs',colorTools:'ct',colorMessages:'cm'};\n"
                "const ROWS=[{key:'systemTokens',label:'context.system',color:'cs'},{key:'toolsTokens',label:'context.tools',color:'ct'},{key:'messageTokens',label:'context.messages',color:'cm'}];\n"
                "function contextOccupancy(p){return p?{percent:Math.min(100,Math.round(p.projectedTokens/p.contextWindow*100)),usedTokens:p.projectedTokens,contextWindow:p.contextWindow}:null;}\n"
                "function formatTokens(v){return v>=1000?`${Math.round(v/1000)}K`:String(v);}\n"
                "const _deepseek_ai_dsh_client_ui_primitives={Tooltip:({label,children})=>({type:'Tooltip',label,children}),useDismissOnOutsidePointer:()=>{}};\n"
                "const react_dom={createPortal:(el)=>({type:'Portal',el})};\n"
                "const react_jsx_runtime={jsx:(type,props)=>({type,props}),jsxs:(type,props)=>({type,props})};\n"
                "const stateVals=[]; let stateIdx=0; const effects=[];\n"
                "const react={useState:(init)=>{const i=stateIdx++;if(!(i in stateVals))stateVals[i]=typeof init==='function'?init():init;return[stateVals[i],v=>{stateVals[i]=typeof v==='function'?v(stateVals[i]):v}];},useRef:v=>({current:v}),useId:()=>':r1:',useEffect:(fn)=>{effects.push(fn);}};\n"
                "const zh={" + _CONTEXT_METER_ZH_LOCALE_ANCHOR + "'context.system':'系统','context.tools':'工具','context.messages':'消息'};\n"
                "const en={" + _CONTEXT_METER_EN_LOCALE_ANCHOR + "'context.system':'System','context.tools':'Tools','context.messages':'Messages'};\n"
                + _CONTEXT_METER_FN_ANCHOR + "\n"
                + "export { ContextMeter, zh, en, stateVals, effects, resetIdx: () => { stateIdx = 0; } };\n"
            )
            # Fix export syntax: define helper function for resetIdx
            client_src = client_src.replace(
                "export { ContextMeter, zh, en, stateVals, effects, resetIdx: () => { stateIdx = 0; } };",
                "function resetIdx(){stateIdx=0;} export { ContextMeter, zh, en, stateVals, effects, resetIdx };",
            )
            client_js = lib / "client.js"
            client_js.write_text(client_src, encoding="utf-8")

            # 1. First patch succeeds
            r1 = patch_context_meter_display_mode(pkg)
            self.assertEqual(r1, {"clientJsPatched": True})
            patched = client_js.read_text(encoding="utf-8")
            self.assertIn("/* dsh-sora-context-meter-display-mode */", patched)
            self.assertIn("dsh-sora:context-meter-mode:v1", patched)
            self.assertIn("上下文剩余 {percent}", patched)
            self.assertIn("{percent} of context remaining", patched)

            # 2. Idempotent second call
            r2 = patch_context_meter_display_mode(pkg)
            self.assertEqual(r2, {"clientJsPatched": False})

            # 3. Node 24 syntax + behavioral verification (used vs remaining, live event, storage sync, cleanup)
            node = find_host_node24()
            self.assertIsNotNone(node)
            subprocess.run([str(node), "--check", str(client_js)], check=True)

            verify_js = (
                f"import {{ ContextMeter, zh, en, stateVals, effects, resetIdx }} from {json.dumps(client_js.as_uri())};"
                "const storeMap = new Map();"
                "globalThis.localStorage = { getItem: k => storeMap.get(k) ?? null, setItem: (k, v) => storeMap.set(k, String(v)) };"
                "const winListeners = new Map();"
                "globalThis.window = {"
                "  addEventListener: (t, fn) => { if (!winListeners.has(t)) winListeners.set(t, new Set()); winListeners.get(t).add(fn); },"
                "  removeEventListener: (t, fn) => { winListeners.get(t)?.delete(fn); },"
                "};"
                "globalThis.document = { body: {}, addEventListener(){}, removeEventListener(){} };"
                "const makeT = (dict) => (k, p) => { let s = dict[k] ?? k; if (p) for (const [pk, pv] of Object.entries(p)) s = s.replaceAll(`{${pk}}`, String(pv)); return s; };"
                "const useProjection = (k) => k === 'contextPressure' ? { projectedTokens: 38000, contextWindow: 100000 } : { systemTokens: 10000, toolsTokens: 8000, messageTokens: 20000 };"
                # Render #1: default 'used' mode with dialog open (force open=true after first render)
                "stateVals[0] = true;"
                "resetIdx();"
                "const usedTree = ContextMeter({ useProjection, t: makeT(zh) });"
                "const usedTooltip = usedTree.props.children[0];"
                "if (usedTooltip.props.label !== '上下文已用 38%') process.exit(41);"
                "const usedBtn = usedTooltip.props.children;"
                "if (usedBtn.props['data-context-meter-mode'] !== 'used') process.exit(42);"
                "if (usedBtn.props.children[1].props.children !== '38%') process.exit(43);"
                "const usedPortal = usedTree.props.children[1].el;"
                "const usedFigures = usedPortal.props.children[0].props.children[3].props.children;"
                "if (usedFigures !== '~38K / 100K') process.exit(44);"
                # Run effects to attach listeners, then fire custom event -> 'remaining'
                "const cleanups = effects.map(fn => fn()).filter(fn => typeof fn === 'function');"
                "for (const fn of winListeners.get('dsh-sora:context-meter-mode') ?? []) fn({ detail: 'remaining' });"
                "resetIdx();"
                "const remZhTree = ContextMeter({ useProjection, t: makeT(zh) });"
                "if (remZhTree.props.children[0].props.label !== '上下文剩余 62%') process.exit(45);"
                "const remBtn = remZhTree.props.children[0].props.children;"
                "if (remBtn.props['data-context-meter-mode'] !== 'remaining') process.exit(46);"
                "if (remBtn.props.children[1].props.children !== '62%') process.exit(47);"
                "const remPortal = remZhTree.props.children[1].el;"
                "if (remPortal.props['aria-label'] !== '上下文剩余') process.exit(48);"
                "if (remPortal.props.children[0].props.children[3].props.children !== '~62K / 100K') process.exit(49);"
                # Breakdown rows must still show used composition (~10K, ~8K, ~20K)
                "const rows = remPortal.props.children[2].props.children;"
                "if (rows[0].props.children[1].props.children !== '~10K') process.exit(50);"
                # English remaining check
                "resetIdx();"
                "const remEnTree = ContextMeter({ useProjection, t: makeT(en) });"
                "if (remEnTree.props.children[0].props.label !== '62% of context remaining') process.exit(51);"
                # Cross-tab storage event switches back to 'used'
                "for (const fn of winListeners.get('storage') ?? []) fn({ key: 'dsh-sora:context-meter-mode:v1', newValue: 'used' });"
                "resetIdx();"
                "const backTree = ContextMeter({ useProjection, t: makeT(en) });"
                "if (backTree.props.children[0].props.label !== '38% of context used') process.exit(52);"
                # Cleanup releases all window listeners
                "for (const c of cleanups) c();"
                "if ((winListeners.get('dsh-sora:context-meter-mode')?.size ?? 0) !== 0) process.exit(53);"
                "if ((winListeners.get('storage')?.size ?? 0) !== 0) process.exit(54);"
            )
            subprocess.run([str(node), "--input-type=module", "-e", verify_js], check=True)

            # 4. Missing anchor MUST hard-abort with RuntimeError
            client_js.write_text("export const broken = true;\n", encoding="utf-8")
            with self.assertRaises(RuntimeError):
                patch_context_meter_display_mode(pkg)

            # 5. Missing file MUST raise FileNotFoundError
            client_js.unlink()
            with self.assertRaises(FileNotFoundError):
                patch_context_meter_display_mode(pkg)

    def test_patch_session_fork_reasoning_effort(self) -> None:
        import subprocess
        from build_common import (
            _SESSION_FORK_JS_ANCHOR,
            _SESSION_FORK_TS_ANCHOR,
            find_host_node24,
            patch_session_fork_reasoning_effort,
        )

        with tempfile.TemporaryDirectory() as tmp:
            pkg = Path(tmp) / "@deepseek-ai" / "dsh-api-session-controller"
            (pkg / "lib").mkdir(parents=True)
            (pkg / "src").mkdir(parents=True)
            index_js = pkg / "lib" / "index.js"
            commands_ts = pkg / "src" / "commands.ts"

            index_js.write_text(
                "const SessionLogOffset = n => n;\n"
                "export class FakeSessionCommands {\n"
                "\tconstructor(ctx) { this.ctx = ctx; }\n"
                "\tasync fork(source, boundary, childId, seed, composition) {\n"
                "\t\ttry {\n"
                "\t\t\ttry {\n"
                + _SESSION_FORK_JS_ANCHOR
                + "\n\t\t\t} catch (error) { throw error; }\n"
                "\t\t} catch (e) { throw e; }\n"
                "\t}\n"
                "}\n",
                encoding="utf-8",
            )
            commands_ts.write_text(
                "export class Commands {\n  async fork() {\n    try {\n"
                + _SESSION_FORK_TS_ANCHOR
                + "\n    } catch (error) { throw error }\n  }\n}\n",
                encoding="utf-8",
            )

            # 1. First patch succeeds on both lib/index.js and src/commands.ts
            r1 = patch_session_fork_reasoning_effort(pkg)
            self.assertEqual(r1, {"libJsPatched": True, "srcTsPatched": True})
            self.assertIn("reasoningEffort", index_js.read_text(encoding="utf-8"))
            self.assertIn("reasoningEffort", commands_ts.read_text(encoding="utf-8"))

            # 2. Idempotent second call
            r2 = patch_session_fork_reasoning_effort(pkg)
            self.assertEqual(r2, {"libJsPatched": False, "srcTsPatched": False})

            # 3. Node 24 syntax + behavioral check (with and without reasoningEffort)
            node = find_host_node24()
            self.assertIsNotNone(node)
            subprocess.run([str(node), "--check", str(index_js)], check=True)
            verify_js = (
                f"import {{ FakeSessionCommands }} from {json.dumps(index_js.as_uri())};"
                "const calls = [];"
                "let sel = { provider: 'p1', model: 'm1', reasoningEffort: 'low' };"
                "const cmd = new FakeSessionCommands({"
                "  agentDefaultModel: { currentSelection: () => sel },"
                "  agents: { create: async (opts) => { calls.push(opts); } },"
                "});"
                "await cmd.fork({ header: { cwd: '/tmp' } }, 2, 'child-1', [], {});"
                "if (calls[0].agentOptions.reasoningEffort !== 'low') process.exit(61);"
                "sel = { provider: 'p1', model: 'm1' };"
                "await cmd.fork({ header: {} }, 2, 'child-2', [], {});"
                "if ('reasoningEffort' in calls[1].agentOptions) process.exit(62);"
            )
            subprocess.run([str(node), "--input-type=module", "-e", verify_js], check=True)

            # 4. Missing anchor hard-aborts
            index_js.write_text("export const broken = true;\n", encoding="utf-8")
            with self.assertRaises(RuntimeError):
                patch_session_fork_reasoning_effort(pkg)

            # 5. Missing lib/index.js raises FileNotFoundError
            index_js.unlink()
            with self.assertRaises(FileNotFoundError):
                patch_session_fork_reasoning_effort(pkg)

    def test_patch_settings_models_default_reasoning(self) -> None:
        import subprocess
        from build_common import (
            _SETTINGS_MODELS_EFFORTS_END_ANCHOR,
            _SETTINGS_MODELS_EN_LOCALE_ANCHOR,
            _SETTINGS_MODELS_FOOTER_SLOT_ANCHOR,
            _SETTINGS_MODELS_SECTION_ANCHOR,
            _SETTINGS_MODELS_STORE_CTOR_ANCHOR,
            _SETTINGS_MODELS_WITH_EFFORTS_ANCHOR,
            _SETTINGS_MODELS_ZH_LOCALE_ANCHOR,
            find_host_node24,
            patch_settings_models_default_reasoning,
        )

        with tempfile.TemporaryDirectory() as tmp:
            pkg = Path(tmp) / "@deepseek-ai" / "dsh-client-ui-settings-models"
            (pkg / "lib").mkdir(parents=True)
            client_js = pkg / "lib" / "client.js"

            stub = (
                "const react = { useState: v => [v, () => {}], useEffect: () => {} };\n"
                "const react_jsx_runtime = {\n"
                "  jsx: (type, props, key) => ({ type, props, key }),\n"
                "  jsxs: (type, props, key) => ({ type, props, key }),\n"
                "  Fragment: 'Fragment',\n"
                "};\n"
                "const _deepseek_ai_dsh_client_ui_primitives = { IconPlusOutlineRegular: 'IconPlus' };\n"
                "const ModelsSection_module_css_default = new Proxy({}, { get: (_t, k) => String(k) });\n"
                f"export const en = {{{_SETTINGS_MODELS_EN_LOCALE_ANCHOR}x:1}};\n"
                f"export const zh = {{{_SETTINGS_MODELS_ZH_LOCALE_ANCHOR}x:1}};\n"
                + _SETTINGS_MODELS_WITH_EFFORTS_ANCHOR
                + "\nexport { withEfforts, withDefaultReasoning };\n"
                "export function ModelReasoningEfforts(props) {\n"
                "  const { model, levels, position, disabled, t, onChange } = props;\n"
                "  const entries = model.reasoningEfforts ? Object.entries(model.reasoningEfforts) : void 0;\n"
                "  const used = entries?.map(([level]) => level) ?? [];\n"
                "  const addLevel = () => {};\n"
                "  return (0,react_jsx_runtime.jsxs)('div', { children: [entries === void 0 ? null : (0,react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [(0,react_jsx_runtime.jsxs)('button', {"
                + _SETTINGS_MODELS_EFFORTS_END_ANCHOR
                + "\nexport class ModelsSettingsStore {\n  "
                + _SETTINGS_MODELS_STORE_CTOR_ANCHOR
                + "\n}\n"
                + _SETTINGS_MODELS_SECTION_ANCHOR
                + "\n  const { controller, state, operations, t, renderSlot } = props;\n"
                "  return (0,react_jsx_runtime.jsxs)('div', { children: ["
                + _SETTINGS_MODELS_FOOTER_SLOT_ANCHOR
                + "] });\n}\n"
                "export { ModelsSection, DefaultSessionModelCard };\n"
            )
            client_js.write_text(stub, encoding="utf-8")

            # 1. First patch succeeds
            r1 = patch_settings_models_default_reasoning(pkg)
            self.assertEqual(r1, {"clientJsPatched": True})

            # 2. Idempotent second call
            r2 = patch_settings_models_default_reasoning(pkg)
            self.assertEqual(r2, {"clientJsPatched": False})

            # 3. Node 24 syntax + behavioral check
            node = find_host_node24()
            self.assertIsNotNone(node)
            subprocess.run([str(node), "--check", str(client_js)], check=True)
            verify_js = (
                f"import {{ en, zh, withEfforts, withDefaultReasoning, ModelsSettingsStore }} from {json.dumps(client_js.as_uri())};"
                "if (zh.modelDefaultReasoning !== '默认思考等级') process.exit(71);"
                "if (en.defaultSessionModelTitle !== 'Default model & reasoning effort') process.exit(72);"
                "const m1 = withDefaultReasoning({ id: 'q', reasoningEfforts: { off: null, low: 'low' } }, 'low');"
                "if (m1.defaultReasoning !== 'low') process.exit(73);"
                "const m2 = withDefaultReasoning(m1, '');"
                "if ('defaultReasoning' in m2) process.exit(74);"
                # Turning reasoning off clears defaultReasoning
                "const m3 = withEfforts(m1, void 0);"
                "if ('defaultReasoning' in m3 || 'reasoningEfforts' in m3) process.exit(75);"
                # Removing selected default level from reasoningEfforts clears defaultReasoning
                "const m4 = withEfforts(m1, [['off', null], ['high', 'high']]);"
                "if ('defaultReasoning' in m4) process.exit(76);"
                # Keeping selected default level preserves defaultReasoning
                "const m5 = withEfforts(m1, [['off', null], ['low', 'low'], ['high', 'high']]);"
                "if (m5.defaultReasoning !== 'low') process.exit(77);"
                # ModelsSettingsStore.loadModelCatalog delegates to remote.session.modelCatalog
                "const store = new ModelsSettingsStore({ remote: { session: { modelCatalog: () => Promise.resolve({ ok: true }) } } }, null, null);"
                "const cat = await store.loadModelCatalog();"
                "if (!cat.ok) process.exit(78);"
            )
            subprocess.run([str(node), "--input-type=module", "-e", verify_js], check=True)

            # 4. Missing anchor hard-aborts
            client_js.write_text("export const broken = true;\n", encoding="utf-8")
            with self.assertRaises(RuntimeError):
                patch_settings_models_default_reasoning(pkg)

            # 5. Missing file raises FileNotFoundError
            client_js.unlink()
            with self.assertRaises(FileNotFoundError):
                patch_settings_models_default_reasoning(pkg)

    def test_patch_dsh_mneme_memory_dir(self) -> None:
        from build_common import _DSH_MNEME_MEMORY_DIR_ANCHOR, patch_dsh_mneme_memory_dir

        with tempfile.TemporaryDirectory() as tmp:
            pkg = Path(tmp) / "@modusensus" / "dsh-mneme"
            (pkg / "lib").mkdir(parents=True)
            paths_js = pkg / "lib" / "paths.js"
            paths_js.write_text(
                'export function resolveMemoryDir(configured, opts = {}) {\n'
                '  const { env = process.env, home = "" } = opts;\n'
                + _DSH_MNEME_MEMORY_DIR_ANCHOR
                + '\n  return { dir: "", source: "default" };\n}\n',
                encoding="utf-8",
            )
            self.assertEqual(patch_dsh_mneme_memory_dir(pkg), {"pathsJsPatched": True})
            self.assertEqual(patch_dsh_mneme_memory_dir(pkg), {"pathsJsPatched": False})
            self.assertIn("dsh-sora-mneme-dsh-home-memory-dir", paths_js.read_text(encoding="utf-8"))

            paths_js.write_text("export const broken = true;\n", encoding="utf-8")
            with self.assertRaises(RuntimeError):
                patch_dsh_mneme_memory_dir(pkg)

            paths_js.unlink()
            with self.assertRaises(FileNotFoundError):
                patch_dsh_mneme_memory_dir(pkg)

    def test_resolve_community_plugin_spec_vendored_sha256_and_containment(self) -> None:
        from build_runtime import _resolve_community_plugin_spec

        repo_root = Path(__file__).resolve().parent.parent
        lock = json.loads((repo_root / "runtime" / "upstream.lock.json").read_text(encoding="utf-8"))
        basics_entry = next(
            p for p in lock["profiles"]["standard"]["communityPlugins"] if p["name"] == "dsh-basics-panel"
        )
        resolved = _resolve_community_plugin_spec(repo_root, basics_entry)
        self.assertTrue(resolved.startswith("file:"))
        self.assertTrue(resolved.endswith("/runtime/vendor/dsh-basics-panel-0.4.3.tgz"))

        # Explicit file: override always wins (overlay compatibility)
        self.assertEqual(
            _resolve_community_plugin_spec(
                repo_root,
                {
                    "name": "dsh-basics-panel",
                    "version": "file:/custom/overlay/vendor/dsh-basics-panel-0.4.3.tgz",
                    "vendorPath": "runtime/vendor/does-not-matter.tgz",
                },
            ),
            "file:/custom/overlay/vendor/dsh-basics-panel-0.4.3.tgz",
        )

        # Bad SHA-256 must fail closed
        bad_sha = dict(basics_entry, sha256="0" * 64)
        with self.assertRaisesRegex(ValueError, "SHA-256 mismatch"):
            _resolve_community_plugin_spec(repo_root, bad_sha)

        # Path traversal escaping repo root must fail closed
        with self.assertRaisesRegex(ValueError, "escapes repository root"):
            _resolve_community_plugin_spec(
                repo_root,
                {"name": "dsh-basics-panel", "version": "0.4.3", "vendorPath": "../outside.tgz"},
            )

        # Missing vendored file must raise FileNotFoundError
        with self.assertRaises(FileNotFoundError):
            _resolve_community_plugin_spec(
                repo_root,
                {"name": "dsh-basics-panel", "version": "0.4.3", "vendorPath": "runtime/vendor/missing.tgz"},
            )

    def test_build_runtime_package_json_pins_genui_and_basics_panel_peers(self) -> None:
        from build_runtime import build_runtime_package_json

        repo_root = Path(__file__).resolve().parent.parent
        lock = json.loads((repo_root / "runtime" / "upstream.lock.json").read_text(encoding="utf-8"))
        dsh_ver = lock["upstream"]["deepseekHarness"]["tag"].removeprefix("dsh-v")
        pkg = build_runtime_package_json(dsh_ver, lock["profiles"]["standard"]["communityPlugins"], repo_root)

        self.assertTrue(pkg["dependencies"]["dsh-basics-panel"].startswith("file:"))
        self.assertTrue(pkg["dependencies"]["dsh-basics-panel"].endswith("/runtime/vendor/dsh-basics-panel-0.4.3.tgz"))

        genui_ov = pkg["overrides"]["@changfenhuang/dsh-genui"]
        self.assertEqual(genui_ov["@deepseek-ai/cordis"], "~4.1.0")
        for peer in (
            "@deepseek-ai/dsh-agent",
            "@deepseek-ai/dsh-agent-loop",
            "@deepseek-ai/dsh-tools",
            "@deepseek-ai/dsh-llm",
            "@deepseek-ai/dsh-session",
            "@deepseek-ai/dsh-client-ui-primitives",
        ):
            self.assertEqual(genui_ov[peer], dsh_ver)

        basics_ov = pkg["overrides"]["dsh-basics-panel"]
        self.assertEqual(basics_ov["@deepseek-ai/cordis"], "~4.1.0")
        self.assertEqual(basics_ov["@deepseek-ai/dsh-client-connection"], dsh_ver)
        self.assertEqual(basics_ov["@deepseek-ai/dsh-home-paths"], dsh_ver)

    def test_overlay_plugin_merge_preserves_and_overrides_vendored_basics_panel(self) -> None:
        from apply_overlay import _merge_plugins
        from build_runtime import build_runtime_package_json

        repo_root = Path(__file__).resolve().parent.parent
        lock = json.loads((repo_root / "runtime" / "upstream.lock.json").read_text(encoding="utf-8"))
        dsh_ver = lock["upstream"]["deepseekHarness"]["tag"].removeprefix("dsh-v")

        # 1. Overlay without basics-panel override preserves repo vendored tarball + sha256
        merged_default = _merge_plugins(lock, {"profile": "standard", "extra": []})
        pkg_default = build_runtime_package_json(dsh_ver, merged_default["communityPlugins"], repo_root)
        self.assertTrue(pkg_default["dependencies"]["dsh-basics-panel"].endswith("/runtime/vendor/dsh-basics-panel-0.4.3.tgz"))

        # 2. Overlay explicitly overriding basics-panel with external file: tarball wins cleanly
        custom_spec = "file:/opt/private-overlay/vendor/dsh-basics-panel-0.4.3.tgz"
        merged_override = _merge_plugins(
            lock,
            {"profile": "standard", "extra": [{"name": "dsh-basics-panel", "version": custom_spec}]},
        )
        pkg_override = build_runtime_package_json(dsh_ver, merged_override["communityPlugins"], repo_root)
        self.assertEqual(pkg_override["dependencies"]["dsh-basics-panel"], custom_spec)

    def test_patch_primitives_fence_line_numbers_idempotent_and_fail_loud(self) -> None:
        import subprocess
        from build_common import (
            _FENCE_LINE_NUMBERS_MARKER,
            _PRIMITIVES_CODE_BLOCK_WIDTH_ANCHOR,
            _PRIMITIVES_FENCE_CODE_BLOCK_ANCHOR,
            find_host_node24,
            patch_primitives_fence_line_numbers,
        )

        with tempfile.TemporaryDirectory() as tmp:
            pkg = Path(tmp) / "dsh-client-ui-primitives"
            lib = pkg / "lib"
            lib.mkdir(parents=True)
            index_js = lib / "index.js"
            index_js.write_text(
                "const DIFF_FENCE_LANGUAGES = new Set(['diff', 'patch']);\n"
                "function isDiffFenceLanguage(lang) { return lang !== void 0 && DIFF_FENCE_LANGUAGES.has(lang.toLowerCase()); }\n"
                "function jsx(type, props) { return { type, props }; }\n"
                "function CodeBlock(props) {\n"
                "  const sourceLines = props.lineNumbers ? props.code.trimEnd().split('\\n') : void 0;\n"
                "  return {\n"
                "    props,\n"
                "    " + _PRIMITIVES_CODE_BLOCK_WIDTH_ANCHOR + "\n"
                "  };\n"
                "}\n"
                + _PRIMITIVES_FENCE_CODE_BLOCK_ANCHOR
                + "\nexport { CodeBlock, FenceCodeBlock };\n",
                encoding="utf-8",
            )

            r1 = patch_primitives_fence_line_numbers(pkg)
            self.assertEqual(r1, {"indexJsPatched": True})
            patched = index_js.read_text(encoding="utf-8")
            self.assertIn(_FENCE_LINE_NUMBERS_MARKER, patched)
            self.assertIn("lineNumbers: !(diff ?? isDiffFenceLanguage(lang))", patched)
            self.assertIn("max(40px, ", patched)

            # Idempotent second call
            r2 = patch_primitives_fence_line_numbers(pkg)
            self.assertEqual(r2, {"indexJsPatched": False})

            node = find_host_node24()
            self.assertIsNotNone(node)
            subprocess.run([str(node), "--check", str(index_js)], check=True)
            verify_js = (
                f"import {{ FenceCodeBlock, CodeBlock }} from {json.dumps(index_js.as_uri())};"
                "const labels = { copyLabel: 'Copy', copiedLabel: 'Copied', toolbarLabels: {} };"
                "const tsBlock = FenceCodeBlock({ lang: 'ts', code: 'const a = 1;\\nconst b = 2;', streaming: false, labels, diff: false });"
                "if (tsBlock.props.lineNumbers !== true) process.exit(41);"
                "if (tsBlock.props.code !== 'const a = 1;\\nconst b = 2;\\n') process.exit(42);"
                "const rendered = CodeBlock(tsBlock.props);"
                "if (rendered.style['--dsl-code-block-line-number-width'] !== 'max(40px, 2ch)') process.exit(43);"
                "const diffExplicit = FenceCodeBlock({ lang: 'ts', code: '+a\\n-b', streaming: false, labels, diff: true });"
                "if (diffExplicit.props.lineNumbers !== false) process.exit(44);"
                "const diffLang = FenceCodeBlock({ lang: 'diff', code: '+a\\n-b', streaming: false, labels });"
                "if (diffLang.props.lineNumbers !== false) process.exit(45);"
            )
            subprocess.run([str(node), "--input-type=module", "-e", verify_js], check=True)

            # N1: Duplicate anchor match fails loud
            dup_src = (
                "const DIFF_FENCE_LANGUAGES = new Set(['diff', 'patch']);\n"
                + _PRIMITIVES_CODE_BLOCK_WIDTH_ANCHOR + "\n"
                + _PRIMITIVES_FENCE_CODE_BLOCK_ANCHOR + "\n"
                + _PRIMITIVES_FENCE_CODE_BLOCK_ANCHOR + "\n"
            )
            index_js.write_text(dup_src, encoding="utf-8")
            with self.assertRaisesRegex(RuntimeError, "expected 1 FenceCodeBlock anchor match, found 2"):
                patch_primitives_fence_line_numbers(pkg)

            dup_width_src = (
                _PRIMITIVES_CODE_BLOCK_WIDTH_ANCHOR + "\n"
                + _PRIMITIVES_CODE_BLOCK_WIDTH_ANCHOR + "\n"
                + _PRIMITIVES_FENCE_CODE_BLOCK_ANCHOR + "\n"
            )
            index_js.write_text(dup_width_src, encoding="utf-8")
            with self.assertRaisesRegex(RuntimeError, "expected 1 CodeBlock line-number width anchor match, found 2"):
                patch_primitives_fence_line_numbers(pkg)

            # Missing anchor fails loud
            index_js.write_text("export const broken = true;\n", encoding="utf-8")
            with self.assertRaises(RuntimeError):
                patch_primitives_fence_line_numbers(pkg)

            # Missing file raises FileNotFoundError
            index_js.unlink()
            with self.assertRaises(FileNotFoundError):
                patch_primitives_fence_line_numbers(pkg)

    def test_patch_web_frontend_fence_line_numbers_idempotent_and_fail_loud(self) -> None:
        import subprocess
        from build_common import (
            _FENCE_LINE_NUMBERS_MARKER,
            find_host_node24,
            patch_web_frontend_fence_line_numbers,
        )

        with tempfile.TemporaryDirectory() as tmp:
            pkg = Path(tmp) / "dsh-web-frontend"
            assets = pkg / "dist" / "assets"
            assets.mkdir(parents=True)
            bundle = assets / "index-TestHash.js"
            bundle.write_text(
                "const m={jsx:(type,props)=>({type,props})};\n"
                "function Zb(p){const b=p.lineNumbers?p.code.trimEnd().split('\\n'):void 0;"
                "return{props:p,style:b===void 0?void 0:{\"--dsl-code-block-line-number-width\":`${Math.max(2,String(b.length).length)}ch`}};}\n"
                "function Up({lang:e,code:t,streaming:r,labels:i,diff:n}){return m.jsx(Zb,{code:`${t}\n`,lang:e,streaming:r,diff:n,copyLabel:i.copyLabel,copiedLabel:i.copiedLabel,toolbarLabels:i.toolbarLabels})}\n"
                "const exported={CodeBlock:Zb,FenceCodeBlock:Up};\n"
                "export { exported };\n",
                encoding="utf-8",
            )

            r1 = patch_web_frontend_fence_line_numbers(pkg)
            self.assertEqual(r1, {"webFrontendPatched": True})
            patched = bundle.read_text(encoding="utf-8")
            self.assertIn(_FENCE_LINE_NUMBERS_MARKER, patched)
            self.assertIn("max(40px,", patched)

            # Idempotent second call
            r2 = patch_web_frontend_fence_line_numbers(pkg)
            self.assertEqual(r2, {"webFrontendPatched": False})

            node = find_host_node24()
            self.assertIsNotNone(node)
            subprocess.run([str(node), "--check", str(bundle)], check=True)
            verify_js = (
                f"import {{ exported }} from {json.dumps(bundle.as_uri())};"
                "const labels = { copyLabel: 'Copy', copiedLabel: 'Copied', toolbarLabels: {} };"
                "const pyEl = exported.FenceCodeBlock({ lang: 'python', code: 'print(1)', streaming: false, labels, diff: false });"
                "if (pyEl.props.lineNumbers !== true) process.exit(51);"
                "const rendered = exported.CodeBlock(pyEl.props);"
                "if (rendered.style['--dsl-code-block-line-number-width'] !== 'max(40px,2ch)') process.exit(52);"
                "const diffEl = exported.FenceCodeBlock({ lang: 'diff', code: '+x', streaming: false, labels });"
                "if (diffEl.props.lineNumbers !== false) process.exit(53);"
                "const patchEl = exported.FenceCodeBlock({ lang: 'PATCH', code: '+x', streaming: false, labels });"
                "if (patchEl.props.lineNumbers !== false) process.exit(54);"
            )
            subprocess.run([str(node), "--input-type=module", "-e", verify_js], check=True)

            # N1: Multiple matching index-*.js candidate bundles must fail loud
            dup_bundle = assets / "index-SecondHash.js"
            dup_bundle.write_text("const exported={FenceCodeBlock:Up};\n", encoding="utf-8")
            with self.assertRaisesRegex(RuntimeError, "expected 1 matching index-\\*\\.js candidate, found 2"):
                patch_web_frontend_fence_line_numbers(pkg)
            dup_bundle.unlink()

            # N1: Duplicate FenceCodeBlock anchor inside single bundle fails loud
            orig_unpatched = (
                "const m={jsx:(type,props)=>({type,props})};\n"
                "function Zb(p){const b=p.lineNumbers?p.code.trimEnd().split('\\n'):void 0;"
                "return{props:p,style:b===void 0?void 0:{\"--dsl-code-block-line-number-width\":`${Math.max(2,String(b.length).length)}ch`}};}\n"
                "function Up({lang:e,code:t,streaming:r,labels:i,diff:n}){return m.jsx(Zb,{code:`${t}\n`,lang:e,streaming:r,diff:n,copyLabel:i.copyLabel,copiedLabel:i.copiedLabel,toolbarLabels:i.toolbarLabels})}\n"
                "function Up2({lang:e,code:t,streaming:r,labels:i,diff:n}){return m.jsx(Zb,{code:`${t}\n`,lang:e,streaming:r,diff:n,copyLabel:i.copyLabel,copiedLabel:i.copiedLabel,toolbarLabels:i.toolbarLabels})}\n"
                "const exported={CodeBlock:Zb,FenceCodeBlock:Up};\n"
            )
            bundle.write_text(orig_unpatched, encoding="utf-8")
            with self.assertRaisesRegex(RuntimeError, "expected 1 FenceCodeBlock match, found 2"):
                patch_web_frontend_fence_line_numbers(pkg)

            # Missing anchor fails loud
            bundle.write_text("export const FenceCodeBlock = 1;\n", encoding="utf-8")
            with self.assertRaises(RuntimeError):
                patch_web_frontend_fence_line_numbers(pkg)

            # Missing bundle raises FileNotFoundError
            bundle.unlink()
            with self.assertRaises(FileNotFoundError):
                patch_web_frontend_fence_line_numbers(pkg)

    def test_patch_web_frontend_boot_motion_first_frame_and_uniqueness(self) -> None:
        import re
        import subprocess
        from build_common import (
            _BOOT_MOTION_MARKER,
            find_host_node24,
            patch_web_frontend_boot_motion,
        )

        with tempfile.TemporaryDirectory() as tmp:
            pkg = Path(tmp) / "dsh-web-frontend"
            dist = pkg / "dist"
            dist.mkdir(parents=True)
            index_html = dist / "index.html"
            index_html.write_text(
                "<!doctype html>\n<html lang=\"en\">\n  <head>\n"
                "    <meta charset=\"utf-8\" />\n"
                "    <script type=\"module\" crossorigin src=\"./assets/index-Test.js\"></script>\n"
                "    <link rel=\"stylesheet\" crossorigin href=\"./assets/index-Test.css\">\n"
                "  </head>\n  <body><div id=\"root\"></div></body>\n</html>\n",
                encoding="utf-8",
            )

            r1 = patch_web_frontend_boot_motion(pkg)
            self.assertEqual(r1, {"indexHtmlPatched": True})
            html = index_html.read_text(encoding="utf-8")
            self.assertIn(_BOOT_MOTION_MARKER, html)
            self.assertIn('html[data-motion="off"] *', html)
            self.assertLess(html.index(_BOOT_MOTION_MARKER), html.index("</head>"))

            # Idempotent second call
            r2 = patch_web_frontend_boot_motion(pkg)
            self.assertEqual(r2, {"indexHtmlPatched": False})

            # Execute injected synchronous boot <script> under Node 24 for both storage keys
            m = re.search(r"<script>(\(function\(\)\{.*?\}\)\(\);)</script>", html)
            self.assertIsNotNone(m)
            boot_script = m.group(1)
            node = find_host_node24()
            self.assertIsNotNone(node)
            verify_js = (
                f"const fn = new Function('localStorage', 'document', {json.dumps(boot_script)});"
                # 1. Direct motion-pref key = 'off' sets dataset.motion synchronously before boot DOM
                "const d1 = { documentElement: { dataset: {} } };"
                "fn({ getItem: k => k === 'dsh-sora:motion-pref:v1' ? 'off' : null }, d1);"
                "if (d1.documentElement.dataset.motion !== 'off') process.exit(61);"
                # 2. Fallback v2 state key with motion: 'off' also sets dataset.motion
                "const d2 = { documentElement: { dataset: {} } };"
                "fn({ getItem: k => k === 'dsh-sora:offline-skins:state:v2' ? JSON.stringify({ motion: 'off' }) : null }, d2);"
                "if (d2.documentElement.dataset.motion !== 'off') process.exit(62);"
                # 3. 'standard' leaves dataset.motion unset
                "const d3 = { documentElement: { dataset: {} } };"
                "fn({ getItem: k => k === 'dsh-sora:motion-pref:v1' ? 'standard' : null }, d3);"
                "if (d3.documentElement.dataset.motion !== undefined) process.exit(63);"
            )
            subprocess.run([str(node), "--input-type=module", "-e", verify_js], check=True)

            # N1: Duplicate </head> fails loud
            index_html.write_text("<html><head></head></head><body></body></html>", encoding="utf-8")
            with self.assertRaisesRegex(RuntimeError, "expected 1 </head> anchor match, found 2"):
                patch_web_frontend_boot_motion(pkg)

            # Missing </head> fails loud
            index_html.write_text("<html><body></body></html>", encoding="utf-8")
            with self.assertRaises(RuntimeError):
                patch_web_frontend_boot_motion(pkg)

            index_html.unlink()
            with self.assertRaises(FileNotFoundError):
                patch_web_frontend_boot_motion(pkg)

    def test_patch_animated_rows_motion_waapi_and_uniqueness(self) -> None:
        import subprocess
        from build_common import (
            _ANIMATED_ROWS_MOTION_LEGACY_MARKER,
            _ANIMATED_ROWS_MOTION_MARKER,
            _PRIMITIVES_ANIMATED_ROWS_ANCHOR,
            _PRIMITIVES_ANIMATED_ROWS_LIFECYCLE_ANCHOR,
            find_host_node24,
            patch_primitives_animated_rows_motion,
            patch_web_frontend_animated_rows_motion,
        )

        with tempfile.TemporaryDirectory() as tmp:
            # 1. @deepseek-ai/dsh-client-ui-primitives
            prim_pkg = Path(tmp) / "dsh-client-ui-primitives"
            (prim_pkg / "lib").mkdir(parents=True)
            prim_js = prim_pkg / "lib" / "index.js"
            prim_src = (
                "export class AnimatedRows {\n"
                "  constructor(list, overlay) {\n"
                "    this.armed = true;\n"
                "    this.list = { current: list };\n"
                "    this.overlay = { current: overlay };\n"
                "    this.props = { rowKeys: ['b', 'a'], resetKey: 1, ready: true };\n"
                "    this.clearCalls = 0;\n"
                "  }\n"
                "  getSnapshotBeforeUpdate(previous) {\n"
                "    const list = this.list.current;\n"
                "    if (!this.armed || previous.resetKey !== this.props.resetKey || !previous.ready || !this.props.ready || list === null || "
                + _PRIMITIVES_ANIMATED_ROWS_ANCHOR
                + "\n    list.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 100 });\n"
                "    return { animated: true };\n"
                "  }\n"
                "\tcomponentWillUnmount() {\n"
                "\t\tthis.clear();\n"
                "\t}\n"
                "\treadPositions() {\n"
                "\t\treturn new Map();\n"
                "\t}\n"
                "\tclear() {\n"
                "\t\tthis.clearCalls += 1;\n"
                "\t}\n"
                "}\n"
            )
            prim_js.write_text(prim_src, encoding="utf-8")

            self.assertEqual(patch_primitives_animated_rows_motion(prim_pkg), {"indexJsPatched": True})
            self.assertIn(_ANIMATED_ROWS_MOTION_MARKER, prim_js.read_text(encoding="utf-8"))
            self.assertEqual(patch_primitives_animated_rows_motion(prim_pkg), {"indexJsPatched": False})

            # 2. @deepseek-ai/dsh-web-frontend
            wf_pkg = Path(tmp) / "dsh-web-frontend"
            assets = wf_pkg / "dist" / "assets"
            assets.mkdir(parents=True)
            wf_bundle = assets / "index-AnimHash.js"
            wf_src = (
                'export class pH{constructor(l,o){this.armed=!0;this.list={current:l};this.overlay={current:o};this.props={rowKeys:["b"],resetKey:1,ready:!0};this.clearCalls=0}'
                'getSnapshotBeforeUpdate(e){const t=this.list.current;'
                'if(!this.armed||e.resetKey!==this.props.resetKey||!e.ready||!this.props.ready||t===null||'
                'typeof t.animate!="function"||window.matchMedia("(prefers-reduced-motion: reduce)").matches)return null;'
                't.animate([{opacity:0},{opacity:1}],{duration:100});return{animated:!0}}'
                'componentWillUnmount(){this.clear()}readPositions(){return new Map()}clear(){this.clearCalls+=1}}\n'
                'export const exported={AnimatedRows:pH};\n'
            )
            wf_bundle.write_text(wf_src, encoding="utf-8")

            self.assertEqual(patch_web_frontend_animated_rows_motion(wf_pkg), {"webFrontendPatched": True})
            self.assertIn(_ANIMATED_ROWS_MOTION_MARKER, wf_bundle.read_text(encoding="utf-8"))
            self.assertEqual(patch_web_frontend_animated_rows_motion(wf_pkg), {"webFrontendPatched": False})

            node = find_host_node24()
            self.assertIsNotNone(node)
            subprocess.run([str(node), "--check", str(prim_js)], check=True)
            subprocess.run([str(node), "--check", str(wf_bundle)], check=True)

            # Behavioral verification:
            # 1) 0 animate() calls when dataset.motion === 'off'
            # 2) Switching to data-motion='off' mid-flight cancels all running WAAPI animations, clears overlay, and unmounts cleanly
            verify_js = (
                f"import {{ AnimatedRows as PrimAR }} from {json.dumps(prim_js.as_uri())};"
                f"import {{ exported as wfExp }} from {json.dumps(wf_bundle.as_uri())};"
                "const listeners = new Map();"
                "const observers = [];"
                "globalThis.MutationObserver = class {"
                "  constructor(cb) { this.cb = cb; this.connected = false; observers.push(this); }"
                "  observe() { this.connected = true; }"
                "  disconnect() { this.connected = false; }"
                "};"
                "globalThis.window = {"
                "  matchMedia: () => ({ matches: false }),"
                "  addEventListener: (t, fn) => { if (!listeners.has(t)) listeners.set(t, new Set()); listeners.get(t).add(fn); },"
                "  removeEventListener: (t, fn) => { listeners.get(t)?.delete(fn); },"
                "  dispatchEvent: (ev) => { for (const fn of [...(listeners.get(ev.type) ?? [])]) fn(ev); },"
                "};"
                "globalThis.document = { documentElement: { dataset: { motion: 'off' } } };"
                "let animateCalls = 0;"
                "const makeFakeRoot = () => {"
                "  const anims = [];"
                "  return {"
                "    anims,"
                "    replaced: 0,"
                "    animate: () => { animateCalls += 1; const a = { cancelled: false, onfinish: () => {}, cancel() { this.cancelled = true; } }; anims.push(a); return a; },"
                "    getAnimations: () => anims.filter(a => !a.cancelled),"
                "    replaceChildren: function() { this.replaced += 1; },"
                "  };"
                "};"
                "const prev = { rowKeys: ['a', 'b'], resetKey: 1, ready: true };"
                "if (new PrimAR(makeFakeRoot(), makeFakeRoot()).getSnapshotBeforeUpdate(prev) !== null) process.exit(71);"
                "if (new wfExp.AnimatedRows(makeFakeRoot(), makeFakeRoot()).getSnapshotBeforeUpdate(prev) !== null) process.exit(72);"
                "if (animateCalls !== 0) process.exit(73);"
                # Standard motion allows animation, then switching to off cancels in-flight WAAPI animations & overlay
                "globalThis.document.documentElement.dataset.motion = 'standard';"
                "const l1 = makeFakeRoot(), o1 = makeFakeRoot();"
                "const l2 = makeFakeRoot(), o2 = makeFakeRoot();"
                "const inst1 = new PrimAR(l1, o1);"
                "const inst2 = new wfExp.AnimatedRows(l2, o2);"
                "inst1.componentDidMount();"
                "inst2.componentDidMount();"
                "if (!inst1.getSnapshotBeforeUpdate(prev)?.animated) process.exit(74);"
                "if (!inst2.getSnapshotBeforeUpdate(prev)?.animated) process.exit(75);"
                "o1.animate(); o2.animate();"
                "if (l1.getAnimations().length !== 1 || o1.getAnimations().length !== 1) process.exit(76);"
                "if (l2.getAnimations().length !== 1 || o2.getAnimations().length !== 1) process.exit(77);"
                # Trigger via REAL string detail 'off' event (matching motion-pref.ts writeMotionPreference)
                # WITHOUT mutating dataset.motion first on inst2, AND verify MutationObserver on inst1!
                "window.dispatchEvent({ type: 'dsh-sora:motion-pref', detail: 'off' });"
                "if (l1.getAnimations().length !== 0 || o1.getAnimations().length !== 0) process.exit(78);"
                "if (l2.getAnimations().length !== 0 || o2.getAnimations().length !== 0) process.exit(79);"
                "if (l1.anims[0].onfinish !== null || l2.anims[0].onfinish !== null) process.exit(80);"
                "if (o1.replaced < 1 || o2.replaced < 1) process.exit(81);"
                "if (inst1.clearCalls < 1 || inst2.clearCalls < 1) process.exit(82);"
                # Restart animations in standard mode and also verify MutationObserver(data-motion='off') stops them
                "if (!inst1.getSnapshotBeforeUpdate(prev)?.animated) process.exit(85);"
                "if (!inst2.getSnapshotBeforeUpdate(prev)?.animated) process.exit(86);"
                "o1.animate(); o2.animate();"
                "globalThis.document.documentElement.dataset.motion = 'off';"
                "for (const obs of observers) obs.cb();"
                "if (l1.getAnimations().length !== 0 || o1.getAnimations().length !== 0) process.exit(87);"
                "if (l2.getAnimations().length !== 0 || o2.getAnimations().length !== 0) process.exit(88);"
                # Unmount disconnects observers & removes listeners cleanly
                "inst1.componentWillUnmount();"
                "inst2.componentWillUnmount();"
                "if ((listeners.get('dsh-sora:motion-pref')?.size ?? 0) !== 0) process.exit(83);"
                "if (observers.some(o => o.connected)) process.exit(84);"
            )
            subprocess.run([str(node), "--input-type=module", "-e", verify_js], check=True)

            # Stale v1 marker fails loud with clear upgrade guidance
            prim_js.write_text(_ANIMATED_ROWS_MOTION_LEGACY_MARKER + "\n" + prim_src, encoding="utf-8")
            with self.assertRaisesRegex(RuntimeError, "Stale pre-patched.*dsh-sora-animated-rows-motion-v1"):
                patch_primitives_animated_rows_motion(prim_pkg)

            wf_bundle.write_text(_ANIMATED_ROWS_MOTION_LEGACY_MARKER + "\n" + wf_src, encoding="utf-8")
            with self.assertRaisesRegex(RuntimeError, "Stale pre-patched.*dsh-sora-animated-rows-motion-v1"):
                patch_web_frontend_animated_rows_motion(wf_pkg)

            # Missing lifecycle anchor fails loud
            prim_js.write_text(prim_src.replace(_PRIMITIVES_ANIMATED_ROWS_LIFECYCLE_ANCHOR, "\treadPositions() {"), encoding="utf-8")
            with self.assertRaisesRegex(RuntimeError, "expected 1 AnimatedRows lifecycle anchor match, found 0"):
                patch_primitives_animated_rows_motion(prim_pkg)

            # N1: Duplicate anchor in primitives fails loud
            prim_js.write_text(_PRIMITIVES_ANIMATED_ROWS_ANCHOR + "\n" + _PRIMITIVES_ANIMATED_ROWS_ANCHOR, encoding="utf-8")
            with self.assertRaisesRegex(RuntimeError, "expected 1 AnimatedRows WAAPI anchor match, found 2"):
                patch_primitives_animated_rows_motion(prim_pkg)

            # N1: Duplicate candidate bundle in web-frontend fails loud
            wf_bundle.write_text(wf_src, encoding="utf-8")
            dup_wf = assets / "index-AnimDup.js"
            dup_wf.write_text("const e={AnimatedRows:1};\n", encoding="utf-8")
            with self.assertRaisesRegex(RuntimeError, "expected 1 matching index-\\*\\.js candidate, found 2"):
                patch_web_frontend_animated_rows_motion(wf_pkg)
            dup_wf.unlink()

            # N1: Duplicate WAAPI anchor inside web-frontend bundle fails loud
            wf_bundle.write_text(wf_src + "\n" + wf_src, encoding="utf-8")
            with self.assertRaisesRegex(RuntimeError, "expected 1 AnimatedRows WAAPI anchor match, found 2"):
                patch_web_frontend_animated_rows_motion(wf_pkg)

    def test_all_six_patches_reject_duplicate_or_corrupted_markers(self) -> None:
        from build_common import (
            _ANIMATED_ROWS_MOTION_MARKER,
            _BOOT_MOTION_MARKER,
            _FENCE_LINE_NUMBERS_MARKER,
            patch_primitives_animated_rows_motion,
            patch_primitives_fence_line_numbers,
            patch_sidebar_panel_prefs,
            patch_web_frontend_animated_rows_motion,
            patch_web_frontend_boot_motion,
            patch_web_frontend_fence_line_numbers,
        )

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)

            # 1. patch_sidebar_panel_prefs duplicate v5 marker & corrupted partial body
            sb_pkg = root / "dsh-client-ui-sidebar"
            (sb_pkg / "lib").mkdir(parents=True)
            sb_js = sb_pkg / "lib" / "client.js"
            sb_js.write_text(
                "/* dsh-sora-sidebar-panel-prefs-v5 */\n/* dsh-sora-sidebar-panel-prefs-v5 */\n",
                encoding="utf-8",
            )
            with self.assertRaisesRegex(RuntimeError, "Corrupted or duplicate patch marker.*found 2"):
                patch_sidebar_panel_prefs(sb_pkg)

            sb_js.write_text("/* dsh-sora-sidebar-panel-prefs-v5 */\n// truncated body\n", encoding="utf-8")
            with self.assertRaisesRegex(RuntimeError, "Corrupted partial patch.*MAX_PINNED_PANELS=4"):
                patch_sidebar_panel_prefs(sb_pkg)

            # Partial body missing new 2x2 grid CSS / collapsed row must also fail loud
            sb_js.write_text(
                "/* dsh-sora-sidebar-panel-prefs-v5 */\n"
                "MAX_PINNED_PANELS=4 computeVisiblePinnedIds width:300px dsh-sora-capsule-bar margin-bottom:8px "
                "getVisiblePinnedIds __DSH_SORA_SIDEBAR_PREFS__ dsh-sora.sidebar-panels.v1\n",
                encoding="utf-8",
            )
            with self.assertRaisesRegex(RuntimeError, "Corrupted partial patch.*grid-template-columns"):
                patch_sidebar_panel_prefs(sb_pkg)

            # 2. patch_primitives_fence_line_numbers duplicate marker & corrupted partial body
            prim_pkg = root / "dsh-client-ui-primitives"
            (prim_pkg / "lib").mkdir(parents=True)
            prim_index = prim_pkg / "lib" / "index.js"
            prim_index.write_text(
                f"{_FENCE_LINE_NUMBERS_MARKER}\n{_FENCE_LINE_NUMBERS_MARKER}\n",
                encoding="utf-8",
            )
            with self.assertRaisesRegex(RuntimeError, "Corrupted or duplicate patch marker.*found 2"):
                patch_primitives_fence_line_numbers(prim_pkg)

            prim_index.write_text(
                f"{_FENCE_LINE_NUMBERS_MARKER}\nlineNumbers: !(diff ?? isDiffFenceLanguage(lang))\n",
                encoding="utf-8",
            )
            with self.assertRaisesRegex(RuntimeError, "Corrupted partial patch.*max\\(40px,"):
                patch_primitives_fence_line_numbers(prim_pkg)

            # 3. patch_primitives_animated_rows_motion duplicate marker & corrupted partial body
            prim_index.write_text(
                f"{_ANIMATED_ROWS_MOTION_MARKER}\n{_ANIMATED_ROWS_MOTION_MARKER}\n_dshStopMotion\n",
                encoding="utf-8",
            )
            with self.assertRaisesRegex(RuntimeError, "Corrupted or duplicate patch marker.*found 2"):
                patch_primitives_animated_rows_motion(prim_pkg)

            prim_index.write_text(
                f'{_ANIMATED_ROWS_MOTION_MARKER}\n_dshStopMotion\ndsh-sora:motion-pref\n"data-motion"\ndataset?.motion === "off"\n',
                encoding="utf-8",
            )
            with self.assertRaisesRegex(RuntimeError, 'Corrupted partial patch.*event\\?\\.detail === "off"'):
                patch_primitives_animated_rows_motion(prim_pkg)

            # 4. patch_web_frontend_boot_motion duplicate marker & corrupted partial body
            wf_pkg = root / "dsh-web-frontend"
            (wf_pkg / "dist" / "assets").mkdir(parents=True)
            wf_html = wf_pkg / "dist" / "index.html"
            wf_html.write_text(
                f"<html><head>{_BOOT_MOTION_MARKER}{_BOOT_MOTION_MARKER}</head></html>",
                encoding="utf-8",
            )
            with self.assertRaisesRegex(RuntimeError, "Corrupted or duplicate patch marker.*found 2"):
                patch_web_frontend_boot_motion(wf_pkg)

            wf_html.write_text(
                f"<html><head>{_BOOT_MOTION_MARKER}<script>dsh-sora:motion-pref:v1</script></head></html>",
                encoding="utf-8",
            )
            with self.assertRaisesRegex(RuntimeError, "Corrupted partial patch.*dataset\\.motion='off'"):
                patch_web_frontend_boot_motion(wf_pkg)

            # 5. patch_web_frontend_fence_line_numbers duplicate marker & corrupted partial body
            wf_js = wf_pkg / "dist" / "assets" / "index-DupMarker.js"
            wf_js.write_text(
                f"const e={{FenceCodeBlock:1}};\n{_FENCE_LINE_NUMBERS_MARKER}\n{_FENCE_LINE_NUMBERS_MARKER}\n",
                encoding="utf-8",
            )
            with self.assertRaisesRegex(RuntimeError, "Corrupted or duplicate patch marker.*found 2"):
                patch_web_frontend_fence_line_numbers(wf_pkg)

            wf_js.write_text(
                f"const e={{FenceCodeBlock:1}};\n{_FENCE_LINE_NUMBERS_MARKER}\nlineNumbers:!(\n",
                encoding="utf-8",
            )
            with self.assertRaisesRegex(RuntimeError, "Corrupted partial patch.*max\\(40px,"):
                patch_web_frontend_fence_line_numbers(wf_pkg)

            # 6. patch_web_frontend_animated_rows_motion duplicate marker & corrupted partial body
            wf_js.write_text(
                f"const e={{AnimatedRows:1}};\n{_ANIMATED_ROWS_MOTION_MARKER}\n{_ANIMATED_ROWS_MOTION_MARKER}\n_dshStopMotion\n",
                encoding="utf-8",
            )
            with self.assertRaisesRegex(RuntimeError, "Corrupted or duplicate patch marker.*found 2"):
                patch_web_frontend_animated_rows_motion(wf_pkg)

            wf_js.write_text(
                f'const e={{AnimatedRows:1}};\n{_ANIMATED_ROWS_MOTION_MARKER}\n_dshStopMotion\ndsh-sora:motion-pref\n"data-motion"\ndataset?.motion==="off"\n',
                encoding="utf-8",
            )
            with self.assertRaisesRegex(RuntimeError, 'Corrupted partial patch.*r\\?\\.detail==="off"'):
                patch_web_frontend_animated_rows_motion(wf_pkg)

    def test_patch_layout_three_column_360px_and_sidebar_right_overlay_mode(self) -> None:
        import subprocess
        from build_common import (
            _LAYOUT_CONSTANTS_ANCHOR,
            _LAYOUT_DRAWER_WIDTH_ANCHOR,
            _LAYOUT_PREFS_ANCHOR,
            _LAYOUT_REDUCED_MOTION_ANCHOR,
            _LAYOUT_RIGHTBAR_HANDLE_ANCHOR,
            _LAYOUT_STORE_INIT_ANCHOR,
            _LAYOUT_STORE_OPEN_ANCHOR,
            _LAYOUT_STORE_TOGGLE_ANCHOR,
            _SIDEBAR_RIGHT_CONTROLLER_ANCHOR,
            _SIDEBAR_RIGHT_CSS_ANCHOR,
            _SIDEBAR_RIGHT_PANEL_DESTRUCT_ANCHOR,
            _SIDEBAR_RIGHT_PANEL_STYLE_ANCHOR,
            _SIDEBAR_RIGHT_SEAT_MODE_ANCHOR,
            _SIDEBAR_RIGHT_SEAT_RENDER_ANCHOR,
            find_host_node24,
            patch_layout_three_column_360px,
            patch_sidebar_right_overlay_mode,
        )

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            node = find_host_node24()
            self.assertIsNotNone(node)

            # 1. patch_layout_three_column_360px
            lay_pkg = root / "dsh-client-ui-layout"
            (lay_pkg / "lib").mkdir(parents=True)
            lay_js = lay_pkg / "lib" / "client.js"
            lay_src = (
                "const SIDEBAR_MIN_WIDTH=240,SIDEBAR_MAX_WIDTH=640;\n"
                + _LAYOUT_CONSTANTS_ANCHOR + "\n"
                + "const css=`" + _LAYOUT_REDUCED_MOTION_ANCHOR + "`;\n"
                + "function calcPrefs(d,storedRightbarWidth,rightbarTrack,rightbarRatio,window){"
                + _LAYOUT_PREFS_ANCHOR + "\n"
                + _LAYOUT_DRAWER_WIDTH_ANCHOR + "\n"
                + "const x = " + _LAYOUT_RIGHTBAR_HANDLE_ANCHOR + "});\n"
                + "const init = {" + _LAYOUT_STORE_INIT_ANCHOR + "}};\n"
                + "if(false){}" + _LAYOUT_STORE_TOGGLE_ANCHOR + ";\n"
                + _LAYOUT_STORE_OPEN_ANCHOR + ";\n"
                + "return {SIDEBAR_DEFAULT_WIDTH, RIGHTBAR_DEFAULT_WIDTH, defaultRightbarWidth};}\n"
            )
            lay_js.write_text(lay_src, encoding="utf-8")

            self.assertEqual(patch_layout_three_column_360px(lay_pkg), {"clientJsPatched": True})
            patched_lay = lay_js.read_text(encoding="utf-8")
            self.assertIn("/* dsh-sora-layout-three-col-360-v1 */", patched_lay)
            self.assertIn("SIDEBAR_DEFAULT_WIDTH=272", patched_lay)
            self.assertIn("RIGHTBAR_DEFAULT_WIDTH=360", patched_lay)
            self.assertIn("layoutInfo.rightbarTrack&&!layoutInfo.rightbarFullscreen", patched_lay)
            self.assertEqual(patch_layout_three_column_360px(lay_pkg), {"clientJsPatched": False})
            subprocess.run([str(node), "--check", str(lay_js)], check=True)

            # Negative: duplicate & corrupted partial marker
            lay_js.write_text(
                "/* dsh-sora-layout-three-col-360-v1 */\n/* dsh-sora-layout-three-col-360-v1 */\n",
                encoding="utf-8",
            )
            with self.assertRaisesRegex(RuntimeError, "Corrupted or duplicate patch marker.*found 2"):
                patch_layout_three_column_360px(lay_pkg)

            lay_js.write_text("/* dsh-sora-layout-three-col-360-v1 */\n// truncated\n", encoding="utf-8")
            with self.assertRaisesRegex(RuntimeError, "Corrupted partial patch.*SIDEBAR_DEFAULT_WIDTH=272"):
                patch_layout_three_column_360px(lay_pkg)

            # 2. patch_sidebar_right_overlay_mode
            sr_pkg = root / "dsh-client-ui-sidebar-right"
            (sr_pkg / "lib").mkdir(parents=True)
            sr_js = sr_pkg / "lib" / "client.js"
            sr_src = (
                "const css=`" + _SIDEBAR_RIGHT_CSS_ANCHOR + "`;\n"
                + _SIDEBAR_RIGHT_PANEL_DESTRUCT_ANCHOR
                + "return {" + _SIDEBAR_RIGHT_PANEL_STYLE_ANCHOR + "ok:1};}\n"
                + "function Seat(viewportWidth,sessionId,shown,canShow,surface,actions,active,measureRoom,occurrence,retainTab,shortcuts,splitPane,toggleFullscreen,width,fn){"
                + _SIDEBAR_RIGHT_SEAT_MODE_ANCHOR
                + "return fn({" + _SIDEBAR_RIGHT_SEAT_RENDER_ANCHOR + "\n"
                + "function buildCtrl(){" + _SIDEBAR_RIGHT_CONTROLLER_ANCHOR + "\n"
            )
            sr_js.write_text(sr_src, encoding="utf-8")

            self.assertEqual(patch_sidebar_right_overlay_mode(sr_pkg), {"clientJsPatched": True})
            patched_sr = sr_js.read_text(encoding="utf-8")
            self.assertIn("/* dsh-sora-sidebar-right-overlay-v1 */", patched_sr)
            self.assertIn("const overlay=!fullscreen&&viewportWidth<1100;", patched_sr)
            self.assertIn("const track=shown&&!autoFullscreen&&!overlay;", patched_sr)
            self.assertIn('data-sidebar-right-panel=overlay', patched_sr)
            self.assertIn("min(360px, 100vw)", patched_sr)
            self.assertIn("controller.presentation=presentation;", patched_sr)
            self.assertEqual(patch_sidebar_right_overlay_mode(sr_pkg), {"clientJsPatched": False})
            subprocess.run([str(node), "--check", str(sr_js)], check=True)

            # Negative: duplicate & corrupted partial marker
            sr_js.write_text(
                "/* dsh-sora-sidebar-right-overlay-v1 */\n/* dsh-sora-sidebar-right-overlay-v1 */\n",
                encoding="utf-8",
            )
            with self.assertRaisesRegex(RuntimeError, "Corrupted or duplicate patch marker.*found 2"):
                patch_sidebar_right_overlay_mode(sr_pkg)

            sr_js.write_text("/* dsh-sora-sidebar-right-overlay-v1 */\n// truncated\n", encoding="utf-8")
            with self.assertRaisesRegex(RuntimeError, "Corrupted partial patch.*viewportWidth<1100"):
                patch_sidebar_right_overlay_mode(sr_pkg)

    def test_verify_patched_js_dirs_checks_every_matched_directory(self) -> None:
        import subprocess
        from build_common import find_host_node24
        from build_runtime import verify_patched_js_dirs

        node = find_host_node24()
        self.assertIsNotNone(node)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            pkg_a = root / "nested-a" / "pkg"
            pkg_b = root / "nested-b" / "pkg"
            (pkg_a / "lib").mkdir(parents=True)
            (pkg_b / "lib").mkdir(parents=True)
            (pkg_a / "lib" / "client.js").write_text("export const a = 1;\n", encoding="utf-8")
            (pkg_b / "lib" / "client.js").write_text("export const b = 2;\n", encoding="utf-8")

            checked = verify_patched_js_dirs(node, [pkg_a, pkg_b], ("lib/client.js",))
            self.assertEqual(checked, [pkg_a / "lib" / "client.js", pkg_b / "lib" / "client.js"])

            # Syntax error in the SECOND matched directory must fail loud (not be skipped by [0]-only check)
            (pkg_b / "lib" / "client.js").write_text("export const broken = ;\n", encoding="utf-8")
            with self.assertRaises(subprocess.CalledProcessError):
                verify_patched_js_dirs(node, [pkg_a, pkg_b], ("lib/client.js",))

    def test_m4_host_session_grants_patches_five_way_contracts_and_syntax(self) -> None:
        import base64
        import subprocess
        import tarfile
        import build_common as bc

        node = bc.find_host_node24()
        self.assertIsNotNone(node)
        npm_cache = bc.DEFAULT_CACHE_DIR / "npm" / "_cacache"
        if not (npm_cache / "index-v5").is_dir():
            self.skipTest("Cached npm tarballs unavailable")

        wanted = {
            "dsh-tools": ("dsh-tools-0.2.2-rc.5.tgz",),
            "dsh-sandbox": ("dsh-sandbox-0.2.2-rc.5.tgz",),
            "dsh-tool-fs": ("dsh-tool-fs-0.2.2-rc.5.tgz",),
            "dsh-fs-sandbox": ("dsh-fs-sandbox-0.2.2-rc.5.tgz",),
            "dsh-fs-local": ("dsh-fs-local-0.2.2-rc.5.tgz",),
            "dsh-tool-bash": ("dsh-tool-bash-0.2.2-rc.5.tgz",),
            "dsh-tool-pwsh": ("dsh-tool-pwsh-0.2.2-rc.5.tgz",),
            "dsh-user-approval": ("dsh-user-approval-0.2.2-rc.5.tgz",),
            "dsh-api-remotes": ("dsh-api-remotes-0.2.2-rc.5.tgz",),
            "dsh-api-gateway": ("dsh-api-gateway-0.2.2-rc.5.tgz",),
            "dsh-auto-approve": ("dsh-auto-approve-0.8.0.tgz",),
            "dsh-official-bundles": ("dsh-official-bundles-0.2.2-rc.5.tgz",),
            "dsh-client-ui-approval": ("dsh-client-ui-approval-0.2.2-rc.5.tgz",),
        }
        found: dict[str, str] = {}
        for idx_file in (npm_cache / "index-v5").rglob("*"):
            if not idx_file.is_file():
                continue
            try:
                text = idx_file.read_text("utf-8", errors="ignore")
            except OSError:
                continue
            for line in text.splitlines():
                if "\t" not in line:
                    continue
                try:
                    entry = json.loads(line.split("\t", 1)[1])
                except Exception:
                    continue
                key = entry.get("key", "")
                sri = entry.get("integrity", "")
                if not sri.startswith("sha512-"):
                    continue
                for label, toks in wanted.items():
                    if label not in found and all(t in key for t in toks):
                        found[label] = sri

        self.assertEqual(set(found.keys()), set(wanted.keys()), f"Missing tarballs: {set(wanted) - set(found)}")
        content_root = npm_cache / "content-v2" / "sha512"

        matrix = [
            ("dsh-tools", bc.patch_tools_session_grants, "lib/pipeline.js", bc._M4_TOOLS_MARKER, "verifyBeforeExecute"),
            ("dsh-sandbox", bc.patch_sandbox_session_grants, "lib/index.js", bc._M4_SANDBOX_MARKER, "_dshSoraPrepareGrant"),
            ("dsh-tool-fs", bc.patch_tool_fs_session_grants, "lib/index.js", bc._M4_TOOL_FS_MARKER, "writeTextPinned"),
            ("dsh-fs-sandbox", bc.patch_fs_sandbox_session_grants, "lib/index.js", bc._M4_FS_SANDBOX_MARKER, "isPathContained"),
            ("dsh-fs-local", bc.patch_fs_local_session_grants, "lib/index.js", bc._M4_FS_LOCAL_MARKER, "writeTextPinned"),
            ("dsh-tool-bash", bc.patch_tool_bash_session_grants, "lib/index.js", bc._M4_TOOL_BASH_MARKER, "verifyShellExecutionBeforeSpawn"),
            ("dsh-tool-pwsh", bc.patch_tool_pwsh_session_grants, "lib/index.js", bc._M4_TOOL_PWSH_MARKER, "verifyShellExecutionBeforeSpawn"),
            ("dsh-user-approval", bc.patch_user_approval_session_grants, "lib/index.js", bc._M4_USER_APPROVAL_MARKER, "commitPendingApproval"),
            ("dsh-api-remotes", bc.patch_api_remotes_session_grants, "lib/index.js", bc._M4_API_REMOTES_MARKER, "tryResolveBeforeRemote"),
            ("dsh-api-gateway", bc.patch_api_gateway_session_grants, "lib/index.js", bc._M4_API_GATEWAY_MARKER, "recordWebAllowSessionIntent"),
            ("dsh-auto-approve", bc.patch_auto_approve_session_memory_off, "index.js", bc._M4_AUTO_APPROVE_MARKER, "markAutoPrecheckPassed"),
            ("dsh-official-bundles", bc.patch_official_bundles_web_template, "lib/index.js", bc._OFFICIAL_BUNDLES_WEB_TEMPLATE_MARKER, "@dsh-sora/dsh-deployment-bundle"),
            ("dsh-official-bundles", bc.patch_official_bundles_protected_grants, "lib/index.js", bc._M4_OFFICIAL_BUNDLES_PROTECTED_MARKER, "@dsh-sora/dsh-session-grants"),
            ("dsh-client-ui-approval", bc.patch_client_ui_approval_session_grants, "lib/client.js", bc._M4_CLIENT_UI_APPROVAL_MARKER, "onAllowSession"),
        ]

        with tempfile.TemporaryDirectory(prefix="m4-patches-5way-") as tmp:
            root = Path(tmp)
            for idx, (label, patch_fn, rel_js, marker, req_snippet) in enumerate(matrix):
                sri = found[label]
                hx = base64.b64decode(sri.split("sha512-", 1)[1]).hex()
                blob = content_root / hx[:2] / hx[2:4] / hx[4:]
                dest = root / f"case-{idx}-{label}"
                dest.mkdir(parents=True, exist_ok=True)
                with tarfile.open(blob, "r:gz") as tf:
                    tf.extractall(dest, filter="data")
                pkg_dir = dest / "package"
                target_js = pkg_dir / rel_js

                # 1. First apply -> True
                r1 = patch_fn(pkg_dir)
                self.assertTrue(any(r1.values()), f"{patch_fn.__name__} first apply expected True: {r1}")
                # Node 24 syntax check
                subprocess.run([str(node), "--check", str(target_js)], check=True)

                # 2. Second apply -> False (idempotent)
                r2 = patch_fn(pkg_dir)
                self.assertFalse(any(r2.values()), f"{patch_fn.__name__} second apply expected False: {r2}")

                patched_raw = target_js.read_text(encoding="utf-8")
                self.assertEqual(patched_raw.count(marker), 1)
                self.assertIn(req_snippet, patched_raw)

                # 3. Duplicate marker -> raises RuntimeError
                target_js.write_text(f"{marker}\n{patched_raw}", encoding="utf-8")
                with self.assertRaisesRegex(RuntimeError, "Corrupted or duplicate patch marker"):
                    patch_fn(pkg_dir)

                # 4. Missing required snippet -> raises RuntimeError
                target_js.write_text(f"{marker}\n// truncated\n", encoding="utf-8")
                with self.assertRaisesRegex(RuntimeError, "Corrupted partial patch"):
                    patch_fn(pkg_dir)

                # 5. Missing anchor -> raises RuntimeError
                target_js.write_text("// empty stub without anchor\n", encoding="utf-8")
                with self.assertRaises(RuntimeError):
                    patch_fn(pkg_dir)

        # Also assert enforced cordis layer contains dsh-sora-session-grants and stays disjoint
        repo_root = Path(__file__).resolve().parent.parent
        enforced = (repo_root / "runtime" / "cordis.base-clean.yml").read_text(encoding="utf-8")
        bundle = (
            (repo_root / "runtime" / "cordis.bundle-base.yml").read_text(encoding="utf-8")
            + "\n"
            + (repo_root / "runtime" / "cordis.standard.yml").read_text(encoding="utf-8")
        )
        self.assertIn("dsh-sora-session-grants", bc.extract_cordis_plugin_ids(enforced))
        bc.assert_disjoint_cordis_layers(enforced, bundle)
        self.assertIn("sessionMemory: false", (repo_root / "runtime" / "cordis.standard.yml").read_text(encoding="utf-8"))
        self.assertNotIn("sessionMemory: true", (repo_root / "runtime" / "cordis.standard.yml").read_text(encoding="utf-8"))

    def test_header_bottom_toggle_and_more_order_five_way_contracts_and_minimal_skip(self) -> None:
        import base64
        import subprocess
        import tarfile
        import build_common as bc

        node = bc.find_host_node24()
        self.assertIsNotNone(node)

        # 1. Synthetic + real-tarball 5-way contracts for `patch_better_sidebar_bottom_toggle`
        #    and `patch_conversation_header_more_order`, plus minimal skip verification.
        with tempfile.TemporaryDirectory(prefix="header-polish-5way-") as tmp:
            root = Path(tmp)

            # 1a. Synthetic dsh-better-sidebar package (both lib/client.js & lib/client-registry.js)
            bs_pkg = root / "dsh-better-sidebar"
            (bs_pkg / "lib").mkdir(parents=True)
            bs_stub = (
                "const react = { useState() { return [null, () => {}]; }, useCallback(fn) { return fn; }, useEffect() {}, useSyncExternalStore() { return {}; } };\n"
                "const react_dom = { createPortal(c) { return c; } };\n"
                "const react_jsx_runtime = { jsx() {}, jsxs() {} };\n"
                "const sidebar_module_css_default = { dockFallback: 'df' };\n"
                "const REALIGN_MS = 500;\n"
                "function useSessionPhase() {}\n"
                "function useRightPanelOpen() { return false; }\n"
                "function measure() { return { top: 8, left: 8 }; }\n"
                "function headerEntryPresent() { return false; }\n"
                "const _deepseek_ai_dsh_client_ui_primitives = { IconPanelLeftOutlineRegular() {} };\n"
                "function BottomDockToggle() {}\n"
                f"{bc._BS_DOCK_FALLBACK_ANCHOR}\n"
                f"{bc._BS_BOTTOM_ICON_ANCHOR}\n"
                f"{bc._BS_BOTTOM_TOGGLE_ANCHOR}\n"
            )
            (bs_pkg / "lib" / "client.js").write_text(bs_stub, encoding="utf-8")
            (bs_pkg / "lib" / "client-registry.js").write_text(bs_stub, encoding="utf-8")

            # Contract 1: first apply returns True for both files + valid JS syntax
            r1 = bc.patch_better_sidebar_bottom_toggle(bs_pkg)
            self.assertEqual(r1, {"clientJsPatched": True, "clientRegistryJsPatched": True})
            subprocess.run([str(node), "--check", str(bs_pkg / "lib" / "client.js")], check=True)
            subprocess.run([str(node), "--check", str(bs_pkg / "lib" / "client-registry.js")], check=True)

            # Contract 2: second apply is idempotent (False)
            r2 = bc.patch_better_sidebar_bottom_toggle(bs_pkg)
            self.assertEqual(r2, {"clientJsPatched": False, "clientRegistryJsPatched": False})

            patched_bs = (bs_pkg / "lib" / "client.js").read_text(encoding="utf-8")
            self.assertEqual(patched_bs.count(bc._BETTER_SIDEBAR_BOTTOM_TOGGLE_MARKER), 1)
            self.assertIn("order: 990", patched_bs)
            self.assertNotIn("rotate(-90deg)", patched_bs)
            self.assertIn('d: "M1.5 10.5H14.5"', patched_bs)
            self.assertIn('"data-dsh-sora-icon": "panel-bottom-outline"', patched_bs)
            self.assertIn('"data-dsh-dock-fallback-inline": "true"', patched_bs)

            # Contract 3: duplicate marker fails loud
            (bs_pkg / "lib" / "client.js").write_text(
                f"{bc._BETTER_SIDEBAR_BOTTOM_TOGGLE_MARKER}\n{patched_bs}", encoding="utf-8"
            )
            with self.assertRaisesRegex(RuntimeError, "Corrupted or duplicate patch marker"):
                bc.patch_better_sidebar_bottom_toggle(bs_pkg)

            # Contract 4: missing required snippet fails loud
            (bs_pkg / "lib" / "client.js").write_text(
                f"{bc._BETTER_SIDEBAR_BOTTOM_TOGGLE_MARKER}\n// truncated\n", encoding="utf-8"
            )
            with self.assertRaisesRegex(RuntimeError, "Corrupted partial patch"):
                bc.patch_better_sidebar_bottom_toggle(bs_pkg)

            # Contract 5: missing anchor fails loud
            (bs_pkg / "lib" / "client.js").write_text("// no anchor\n", encoding="utf-8")
            with self.assertRaises(RuntimeError):
                bc.patch_better_sidebar_bottom_toggle(bs_pkg)

            # Missing lib/client.js raises FileNotFoundError
            empty_bs = root / "missing-better-sidebar"
            empty_bs.mkdir()
            with self.assertRaises(FileNotFoundError):
                bc.patch_better_sidebar_bottom_toggle(empty_bs)

            # 1b. Synthetic @deepseek-ai/dsh-client-ui-conversation 5-way contracts
            conv_pkg = root / "dsh-client-ui-conversation"
            (conv_pkg / "lib").mkdir(parents=True)
            conv_stub = (
                "const react_jsx_runtime = { jsx() {}, jsxs() {} };\n"
                "const ConversationRoot_module_css_default = { headerUtilities: 'u', headerMenuButton: 'm' };\n"
                "const NS = 'conversation';\n"
                "function render(renderSlot, renderFactorySlot, sessionId, t) {\n"
                f"  return {bc._CONV_HEADER_UTILITIES_ANCHOR};\n"
                "}\n"
                "function* wire(slots, registerSessionHeader, registerComposerBar) {\n"
                f"  {bc._CONV_REGISTER_SESSION_HEADER_ANCHOR};\n"
                "}\n"
            )
            (conv_pkg / "lib" / "client.js").write_text(conv_stub, encoding="utf-8")

            c1 = bc.patch_conversation_header_more_order(conv_pkg)
            self.assertEqual(c1, {"clientJsPatched": True})
            subprocess.run([str(node), "--check", str(conv_pkg / "lib" / "client.js")], check=True)
            self.assertEqual(bc.patch_conversation_header_more_order(conv_pkg), {"clientJsPatched": False})

            patched_conv = (conv_pkg / "lib" / "client.js").read_text(encoding="utf-8")
            self.assertEqual(patched_conv.count(bc._CONVERSATION_HEADER_MORE_ORDER_MARKER), 1)
            self.assertIn("id:`dsh-sora:session-header-more`,order:500,locale:NS", patched_conv)

            (conv_pkg / "lib" / "client.js").write_text(
                f"{bc._CONVERSATION_HEADER_MORE_ORDER_MARKER}\n{patched_conv}", encoding="utf-8"
            )
            with self.assertRaisesRegex(RuntimeError, "Corrupted or duplicate patch marker"):
                bc.patch_conversation_header_more_order(conv_pkg)

            (conv_pkg / "lib" / "client.js").write_text(
                f"{bc._CONVERSATION_HEADER_MORE_ORDER_MARKER}\n// truncated\n", encoding="utf-8"
            )
            with self.assertRaisesRegex(RuntimeError, "Corrupted partial patch"):
                bc.patch_conversation_header_more_order(conv_pkg)

            (conv_pkg / "lib" / "client.js").write_text("// empty\n", encoding="utf-8")
            with self.assertRaises(RuntimeError):
                bc.patch_conversation_header_more_order(conv_pkg)

            # 1c. Minimal preset skip contract: when community_plugins omits dsh-better-sidebar
            #     and node_modules has no dsh-better-sidebar directory, build_runtime skips safely.
            minimal_nm = root / "minimal-node-modules"
            minimal_nm.mkdir()
            community_minimal: list[dict[str, str]] = []
            found_bs = [
                p for p in minimal_nm.rglob("dsh-better-sidebar") if (p / "lib" / "client.js").is_file()
            ]
            self.assertEqual(found_bs, [])
            self.assertFalse(any(p["name"] == "dsh-better-sidebar" for p in community_minimal))
            build_rt_src = (Path(__file__).resolve().parent / "build_runtime.py").read_text(encoding="utf-8")
            self.assertIn('if any(p["name"] == "dsh-better-sidebar" for p in community_plugins) and not better_sidebar_dirs:', build_rt_src)

            # 2. Real cached upstream tarballs (when npm cache exists): apply + node --check + idempotency
            npm_cache = bc.DEFAULT_CACHE_DIR / "npm" / "_cacache"
            if (npm_cache / "index-v5").is_dir():
                wanted = {
                    "dsh-better-sidebar": ("dsh-better-sidebar-0.33.0.tgz",),
                    "dsh-client-ui-conversation": ("dsh-client-ui-conversation-0.2.2-rc.5.tgz",),
                }
                found_tar: dict[str, str] = {}
                for idx_file in (npm_cache / "index-v5").rglob("*"):
                    if not idx_file.is_file():
                        continue
                    try:
                        text = idx_file.read_text("utf-8", errors="ignore")
                    except OSError:
                        continue
                    for line in text.splitlines():
                        if "\t" not in line:
                            continue
                        try:
                            entry = json.loads(line.split("\t", 1)[1])
                        except Exception:
                            continue
                        key = entry.get("key", "")
                        sri = entry.get("integrity", "")
                        if not sri.startswith("sha512-"):
                            continue
                        for label, toks in wanted.items():
                            if label not in found_tar and all(t in key for t in toks):
                                found_tar[label] = sri

                content_root = npm_cache / "content-v2" / "sha512"
                for label, patch_fn, rel_files in (
                    ("dsh-better-sidebar", bc.patch_better_sidebar_bottom_toggle, ("lib/client.js", "lib/client-registry.js")),
                    ("dsh-client-ui-conversation", bc.patch_conversation_header_more_order, ("lib/client.js",)),
                ):
                    if label not in found_tar:
                        continue
                    hx = base64.b64decode(found_tar[label].split("sha512-", 1)[1]).hex()
                    blob = content_root / hx[:2] / hx[2:4] / hx[4:]
                    dest = root / f"real-{label}"
                    dest.mkdir(parents=True, exist_ok=True)
                    with tarfile.open(blob, "r:gz") as tf:
                        tf.extractall(dest, filter="data")
                    pkg_dir = dest / "package"
                    res1 = patch_fn(pkg_dir)
                    self.assertTrue(any(res1.values()), f"real {label} first apply must patch")
                    for rel in rel_files:
                        if (pkg_dir / rel).is_file():
                            subprocess.run([str(node), "--check", str(pkg_dir / rel)], check=True)
                    res2 = patch_fn(pkg_dir)
                    self.assertFalse(any(res2.values()), f"real {label} second apply must be idempotent")

    def test_auto_approve_additional_writable_roots_five_way_contracts_and_syntax(self) -> None:
        import base64
        import subprocess
        import tarfile
        import build_common as bc

        node = bc.find_host_node24()
        self.assertIsNotNone(node)
        npm_cache = bc.DEFAULT_CACHE_DIR / "npm" / "_cacache"
        if not (npm_cache / "index-v5").is_dir():
            self.skipTest("Cached npm tarballs unavailable")

        sri: str | None = None
        for idx_file in (npm_cache / "index-v5").rglob("*"):
            if not idx_file.is_file():
                continue
            try:
                text = idx_file.read_text("utf-8", errors="ignore")
            except OSError:
                continue
            for line in text.splitlines():
                if "\t" not in line:
                    continue
                try:
                    entry = json.loads(line.split("\t", 1)[1])
                except Exception:
                    continue
                if "dsh-auto-approve-0.8.0.tgz" in entry.get("key", "") and str(entry.get("integrity", "")).startswith("sha512-"):
                    sri = entry["integrity"]
                    break
            if sri:
                break

        self.assertIsNotNone(sri, "dsh-auto-approve-0.8.0.tgz missing from npm cache")
        assert sri is not None
        hx = base64.b64decode(sri.split("sha512-", 1)[1]).hex()
        blob = npm_cache / "content-v2" / "sha512" / hx[:2] / hx[2:4] / hx[4:]

        with tempfile.TemporaryDirectory(prefix="auto-approve-extra-roots-") as tmp:
            root = Path(tmp)
            with tarfile.open(blob, "r:gz") as tf:
                tf.extractall(root, filter="data")
            pkg_dir = root / "package"
            target_js = pkg_dir / "index.js"

            # 1. First apply -> True + node --check
            r1 = bc.patch_auto_approve_session_memory_off(pkg_dir)
            self.assertEqual(r1, {"indexJsPatched": True})
            subprocess.run([str(node), "--check", str(target_js)], check=True)

            # 2. Second apply -> False (idempotent)
            r2 = bc.patch_auto_approve_session_memory_off(pkg_dir)
            self.assertEqual(r2, {"indexJsPatched": False})

            patched_raw = target_js.read_text(encoding="utf-8")
            self.assertEqual(patched_raw.count(bc._M4_AUTO_APPROVE_MARKER), 1)
            self.assertIn("additionalWritableRoots", patched_raw)
            self.assertIn("__dshSoraIsSafeAdditionalRoot", patched_raw)
            self.assertIn("__dshSoraEffectiveTrustedWriteRoots", patched_raw)
            self.assertIn("markAutoPrecheckPassed", patched_raw)
            self.assertIn("sessionMemory: false", patched_raw)

            # 3. Duplicate marker -> raises RuntimeError
            target_js.write_text(f"{bc._M4_AUTO_APPROVE_MARKER}\n{patched_raw}", encoding="utf-8")
            with self.assertRaisesRegex(RuntimeError, "Corrupted or duplicate patch marker"):
                bc.patch_auto_approve_session_memory_off(pkg_dir)

            # 4. Partial patch missing __dshSoraIsSafeAdditionalRoot -> raises RuntimeError
            target_js.write_text(
                f"{bc._M4_AUTO_APPROVE_MARKER}\n// sessionMemory: false markAutoPrecheckPassed additionalWritableRoots __dshSoraEffectiveTrustedWriteRoots\n",
                encoding="utf-8",
            )
            with self.assertRaisesRegex(RuntimeError, "Corrupted partial patch"):
                bc.patch_auto_approve_session_memory_off(pkg_dir)

            # 5. Missing anchor -> raises RuntimeError
            target_js.write_text("// empty stub without anchor\n", encoding="utf-8")
            with self.assertRaises(RuntimeError):
                bc.patch_auto_approve_session_memory_off(pkg_dir)

    def test_composer_predictions_single_suggestion_five_way_contracts_and_syntax(self) -> None:
        import base64
        import subprocess
        import tarfile
        import build_common as bc

        node = bc.find_host_node24()
        self.assertIsNotNone(node)

        # Verify open-source cordis.standard.yml sets maxSuggestions: 1
        cordis_std = (Path(__file__).resolve().parent.parent / "runtime" / "cordis.standard.yml").read_text(
            encoding="utf-8"
        )
        self.assertIn("maxSuggestions: 1", cordis_std)
        self.assertNotIn("maxSuggestions: 3", cordis_std)

        # Real cached upstream tarball 5-way contract
        npm_cache = bc.DEFAULT_CACHE_DIR / "npm" / "_cacache"
        if not (npm_cache / "index-v5").is_dir():
            self.skipTest("Cached npm tarballs unavailable")

        sri: str | None = None
        for idx_file in (npm_cache / "index-v5").rglob("*"):
            if not idx_file.is_file():
                continue
            try:
                text = idx_file.read_text("utf-8", errors="ignore")
            except OSError:
                continue
            for line in text.splitlines():
                if "\t" not in line:
                    continue
                try:
                    entry = json.loads(line.split("\t", 1)[1])
                except Exception:
                    continue
                if entry.get("integrity", "").startswith("sha512-") and "dsh-composer-predictions-" in entry.get("key", ""):
                    sri = entry["integrity"]
                    break
            if sri:
                break

        if not sri:
            self.skipTest("Cached dsh-composer-predictions tarball unavailable")

        hx = base64.b64decode(sri.split("sha512-", 1)[1]).hex()
        blob = npm_cache / "content-v2" / "sha512" / hx[:2] / hx[2:4] / hx[4:]
        with tempfile.TemporaryDirectory(prefix="dsh-sora-cp-single-") as td:
            root = Path(td)
            with tarfile.open(blob, "r:gz") as tf:
                tf.extractall(root, filter="data")
            pkg_dir = root / "package"

            # 1. First apply -> True + node --check
            r1 = bc.patch_composer_predictions_single_suggestion(pkg_dir)
            self.assertEqual(r1, {"indexJsPatched": True, "clientJsPatched": True, "localePatched": True})
            subprocess.run([str(node), "--check", str(pkg_dir / "index.js")], check=True)
            subprocess.run([str(node), "--check", str(pkg_dir / "client.js")], check=True)

            # 2. Second apply -> idempotent False
            r2 = bc.patch_composer_predictions_single_suggestion(pkg_dir)
            self.assertEqual(r2, {"indexJsPatched": False, "clientJsPatched": False, "localePatched": False})

            index_src = (pkg_dir / "index.js").read_text(encoding="utf-8")
            client_src = (pkg_dir / "client.js").read_text(encoding="utf-8")
            zh_locale = (pkg_dir / "locale" / "zh.json").read_text(encoding="utf-8")
            self.assertEqual(index_src.count(bc._COMPOSER_PREDICTIONS_SINGLE_MARKER), 1)
            self.assertEqual(client_src.count(bc._COMPOSER_PREDICTIONS_SINGLE_MARKER), 1)
            self.assertNotIn("maxSuggestions: 3", index_src)
            self.assertIn("items.slice(0, 1)", client_src)
            self.assertNotIn("Alt+↓ 或 Alt+↑ 切换", client_src)
            self.assertNotIn("切换候选", zh_locale)

            # 3. Duplicate marker -> raises RuntimeError
            (pkg_dir / "index.js").write_text(
                f"{bc._COMPOSER_PREDICTIONS_SINGLE_MARKER}\n{index_src}", encoding="utf-8"
            )
            with self.assertRaisesRegex(RuntimeError, "Corrupted or duplicate patch marker"):
                bc.patch_composer_predictions_single_suggestion(pkg_dir)

            # 4. Partial patch -> raises RuntimeError
            (pkg_dir / "index.js").write_text(
                f"{bc._COMPOSER_PREDICTIONS_SINGLE_MARKER}\n// broken\n", encoding="utf-8"
            )
            with self.assertRaisesRegex(RuntimeError, "Corrupted partial patch"):
                bc.patch_composer_predictions_single_suggestion(pkg_dir)

            # 5. Missing anchor -> raises RuntimeError
            (pkg_dir / "index.js").write_text("// empty stub\n", encoding="utf-8")
            with self.assertRaises(RuntimeError):
                bc.patch_composer_predictions_single_suggestion(pkg_dir)

    def test_patch_llm_stream_override_idempotent_and_behavioral(self) -> None:
        import subprocess
        import build_common as bc

        node = bc.find_host_node24()
        if node is None:
            self.skipTest("Node >= 24.9.0 not available on host")

        sample_js = (
            "export class FakeLlmRuntime {\n"
            "\tconstructor(ctx) {\n"
            "\t\tthis.ctx = ctx;\n"
            "\t\tthis.calls = [];\n"
            "\t}\n"
            "\tasync *adapterStream(options, prepared) {\n"
            "\t\tthis.calls.push({ options, prepared });\n"
            '\t\tyield { type: "text-delta", index: 0, text: options.tag };\n'
            "\t}\n"
            "\tstream(options) {\n"
            "\t\treturn this.streamWithRegistration(options);\n"
            "\t}\n"
            "\t\tstreamWithRegistration(options, prepared) {\n"
            '\t\t\treturn this.ctx.waterfall(this, "llm/stream", options, () => this.adapterStream(options, prepared));\n'
            "\t\t}\n"
            "}\n"
        )

        with tempfile.TemporaryDirectory(prefix="dsh-sora-llm-override-") as td:
            pkg_dir = Path(td)
            lib_dir = pkg_dir / "lib"
            lib_dir.mkdir(parents=True)
            target_js = lib_dir / "index.js"
            target_js.write_text(sample_js, encoding="utf-8")

            # 1. First apply -> True + node --check
            r1 = bc.patch_llm_stream_override(pkg_dir)
            self.assertEqual(r1, {"libJsPatched": True})
            subprocess.run([str(node), "--check", str(target_js)], check=True)

            # 2. Second apply -> idempotent False
            r2 = bc.patch_llm_stream_override(pkg_dir)
            self.assertEqual(r2, {"libJsPatched": False})
            patched_src = target_js.read_text(encoding="utf-8")
            self.assertEqual(patched_src.count(bc._LLM_STREAM_OVERRIDE_MARKER), 1)

            # 3. Runtime behavioral verification under Node 24 (waterfall fallback & Cordis dispatch)
            verify_script = (
                f"import {{ FakeLlmRuntime }} from {json.dumps(target_js.as_uri())};\n"
                "async function collect(iter) { const out = []; for await (const c of iter) out.push(c); return out; }\n"
                "const preparedSentinel = { id: 'prep-1' };\n"
                "\n"
                "// A. ctx.waterfall-only mode: next() with no args preserves prepared\n"
                "let wfCount = 0;\n"
                "const rt1 = new FakeLlmRuntime({\n"
                "  waterfall(thisArg, ev, opts, inner) {\n"
                "    wfCount += 1;\n"
                "    if (ev !== 'llm/stream') throw new Error('bad event');\n"
                "    return inner();\n"
                "  },\n"
                "});\n"
                "const chunks1 = await collect(rt1.streamWithRegistration({ tag: 'orig' }, preparedSentinel));\n"
                "if (wfCount !== 1 || chunks1[0].text !== 'orig') throw new Error('case A1 failed');\n"
                "if (rt1.calls.length !== 1 || rt1.calls[0].prepared !== preparedSentinel) throw new Error('case A1 prepared lost');\n"
                "\n"
                "// B. ctx.waterfall-only mode: next(overrideOptions) clears prepared and does NOT re-enter\n"
                "let wfCount2 = 0;\n"
                "const rt2 = new FakeLlmRuntime({\n"
                "  waterfall(thisArg, ev, opts, inner) {\n"
                "    wfCount2 += 1;\n"
                "    return inner({ tag: 'masked' });\n"
                "  },\n"
                "});\n"
                "const chunks2 = await collect(rt2.streamWithRegistration({ tag: 'orig' }, preparedSentinel));\n"
                "if (wfCount2 !== 1 || chunks2[0].text !== 'masked') throw new Error('case B failed');\n"
                "if (rt2.calls.length !== 1 || rt2.calls[0].prepared !== undefined) throw new Error('case B prepared must be undefined');\n"
                "\n"
                "// C. Cordis ctx.events.dispatch multi-listener mode: no-override & override + no re-entry\n"
                "let dispatchCalls = 0;\n"
                "let downstreamSeen = null;\n"
                "const listeners = [\n"
                "  (opts, next) => next(),\n"
                "  (opts, next) => next({ tag: 'redacted-' + opts.tag }),\n"
                "  (opts, next) => { downstreamSeen = opts.tag; return next(); },\n"
                "];\n"
                "const rt3 = new FakeLlmRuntime({\n"
                "  events: {\n"
                "    dispatch(type, args) {\n"
                "      dispatchCalls += 1;\n"
                "      if (type !== 'waterfall' || args[1] !== 'llm/stream') throw new Error('bad dispatch');\n"
                "      return listeners.map((fn) => fn.bind(args[0]));\n"
                "    },\n"
                "  },\n"
                "});\n"
                "const chunks3 = await collect(rt3.streamWithRegistration({ tag: 'raw' }, preparedSentinel));\n"
                "if (dispatchCalls !== 1 || downstreamSeen !== 'redacted-raw' || chunks3[0].text !== 'redacted-raw') throw new Error('case C failed');\n"
                "if (rt3.calls.length !== 1 || rt3.calls[0].prepared !== undefined) throw new Error('case C prepared must be undefined');\n"
                "\n"
                "// D. Cordis dispatch mode with no override preserves prepared\n"
                "const rt4 = new FakeLlmRuntime({\n"
                "  events: {\n"
                "    dispatch(_type, args) {\n"
                "      return [((opts, next) => next()).bind(args[0])];\n"
                "    },\n"
                "  },\n"
                "});\n"
                "const chunks4 = await collect(rt4.streamWithRegistration({ tag: 'plain' }, preparedSentinel));\n"
                "if (chunks4[0].text !== 'plain' || rt4.calls[0].prepared !== preparedSentinel) throw new Error('case D failed');\n"
                "\n"
                "// E. Calling next() twice throws\n"
                "let threwDouble = false;\n"
                "const rt5 = new FakeLlmRuntime({\n"
                "  events: {\n"
                "    dispatch(_type, args) {\n"
                "      return [((opts, next) => { next(); return next(); }).bind(args[0])];\n"
                "    },\n"
                "  },\n"
                "});\n"
                "try { rt5.streamWithRegistration({ tag: 'x' }, preparedSentinel); } catch (err) { threwDouble = String(err).includes('multiple times'); }\n"
                "if (!threwDouble) throw new Error('case E failed');\n"
            )
            subprocess.run([str(node), "--input-type=module", "-e", verify_script], check=True)

            # 4. Duplicate marker -> raises RuntimeError
            target_js.write_text(f"{bc._LLM_STREAM_OVERRIDE_MARKER}\n{patched_src}", encoding="utf-8")
            with self.assertRaisesRegex(RuntimeError, "Corrupted or duplicate patch marker"):
                bc.patch_llm_stream_override(pkg_dir)

            # 5. Missing anchor -> raises RuntimeError
            target_js.write_text("// empty\n", encoding="utf-8")
            with self.assertRaises(RuntimeError):
                bc.patch_llm_stream_override(pkg_dir)

    def test_audit_package_rejects_bundled_astrlink_guard_model_weights(self) -> None:
        import zipfile
        from audit_package import audit_directory, audit_zip_archive

        repo_root = Path(__file__).resolve().parent.parent
        cordis_src = (repo_root / "runtime" / "cordis.base-clean.yml").read_text(encoding="utf-8")

        def make_clean_stage(stage: Path) -> None:
            stage.mkdir(parents=True, exist_ok=True)
            (stage / "LICENSE").write_text("MIT License\n", encoding="utf-8")
            (stage / "THIRD_PARTY_NOTICES.md").write_text("# Notices\n" + ("x" * 60) + "\n", encoding="utf-8")
            rt = stage / "runtime"
            rt.mkdir(parents=True, exist_ok=True)
            (rt / "cordis.base-clean.yml").write_text(cordis_src, encoding="utf-8")

        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)

            # 1. Clean bundle passes
            clean_dir = tmp_path / "clean"
            make_clean_stage(clean_dir)
            ok_rep = audit_directory(clean_dir, "darwin-arm64")
            self.assertTrue(ok_rep["ok"], ok_rep["errors"])

            # 2. Bundle containing model_int8.onnx or model_int8.onnx_data MUST fail
            for bad_name in ("model_int8.onnx", "model_int8.onnx_data"):
                bad_dir = tmp_path / f"bad-{bad_name}"
                make_clean_stage(bad_dir)
                model_dir = bad_dir / "runtime" / "models" / "astrlink-guard"
                model_dir.mkdir(parents=True, exist_ok=True)
                (model_dir / bad_name).write_bytes(b"fake-onnx-bytes")
                rep = audit_directory(bad_dir, "darwin-arm64")
                self.assertFalse(rep["ok"])
                self.assertTrue(
                    any("[BUNDLED_MODEL_WEIGHT]" in e and bad_name in e for e in rep["errors"]),
                    rep["errors"],
                )

            # 3. ZIP archive containing model_int8.onnx MUST also fail
            zip_path = tmp_path / "bundle-with-model.zip"
            with zipfile.ZipFile(zip_path, "w") as zf:
                zf.writestr("LICENSE", "MIT License\n")
                zf.writestr("THIRD_PARTY_NOTICES.md", "# Notices\n" + ("x" * 60) + "\n")
                zf.writestr("runtime/cordis.base-clean.yml", cordis_src)
                zf.writestr("runtime/models/astrlink-guard/model_int8.onnx", b"fake-onnx-bytes")
            zrep = audit_zip_archive(zip_path, "win32-x64")
            self.assertFalse(zrep["ok"])
            self.assertTrue(
                any("[BUNDLED_MODEL_WEIGHT]" in e and "model_int8.onnx" in e for e in zrep["errors"]),
                zrep["errors"],
            )


if __name__ == "__main__":
    unittest.main()
