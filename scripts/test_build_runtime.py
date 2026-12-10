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
    dereference_symlinks,
    find_symlinks,
    inspect_binary_arch,
    patch_llm_pi_ai_js,
)
from build_runtime import (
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

    def test_dereference_symlinks_handles_files_dirs_broken_and_cycles(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            real_file = root / "real.txt"
            real_file.write_text("hello", encoding="utf-8")
            real_dir = root / "real_dir"
            real_dir.mkdir()
            (real_dir / "nested.txt").write_text("nested", encoding="utf-8")

            os.symlink(real_file, root / "link_file.txt")
            os.symlink(real_dir, root / "link_dir")
            os.symlink(root / "nonexistent", root / "broken_link")
            os.symlink(root, real_dir / "cycle_to_root")

            self.assertGreaterEqual(len(find_symlinks(root)), 4)
            dereference_symlinks(root)
            self.assertEqual(find_symlinks(root), [])
            self.assertEqual((root / "link_file.txt").read_text(encoding="utf-8"), "hello")
            self.assertEqual((root / "link_dir" / "nested.txt").read_text(encoding="utf-8"), "nested")
            self.assertFalse((root / "broken_link").exists())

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
\t\treturn entry;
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
function resolveProfiles() {
\treturn {
\t\t\tconfiguredMaxTokens: catalog?.configuredMaxTokens ?? /* @__PURE__ */ new Map(),
\t};
}
async function run() {
\t\t\t\tconst iterator = toStreamChunks(snapshot.models.streamSimple(model, context, {
\t\t\t\t\t...profileOptions(profile, reasoning, apiKey),
\t\t\t\t\t...options.temperature === void 0 ? {} : { temperature: options.temperature },
\t\t\t\t\t...options.maxTokens === void 0 ? {} : { maxTokens: options.maxTokens },
\t\t\t\t\t...options.sessionId === void 0 ? {} : { sessionId: String(options.sessionId) },
\t\t\t\t\tsignal: watchdog.signal,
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
            self.assertIn("onPayload:", patched)
            self.assertFalse(patch_llm_pi_ai_js(js_file), "second call should be idempotent no-op")


if __name__ == "__main__":
    unittest.main()
