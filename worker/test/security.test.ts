import { describe, expect, it } from 'vitest';
import { detectThreat, SECURITY_HEADERS } from '../src/lib/security';

describe('Security Shield & Threat Detection', () => {
  it('applies strict security headers', () => {
    expect(SECURITY_HEADERS['X-Frame-Options']).toBe('DENY');
    expect(SECURITY_HEADERS['X-Content-Type-Options']).toBe('nosniff');
    expect(SECURITY_HEADERS['Referrer-Policy']).toBe('strict-origin-when-cross-origin');
    expect(SECURITY_HEADERS['Content-Security-Policy']).toContain("default-src 'self'");
    expect(SECURITY_HEADERS['Cross-Origin-Opener-Policy']).toBe('same-origin');
  });

  it('detects directory traversal attempts', () => {
    const url = new URL('https://example.com/api/../../etc/passwd');
    const threat = detectThreat(url, 'GET', new Headers());
    expect(threat).not.toBeNull();
    expect(threat?.type).toBe('PATH_TRAVERSAL');
    expect(threat?.severity).toBe('CRITICAL');
  });

  it('detects sensitive configuration file probes', () => {
    const url = new URL('https://example.com/.env');
    const threat = detectThreat(url, 'GET', new Headers());
    expect(threat).not.toBeNull();
    expect(threat?.type).toBe('SENSITIVE_FILE_PROBE');
    expect(threat?.severity).toBe('HIGH');
  });

  it('detects SQL injection query signatures', () => {
    const url = new URL('https://example.com/api/data?q=1%27%20UNION%20SELECT%20*%20FROM%20users--');
    const threat = detectThreat(url, 'GET', new Headers());
    expect(threat).not.toBeNull();
    expect(threat?.type).toBe('SQL_INJECTION');
    expect(threat?.severity).toBe('CRITICAL');
  });

  it('detects XSS attack vectors', () => {
    const url = new URL('https://example.com/api/search?q=%3Cscript%3Ealert(1)%3C/script%3E');
    const threat = detectThreat(url, 'GET', new Headers());
    expect(threat).not.toBeNull();
    expect(threat?.type).toBe('XSS_ATTACK');
    expect(threat?.severity).toBe('HIGH');
  });

  it('detects automated vulnerability scanners', () => {
    const url = new URL('https://example.com/api/health');
    const headers = new Headers({ 'user-agent': 'sqlmap/1.5.2#stable (http://sqlmap.org)' });
    const threat = detectThreat(url, 'GET', headers);
    expect(threat).not.toBeNull();
    expect(threat?.type).toBe('MALICIOUS_SCANNER');
  });

  it('catches double-encoded traversal', () => {
    const url = new URL('https://example.com/api/%252e%252e%252fetc%252fpasswd');
    expect(detectThreat(url, 'GET', new Headers())?.type).toBe('PATH_TRAVERSAL');
  });

  it('refuses malformed percent-encoding instead of throwing', () => {
    const url = new URL('https://example.com/api/data?q=%E0%A4%A');
    expect(() => detectThreat(url, 'GET', new Headers())).not.toThrow();
    expect(detectThreat(url, 'GET', new Headers())?.type).toBe('MALFORMED_REQUEST');
  });

  it('detects common CMS and admin-panel probes', () => {
    expect(detectThreat(new URL('https://example.com/phpmyadmin/index.php'), 'GET', new Headers())?.type).toBe('SENSITIVE_FILE_PROBE');
    expect(detectThreat(new URL('https://example.com/xmlrpc.php'), 'POST', new Headers())?.type).toBe('SENSITIVE_FILE_PROBE');
  });

  it('allows benign requests through cleanly', () => {
    const url = new URL('https://example.com/api/health');
    const headers = new Headers({ 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' });
    const threat = detectThreat(url, 'GET', headers);
    expect(threat).toBeNull();
  });
});
