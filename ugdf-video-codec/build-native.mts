import { execFileSync } from "node:child_process";
import { statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const isWin = process.platform === "win32";

export const SOURCE_FILE = join(here, "ugdf_video_codec_loader.c");
export const HEADER_FILE = join(here, "ugdf_video_codec.h");
export const OUTPUT_BIN = join(
  here,
  isWin ? "ugdf_video_codec_loader.exe" : "ugdf_video_codec_loader",
);

export function buildLoader(): { binaryPath: string; sizeBytes: number; compiler: string } {
  const compiler = process.env.CC || (isWin ? "clang" : "cc");
  const needsShell = isWin && /\.(cmd|bat)$/i.test(compiler);

  const args = [
    "-std=c11",
    "-O2",
    "-Wall",
    "-Wextra",
    "-Wpedantic",
    "-Werror",
    SOURCE_FILE,
    "-o",
    OUTPUT_BIN,
  ];

  if (!isWin && process.platform === "linux") {
    args.push("-ldl");
  }

  execFileSync(compiler, args, {
    cwd: here,
    stdio: "inherit",
    shell: needsShell,
  });

  const { size } = statSync(OUTPUT_BIN);
  return { binaryPath: OUTPUT_BIN, sizeBytes: size, compiler };
}

const isMain =
  process.argv[1] &&
  fileURLToPath(import.meta.url).toLowerCase() === process.argv[1].toLowerCase();

if (isMain) {
  const result = buildLoader();
  console.log(
    `Built ${result.binaryPath} (${result.sizeBytes} bytes) with ${result.compiler}`,
  );
}
