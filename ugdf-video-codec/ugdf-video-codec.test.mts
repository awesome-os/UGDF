import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { HEADER_FILE, buildLoader } from "./build-native.mts";

const here = dirname(fileURLToPath(import.meta.url));

interface ProbeLibrary {
  name: string;
  loaded: boolean;
  symbolsFound: number;
  symbolsTotal: number;
  symbols: Record<string, boolean>;
}

interface ProbeOutput {
  abiVersion: number;
  decodeQueueMax: number;
  platform: string;
  backend: string;
  backendId: number;
  available: boolean;
  isHardwareCodec: boolean;
  abiSelfTestPassed: boolean;
  sessionInitialized?: boolean;
  mfStartupHr?: string;
  hwH264Decoders?: number;
  hwHevcDecoders?: number;
  cudaCtxVerified?: boolean;
  cudaDeviceName?: string | null;
  nvencApiVersion?: string;
  nvdecH264Supported?: boolean;
  nvdecHevcSupported?: boolean;
  avcodecVersion?: number;
  primaryLibrary: string | null;
  codecs: string[];
  libraries: ProbeLibrary[];
  notes: string;
}

const buildResult = buildLoader();

test("ugdf_video_codec.h defines sealed C11 Annex B ABI contract", () => {
  const header = readFileSync(HEADER_FILE, "utf8");

  assert.match(header, /#define\s+UGDF_VIDEO_CODEC_ABI_VERSION\s+1u/);
  assert.match(header, /#define\s+UGDF_DECODE_QUEUE_MAX\s+4u/);
  assert.match(header, /\bUGDF_CODEC_H264\b/);
  assert.match(header, /\bUGDF_CODEC_HEVC\b/);
  assert.match(header, /\bUGDF_CODEC_HEVC_444\b/);
  assert.match(header, /\bugdf_video_packet_t\b/);
  assert.match(header, /\bugdf_video_frame_t\b/);
  assert.match(header, /\bugdf_video_codec_vtable_t\b/);
  assert.match(header, /UGDF_CODEC_STATIC_ASSERT/);
});

test("ugdf_video_codec_loader builds cleanly and is non-empty", () => {
  assert.ok(buildResult.sizeBytes > 0, "Expected non-empty compiled binary");
});

test("ugdf_video_codec_loader --selftest emits valid honest probe JSON", () => {
  const raw = execFileSync(buildResult.binaryPath, ["--selftest"], {
    encoding: "utf8",
  });
  const parsed = JSON.parse(raw) as ProbeOutput;

  assert.equal(parsed.abiVersion, 1);
  assert.equal(parsed.decodeQueueMax, 4);
  assert.deepEqual(parsed.codecs, ["H264", "HEVC", "HEVC_444"]);
  assert.equal(typeof parsed.platform, "string");
  assert.equal(typeof parsed.backend, "string");
  assert.equal(typeof parsed.available, "boolean");
  assert.equal(typeof parsed.isHardwareCodec, "boolean");
  assert.equal(parsed.abiSelfTestPassed, true);
  assert.ok(Array.isArray(parsed.libraries));
  assert.equal(typeof parsed.notes, "string");

  if (parsed.platform === "windows") {
    assert.equal(typeof parsed.sessionInitialized, "boolean");
    assert.match(parsed.mfStartupHr ?? "", /^0x[0-9a-f]{8}$/i);
    assert.equal(typeof parsed.hwH264Decoders, "number");
    assert.equal(typeof parsed.hwHevcDecoders, "number");
    assert.equal(typeof parsed.cudaCtxVerified, "boolean");
    assert.equal(typeof parsed.nvdecH264Supported, "boolean");
    assert.equal(typeof parsed.nvdecHevcSupported, "boolean");
    assert.equal(
      parsed.isHardwareCodec,
      (parsed.hwH264Decoders ?? 0) > 0 ||
        (parsed.hwHevcDecoders ?? 0) > 0 ||
        (parsed.cudaCtxVerified === true &&
          (parsed.nvdecH264Supported === true || parsed.nvdecHevcSupported === true)),
    );
  } else if (parsed.platform === "linux") {
    assert.equal(typeof parsed.avcodecVersion, "number");
    assert.ok(Number.isInteger(parsed.avcodecVersion));
    assert.ok((parsed.avcodecVersion ?? -1) >= 0);
    assert.equal(typeof parsed.cudaCtxVerified, "boolean");
    assert.equal(typeof parsed.nvdecH264Supported, "boolean");
    assert.equal(typeof parsed.nvdecHevcSupported, "boolean");
    assert.equal(
      parsed.isHardwareCodec,
      parsed.cudaCtxVerified === true &&
        (parsed.nvdecH264Supported === true || parsed.nvdecHevcSupported === true),
    );
  } else {
    assert.equal(parsed.isHardwareCodec, false);
  }

  if (!parsed.available) {
    assert.equal(parsed.backend, "none");
    assert.equal(parsed.backendId, 0);
    assert.equal(parsed.primaryLibrary, null);
  } else {
    assert.notEqual(parsed.backend, "none");
    assert.ok(parsed.backendId > 0);
    assert.equal(typeof parsed.primaryLibrary, "string");
    assert.ok(parsed.libraries.length > 0);
    const primary = parsed.libraries.find((l) => l.name === parsed.primaryLibrary);
    assert.ok(primary, "primaryLibrary must match a probed library entry");
    assert.equal(primary.loaded, true);
    assert.ok(primary.symbolsFound > 0);
    assert.ok(primary.symbolsFound <= primary.symbolsTotal);
  }

  for (const lib of parsed.libraries) {
    const keys = Object.keys(lib.symbols);
    assert.equal(keys.length, lib.symbolsTotal);
    const foundCount = keys.filter((k) => lib.symbols[k]).length;
    assert.equal(foundCount, lib.symbolsFound);
  }
});

test("ugdf_video_codec_loader rejects missing --selftest flag", () => {
  let exitCode = 0;
  try {
    execFileSync(buildResult.binaryPath, [], { stdio: "pipe" });
  } catch (err: unknown) {
    exitCode = (err as { status?: number }).status ?? -1;
  }
  assert.equal(exitCode, 2);
});

test("PORTING_NOTES.md documents reference mapping and core invariants", () => {
  const notes = readFileSync(join(here, "PORTING_NOTES.md"), "utf8");
  assert.match(notes, /Reference-Order Preservation/i);
  assert.match(notes, /UGDF_DECODE_QUEUE_MAX/);
  assert.match(notes, /Annex B/i);
  assert.match(notes, /Newest-Frame Presentation/i);
  assert.match(notes, /codec\.c/);
  assert.match(notes, /gpu\.c/);
  assert.match(notes, /codec\.m/);
  assert.match(notes, /codec\.rs/);
});
