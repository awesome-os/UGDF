/*
 * ugdf_video_codec.h — UGDF Sealed Pure C11 Annex B H.264/HEVC Video Codec ABI
 *
 * Defines a minimal, stable, ABI-versioned contract for Annex B bitstream
 * capture and decode backends across Linux (FFmpeg/VAAPI), macOS
 * (VideoToolbox), and Windows (Media Foundation).
 *
 * Design invariants (distilled from reference native codec shims):
 *   1. Reference-order preservation: decode queues never reorder packets.
 *   2. Bounded 4-AU decode queue (UGDF_DECODE_QUEUE_MAX) to cap latency.
 *   3. Annex B parameter sets (SPS/PPS[/VPS]) accompany stream switches and
 *      IDR recovery points so decoders can re-initialize without stale refs.
 *   4. Newest-frame presentation: callers may drain completed frames and
 *      present only the most recent valid picture.
 *
 * Compatible with C11/C23 and C++17/20. Zero OS/GPU header dependencies.
 */

#ifndef AWESOME_OS_UGDF_VIDEO_CODEC_H
#define AWESOME_OS_UGDF_VIDEO_CODEC_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#if defined(__cplusplus)
  #define UGDF_CODEC_STATIC_ASSERT(cond, msg) static_assert(cond, msg)
#elif defined(__STDC_VERSION__) && __STDC_VERSION__ >= 201112L
  #define UGDF_CODEC_STATIC_ASSERT(cond, msg) _Static_assert(cond, msg)
#else
  #define UGDF_CODEC_STATIC_ASSERT(cond, msg) \
      typedef char ugdf_codec_static_assert_##__LINE__[(cond) ? 1 : -1]
#endif

