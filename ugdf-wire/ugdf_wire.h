/*
 * ugdf_wire.h — UGDF / 1.0 Universal Graphics & Disaggregated Fabric Wire ABI
 *
 * Freestanding, zero-copy, 64-byte cache-line-aligned binary protocol unifying
 * early boot, multi-head WebGPU desktops, spatial HID, and disaggregated compute.
 *
 * Compatible with C11/C23, C++17/20, and exact byte-layout mirror of
 * sections/ugdf-wire/index.mts.
 */

#ifndef AWESOME_OS_UGDF_WIRE_H
#define AWESOME_OS_UGDF_WIRE_H

#include <stddef.h>
#include <stdint.h>

#if defined(__cplusplus)
  #define UGDF_ALIGNAS(n) alignas(n)
  #define UGDF_STATIC_ASSERT(cond, msg) static_assert(cond, msg)
#elif defined(__STDC_VERSION__) && __STDC_VERSION__ >= 201112L
  #define UGDF_ALIGNAS(n) _Alignas(n)
  #define UGDF_STATIC_ASSERT(cond, msg) _Static_assert(cond, msg)
#elif defined(_MSC_VER)
  #define UGDF_ALIGNAS(n) __declspec(align(n))
  #define UGDF_STATIC_ASSERT(cond, msg) typedef char ugdf_static_assert_##__LINE__[(cond) ? 1 : -1]
#else
  #define UGDF_ALIGNAS(n) __attribute__((aligned(n)))
  #define UGDF_STATIC_ASSERT(cond, msg) typedef char ugdf_static_assert_##__LINE__[(cond) ? 1 : -1]
#endif

