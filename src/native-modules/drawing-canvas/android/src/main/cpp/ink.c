#include "ink.h"

#include <math.h>
#include <stdlib.h>
#include <string.h>

/* ---- clipping (one global clip set; the daemon has a single surface) ---- */
static const ink_surface_t* g_clip_surface;
static ink_rect_t g_allow[16]; static size_t g_nallow;
static ink_rect_t g_deny[16]; static size_t g_ndeny;

void ink_set_clip(const ink_surface_t* surface, const ink_rect_t* allow, size_t n_allow,
                  const ink_rect_t* deny, size_t n_deny) {
    g_clip_surface = surface;
    g_nallow = n_allow > 16 ? 16 : n_allow;
    g_ndeny = n_deny > 16 ? 16 : n_deny;
    if (g_nallow) memcpy(g_allow, allow, g_nallow * sizeof *allow);
    if (g_ndeny) memcpy(g_deny, deny, g_ndeny * sizeof *deny);
}

static int clip_ok(const ink_surface_t* sf, int x, int y) {
    if (sf != g_clip_surface) return 1;
    if (g_nallow) {
        int ok = 0;
        for (size_t i = 0; i < g_nallow; i++)
            if (x >= g_allow[i].left && x < g_allow[i].right && y >= g_allow[i].top && y < g_allow[i].bottom) { ok = 1; break; }
        if (!ok) return 0;
    }
    for (size_t i = 0; i < g_ndeny; i++)
        if (x >= g_deny[i].left && x < g_deny[i].right && y >= g_deny[i].top && y < g_deny[i].bottom) return 0;
    return 1;
}

/* ---- parameters ---- */
void ink_params_default(ink_params_t* p, ink_style_t style, float base_width, uint32_t color) {
    memset(p, 0, sizeof *p);
    p->style = style; p->base_width = base_width; p->color = color; p->antialias = 0;
    switch (style) {
        case INK_STYLE_FOUNTAIN: p->min_scale = 0.35f; p->max_scale = 1.6f; p->smoothing = 0.35f; break;
        case INK_STYLE_MARKER:   p->min_scale = 1.0f;  p->max_scale = 1.0f; p->smoothing = 0.25f; break;
        case INK_STYLE_BALLPOINT:p->min_scale = 0.8f;  p->max_scale = 1.15f; p->smoothing = 0.2f; break;
        case INK_STYLE_PENCIL:
        default:                 p->min_scale = 0.9f;  p->max_scale = 1.1f; p->smoothing = 0.2f; break;
    }
}

float ink_width_for_pressure(const ink_params_t* p, float pressure) {
    if (pressure < 0) pressure = 0; if (pressure > 1) pressure = 1;
    float mn = p->min_scale > 0 ? p->min_scale : 1.f, mx = p->max_scale > 0 ? p->max_scale : 1.f;
    /* gamma 0.7 on pressure: light touches already give a visible line (fountain feel) */
    float k = powf(pressure, 0.7f);
    float w = p->base_width * (mn + (mx - mn) * k);
    return w < 1.f ? 1.f : w;
}

/* ---- rasteriser ---- */
struct ink_stroke {
    const ink_surface_t* sf;
    ink_params_t p;
    float x, y, w;      /* last emitted (smoothed) position and width */
    float sx, sy;       /* smoothing state */
    int have;
};

static void rect_reset(ink_rect_t* r) { r->left = r->top = 0x7fffffff; r->right = r->bottom = -0x7fffffff; }
static void rect_add(ink_rect_t* r, int l, int t, int rr, int b) {
    if (l < r->left) r->left = l; if (t < r->top) r->top = t; if (rr > r->right) r->right = rr; if (b > r->bottom) r->bottom = b;
}
static void rect_clamp(ink_rect_t* r, const ink_surface_t* sf) {
    if (r->right <= r->left || r->bottom <= r->top) { r->left = r->top = r->right = r->bottom = 0; return; }
    if (r->left < 0) r->left = 0; if (r->top < 0) r->top = 0;
    if (r->right > sf->width) r->right = sf->width; if (r->bottom > sf->height) r->bottom = sf->height;
}

static uint32_t blend(uint32_t dst, uint32_t src, int cov /* 0..4 */) {
    if (cov >= 4) return src;
    if (cov <= 0) return dst;
    uint32_t out = 0;
    for (int sh = 0; sh < 32; sh += 8) {
        uint32_t d = (dst >> sh) & 0xff, s = (src >> sh) & 0xff;
        out |= ((d * (4 - (uint32_t)cov) + s * (uint32_t)cov) / 4) << sh;
    }
    return out | 0xff000000u;
}

