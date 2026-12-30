/*
 * ugdf_video_codec_loader.c — Dynamic host video codec backend prober
 *
 * Strictly conforms to ISO C11 (-std=c11 -O2 -Wall -Wextra -Wpedantic -Werror).
 * Uses Win32 LoadLibraryA/GetProcAddress on Windows and POSIX dlopen/dlsym on
 * Linux/macOS to honestly probe real host codec libraries without fabricating
 * hardware acceleration claims.
 *
 * Usage:
 *   ugdf_video_codec_loader --selftest
 */

#include "ugdf_video_codec.h"

#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#if defined(_WIN32)
  #define WIN32_LEAN_AND_MEAN
  #include <windows.h>
  typedef HMODULE ugdf_dynlib_t;
  static ugdf_dynlib_t ugdf_lib_open(const char *path) {
      return LoadLibraryA(path);
  }
  static FARPROC ugdf_lib_get_symbol(ugdf_dynlib_t lib, const char *name) {
      return lib != NULL ? GetProcAddress(lib, name) : NULL;
  }
  static bool ugdf_lib_has_symbol(ugdf_dynlib_t lib, const char *name) {
      return ugdf_lib_get_symbol(lib, name) != NULL;
  }
  static void ugdf_lib_close(ugdf_dynlib_t lib) {
      if (lib != NULL) {
          FreeLibrary(lib);
      }
  }
#elif defined(__linux__) || defined(__APPLE__)
  #include <dlfcn.h>
  typedef void *ugdf_dynlib_t;
  static ugdf_dynlib_t ugdf_lib_open(const char *path) {
      return dlopen(path, RTLD_LAZY | RTLD_LOCAL);
  }
  static void *ugdf_lib_get_symbol(ugdf_dynlib_t lib, const char *name) {
      return lib != NULL ? dlsym(lib, name) : NULL;
  }
  static bool ugdf_lib_has_symbol(ugdf_dynlib_t lib, const char *name) {
      return ugdf_lib_get_symbol(lib, name) != NULL;
  }
  static void ugdf_lib_close(ugdf_dynlib_t lib) {
      if (lib != NULL) {
          dlclose(lib);
      }
  }
#else
  typedef void *ugdf_dynlib_t;
  static ugdf_dynlib_t ugdf_lib_open(const char *path) {
      (void)path;
      return NULL;
  }
  static bool ugdf_lib_has_symbol(ugdf_dynlib_t lib, const char *name) {
      (void)lib;
      (void)name;
      return false;
  }
  static void ugdf_lib_close(ugdf_dynlib_t lib) {
      (void)lib;
  }
#endif

#define UGDF_MAX_PROBED_LIBS    4u
#define UGDF_MAX_PROBED_SYMBOLS 8u

typedef struct ugdf_symbol_status_s {
    const char *name;
    bool        found;
} ugdf_symbol_status_t;

typedef struct ugdf_lib_probe_s {
    const char           *name;
    bool                  loaded;
    size_t                symbol_count;
    size_t                symbols_found;
    ugdf_symbol_status_t  symbols[UGDF_MAX_PROBED_SYMBOLS];
} ugdf_lib_probe_t;

typedef struct ugdf_probe_result_s {
    const char       *platform;
    const char       *backend;
    ugdf_codec_backend_t backend_id;
    bool              available;
    bool              is_hardware_codec;
    bool              abi_selftest_passed;
#if defined(_WIN32)
    bool              session_initialized;
    uint32_t          mf_startup_hr;
    uint32_t          hw_h264_decoders;
    uint32_t          hw_hevc_decoders;
#elif defined(__linux__)
    unsigned int      avcodec_version;
#endif
    const char       *primary_library;
    size_t            library_count;
    ugdf_lib_probe_t  libraries[UGDF_MAX_PROBED_LIBS];
    const char       *notes;
} ugdf_probe_result_t;