#ifdef __cplusplus
extern "C" {
#endif

#define UGDF_WIRE_MAGIC     0x46444755u /* "UGDF" little-endian */
#define UGDF_RING_MAGIC     0x31524755u /* "UGR1" little-endian */
#define UGDF_FR_MAGIC       0x52464755u /* "UGFR" little-endian */
#define UGDF_WIRE_VERSION   1u
#define UGDF_CACHE_LINE     64u

/* Eight Unified Multiplexed Modes (0x01 .. 0x08) */
typedef enum ugdf_mode_e {
    UGDF_MODE_LOCAL_CMA      = 0x01u, /* Zero-copy local compositor flip */
    UGDF_MODE_RDMA_QP        = 0x02u, /* GPUDirect RDMA / RoCEv2 / CXL collective */
    UGDF_MODE_RISF_CMD       = 0x03u, /* WebGPU-Bin word-aligned command stream */
    UGDF_MODE_RISF_SCANOUT   = 0x04u, /* Pixel / delta-tile / AV1 / HEVC scanout */
    UGDF_MODE_HID_KEYMAP     = 0x05u, /* Fixed 16-byte tagged HID input events */
    UGDF_MODE_TOPOLOGY_CTRL  = 0x06u, /* Multi-head outputs, EDID, mode switching */
    UGDF_MODE_AUDIO_STREAM   = 0x07u, /* Bidirectional spatial audio streams */
    UGDF_MODE_PERIPHERAL_IPC = 0x08u  /* Zero-trust clipboard, DnD, peripheral IPC */
} ugdf_mode_t;

/* 6 Z-Layers for UGDF_SHELL_V1 & react-native-ugdf */
typedef enum ugdf_z_layer_e {
    UGDF_Z_BACKGROUND_WALL = 0u,
    UGDF_Z_WINDOW_TILED    = 1u,
    UGDF_Z_WINDOW_FLOATING = 2u,
    UGDF_Z_SHELL_BAR_DOCK  = 3u,
    UGDF_Z_OVERLAY_TOP     = 4u,
    UGDF_Z_CURSOR_HW       = 5u
} ugdf_z_layer_t;

/*
 * 64-Byte Universal Wire Header (Exactly 1 CPU/GPU Cache Line)
 *
 * Half 0 (0x00..0x1F): Routing, Framing, Capability & Sequence
 * Half 1 (0x20..0x3F): Timing, Geometry, Format & Integrity
 */
typedef struct ugdf_wire_header_s {
    UGDF_ALIGNAS(64) uint32_t magic;          /* 0x00: UGDF_WIRE_MAGIC ("UGDF") */
    uint8_t  ver;                             /* 0x04: Protocol version (1) */
    uint8_t  mode;                            /* 0x05: ugdf_mode_t (0x01..0x08) */
    uint16_t flags;                           /* 0x06: Mode/framing flags */
    uint32_t ext_len;                         /* 0x08: Mode extension header bytes */
    uint32_t payload_len;                     /* 0x0C: Payload bytes */
    uint32_t stream_id;                       /* 0x10: [31:29] epoch | [28:16] scene | [15:8] head | [7:0] plane */
    uint32_t frame_seq;                       /* 0x14: Monotonic 32-bit frame sequence */
    uint64_t sink_cap_id;                     /* 0x18: Stateless capability token */

    uint64_t pts_ns;                          /* 0x20: Presentation / VSYNC timestamp ns */
    uint32_t echo_frame_seq;                  /* 0x28: Echoed sequence for closed-loop pacing */
    uint16_t width;                           /* 0x2C: Surface width px */
    uint16_t height;                          /* 0x2E: Surface height px */
    uint8_t  color;                           /* 0x30: Color space / pixel format tag */
    uint8_t  tile;                            /* 0x31: Tile size / encoding tag */
    uint16_t seq_ext;                         /* 0x32: Extended sequence / sub-frame index */
    uint32_t header_crc32;                    /* 0x34: CRC32 over bytes 0x00..0x33 */
    uint64_t auth_tag64;                      /* 0x38: SipHash-2-4 truncated auth tag */
} ugdf_wire_header_t;

UGDF_STATIC_ASSERT(sizeof(ugdf_wire_header_t) == 64, "ugdf_wire_header_t must be exactly 64 bytes");

/* 32-Byte Ring Slot (Cache Line 3+) */
typedef struct ugdf_ring_slot_s {
    UGDF_ALIGNAS(32) uint32_t arena_offset;   /* 0x00: 64B-aligned offset into data arena */
    uint32_t total_len;                       /* 0x04: Header + ext + payload bytes */
    uint32_t frame_seq;                       /* 0x08: Frame sequence number */
    uint32_t slot_flags;                      /* 0x0C: Slot flags / mode tag */
    uint64_t sink_cap_id;                     /* 0x10: Capability token */
    uint64_t aux_data;                        /* 0x18: Mode-specific aux metadata */
} ugdf_ring_slot_t;

UGDF_STATIC_ASSERT(sizeof(ugdf_ring_slot_t) == 32, "ugdf_ring_slot_t must be exactly 32 bytes");

/* MESI Cache-Line Isolated Lock-Free Ring Header ("UGR1", 192 bytes = 3 cache lines) */
typedef struct ugdf_ring_header_s {
    /* Cache Line 0 (0x00..0x3F): Immutable Meta Data */
    UGDF_ALIGNAS(64) uint32_t magic;          /* UGDF_RING_MAGIC ("UGR1") */
    uint32_t version;                         /* 1 */
    uint32_t ring_capacity;                   /* Power of 2 slot count */
    uint32_t ring_mask;                       /* ring_capacity - 1 */
    uint32_t slots_offset;                    /* Byte offset to ugdf_ring_slot_t[] (192) */
    uint32_t data_arena_offset;               /* 64B-aligned byte offset to data arena */
    uint32_t arena_size;                      /* Power of 2 data arena bytes */
    uint32_t arena_mask;                      /* arena_size - 1 */
    uint32_t _pad0[8];

    /* Cache Line 1 (0x40..0x7F): Isolated Producer */
    volatile uint32_t prod_head;
    volatile uint32_t prod_tail;
    volatile uint32_t arena_write_offset;
    volatile uint32_t doorbell;
    uint32_t _pad1[12];

    /* Cache Line 2 (0x80..0xBF): Isolated Consumer + Passive Flight-Recorder Tap */
    volatile uint32_t cons_head;
    volatile uint32_t cons_tail;
    volatile uint32_t completed_fence;
    volatile uint32_t tap_cursor;
    uint32_t _pad2[12];
} ugdf_ring_header_t;

UGDF_STATIC_ASSERT(sizeof(ugdf_ring_header_t) == 192, "ugdf_ring_header_t must be exactly 192 bytes");

#ifdef __cplusplus
}
#endif

#endif /* AWESOME_OS_UGDF_WIRE_H */
