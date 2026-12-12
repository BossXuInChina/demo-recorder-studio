#ifndef STUDIO_ARCHIVE_SUPPORT_H
#define STUDIO_ARCHIVE_SUPPORT_H
#include <stddef.h>
#include <stdint.h>
uint32_t studio_crc32(const void *data, size_t count);
int studio_inflate_raw(const void *src, size_t src_count, void *dest, size_t dest_count);
typedef struct {
    const char *tag, *text, *href, *src, *rel, *type, *loading, *nomodule, *disabled;
} studio_html_element;
typedef void (*studio_html_callback)(void *, const studio_html_element *);
int studio_inspect_html(const void *bytes, size_t count, void *context, studio_html_callback callback);
#endif