static void ugdf_probe_symbols(ugdf_lib_probe_t *out,
                               const char *lib_name,
                               const char *const *candidates,
                               size_t candidate_count,
                               const char *const *symbol_names,
                               size_t symbol_count) {
    memset(out, 0, sizeof(*out));
    out->name = lib_name;
    out->symbol_count = symbol_count <= UGDF_MAX_PROBED_SYMBOLS
                            ? symbol_count
                            : UGDF_MAX_PROBED_SYMBOLS;

    ugdf_dynlib_t handle = NULL;
    for (size_t i = 0; i < candidate_count; ++i) {
        handle = ugdf_lib_open(candidates[i]);
        if (handle != NULL) {
            out->name = candidates[i];
            out->loaded = true;
            break;
        }
    }

    for (size_t i = 0; i < out->symbol_count; ++i) {
        bool found = handle != NULL && ugdf_lib_has_symbol(handle, symbol_names[i]);
        out->symbols[i].name = symbol_names[i];
        out->symbols[i].found = found;
        if (found) {
            out->symbols_found += 1u;
        }
    }

    ugdf_lib_close(handle);
}

static void ugdf_json_escape(const char *s, FILE *fp) {
    fputc('"', fp);
    if (s != NULL) {
        for (const char *p = s; *p != '\0'; ++p) {
            unsigned char c = (unsigned char)*p;
            switch (c) {
                case '"':  fputs("\\\"", fp); break;
                case '\\': fputs("\\\\", fp); break;
                case '\n': fputs("\\n", fp);  break;
                case '\r': fputs("\\r", fp);  break;
                case '\t': fputs("\\t", fp);  break;
                default:
                    if (c < 0x20u) {
                        fprintf(fp, "\\u%04x", (unsigned int)c);
                    } else {
                        fputc((int)c, fp);
                    }
                    break;
            }
        }
    }
    fputc('"', fp);
}

static void ugdf_emit_probe_json(const ugdf_probe_result_t *res, FILE *fp) {
    fputs("{\n", fp);
    fprintf(fp, "  \"abiVersion\": %u,\n", (unsigned int)UGDF_VIDEO_CODEC_ABI_VERSION);
    fprintf(fp, "  \"decodeQueueMax\": %u,\n", (unsigned int)UGDF_DECODE_QUEUE_MAX);

    fputs("  \"platform\": ", fp);
    ugdf_json_escape(res->platform, fp);
    fputs(",\n", fp);

    fputs("  \"backend\": ", fp);
    ugdf_json_escape(res->backend, fp);
    fputs(",\n", fp);

    fprintf(fp, "  \"backendId\": %u,\n", (unsigned int)res->backend_id);
    fprintf(fp, "  \"available\": %s,\n", res->available ? "true" : "false");
    fprintf(fp, "  \"isHardwareCodec\": %s,\n", res->is_hardware_codec ? "true" : "false");
    fprintf(fp, "  \"abiSelfTestPassed\": %s,\n", res->abi_selftest_passed ? "true" : "false");
#if defined(_WIN32)
    fprintf(fp, "  \"sessionInitialized\": %s,\n", res->session_initialized ? "true" : "false");
    fprintf(fp, "  \"mfStartupHr\": \"0x%08lx\",\n", (unsigned long)res->mf_startup_hr);
    fprintf(fp, "  \"hwH264Decoders\": %u,\n", (unsigned int)res->hw_h264_decoders);
    fprintf(fp, "  \"hwHevcDecoders\": %u,\n", (unsigned int)res->hw_hevc_decoders);
#elif defined(__linux__)
    fprintf(fp, "  \"avcodecVersion\": %u,\n", res->avcodec_version);
#endif

    fputs("  \"primaryLibrary\": ", fp);
    if (res->primary_library != NULL) {
        ugdf_json_escape(res->primary_library, fp);
    } else {
        fputs("null", fp);
    }
    fputs(",\n", fp);

    fputs("  \"codecs\": [\"H264\", \"HEVC\", \"HEVC_444\"],\n", fp);
    fputs("  \"libraries\": [\n", fp);
    for (size_t i = 0; i < res->library_count; ++i) {
        const ugdf_lib_probe_t *lib = &res->libraries[i];
        fputs("    {\n", fp);
        fputs("      \"name\": ", fp);
        ugdf_json_escape(lib->name, fp);
        fputs(",\n", fp);
        fprintf(fp, "      \"loaded\": %s,\n", lib->loaded ? "true" : "false");
        fprintf(fp, "      \"symbolsFound\": %u,\n", (unsigned int)lib->symbols_found);
        fprintf(fp, "      \"symbolsTotal\": %u,\n", (unsigned int)lib->symbol_count);
        fputs("      \"symbols\": {\n", fp);
        for (size_t j = 0; j < lib->symbol_count; ++j) {
            fputs("        ", fp);
            ugdf_json_escape(lib->symbols[j].name, fp);
            fprintf(fp, ": %s%s\n",
                    lib->symbols[j].found ? "true" : "false",
                    (j + 1u < lib->symbol_count) ? "," : "");
        }
        fputs("      }\n", fp);
        fprintf(fp, "    }%s\n", (i + 1u < res->library_count) ? "," : "");
    }
    fputs("  ],\n", fp);

    fputs("  \"notes\": ", fp);
    ugdf_json_escape(res->notes, fp);
    fputs("\n}\n", fp);
}

