/* JNI glue: renders a stroke into an Android Bitmap (ARGB_8888) with libink.
 * Kotlin side: ventures.alergeek.brudnopis.ink.Ink (see Ink.kt). */
#include <jni.h>
#include <android/bitmap.h>
#include <stdlib.h>
#include "ink.h"

static uint32_t argb_to_rgba(uint32_t c) { return (c & 0xff00ff00u) | ((c & 0x00ff0000u) >> 16) | ((c & 0x000000ffu) << 16); }

/* points: flat [x, y, pressure(0..1), t_ms] floats. Returns [left, top, right, bottom] or null. */
JNIEXPORT jintArray JNICALL
Java_ventures_alergeek_brudnopis_ink_Ink_renderStroke(JNIEnv* env, jclass clazz, jobject bitmap,
        jfloatArray points, jint style, jfloat baseWidth, jint argbColor, jboolean antialias) {
    AndroidBitmapInfo info;
    if (AndroidBitmap_getInfo(env, bitmap, &info) != ANDROID_BITMAP_RESULT_SUCCESS ||
        info.format != ANDROID_BITMAP_FORMAT_RGBA_8888) return NULL;
    void* pixels;
    if (AndroidBitmap_lockPixels(env, bitmap, &pixels) != ANDROID_BITMAP_RESULT_SUCCESS) return NULL;
    jsize n = (*env)->GetArrayLength(env, points) / 4;
    jfloat* f = (*env)->GetFloatArrayElements(env, points, NULL);
    ink_point_t* pts = malloc(sizeof(ink_point_t) * (size_t)(n > 0 ? n : 1));
    for (jsize i = 0; i < n; i++) {
        pts[i].x = f[i * 4]; pts[i].y = f[i * 4 + 1]; pts[i].pressure = f[i * 4 + 2]; pts[i].t_ms = (uint32_t)f[i * 4 + 3];
    }
    (*env)->ReleaseFloatArrayElements(env, points, f, JNI_ABORT);
    ink_surface_t sf = { (uint32_t*)pixels, (int)info.width, (int)info.height, (int)(info.stride / 4) };
    ink_params_t p; ink_params_default(&p, (ink_style_t)style, baseWidth, argb_to_rgba((uint32_t)argbColor));
    p.antialias = antialias ? 1 : 0;
    ink_rect_t r = ink_render_stroke(&sf, &p, pts, (size_t)n);
    free(pts);
    AndroidBitmap_unlockPixels(env, bitmap);
    jintArray out = (*env)->NewIntArray(env, 4);
    jint v[4] = { r.left, r.top, r.right, r.bottom };
    (*env)->SetIntArrayRegion(env, out, 0, 4, v);
    return out;
}

JNIEXPORT jfloat JNICALL
Java_ventures_alergeek_brudnopis_ink_Ink_widthForPressure(JNIEnv* env, jclass clazz, jint style, jfloat baseWidth, jfloat pressure) {
    ink_params_t p; ink_params_default(&p, (ink_style_t)style, baseWidth, 0xff000000u);
    return ink_width_for_pressure(&p, pressure);
}
