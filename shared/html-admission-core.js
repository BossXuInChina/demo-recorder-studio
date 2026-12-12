'use strict';

const { safePath } = require('./demo-discovery.js');

// Bare JS engines may lack the Web URL API. Resolve the parts admission uses:
// the preview scheme/authority, encoded path, and the host for external errors.
function resolveResource(source, base) {
  if (typeof URL === 'function') return new URL(source, base);
  const input = source.replace(/^[\x00-\x20]+|[\x00-\x20]+$/g, '').replace(/[\t\n\r]/g, '');
  const scheme = input.match(/^[a-z][a-z0-9+.-]*:/i)?.[0];
  const protocol = scheme?.toLowerCase() || base.protocol;
  let rest = input.slice(scheme?.length || 0);
  const special = /^(https?|ftp|wss?):$/.test(protocol);
  if (special) {
    rest = rest.replace(/\\/g, '/');
    if (rest.startsWith('//') || (scheme && scheme.toLowerCase() !== base.protocol)) {
      rest = '//' + rest.replace(/^\/+/, '');
    } else if (scheme) return resolveResource(rest, base);
  }
  let host = '', hostname = '', parent = '';
  if (rest.startsWith('//')) {
    const authority = rest.slice(2).split(/[/?#]/, 1)[0];
    rest = rest.slice(2 + authority.length);
    const address = authority.slice(authority.lastIndexOf('@') + 1);
    const match = /^(\[[a-f\d:.]+\]|[^\s\x00-\x1f\x7f/:<>\[\]\\^|]*)(?::(\d*))?$/i.exec(address);
    if (!match || (!match[1] && (special || authority)) || Number(match[2]) > 65535) throw new Error('Invalid URL');
    hostname = special ? match[1].toLowerCase() : match[1];
    host = hostname + (match[2] ? ':' + Number(match[2]) : '');
  } else if (!scheme) {
    ({ host, hostname } = base);
    if (!base.pathname.startsWith('/') && !base.host && !rest.startsWith('#')) throw new Error('Invalid URL');
    if (!rest || /^[?#]/.test(rest)) return { protocol, host, hostname, pathname:base.pathname };
    if (!rest.startsWith('/')) parent = base.pathname.slice(0, base.pathname.lastIndexOf('/') + 1) || '/';
  }
  const pathname = parent + rest.split(/[?#]/, 1)[0];
  const parts = pathname.split('/');
  const normalized = [];
  for (const [index, part] of parts.entries()) {
    const dots = part.replace(/%2e/gi, '.');
    if (dots === '..' && normalized.length > 1) normalized.pop();
    if (dots === '.' || dots === '..') {
      if (index === parts.length - 1) normalized.push('');
    } else normalized.push(part);
  }
  return { protocol, host, hostname, pathname:normalized.join('/') };
}

function resourceUrl(source, file, base) {
  // Use a standard HTTPS scheme on a reserved .invalid host so every Web URL
  // engine (Node, Electron, ArkWeb, Safari) parses host and relative paths identically.
  const pathname = '/' + file.split('/').map(encodeURIComponent).join('/');
  const documentUrl = typeof URL === 'function' ? 'https://demofile.invalid' + pathname :
    {protocol:'https:', host:'demofile.invalid', hostname:'demofile.invalid', pathname};
  return resolveResource(source, resolveResource(base || '', documentUrl));
}

async function inspectHtmlContent(file, htmlText, lookupFn, parserFactory) {
  const resources = [];
  let title = '', base, inTitle = false, inactive = 0;
  const parser = parserFactory({
    onopentag(name, attrs) {
      if (name === 'template' || name === 'noscript') inactive++;
      if (inactive) return;
      if (name === 'base' && attrs.href !== undefined) base ??= attrs.href;
      if (name === 'title') inTitle = true;
      if (name === 'script' && attrs.src && attrs.nomodule === undefined &&
          (!attrs.type || /^(module|(?:text|application)\/(?:x-)?(?:java|ecma)script)(?:\s*;.*)?$/i.test(attrs.type.trim()))) {
        resources.push({ kind: '脚本', source: attrs.src });
      }
      if (name === 'link' && attrs.href && attrs.disabled === undefined &&
          (!attrs.type || attrs.type.trim().toLowerCase() === 'text/css')) {
        const rel = (attrs.rel || '').toLowerCase().split(/\s+/);
        if (rel.includes('stylesheet') && !rel.includes('alternate')) {
          resources.push({ kind: '样式表', source: attrs.href });
        }
      }
      if (name === 'img' && attrs.src && attrs.loading?.toLowerCase() !== 'lazy') {
        resources.push({ kind: '图片', source: attrs.src });
      }
    },
    ontext(content) { if (inTitle && title.length < 256) title += content.slice(0, 256 - title.length); },
    onclosetag(name) {
      if (name === 'title') inTitle = false;
      if (name === 'template' || name === 'noscript') inactive--;
    },
  });
  parser.end(htmlText);
  for (const { kind, source } of resources) {
    if (/^\s*(?:data|blob):/i.test(source)) continue;
    let url;
    try { url = resourceUrl(source, file, base); }
    catch { throw new Error('入口' + kind + '路径无效，请检查 ' + file + ' 中的 ' + source); }
    if (url.protocol !== 'https:' || url.host !== 'demofile.invalid') {
      if (kind === '图片') continue;
      throw new Error('入口 ' + file + ' 引用了外部' + kind + (url.hostname ? '（' + url.hostname + '）' : '') +
        '。录制台只运行本地离线原型，请将' + kind + '与页面打包后导入；在线网页或云端预览需要先导出离线版。');
    }
    const asset = safePath(decodeURIComponent(url.pathname.slice(1)));
    if (!(await lookupFn(asset, kind))) {
      throw new Error('入口 ' + file + ' 缺少' + kind + ' ' + source + '。请确认资源在入口引用的位置，或选择完整目录、导入完整 ZIP。');
    }
  }
  return title.trim().replace(/\s+/g, ' ');
}

// Preserve the document mode and put capture ahead of prototype scripts.
// Parser offsets distinguish a real head tag from comments and quoted markup.
function findInjectionOffset(html, parserFactory) {
  let insertion = 0;
  const parser = parserFactory({
    onprocessinginstruction(name) {
      if (name.toLowerCase() === '!doctype') insertion = parser.endIndex + 1;
    },
    onopentag(name) {
      if (name === 'html') { insertion = parser.endIndex + 1; return; }
      if (name === 'head') insertion = parser.endIndex + 1;
      parser.pause();
    },
  });
  parser.end(html);
  return insertion;
}

module.exports = { inspectHtmlContent, findInjectionOffset, resourceUrl };
