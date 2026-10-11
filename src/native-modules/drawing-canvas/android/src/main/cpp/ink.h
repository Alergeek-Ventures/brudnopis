/*
 * libink — open, deterministic stroke rasteriser for e-ink handwriting.
 *
 * One source of truth for stroke pixels: the system pen daemon (na4c-pend) renders the instant
 * stroke with it, and the note-taking app renders the final/stored stroke with the very same code
 * (via JNI), so the two never disagree. Pure C99, no dependencies, integer-exact given the same
 * input points. Licensed with the rest of the NA4C open system work.
 */
#ifndef INK_H
#define INK_H

#include <stdint.h>
#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

#define INK_VERSION 1

typedef enum {
    INK_STYLE_PENCIL = 0,   /* constant width, hard round tip */
    INK_STYLE_FOUNTAIN = 1, /* width follows pressure */
    INK_STYLE_MARKER = 2,   /* wide, constant, square-ish tip */
    INK_STYLE_BALLPOINT = 3 /* thin, slight pressure response */
} ink_style_t;

typedef struct {
    float x, y;       /* buffer pixel coordinates (may be fractional) */
    float pressure;   /* 0..1 normalised */
    uint32_t t_ms;    /* timestamp, milliseconds (monotonic) */
} ink_point_t;

typedef struct {
    int left, top, right, bottom; /* half-open; empty when right <= left */
} ink_rect_t;

typedef struct {
    ink_style_t style;
    float base_width;   /* nominal width in buffer pixels (as the app's "stroke width") */
    uint32_t color;     /* 0xAABBGGRR as stored in the RGBA buffer (little-endian R,G,B,A) */
    int antialias;      /* 0 = binary coverage (matches DU on the panel), 1 = 4-level edge */
    float min_scale;    /* width multiplier at zero pressure (style default when <= 0) */
    float max_scale;    /* width multiplier at full pressure (style default when <= 0) */
    float smoothing;    /* 0..1 exponential smoothing of position (style default when < 0) */
} ink_params_t;

typedef struct {
    uint32_t* pixels;   /* RGBA8888, row-major */
    int width, height;  /* in pixels */
    int stride;         /* in pixels */
} ink_surface_t;

typedef struct ink_stroke ink_stroke_t;

/* Fills params with the defaults of a style (what the daemon uses when the app sets nothing). */
void ink_params_default(ink_params_t* p, ink_style_t style, float base_width, uint32_t color);

/* Width in pixels for a given pressure under params (the curve both sides share). */
float ink_width_for_pressure(const ink_params_t* p, float pressure);

/* Begin a stroke. The surface and params must stay valid until ink_stroke_end(). */
ink_stroke_t* ink_stroke_begin(const ink_surface_t* surface, const ink_params_t* params,
                               const ink_point_t* first, ink_rect_t* dirty);
/* Add a point; returns the rect touched by this segment in *dirty (empty if nothing drawn). */
void ink_stroke_add(ink_stroke_t* s, const ink_point_t* pt, ink_rect_t* dirty);
/* Finish (flushes smoothing tail) and free. */
void ink_stroke_end(ink_stroke_t* s, const ink_point_t* last, ink_rect_t* dirty);

/* Convenience for the app: rasterise a complete stroke in one call (same result as the
 * incremental API fed with the same points). Returns the union of dirty rects. */
ink_rect_t ink_render_stroke(const ink_surface_t* surface, const ink_params_t* params,
                             const ink_point_t* pts, size_t n);

/* Optional clipping: pixels outside `allow` rects or inside `deny` rects are left untouched.
 * Pass NULL/0 to disable. Applies to strokes begun after the call on the same surface pointer. */
void ink_set_clip(const ink_surface_t* surface, const ink_rect_t* allow, size_t n_allow,
                  const ink_rect_t* deny, size_t n_deny);

#ifdef __cplusplus
}
#endif
#endif
