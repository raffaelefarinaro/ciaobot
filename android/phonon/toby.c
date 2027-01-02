#include <jni.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

// Same ownership contract as mac/Phonon/src/lib.rs: serialize all calls,
// stop each stream once, then release its model after the last stream.
extern void *toby_load(const char *, const char *, uint8_t, const char *);
extern void *toby_start(const void *, const char *);
extern int32_t toby_next(void *, float *, uint32_t);
extern void toby_stop(void *);
extern void toby_free(void *);

#define JNI_METHOD(name) Java_com_raffaelefarinaro_ciaobot_TobyNative_##name

// Kotlin sends standard UTF-8. Reject embedded NUL instead of truncating.
static char *copy_utf8(JNIEnv *env, jbyteArray bytes) {
    if (!bytes) return NULL;
    jsize n = (*env)->GetArrayLength(env, bytes);
    char *s = malloc((size_t)n + 1);
    if (!s) return NULL;
    (*env)->GetByteArrayRegion(env, bytes, 0, n, (jbyte *)s);
    if ((*env)->ExceptionCheck(env) || memchr(s, 0, n)) {
        free(s);
        return NULL;
    }
    s[n] = 0;
    return s;
}

JNIEXPORT jlong JNICALL JNI_METHOD(load)(JNIEnv *env, jobject self, jbyteArray path) {
    char *dir = copy_utf8(env, path);
    void *model = dir ? toby_load(dir, "en", 1, NULL) : NULL;
    free(dir);
    return (jlong)(intptr_t)model;
}

JNIEXPORT jlong JNICALL JNI_METHOD(start)(JNIEnv *env, jobject self, jlong model, jbyteArray text) {
    char *prompt = copy_utf8(env, text);
    void *stream = prompt && model ? toby_start((void *)(intptr_t)model, prompt) : NULL;
    free(prompt);
    return (jlong)(intptr_t)stream;
}

JNIEXPORT jint JNICALL JNI_METHOD(next)(JNIEnv *env, jobject self, jlong stream, jfloatArray output) {
    if (!stream || !output) return -1;
    jsize capacity = (*env)->GetArrayLength(env, output);
    if (!capacity) return -1;
    // One 80 ms frame at 24 kHz. Never pin a Java array while waiting for inference.
    float samples[1920];
    int32_t n = toby_next((void *)(intptr_t)stream, samples, capacity < 1920 ? capacity : 1920);
    if (n > 0) (*env)->SetFloatArrayRegion(env, output, 0, n, samples);
    return n;
}

JNIEXPORT void JNICALL JNI_METHOD(stop)(JNIEnv *env, jobject self, jlong stream) {
    if (stream) toby_stop((void *)(intptr_t)stream);
}

JNIEXPORT void JNICALL JNI_METHOD(free)(JNIEnv *env, jobject self, jlong model) {
    if (model) toby_free((void *)(intptr_t)model);
}
