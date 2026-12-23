/* river_jni.c: binds river_db.c to RiverDb.java. Text crosses as UTF-8 bytes,
   because JNI's own string functions use a modified UTF-8. */
#include "river_db.h"
#include <jni.h>
#include <stdlib.h>
#include <unistd.h>

static void throwIo(JNIEnv *env, const char *msg) {
  jclass c = (*env)->FindClass(env, "java/io/IOException");
  if (c) (*env)->ThrowNew(env, c, msg);
}

JNIEXPORT jlong JNICALL
Java_io_github_riverstudytools_riverbible_RiverDb_nativeOpen(JNIEnv *env, jclass cls, jint fd, jlong off, jlong len) {
  (void)cls;
  char err[256];
  int own = dup(fd);              /* Java closes its own descriptor */
  if (own < 0) { throwIo(env, "could not open the Bible database"); return 0; }
  RiverDb *db = river_open(own, off, len, err, sizeof err);
  if (!db) throwIo(env, err);
  return (jlong)(intptr_t)db;
}

JNIEXPORT jbyteArray JNICALL
Java_io_github_riverstudytools_riverbible_RiverDb_nativeQuery(JNIEnv *env, jclass cls, jlong h, jint mode, jbyteArray sql, jbyteArray params) {
  (void)cls;
  jbyteArray out = NULL;
  jsize sl = (*env)->GetArrayLength(env, sql), pl = (*env)->GetArrayLength(env, params);
  jbyte *s = (*env)->GetByteArrayElements(env, sql, NULL);
  jbyte *p = s ? (*env)->GetByteArrayElements(env, params, NULL) : NULL;
  if (s && p) {
    size_t n = 0;
    char *json = river_query((RiverDb *)(intptr_t)h, mode, (const char *)s, (size_t)sl, (const char *)p, (size_t)pl, &n);
    if (json && n <= 0x7fffffff && (out = (*env)->NewByteArray(env, (jsize)n)))
      (*env)->SetByteArrayRegion(env, out, 0, (jsize)n, (const jbyte *)json);
    if (!json) throwIo(env, "out of memory");
    free(json);
  }
  if (p) (*env)->ReleaseByteArrayElements(env, params, p, JNI_ABORT);
  if (s) (*env)->ReleaseByteArrayElements(env, sql, s, JNI_ABORT);
  return out;
}

JNIEXPORT void JNICALL
Java_io_github_riverstudytools_riverbible_RiverDb_nativeInterrupt(JNIEnv *env, jclass cls, jlong h) {
  (void)env; (void)cls;
  river_interrupt((RiverDb *)(intptr_t)h);
}

JNIEXPORT void JNICALL
Java_io_github_riverstudytools_riverbible_RiverDb_nativeClose(JNIEnv *env, jclass cls, jlong h) {
  (void)env; (void)cls;
  river_close((RiverDb *)(intptr_t)h);
}