/* stamp a disc (or a square for the marker) of diameter w at (cx, cy) */
static void stamp(struct ink_stroke* s, float cx, float cy, float w, ink_rect_t* dirty) {
    const ink_surface_t* sf = s->sf;
    float rad = w * 0.5f;
    int x0 = (int)floorf(cx - rad), x1 = (int)ceilf(cx + rad);
    int y0 = (int)floorf(cy - rad), y1 = (int)ceilf(cy + rad);
    const int square = s->p.style == INK_STYLE_MARKER;
    for (int y = y0; y <= y1; y++) {
        if (y < 0 || y >= sf->height) continue;
        for (int x = x0; x <= x1; x++) {
            if (x < 0 || x >= sf->width) continue;
            int cov;
            if (square) {
                cov = (fabsf(x + 0.5f - cx) <= rad && fabsf(y + 0.5f - cy) <= rad) ? 4 : 0;
            } else if (s->p.antialias) {
                /* 2x2 subsamples */
                cov = 0;
                for (int sy = 0; sy < 2; sy++) for (int sx = 0; sx < 2; sx++) {
                    float dx = x + 0.25f + 0.5f * sx - cx, dy = y + 0.25f + 0.5f * sy - cy;
                    if (dx * dx + dy * dy <= rad * rad) cov++;
                }
            } else {
                float dx = x + 0.5f - cx, dy = y + 0.5f - cy;
                cov = (dx * dx + dy * dy <= rad * rad) ? 4 : 0;
            }
            if (!cov || !clip_ok(sf, x, y)) continue;
            uint32_t* px = &sf->pixels[(size_t)y * sf->stride + x];
            *px = blend(*px, s->p.color, cov);
        }
    }
    rect_add(dirty, x0, y0, x1 + 1, y1 + 1);
}

static void segment(struct ink_stroke* s, float x1, float y1, float w1, ink_rect_t* dirty) {
    float dx = x1 - s->x, dy = y1 - s->y, len = sqrtf(dx * dx + dy * dy);
    int steps = (int)(len / 0.6f) + 1;
    for (int i = 1; i <= steps; i++) {
        float t = (float)i / steps;
        stamp(s, s->x + dx * t, s->y + dy * t, s->w + (w1 - s->w) * t, dirty);
    }
    s->x = x1; s->y = y1; s->w = w1;
}

ink_stroke_t* ink_stroke_begin(const ink_surface_t* surface, const ink_params_t* params,
                               const ink_point_t* first, ink_rect_t* dirty) {
    struct ink_stroke* s = calloc(1, sizeof *s);
    if (!s) return NULL;
    s->sf = surface; s->p = *params;
    if (s->p.smoothing < 0) s->p.smoothing = 0.2f;
    rect_reset(dirty);
    s->sx = s->x = first->x; s->sy = s->y = first->y;
    s->w = ink_width_for_pressure(&s->p, first->pressure);
    s->have = 1;
    stamp(s, s->x, s->y, s->w, dirty);
    rect_clamp(dirty, surface);
    return s;
}

void ink_stroke_add(ink_stroke_t* s, const ink_point_t* pt, ink_rect_t* dirty) {
    rect_reset(dirty);
    if (!s) { dirty->left = dirty->top = dirty->right = dirty->bottom = 0; return; }
    float a = s->p.smoothing;
    s->sx += (pt->x - s->sx) * (1.f - a);
    s->sy += (pt->y - s->sy) * (1.f - a);
    segment(s, s->sx, s->sy, ink_width_for_pressure(&s->p, pt->pressure), dirty);
    rect_clamp(dirty, s->sf);
}

void ink_stroke_end(ink_stroke_t* s, const ink_point_t* last, ink_rect_t* dirty) {
    rect_reset(dirty);
    if (!s) { dirty->left = dirty->top = dirty->right = dirty->bottom = 0; return; }
    if (last) segment(s, last->x, last->y, ink_width_for_pressure(&s->p, last->pressure), dirty);
    rect_clamp(dirty, s->sf);
    free(s);
}

ink_rect_t ink_render_stroke(const ink_surface_t* surface, const ink_params_t* params,
                             const ink_point_t* pts, size_t n) {
    ink_rect_t total = {0, 0, 0, 0}, d;
    if (!n) return total;
    ink_stroke_t* s = ink_stroke_begin(surface, params, &pts[0], &d);
    total = d;
    for (size_t i = 1; i < n; i++) {
        ink_stroke_add(s, &pts[i], &d);
        if (d.right > d.left) {
            if (total.right <= total.left) total = d;
            else { if (d.left < total.left) total.left = d.left; if (d.top < total.top) total.top = d.top;
                   if (d.right > total.right) total.right = d.right; if (d.bottom > total.bottom) total.bottom = d.bottom; }
        }
    }
    ink_stroke_end(s, n > 1 ? &pts[n - 1] : NULL, &d);
    if (d.right > d.left) {
        if (total.right <= total.left) total = d;
        else { if (d.left < total.left) total.left = d.left; if (d.top < total.top) total.top = d.top;
               if (d.right > total.right) total.right = d.right; if (d.bottom > total.bottom) total.bottom = d.bottom; }
    }
    return total;
}
