# UGDF Video Codec Porting Notes

Engineering notes mapping design invariants from Omaportal's native codec shims
to the sealed pure C11 Annex B ABI in [`ugdf_video_codec.h`](ugdf_video_codec.h)
and dynamic host prober in [`ugdf_video_codec_loader.c`](ugdf_video_codec_loader.c).

No Rust, GPUI, or SDL code is copied into this section.

## Core ABI Invariants

1. **Reference-Order Preservation**
   - Input access units carry monotonic `sequence` and `pts_ns`.
   - Decoders must submit AUs strictly in arrival/reference order (Windows
     `sample.SetSampleTime(self.count)` in `codec.rs` uses monotonic ordinal
     time purely to preserve decode order).

2. **Bounded 4-AU Decode Queue (`UGDF_DECODE_QUEUE_MAX = 4u`)**
   - Caps end-to-end queuing delay and bounds replay memory during GOP or
     reference-pool transitions.
   - Implementations return `UGDF_CODEC_ERR_QUEUE_FULL` if callers attempt to
     exceed 4 in-flight AUs without draining decoded frames.

3. **Annex B Parameter Sets on Stream Switch**
   - The UGDF ABI standardizes on Annex B start-code-delimited byte streams
     (`UGDF_PACKET_FLAG_PARAM_SETS | UGDF_PACKET_FLAG_STREAM_SWITCH`).
   - On stream switch or hardware/software fallback, callers must supply
     replayable SPS/PPS (and VPS for HEVC) ahead of the new IDR rather than
     allowing mid-GOP reference-pool swaps.
   - Note that macOS VideoToolbox expects 4-byte length-prefixed (AVCC/HVCC)
     parameter sets and sample buffers (`CMVideoFormatDescriptionCreateFromH264ParameterSets`
     / `...HEVCParameterSets` with `LENGTH = 4`), so a future VideoToolbox
     backend implementation must convert Annex B → length-prefixed units at the
     backend boundary.

4. **Newest-Frame Presentation**
   - Low-latency consumers drain all immediately ready frames until
     `UGDF_CODEC_NEED_MORE_INPUT` and present only the newest completed frame.
   - Mirrors Windows `Decoder::newest()` draining `ProcessOutput` in a loop
     with a bounded 200 ms wait and 500 µs backoff when a newly submitted frame
     is still completing.

## Platform Reference Mapping

| Platform | Reference Shim | Key Mechanism & Constraints |
| --- | --- | --- |
| **Linux** | `native/linux/codec.c` | FFmpeg ABI major check (`avcodec_version() >> 16 == LIBAVCODEC_VERSION_MAJOR`). Low-delay slice threading (`thread_count = vaapi ? 1 : 4`, `AV_CODEC_FLAG_LOW_DELAY`). VAAPI sets `AV_EF_EXPLODE`, `extra_hw_frames = 6`, rejects non-NV12 pools and corrupt frames. Maps `AV_PIX_FMT_YUVJ420P` to `YUV420P` + full range. `max_pixels = 4096 * 4096`. |
| **Linux GPU** | `native/linux/gpu.c` | Zero-copy `AV_PIX_FMT_DRM_PRIME` import via `EGL_EXT_image_dma_buf_import` (optional modifiers). Retains a 3-frame ring (`HELD = 3`) so the decoder does not overwrite surfaces still sampled by the GPU. Applies BT.601/BT.709 limited/full matrices and a `+0.25 / chromaDim` shift for 4:2:0 chroma siting. |
| **macOS** | `native/mac/codec.m` | `VTDecompressionSession` configured with `kVTDecompressionPropertyKey_RealTime = true`, `kCVPixelBufferPixelFormatType_32BGRA`, `IOSurface` backing, and Metal compatibility. Extracts YCbCr matrix + full-range flags from `CMVideoFormatDescription`. Synchronous output via `VTDecompressionSessionDecodeFrameWithOutputHandler`. |
| **Windows** | `src/viewer/windows/codec.rs` | Media Foundation `CLSID_MSH264DecoderMFT` with `MF_LOW_LATENCY = 1` and `NV12` output negotiation. Handles `MF_E_TRANSFORM_STREAM_CHANGE` by re-reading `MF_MT_FRAME_SIZE`, `MF_MT_DEFAULT_STRIDE`, and `MF_MT_MINIMUM_DISPLAY_APERTURE`. Reuses output `IMFSample`/`IMFMediaBuffer` rooms when refcount drops to 1. |

## Honest Probing Policy

`ugdf_video_codec_loader.c` probes host dynamic libraries only:

- **Linux**: `libavcodec.so.61` / `libavcodec.so.60` / `libavcodec.so` and `libavutil.so.*`
- **macOS**: `VideoToolbox.framework`
- **Windows**: `mfplat.dll` / `mf.dll`

Because library loading and symbol resolution do not prove that a hardware
accelerator can open a live decode session for a given codec/profile, the probe
always emits `"isHardwareCodec": false` and records exact per-symbol presence.
When no host library loads, it reports `"backend": "none"` and `"available": false`.
