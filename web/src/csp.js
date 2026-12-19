// Content-Security-Policy for every page the web app serves.
//
// Scripts only come from this server. The console page (console.html, also the share-link page)
// has one inline module script; it is allowed by its SHA-256 hash, worked out from the file when
// the server starts, so editing the page needs no change here.
// Styles only come from this server too: no style="…" attributes or <style> blocks (layout helpers are
// the u-* classes in styles.css; widths that change are set from script through element.style, which
// the CSP allows). data:/blob: images are noVNC's cursor and saved screen pictures.
import fs from 'node:fs';
import crypto from 'node:crypto';

/** SHA-256 CSP sources ('sha256-…') for each inline <script> (one without src=) in the HTML. */
export function inlineScriptHashes(html) {
  const out = [];
  for (const m of String(html).matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (/\bsrc\s*=/i.test(m[1])) continue;
    out.push(`'sha256-${crypto.createHash('sha256').update(m[2], 'utf8').digest('base64')}'`);
  }
  return out;
}

/** The policy string, given the HTML files whose inline scripts are allowed. */
export function contentSecurityPolicy(htmlFiles = []) {
  const hashes = [...new Set(htmlFiles.flatMap((f) => inlineScriptHashes(fs.readFileSync(f, 'utf8'))))];
  return [
    "default-src 'self'",
    `script-src 'self' ${hashes.join(' ')}`.trim(),
    "style-src 'self'",
    "img-src 'self' data: blob:",
    "connect-src 'self'",
    "media-src 'self' blob:",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
}
