import { Request, Response, NextFunction } from 'express';
import { URL } from 'url';
import dns from 'dns';
import logger from '../utils/logger';

/**
 * Security utilities for OrdoVertex
 * - Error message sanitization
 * - SSRF protection
 * - Input validation helpers
 */

/**
 * Is a 32-bit IPv4 value inside a private / internal / special-use range?
 * Comparison is numeric so it cannot be fooled by alternate literal encodings.
 */
function isPrivateIPv4(n: number): boolean {
  const inRange = (lo: number, hi: number) => n >= lo && n <= hi;
  return (
    inRange(0x00000000, 0x00ffffff) || // 0.0.0.0/8      "this network"
    inRange(0x0a000000, 0x0affffff) || // 10.0.0.0/8
    inRange(0x64400000, 0x647fffff) || // 100.64.0.0/10  CGNAT
    inRange(0x7f000000, 0x7fffffff) || // 127.0.0.0/8    loopback
    inRange(0xa9fe0000, 0xa9feffff) || // 169.254.0.0/16 link-local (incl. metadata)
    inRange(0xac100000, 0xac1fffff) || // 172.16.0.0/12
    inRange(0xc0000000, 0xc00000ff) || // 192.0.0.0/24   IETF protocol assignments
    inRange(0xc0a80000, 0xc0a8ffff) || // 192.168.0.0/16
    inRange(0xc6120000, 0xc613ffff)    // 198.18.0.0/15  benchmarking
  );
}

/**
 * Parse a hostname into a 32-bit IPv4 value if it is any IPv4 literal form:
 * dotted-decimal, dotted with hex/octal octets, a single decimal/hex/octal
 * integer, or an IPv4-mapped IPv6 literal (::ffff:127.0.0.1 / ::ffff:7f00:1).
 * Returns null if the host is not an IPv4 literal (e.g. a DNS name or real IPv6).
 */
function parseIPv4(hostRaw: string): number | null {
  let host = hostRaw.trim().toLowerCase();
  if (host.endsWith('.')) host = host.slice(0, -1); // trailing-dot FQDN form

  // IPv4-mapped IPv6, with either a dotted tail or a hex tail.
  const mapped = host.match(/^(?:\[)?::ffff:([0-9a-f.:]+)(?:\])?$/i);
  if (mapped) {
    const tail = mapped[1];
    if (tail.includes('.')) {
      host = tail; // ::ffff:127.0.0.1  -> parse the dotted tail below
    } else {
      // ::ffff:7f00:1 -> two 16-bit hex groups
      const parts = tail.split(':');
      if (parts.length === 2) {
        const hi = parseInt(parts[0], 16);
        const lo = parseInt(parts[1], 16);
        if (Number.isFinite(hi) && Number.isFinite(lo)) {
          return ((hi << 16) >>> 0) + lo;
        }
      }
      return null;
    }
  }

  const parseOctet = (s: string): number | null => {
    if (/^0x[0-9a-f]+$/.test(s)) return parseInt(s, 16);
    if (/^0[0-7]+$/.test(s)) return parseInt(s, 8);
    if (/^[0-9]+$/.test(s)) return parseInt(s, 10);
    return null;
  };

  const segs = host.split('.');
  if (segs.length === 4) {
    let n = 0;
    for (const seg of segs) {
      const o = parseOctet(seg);
      if (o === null || o < 0 || o > 255) return null;
      n = (n << 8) | o;
    }
    return n >>> 0;
  }

  // Single-number form: 2130706433, 0x7f000001, 017700000001
  if (segs.length === 1) {
    const v = parseOctet(host);
    if (v === null || v < 0 || v > 0xffffffff) return null;
    return v >>> 0;
  }

  return null;
}

/** True if a hostname string denotes an internal target (no DNS resolution). */
function isInternalHostname(hostnameRaw: string): boolean {
  let hostname = hostnameRaw.toLowerCase();
  if (hostname.endsWith('.')) hostname = hostname.slice(0, -1);

  if (hostname === 'localhost') return true;

  // Named cloud metadata endpoints
  const metadataHosts = ['metadata.google.internal', 'metadata.aws.internal'];
  if (metadataHosts.includes(hostname)) return true;

  // IPv4 in any literal encoding
  const v4 = parseIPv4(hostname);
  if (v4 !== null) return isPrivateIPv4(v4);

  // IPv6 internal forms (string-level; canonical enough for loopback/ULA/link-local)
  const h6 = hostname.replace(/^\[|\]$/g, '');
  if (h6 === '::1') return true;
  if (/^fc[0-9a-f]{2}:/i.test(h6)) return true; // fc00::/7 unique-local
  if (/^fe80:/i.test(h6)) return true;          // fe80::/10 link-local
  if (/^::ffff:/i.test(h6)) {                   // any mapped form not caught above
    const v = parseIPv4(hostname);
    if (v !== null) return isPrivateIPv4(v);
  }

  return false;
}

