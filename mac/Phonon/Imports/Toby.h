#include <stdint.h>

struct TobyModel;
struct TobyStream;
// Pass NULL for the checkpoint default or an exact built-in voice name.
struct TobyModel *toby_load(const char *path, const char *language, uint8_t bundled, const char *voice);
struct TobyStream *toby_start(const struct TobyModel *model, const char *text);
// Positive sample count, zero for end-of-stream, negative for failure.
int32_t toby_next(struct TobyStream *stream, float *output, uint32_t capacity);
void toby_stop(struct TobyStream *stream);
void toby_free(struct TobyModel *model);
