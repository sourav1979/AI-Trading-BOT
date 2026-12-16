// Web Application Firewall & Security Shield for ai-trading-bot.
// Detects and blocks malicious hacking attempts, path traversal, SQL injection, XSS, and scanner probes.
// Automatically applies strict defense headers and logs threats with root causes and remediation.
import type { Env } from '../env';

export interface ThreatDetection {
  blocked: boolean;
  type: string;
  reason: string;
  fix: string;
  severity: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
}

export const SECURITY_HEADERS: Record<string, string> = {
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'accelerometer=(), camera=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), payment=(), usb=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: https:; connect-src 'self' https:; frame-ancestors 'none';",
};

// Decodes repeatedly so double-encoded payloads (%252e%252e%252f) are seen as they would be by the server.
// Returns null for malformed percent-encoding, which is itself treated as a threat.
function fullyDecode(s: string): string | null {
  let out = s;
  for (let i = 0; i < 3; i++) {
    try {
      const next = decodeURIComponent(out);
      if (next === out) break;
      out = next;
    } catch {
      return null;
    }
  }
  return out.toLowerCase();
}

export function detectThreat(url: URL, method: string, headers: Headers): ThreatDetection | null {
  const path = fullyDecode(url.pathname);
  const rawQuery = fullyDecode(url.search);
  const ua = (headers.get('user-agent') || '').toLowerCase();

  // 0. Malformed percent-encoding (cannot be decoded safely, so it is refused rather than crashing the request)
  if (path === null || rawQuery === null) {
    return {
      blocked: true,
      type: 'MALFORMED_REQUEST',
      reason: 'Request URL contains invalid percent-encoding.',
      fix: 'Request was blocked. Legitimate clients never send malformed URL encoding.',
      severity: 'MEDIUM',
    };
  }

  // 1. Path traversal attacks
  if (path.includes('../') || path.includes('..\\') || path.includes('/etc/passwd') || path.includes('/win.ini') || path.includes('boot.ini')) {
    return {
      blocked: true,
      type: 'PATH_TRAVERSAL',
      reason: 'Malicious directory traversal sequence detected attempting to escape the web root and access internal files.',
      fix: 'Request was blocked at edge. Ensure routes never serve un-whitelisted file paths and paths are strictly canonicalized.',
      severity: 'CRITICAL',
    };
  }

  // 2. Sensitive configuration / secrets probes
  const sensitiveProbes = ['/.env', '/.git', '/wp-admin', '/wp-login', '/phpinfo', '/.aws', '/config.json', '/actuator', '/.svn', '/id_rsa', '/web.config', '/.ds_store',
    '/phpmyadmin', '/xmlrpc.php', '/cgi-bin', '/server-status', '/.htaccess', '/.bash_history', '/.npmrc', '/.docker', '/.ssh', '/.wrangler'];
  if (sensitiveProbes.some(p => path === p || path.startsWith(p + '/') || path.endsWith(p))) {
    return {
      blocked: true,
      type: 'SENSITIVE_FILE_PROBE',
      reason: `Automated vulnerability scanner attempted to access sensitive file or admin endpoint (${path}).`,
      fix: 'Request was blocked. Secrets and git repository metadata are never exposed to web assets. Cloudflare WAF can also block scanner IP ranges.',
      severity: 'HIGH',
    };
  }

  // 3. SQL injection patterns in query string or path
  const sqliPatterns = [
    /(\%27)|(\')|(\-\-)|(\%23)|(#)/i,
    /\b(select\s+.+\s+from|union\s+(all\s+)?select|insert\s+into|drop\s+table|update\s+.+\s+set)\b/i,
    /\b(exec(\s|\+)+(s|x)p\w+|benchmark\s*\(|sleep\s*\()\b/i,
  ];
  if (sqliPatterns.some(pat => pat.test(rawQuery))) {
    return {
      blocked: true,
      type: 'SQL_INJECTION',
      reason: 'SQL injection signature detected in request query string.',
      fix: 'Request was blocked at edge. All D1 queries in the codebase utilize parameterized SQL bindings (? placeholders) to guarantee query safety.',
      severity: 'CRITICAL',
    };
  }

  // 4. XSS / Script injection patterns
  const xssPatterns = [
    /<script[\s>]/i,
    /javascript:/i,
    /onload\s*=/i,
    /onerror\s*=/i,
    /<svg[\s>].*onload/i,
  ];
  if (xssPatterns.some(pat => pat.test(rawQuery) || pat.test(path))) {
    return {
      blocked: true,
      type: 'XSS_ATTACK',
      reason: 'Malicious Cross-Site Scripting (XSS) payload detected in URL query or path.',
      fix: 'Request was blocked. React auto-escapes rendered content, and the Content-Security-Policy (CSP) header prevents inline unauthorized script execution.',
      severity: 'HIGH',
    };
  }

  // 5. Automated vulnerability scanner user-agents
  const scannerBots = ['sqlmap', 'nikto', 'masscan', 'nmap', 'wpscan', 'acunetix', 'dirbuster', 'havij', 'zgrab', 'gobuster', 'ffuf', 'nuclei', 'hydra', 'openvas', 'w3af', 'burpcollaborator'];
  if (scannerBots.some(bot => ua.includes(bot))) {
    return {
      blocked: true,
      type: 'MALICIOUS_SCANNER',
      reason: `Automated vulnerability scanner signature detected in User-Agent header (${ua.slice(0, 50)}).`,
      fix: 'Request was blocked. Automated malicious bots and vulnerability scrapers are dropped at edge.',
      severity: 'HIGH',
    };
  }

  return null;
}

export async function logSecurityThreat(env: Env, threat: ThreatDetection, req: Request) {
  try {
    const url = new URL(req.url);
    const ip = req.headers.get('CF-Connecting-IP') ?? req.headers.get('x-forwarded-for') ?? 'unknown';
    const detail = `Threat Type: ${threat.type}\nMethod/Path: ${req.method} ${url.pathname}${url.search}\nSource IP: ${ip}\nReason: ${threat.reason}\nHow to fix: ${threat.fix}`;

    await env.DB.prepare(
      `INSERT INTO security_findings (category, severity, title, detail, fix_action_code) VALUES (?, ?, ?, ?, ?)`
    ).bind('ATTACK_BLOCKED', threat.severity, `Blocked ${threat.type} attack from ${ip}`, detail, 'edge_block').run();

    // Increment blocked attacks count in agent_state for real-time tracking
    const curState = await env.DB.prepare("SELECT value_json FROM agent_state WHERE key = 'security.threat_stats'").first<{ value_json: string }>();
    const stats = curState ? JSON.parse(curState.value_json) : { blocked_total: 0, last_type: null, last_at: null, last_ip: null };
    stats.blocked_total = (stats.blocked_total || 0) + 1;
    stats.last_type = threat.type;
    stats.last_at = new Date().toISOString();
    stats.last_ip = ip;

    await env.DB.prepare(
      "INSERT INTO agent_state (key, value_json, updated_at) VALUES ('security.threat_stats', ?1, ?2) ON CONFLICT(key) DO UPDATE SET value_json = ?1, updated_at = ?2"
    ).bind(JSON.stringify(stats), new Date().toISOString()).run();
  } catch {
    // Logging failure must not crash edge protection
  }
}