/**
 * Check if a URL points to an internal/private IP address.
 * Prevents Server-Side Request Forgery (SSRF). This is the SYNCHRONOUS check:
 * it inspects the literal host only and does NOT resolve DNS. A hostname that
 * resolves to an internal address (DNS rebinding) is NOT caught here — use
 * isInternalUrlResolved for the network-aware check on the request path.
 */
export function isInternalUrl(urlString: string): boolean {
  try {
    const url = new URL(urlString);
    return isInternalHostname(url.hostname);
  } catch {
    // Invalid URL — block as a precaution
    return true;
  }
}

/**
 * Network-aware SSRF check. Runs the synchronous literal check first, then
 * resolves the hostname (all A/AAAA records) and rejects if ANY resolved
 * address is internal. This closes the DNS-rebinding / indirection gap that
 * the string-only check cannot (A6a). Fails closed on resolution error.
 */
export async function isInternalUrlResolved(urlString: string): Promise<boolean> {
  let hostname: string;
  try {
    hostname = new URL(urlString).hostname;
  } catch {
    return true;
  }

  if (isInternalUrl(urlString)) return true;

  // If the host is already an IP literal, the sync check was authoritative.
  if (parseIPv4(hostname) !== null) return false;

  let cleaned = hostname.toLowerCase();
  if (cleaned.endsWith('.')) cleaned = cleaned.slice(0, -1);

  try {
    const records = await dns.promises.lookup(cleaned, { all: true });
    for (const rec of records) {
      const family = rec.family;
      if (family === 4) {
        const v = parseIPv4(rec.address);
        if (v !== null && isPrivateIPv4(v)) return true;
      } else if (isInternalHostname(rec.address)) {
        return true;
      }
    }
    return false;
  } catch {
    // Cannot resolve — fail closed
    return true;
  }
}

/**
 * Express error handler that sanitizes responses in production
 * Place this at the end of your middleware chain
 */
export function sanitizedErrorHandler(
  err: unknown,
  req: Request,
  res: Response,
  next: NextFunction
) {
  const error = err as { statusCode?: number; status?: number; message?: string; stack?: string };
  const statusCode = error.statusCode || error.status || 500;
  
  // In production, don't expose internal error details
  if (process.env.NODE_ENV === 'production') {
    // Log detailed error server-side
    logger.error(`[Error ${statusCode}] ${req.method} ${req.path}:`, {
      message: error.message,
      stack: error.stack,
      user: (req as any).user?.id,
      ip: req.ip,
    });

    // Return generic message to client
    const message = statusCode >= 500 
      ? 'Internal server error' 
      : 'Request could not be processed';

    return res.status(statusCode).json({
      success: false,
      error: {
        message,
        code: statusCode,
      },
    });
  }

  // In development, return full error details
  res.status(statusCode).json({
    success: false,
    error: {
      message: error.message,
      code: statusCode,
      stack: error.stack,
    },
  });
}

/**
 * Validate and sanitize user input for common injection patterns
 */
export function sanitizeInput(input: string): string {
  if (!input) return input;
  
  // Remove null bytes
  let sanitized = input.replace(/\x00/g, '');
  
  // Basic XSS prevention - remove script tags and event handlers
  sanitized = sanitized
    .replace(/<script[^>]*>.*?<\/script>/gi, '')
    .replace(/javascript:/gi, '')
    .replace(/on\w+\s*=/gi, '');

  return sanitized;
}

/**
 * Validate that a string is a safe identifier (for table/column names)
 */
export function isSafeIdentifier(name: string): boolean {
  return /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name);
}

/**
 * Environment variable validation
 * Ensures required security-related env vars are set in production
 */
export function validateSecurityEnv(): string[] {
  const issues: string[] = [];
  const isProd = process.env.NODE_ENV === 'production';

  if (isProd) {
    // Check for default/weak secrets
    if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) {
      issues.push('JWT_SECRET should be at least 32 characters in production');
    }

    if (!process.env.ENCRYPTION_KEY || process.env.ENCRYPTION_KEY.length < 32) {
      issues.push('ENCRYPTION_KEY should be at least 32 characters in production');
    }

    // Check for default/weak passwords (exact matches only to avoid false positives)
    const defaultPasswords = ['password', 'admin', '123456', 'secret', 'changeme', 'default', 'qwerty', 'letmein', 'admin123', 'password123'];
    const adminPassword = process.env.ADMIN_PASSWORD?.toLowerCase();
    if (adminPassword && defaultPasswords.includes(adminPassword)) {
      issues.push('ADMIN_PASSWORD appears to be a default/weak password');
    }

    // Check HTTPS
    if (process.env.DISABLE_HTTPS !== 'true' && !process.env.HTTPS_CERT_PATH) {
      issues.push('HTTPS should be enabled in production or DISABLE_HTTPS must be explicitly set');
    }
  }

  return issues;
}
