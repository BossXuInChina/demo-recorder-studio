#include "CArchiveSupport.h"
#include <limits.h>
#include <zlib.h>

uint32_t studio_crc32(const void *data, size_t count) {
    return (uint32_t)crc32_z(0, data, count);
}
int studio_inflate_raw(const void *src, size_t src_count, void *dest, size_t dest_count) {
    if (src_count > UINT_MAX || dest_count > UINT_MAX) return 0;
    unsigned char empty_output;
    z_stream stream = {0};
    stream.next_in = (Bytef *)src;
    stream.avail_in = (uInt)src_count;
    stream.next_out = dest_count ? (Bytef *)dest : &empty_output;
    stream.avail_out = dest_count ? (uInt)dest_count : 1;
    if (inflateInit2(&stream, -MAX_WBITS) != Z_OK) return 0;
    int result = inflate(&stream, Z_FINISH);
    int valid = result == Z_STREAM_END && stream.total_out == dest_count && stream.total_in == src_count;
    inflateEnd(&stream);
    return valid;
}