#ifdef __cplusplus
extern "C" {
#endif

#define UGDF_VIDEO_CODEC_ABI_VERSION 1u
#define UGDF_DECODE_QUEUE_MAX        4u
#define UGDF_VIDEO_MAX_PLANES        3u
#define UGDF_VIDEO_MAX_DIM           4096u

/* Codec identifiers */
typedef enum ugdf_codec_id_e {
    UGDF_CODEC_NONE     = 0u,
    UGDF_CODEC_H264     = 1u,
    UGDF_CODEC_HEVC     = 2u,
    UGDF_CODEC_HEVC_444 = 3u
} ugdf_codec_id_t;

/* Host backend family */
typedef enum ugdf_codec_backend_e {
    UGDF_BACKEND_NONE            = 0u,
    UGDF_BACKEND_FFMPEG_VAAPI    = 1u,
    UGDF_BACKEND_VIDEOTOOLBOX    = 2u,
    UGDF_BACKEND_MEDIAFOUNDATION = 3u
} ugdf_codec_backend_t;

/* Decoded picture pixel layout */
typedef enum ugdf_pixel_format_e {
    UGDF_PIXFMT_UNKNOWN   = 0u,
    UGDF_PIXFMT_NV12      = 1u,
    UGDF_PIXFMT_YUV420P   = 2u,
    UGDF_PIXFMT_YUV444P   = 3u,
    UGDF_PIXFMT_BGRA8     = 4u,
    UGDF_PIXFMT_DRM_PRIME = 5u
} ugdf_pixel_format_t;

/* Colorimetry & range metadata */
typedef enum ugdf_colorspace_e {
    UGDF_COLORSPACE_BT601_LIMITED = 0u,
    UGDF_COLORSPACE_BT601_FULL    = 1u,
    UGDF_COLORSPACE_BT709_LIMITED = 2u,
    UGDF_COLORSPACE_BT709_FULL    = 3u
} ugdf_colorspace_t;

/* Packet flags */
typedef enum ugdf_packet_flags_e {
    UGDF_PACKET_FLAG_NONE          = 0u,
    UGDF_PACKET_FLAG_KEYFRAME      = 1u << 0, /* IDR / random-access point */
    UGDF_PACKET_FLAG_PARAM_SETS    = 1u << 1, /* Contains Annex B SPS/PPS[/VPS] */
    UGDF_PACKET_FLAG_STREAM_SWITCH = 1u << 2, /* Epoch/size/profile transition */
    UGDF_PACKET_FLAG_DISCONTINUITY = 1u << 3  /* Reference chain broken */
} ugdf_packet_flags_t;

/* Frame flags */
typedef enum ugdf_frame_flags_e {
    UGDF_FRAME_FLAG_NONE        = 0u,
    UGDF_FRAME_FLAG_KEYFRAME    = 1u << 0,
    UGDF_FRAME_FLAG_HW_SURFACE  = 1u << 1, /* Backed by GPU/IOSurface/DRM_PRIME */
    UGDF_FRAME_FLAG_CORRUPT     = 1u << 2
} ugdf_frame_flags_t;

/* Status / error codes */
typedef enum ugdf_codec_status_e {
    UGDF_CODEC_OK               =  0,
    UGDF_CODEC_NEED_MORE_INPUT  =  1,
    UGDF_CODEC_STREAM_CHANGE    =  2,
    UGDF_CODEC_ERR_INVALID_ARG  = -1,
    UGDF_CODEC_ERR_UNSUPPORTED  = -2,
    UGDF_CODEC_ERR_QUEUE_FULL   = -3, /* Exceeded UGDF_DECODE_QUEUE_MAX */
    UGDF_CODEC_ERR_NO_MEMORY    = -4,
    UGDF_CODEC_ERR_BACKEND      = -5,
    UGDF_CODEC_ERR_CORRUPT      = -6,
    UGDF_CODEC_ERR_ABI_MISMATCH = -7
} ugdf_codec_status_t;

/*
 * Encoded Annex B access unit (H.264 / HEVC / HEVC 4:4:4).
 * Callers must preserve monotonic pts_ns / sequence order for reference integrity.
 */
typedef struct ugdf_video_packet_s {
    const uint8_t *data;          /* Annex B byte stream (start-code delimited) */
    size_t         size;          /* Byte length of data */
    uint64_t       pts_ns;        /* Presentation / capture timestamp in ns */
    uint64_t       sequence;      /* Monotonic reference-order AU sequence */
    uint32_t       codec;         /* ugdf_codec_id_t */
    uint32_t       flags;         /* Bitmask of ugdf_packet_flags_t */
} ugdf_video_packet_t;

/*
 * Decoded picture descriptor.
 * For planar formats, planes[0..2] hold Y/U/V or Y/UV pointers with matching
 * byte strides. For GPU-backed surfaces, native_handle carries the opaque
 * platform handle (e.g., CVPixelBufferRef or AVFrame/DRM_PRIME descriptor).
 */
typedef struct ugdf_video_frame_s {
    uint8_t       *planes[UGDF_VIDEO_MAX_PLANES];
    uint32_t       strides[UGDF_VIDEO_MAX_PLANES];
    void          *native_handle; /* Opaque refcounted HW surface, or NULL */
    uint64_t       pts_ns;        /* Timestamp copied from input AU */
    uint64_t       sequence;      /* Sequence copied from input AU */
    uint32_t       width;         /* Visible display width in pixels */
    uint32_t       height;        /* Visible display height in pixels */
    uint32_t       crop_left;     /* Display aperture X offset */
    uint32_t       crop_top;      /* Display aperture Y offset */
    uint32_t       pixel_format;  /* ugdf_pixel_format_t */
    uint32_t       colorspace;    /* ugdf_colorspace_t */
    uint32_t       flags;         /* Bitmask of ugdf_frame_flags_t */
    uint32_t       reserved;      /* Must be 0 */
} ugdf_video_frame_t;

/* Opaque backend session handle */
typedef struct ugdf_video_codec_ctx_s ugdf_video_codec_ctx_t;

/* Codec session configuration */
typedef struct ugdf_video_codec_config_s {
    uint32_t abi_version;         /* Must equal UGDF_VIDEO_CODEC_ABI_VERSION */
    uint32_t codec;               /* ugdf_codec_id_t */
    uint32_t max_width;           /* <= UGDF_VIDEO_MAX_DIM */
    uint32_t max_height;          /* <= UGDF_VIDEO_MAX_DIM */
    uint32_t queue_depth;         /* <= UGDF_DECODE_QUEUE_MAX */
    bool     prefer_hardware;     /* True to request HW accel when available */
    bool     low_latency;         /* True to disable frame reordering delay */
    uint8_t  _pad[2];
} ugdf_video_codec_config_t;

/*
 * Sealed backend vtable.
 * Implementations must validate cfg->abi_version == UGDF_VIDEO_CODEC_ABI_VERSION
 * and enforce cfg->queue_depth <= UGDF_DECODE_QUEUE_MAX.
 */
typedef struct ugdf_video_codec_vtable_s {
    uint32_t abi_version;         /* UGDF_VIDEO_CODEC_ABI_VERSION */
    uint32_t backend_id;          /* ugdf_codec_backend_t */
    const char *backend_name;     /* Static NUL-terminated identifier */

    ugdf_codec_status_t (*create)(
        const ugdf_video_codec_config_t *config,
        ugdf_video_codec_ctx_t **out_ctx);

    void (*destroy)(ugdf_video_codec_ctx_t *ctx);

    /* Submit one Annex B AU in reference order. */
    ugdf_codec_status_t (*submit_packet)(
        ugdf_video_codec_ctx_t *ctx,
        const ugdf_video_packet_t *packet);

    /*
     * Receive next decoded frame, or UGDF_CODEC_NEED_MORE_INPUT.
     * Callers seeking lowest latency may loop until NEED_MORE_INPUT and
     * present only the newest frame.
     */
    ugdf_codec_status_t (*receive_frame)(
        ugdf_video_codec_ctx_t *ctx,
        ugdf_video_frame_t *out_frame);

    /* Release resources associated with a frame obtained from receive_frame. */
    void (*release_frame)(
        ugdf_video_codec_ctx_t *ctx,
        ugdf_video_frame_t *frame);

    /* Flush buffered AUs on stream switch / discontinuity. */
    ugdf_codec_status_t (*flush)(ugdf_video_codec_ctx_t *ctx);
} ugdf_video_codec_vtable_t;

UGDF_CODEC_STATIC_ASSERT(UGDF_VIDEO_CODEC_ABI_VERSION == 1u,
                         "UGDF_VIDEO_CODEC_ABI_VERSION must be 1u");
UGDF_CODEC_STATIC_ASSERT(UGDF_DECODE_QUEUE_MAX == 4u,
                         "UGDF_DECODE_QUEUE_MAX must be 4u");
UGDF_CODEC_STATIC_ASSERT(sizeof(ugdf_video_packet_t) >= 32u,
                         "ugdf_video_packet_t layout sanity check");
UGDF_CODEC_STATIC_ASSERT(sizeof(ugdf_video_frame_t) >= 64u,
                         "ugdf_video_frame_t layout sanity check");

#ifdef __cplusplus
}
#endif

#endif /* AWESOME_OS_UGDF_VIDEO_CODEC_H */