struct ugdf_video_codec_ctx_s {
    uint32_t queue_depth;
    uint32_t queued;
    uint64_t last_sequence;
};

static struct ugdf_video_codec_ctx_s g_ugdf_null_ctx;

static ugdf_codec_status_t ugdf_null_create(
    const ugdf_video_codec_config_t *config,
    ugdf_video_codec_ctx_t **out_ctx) {
    if (config == NULL || out_ctx == NULL) {
        return UGDF_CODEC_ERR_INVALID_ARG;
    }
    if (config->abi_version != UGDF_VIDEO_CODEC_ABI_VERSION) {
        return UGDF_CODEC_ERR_ABI_MISMATCH;
    }
    if (config->queue_depth == 0u || config->queue_depth > UGDF_DECODE_QUEUE_MAX) {
        return UGDF_CODEC_ERR_QUEUE_FULL;
    }
    if (config->max_width == 0u || config->max_width > UGDF_VIDEO_MAX_DIM ||
        config->max_height == 0u || config->max_height > UGDF_VIDEO_MAX_DIM) {
        return UGDF_CODEC_ERR_INVALID_ARG;
    }
    g_ugdf_null_ctx.queue_depth = config->queue_depth;
    g_ugdf_null_ctx.queued = 0u;
    g_ugdf_null_ctx.last_sequence = 0u;
    *out_ctx = &g_ugdf_null_ctx;
    return UGDF_CODEC_OK;
}

static void ugdf_null_destroy(ugdf_video_codec_ctx_t *ctx) {
    if (ctx != NULL) {
        memset(ctx, 0, sizeof(*ctx));
    }
}

static ugdf_codec_status_t ugdf_null_submit(
    ugdf_video_codec_ctx_t *ctx,
    const ugdf_video_packet_t *packet) {
    if (ctx == NULL || packet == NULL || packet->data == NULL || packet->size == 0u) {
        return UGDF_CODEC_ERR_INVALID_ARG;
    }
    if (ctx->queued >= ctx->queue_depth) {
        return UGDF_CODEC_ERR_QUEUE_FULL;
    }
    ctx->queued += 1u;
    ctx->last_sequence = packet->sequence;
    return UGDF_CODEC_OK;
}

static ugdf_codec_status_t ugdf_null_receive(
    ugdf_video_codec_ctx_t *ctx,
    ugdf_video_frame_t *out_frame) {
    if (ctx == NULL || out_frame == NULL) {
        return UGDF_CODEC_ERR_INVALID_ARG;
    }
    memset(out_frame, 0, sizeof(*out_frame));
    return UGDF_CODEC_NEED_MORE_INPUT;
}

