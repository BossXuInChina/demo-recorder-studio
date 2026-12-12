#include "CArchiveSupport.h"
#include <limits.h>
#include <string.h>
#include <libxml/HTMLparser.h>

static void walk(xmlNode *node, void *context, studio_html_callback callback) {
    for (; node; node = node->next) {
        if (node->type != XML_ELEMENT_NODE) continue;
        const char *tag = (const char *)node->name;
        if (!strcmp(tag,"template") || !strcmp(tag,"noscript")) continue;
        if (!strcmp(tag,"title") || !strcmp(tag,"base") || !strcmp(tag,"link") || !strcmp(tag,"img") || !strcmp(tag,"script")) {
            const char *keys[] = {"href","src","rel","type","loading","nomodule","disabled"};
            xmlChar *values[7];
            for (int i = 0; i < 7; i++) values[i] = xmlGetProp(node, (const xmlChar *)keys[i]);
            xmlChar *text = !strcmp(tag,"title") ? xmlNodeGetContent(node) : NULL;
            studio_html_element e = {tag, (const char *)text,
                (const char *)values[0],(const char *)values[1],(const char *)values[2],(const char *)values[3],
                (const char *)values[4],(const char *)values[5],(const char *)values[6]};
            callback(context,&e);
            for (int i = 0; i < 7; i++) xmlFree(values[i]);
            xmlFree(text);
        }
        if (node->children) walk(node->children, context, callback);
    }
}

int studio_inspect_html(const void *bytes, size_t count, void *context, studio_html_callback callback) {
    if (!bytes || count > INT_MAX) return 0;
    htmlDocPtr doc = htmlReadMemory(bytes, (int)count, NULL, "UTF-8",
        HTML_PARSE_NONET | HTML_PARSE_RECOVER | HTML_PARSE_NOERROR | HTML_PARSE_NOWARNING | HTML_PARSE_COMPACT);
    if (!doc) return 0;
    walk(xmlDocGetRootElement(doc),context,callback);
    xmlFreeDoc(doc);
    return 1;
}