static void ugdf_null_release(
    ugdf_video_codec_ctx_t *ctx,
    ugdf_video_frame_t *frame) {
    (void)ctx;
    if (frame != NULL) {
        memset(frame, 0, sizeof(*frame));
    }
}

static ugdf_codec_status_t ugdf_null_flush(ugdf_video_codec_ctx_t *ctx) {
    if (ctx == NULL) {
        return UGDF_CODEC_ERR_INVALID_ARG;
    }
    ctx->queued = 0u;
    return UGDF_CODEC_OK;
}

static bool ugdf_run_abi_selftest(void) {
    static const ugdf_video_codec_vtable_t vtable = {
        UGDF_VIDEO_CODEC_ABI_VERSION,
        UGDF_BACKEND_NONE,
        "null-selftest",
        ugdf_null_create,
        ugdf_null_destroy,
        ugdf_null_submit,
        ugdf_null_receive,
        ugdf_null_release,
        ugdf_null_flush
    };
    ugdf_video_codec_ctx_t *ctx = NULL;
    ugdf_video_codec_config_t cfg;
    memset(&cfg, 0, sizeof(cfg));
    cfg.abi_version = UGDF_VIDEO_CODEC_ABI_VERSION + 1u;
    cfg.codec = UGDF_CODEC_H264;
    cfg.max_width = 1920u;
    cfg.max_height = 1080u;
    cfg.queue_depth = UGDF_DECODE_QUEUE_MAX;

    if (vtable.create(&cfg, &ctx) != UGDF_CODEC_ERR_ABI_MISMATCH) {
        return false;
    }

    cfg.abi_version = UGDF_VIDEO_CODEC_ABI_VERSION;
    cfg.queue_depth = UGDF_DECODE_QUEUE_MAX + 1u;
    if (vtable.create(&cfg, &ctx) != UGDF_CODEC_ERR_QUEUE_FULL) {
        return false;
    }

    cfg.queue_depth = UGDF_DECODE_QUEUE_MAX;
    if (vtable.create(&cfg, &ctx) != UGDF_CODEC_OK || ctx == NULL) {
        return false;
    }

    static const uint8_t dummy_au[4] = { 0x00u, 0x00u, 0x00u, 0x01u };
    for (uint64_t i = 0u; i < UGDF_DECODE_QUEUE_MAX; ++i) {
        ugdf_video_packet_t pkt;
        memset(&pkt, 0, sizeof(pkt));
        pkt.data = dummy_au;
        pkt.size = sizeof(dummy_au);
        pkt.pts_ns = (i + 1u) * 16666667u;
        pkt.sequence = i + 1u;
        pkt.codec = UGDF_CODEC_H264;
        pkt.flags = (i == 0u) ? (UGDF_PACKET_FLAG_KEYFRAME | UGDF_PACKET_FLAG_PARAM_SETS) : UGDF_PACKET_FLAG_NONE;
        if (vtable.submit_packet(ctx, &pkt) != UGDF_CODEC_OK) {
            vtable.destroy(ctx);
            return false;
        }
    }

    ugdf_video_packet_t overflow_pkt;
    memset(&overflow_pkt, 0, sizeof(overflow_pkt));
    overflow_pkt.data = dummy_au;
    overflow_pkt.size = sizeof(dummy_au);
    overflow_pkt.sequence = UGDF_DECODE_QUEUE_MAX + 1u;
    overflow_pkt.codec = UGDF_CODEC_H264;
    if (vtable.submit_packet(ctx, &overflow_pkt) != UGDF_CODEC_ERR_QUEUE_FULL) {
        vtable.destroy(ctx);
        return false;
    }

    ugdf_video_frame_t frame;
    if (vtable.receive_frame(ctx, &frame) != UGDF_CODEC_NEED_MORE_INPUT) {
        vtable.destroy(ctx);
        return false;
    }
    vtable.release_frame(ctx, &frame);

    if (vtable.flush(ctx) != UGDF_CODEC_OK) {
        vtable.destroy(ctx);
        return false;
    }
    if (vtable.submit_packet(ctx, &overflow_pkt) != UGDF_CODEC_OK) {
        vtable.destroy(ctx);
        return false;
    }

    vtable.destroy(ctx);
    return true;
}

static void ugdf_run_probe(ugdf_probe_result_t *res) {
    memset(res, 0, sizeof(*res));
    res->backend = "none";
    res->backend_id = UGDF_BACKEND_NONE;
    res->available = false;
    res->is_hardware_codec = false;
    res->abi_selftest_passed = ugdf_run_abi_selftest();
    res->primary_library = NULL;

#if defined(_WIN32)
    static const char *const mfplat_libs[] = { "mfplat.dll" };
    static const char *const mfplat_syms[] = {
        "MFStartup",
        "MFShutdown",
        "MFCreateMediaType",
        "MFCreateSample",
        "MFCreateMemoryBuffer"
    };
    static const char *const mf_libs[] = { "mf.dll" };
    static const char *const mf_syms[] = {
        "MFCreateMediaSession",
        "MFCreateSourceResolver",
        "MFEnumDeviceSources"
    };

    res->platform = "windows";
    res->session_initialized = false;
    res->mf_startup_hr = 0x80004005u; /* E_FAIL if MFStartup is not invoked */
    res->hw_h264_decoders = 0u;
    res->hw_hevc_decoders = 0u;
    res->library_count = 4u;
    ugdf_probe_symbols(&res->libraries[0], "mfplat.dll",
                       mfplat_libs, sizeof(mfplat_libs) / sizeof(mfplat_libs[0]),
                       mfplat_syms, sizeof(mfplat_syms) / sizeof(mfplat_syms[0]));
    ugdf_probe_symbols(&res->libraries[1], "mf.dll",
                       mf_libs, sizeof(mf_libs) / sizeof(mf_libs[0]),
                       mf_syms, sizeof(mf_syms) / sizeof(mf_syms[0]));
    static const char *const nvcuvid_libs[] = { "nvcuvid.dll" };
    static const char *const nvcuvid_syms[] = {
        "cuvidGetDecoderCaps",
        "cuvidCreateDecoder",
        "cuvidDecodePicture",
        "cuvidDestroyDecoder"
    };
    static const char *const nvenc_libs[] = { "nvEncodeAPI64.dll" };
    static const char *const nvenc_syms[] = {
        "NvEncodeAPIGetMaxSupportedVersion",
        "NvEncodeAPICreateInstance"
    };
    ugdf_probe_symbols(&res->libraries[2], "nvcuvid.dll",
                       nvcuvid_libs, sizeof(nvcuvid_libs) / sizeof(nvcuvid_libs[0]),
                       nvcuvid_syms, sizeof(nvcuvid_syms) / sizeof(nvcuvid_syms[0]));
    ugdf_probe_symbols(&res->libraries[3], "nvEncodeAPI64.dll",
                       nvenc_libs, sizeof(nvenc_libs) / sizeof(nvenc_libs[0]),
                       nvenc_syms, sizeof(nvenc_syms) / sizeof(nvenc_syms[0]));

    if (res->libraries[0].loaded && res->libraries[0].symbols_found > 0u) {
        typedef struct ugdf_mft_register_type_info_s {
            GUID guidMajorType;
            GUID guidSubtype;
        } ugdf_mft_register_type_info_t;
        typedef struct ugdf_iunk_vtbl_s {
            void *query_interface;
            void *add_ref;
            ULONG (WINAPI *release)(void *self);
        } ugdf_iunk_vtbl_t;
        typedef struct ugdf_iunk_s {
            const ugdf_iunk_vtbl_t *lpVtbl;
        } ugdf_iunk_t;

        typedef HRESULT (WINAPI *ugdf_mfstartup_fn)(ULONG version, DWORD dwFlags);
        typedef HRESULT (WINAPI *ugdf_mfshutdown_fn)(void);
        typedef HRESULT (WINAPI *ugdf_mftenumex_fn)(
            GUID guidCategory,
            UINT32 flags,
            const ugdf_mft_register_type_info_t *pInputType,
            const ugdf_mft_register_type_info_t *pOutputType,
            void ***pppMFTActivate,
            UINT32 *pcMFTActivate);
        typedef void (WINAPI *ugdf_cotaskmemfree_fn)(void *pv);
        typedef HRESULT (WINAPI *ugdf_coinitex_fn)(void *pvReserved, DWORD dwCoInit);
        typedef void (WINAPI *ugdf_couninit_fn)(void);

        static const GUID kMftCategoryVideoDecoder = {
            0xd6c02d4bu, 0x6833u, 0x45b4u, { 0x97u, 0x1au, 0x05u, 0xa4u, 0xb0u, 0x4bu, 0xabu, 0x91u }
        };
        static const GUID kMfMediaTypeVideo = {
            0x73646976u, 0x0000u, 0x0010u, { 0x80u, 0x00u, 0x00u, 0xaau, 0x00u, 0x38u, 0x9bu, 0x71u }
        };
        static const GUID kMfVideoFormatH264 = {
            0x34363248u, 0x0000u, 0x0010u, { 0x80u, 0x00u, 0x00u, 0xaau, 0x00u, 0x38u, 0x9bu, 0x71u }
        };
        static const GUID kMfVideoFormatHevc = {
            0x43564548u, 0x0000u, 0x0010u, { 0x80u, 0x00u, 0x00u, 0xaau, 0x00u, 0x38u, 0x9bu, 0x71u }
        };

        ugdf_dynlib_t mfplat = ugdf_lib_open(res->libraries[0].name);
        ugdf_dynlib_t ole32 = ugdf_lib_open("ole32.dll");
        if (mfplat != NULL) {
            FARPROC raw_startup = ugdf_lib_get_symbol(mfplat, "MFStartup");
            FARPROC raw_shutdown = ugdf_lib_get_symbol(mfplat, "MFShutdown");
            FARPROC raw_enum = ugdf_lib_get_symbol(mfplat, "MFTEnumEx");
            FARPROC raw_free = ole32 != NULL ? ugdf_lib_get_symbol(ole32, "CoTaskMemFree") : NULL;
            FARPROC raw_coinit = ole32 != NULL ? ugdf_lib_get_symbol(ole32, "CoInitializeEx") : NULL;
            FARPROC raw_couninit = ole32 != NULL ? ugdf_lib_get_symbol(ole32, "CoUninitialize") : NULL;

            if (raw_startup != NULL && raw_shutdown != NULL) {
                ugdf_mfstartup_fn mf_startup = NULL;
                ugdf_mfshutdown_fn mf_shutdown = NULL;
                memcpy(&mf_startup, &raw_startup, sizeof(mf_startup));
                memcpy(&mf_shutdown, &raw_shutdown, sizeof(mf_shutdown));

                bool com_inited = false;
                ugdf_couninit_fn co_uninit = NULL;
                if (raw_coinit != NULL && raw_couninit != NULL) {
                    ugdf_coinitex_fn co_init = NULL;
                    memcpy(&co_init, &raw_coinit, sizeof(co_init));
                    memcpy(&co_uninit, &raw_couninit, sizeof(co_uninit));
                    if (SUCCEEDED(co_init(NULL, 0u /* COINIT_MULTITHREADED */))) {
                        com_inited = true;
                    }
                }

                HRESULT hr = mf_startup(0x00020070u /* MF_VERSION */, 1u /* MFSTARTUP_LITE */);
                res->mf_startup_hr = (uint32_t)hr;
                if (SUCCEEDED(hr)) {
                    res->session_initialized = true;
                    if (raw_enum != NULL && raw_free != NULL) {
                        ugdf_mftenumex_fn mft_enum = NULL;
                        ugdf_cotaskmemfree_fn co_free = NULL;
                        memcpy(&mft_enum, &raw_enum, sizeof(mft_enum));
                        memcpy(&co_free, &raw_free, sizeof(co_free));

                        const UINT32 hw_flags = 0x00000004u | 0x00000002u | 0x00000040u; /* MFT_ENUM_FLAG_HARDWARE | ASYNCMFT | SORTANDFILTER */
                        ugdf_mft_register_type_info_t h264_in = { kMfMediaTypeVideo, kMfVideoFormatH264 };
                        ugdf_mft_register_type_info_t hevc_in = { kMfMediaTypeVideo, kMfVideoFormatHevc };
                        void **acts = NULL;
                        UINT32 cnt = 0u;

                        if (SUCCEEDED(mft_enum(kMftCategoryVideoDecoder, hw_flags, &h264_in, NULL, &acts, &cnt))) {
                            res->hw_h264_decoders = (uint32_t)cnt;
                            if (acts != NULL) {
                                for (UINT32 i = 0u; i < cnt; ++i) {
                                    if (acts[i] != NULL) {
                                        ugdf_iunk_t *unk = (ugdf_iunk_t *)acts[i];
                                        (void)unk->lpVtbl->release(unk);
                                    }
                                }
                                co_free(acts);
                            }
                        }

                        acts = NULL;
                        cnt = 0u;
                        if (SUCCEEDED(mft_enum(kMftCategoryVideoDecoder, hw_flags, &hevc_in, NULL, &acts, &cnt))) {
                            res->hw_hevc_decoders = (uint32_t)cnt;
                            if (acts != NULL) {
                                for (UINT32 i = 0u; i < cnt; ++i) {
                                    if (acts[i] != NULL) {
                                        ugdf_iunk_t *unk = (ugdf_iunk_t *)acts[i];
                                        (void)unk->lpVtbl->release(unk);
                                    }
                                }
                                co_free(acts);
                            }
                        }
                    }
                    (void)mf_shutdown();
                }

                if (com_inited && co_uninit != NULL) {
                    co_uninit();
                }
            }
            ugdf_lib_close(mfplat);
        }
        ugdf_lib_close(ole32);

        res->backend = "media-foundation";
        res->backend_id = UGDF_BACKEND_MEDIAFOUNDATION;
        res->available = true;
        res->primary_library = res->libraries[0].name;
        res->is_hardware_codec = (res->hw_h264_decoders > 0u || res->hw_hevc_decoders > 0u);
        res->notes = res->is_hardware_codec
            ? "Verified live Media Foundation hardware video decoder MFTs via MFStartup + MFTEnumEx(MFT_ENUM_FLAG_HARDWARE)."
            : (res->session_initialized
                ? "Verified Media Foundation runtime session via MFStartup/MFShutdown; zero hardware H.264/HEVC MFTs enumerated."
                : "Probed Media Foundation runtime DLLs, but MFStartup session probe failed.");
    } else {
        res->notes = "Windows Media Foundation runtime (mfplat.dll) unavailable.";
    }

#elif defined(__APPLE__)
    static const char *const vt_libs[] = {
        "/System/Library/Frameworks/VideoToolbox.framework/VideoToolbox",
        "VideoToolbox.framework/VideoToolbox"
    };
    static const char *const vt_syms[] = {
        "VTDecompressionSessionCreate",
        "VTDecompressionSessionDecodeFrameWithOutputHandler",
        "VTDecompressionSessionInvalidate",
        "VTSessionSetProperty"
    };

    res->platform = "macos";
    res->library_count = 1u;
    ugdf_probe_symbols(&res->libraries[0], "VideoToolbox.framework",
                       vt_libs, sizeof(vt_libs) / sizeof(vt_libs[0]),
                       vt_syms, sizeof(vt_syms) / sizeof(vt_syms[0]));

    if (res->libraries[0].loaded && res->libraries[0].symbols_found > 0u) {
        res->backend = "videotoolbox";
        res->backend_id = UGDF_BACKEND_VIDEOTOOLBOX;
        res->available = true;
        res->primary_library = res->libraries[0].name;
        res->is_hardware_codec = false;
        res->notes =
            "Probed VideoToolbox.framework symbols only; hardware acceleration is "
            "not verified without creating a VTDecompressionSession.";
    } else {
        res->notes = "VideoToolbox.framework unavailable.";
    }

#elif defined(__linux__)
    static const char *const avcodec_libs[] = {
        "libavcodec.so.61",
        "libavcodec.so.60",
        "libavcodec.so"
    };
    static const char *const avcodec_syms[] = {
        "avcodec_version",
        "avcodec_find_decoder_by_name",
        "avcodec_alloc_context3",
        "avcodec_open2",
        "avcodec_send_packet",
        "avcodec_receive_frame"
    };
    static const char *const avutil_libs[] = {
        "libavutil.so.59",
        "libavutil.so.58",
        "libavutil.so"
    };
    static const char *const avutil_syms[] = {
        "avutil_version",
        "av_hwdevice_ctx_create",
        "av_hwframe_map"
    };

    res->platform = "linux";
    res->avcodec_version = 0u;
    res->library_count = 2u;
    ugdf_probe_symbols(&res->libraries[0], "libavcodec.so",
                       avcodec_libs, sizeof(avcodec_libs) / sizeof(avcodec_libs[0]),
                       avcodec_syms, sizeof(avcodec_syms) / sizeof(avcodec_syms[0]));
    ugdf_probe_symbols(&res->libraries[1], "libavutil.so",
                       avutil_libs, sizeof(avutil_libs) / sizeof(avutil_libs[0]),
                       avutil_syms, sizeof(avutil_syms) / sizeof(avutil_syms[0]));

    if (res->libraries[0].loaded && res->libraries[0].symbols_found > 0u) {
        typedef unsigned int (*ugdf_avcodec_version_fn)(void);
        ugdf_dynlib_t avcodec = ugdf_lib_open(res->libraries[0].name);
        if (avcodec != NULL) {
            void *raw_ver = ugdf_lib_get_symbol(avcodec, "avcodec_version");
            if (raw_ver != NULL) {
                ugdf_avcodec_version_fn fn_ver = NULL;
                if (sizeof(fn_ver) == sizeof(raw_ver)) {
                    memcpy(&fn_ver, &raw_ver, sizeof(fn_ver));
                    res->avcodec_version = fn_ver();
                }
            }
            ugdf_lib_close(avcodec);
        }

        res->backend = "ffmpeg-vaapi";
        res->backend_id = UGDF_BACKEND_FFMPEG_VAAPI;
        res->available = true;
        res->primary_library = res->libraries[0].name;
        res->is_hardware_codec = false;
        res->notes = res->avcodec_version > 0u
            ? "Probed FFmpeg libavcodec/libavutil and called avcodec_version(); VAAPI hardware decode is not verified without opening an AVHWDeviceContext."
            : "Probed FFmpeg libavcodec/libavutil symbols only; VAAPI hardware decode is not verified without opening an AVHWDeviceContext.";
    } else {
        res->notes = "FFmpeg libavcodec shared library unavailable.";
    }

#else
    res->platform = "unknown";
    res->library_count = 0u;
    res->notes = "Unsupported platform; no native codec backend probed.";
#endif
}

int main(int argc, char **argv) {
    bool selftest = false;
    for (int i = 1; i < argc; ++i) {
        if (strcmp(argv[i], "--selftest") == 0) {
            selftest = true;
        }
    }

    if (!selftest) {
        fprintf(stderr, "Usage: %s --selftest\n", (argc > 0 && argv[0] != NULL) ? argv[0] : "ugdf_video_codec_loader");
        return 2;
    }

    ugdf_probe_result_t result;
    ugdf_run_probe(&result);
    ugdf_emit_probe_json(&result, stdout);
    return 0;
}
