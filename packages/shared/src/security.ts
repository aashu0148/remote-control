import os from 'node:os';
import path from 'node:path';

export interface RiskAssessment {
  requiresConfirmation: boolean;
  reasons: string[];
  category: 'safe' | 'destructive_action' | 'system_change';
}

const DESTRUCTIVE_PATTERNS: Array<{ regex: RegExp; reason: string; category: 'destructive_action' | 'system_change' }> = [
  { regex: /\brm\s+(-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r|--force\s+--recursive|-rf|-fr)\b/i, reason: 'Recursive forced file deletion (rm -rf)', category: 'destructive_action' },
  { regex: /\bgit\s+push\b.*(--force|-f|--force-with-lease)\b/i, reason: 'Git force push rewrites remote history', category: 'destructive_action' },
  { regex: /\bgit\s+reset\s+--hard\b/i, reason: 'Hard git reset discards uncommitted changes', category: 'destructive_action' },
  { regex: /\b(mail|sendmail|osascript.*Mail|osascript.*Messages|curl\s+.*(-X\s*POST|-d\s)|gh\s+pr\s+merge|slack|smtp)\b/i, reason: 'Sends external email, message, or outbound network mutation', category: 'destructive_action' },
  { regex: /\b(sudo|defaults\s+write|pmset|launchctl\s+(unload|remove)|systemctl\s+(disable|mask)|chmod\s+-R\s+777|diskutil|mkfs|dd\s+if=|shutdown|reboot)\b/i, reason: 'Modifies host system settings or privileges', category: 'system_change' },
];

export function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

export function isPathInsideRoots(targetPath: string, allowedRoots: string[]): boolean {
  const resolvedTarget = path.resolve(expandHome(targetPath));
  return allowedRoots.some((root) => {
    const resolvedRoot = path.resolve(expandHome(root));
    return resolvedTarget === resolvedRoot || resolvedTarget.startsWith(resolvedRoot + path.sep);
  });
}

export function assessActionRisk(
  commandOrDescription: string,
  projectRoots: string[] = ['~/code', '~/coding', '~/projects', '~/Developer'],
): RiskAssessment {
  const reasons: string[] = [];
  let category: 'safe' | 'destructive_action' | 'system_change' = 'safe';

  // In a drafting request "in Mail" names a source app. Keep command lines,
  // other risk signals and any instruction to dispatch the draft subject to approval.
  const localDraft = /\b(?:draft|compose|wording|suggest|(?:write|word) (?:me )?(?:an? |the )?(?:reply|response|draft)|(?:what|how) (?:can|could|should|would) (?:i|we) (?:reply|respond))\b/i.test(commandOrDescription)
    && !/\b(?:send|forward|deliver|post|submit|publish|run|execute|osascript)\b|[\n\r|;&`$<>@]/i.test(commandOrDescription);
  const riskText = localDraft
    ? commandOrDescription.replace(/\b(?:in|from|using|via)\s+(?:apple\s+)?mail\b/gi, '')
    : commandOrDescription;
  for (const rule of DESTRUCTIVE_PATTERNS) {
    if (rule.regex.test(riskText)) {
      reasons.push(rule.reason);
      if (category === 'safe' || rule.category === 'destructive_action') {
        category = rule.category;
      }
    }
  }

  // Check file deletions outside configured project roots
  const deleteMatch = commandOrDescription.match(/\b(?:rm|unlink|trash|rmdir)\s+(?:-[a-zA-Z]+\s+)*([^\s;|&]+)/);
  if (deleteMatch && deleteMatch[1]) {
    const candidate = deleteMatch[1].replace(/^['"]|['"]$/g, '');
    if (candidate.startsWith('/') || candidate.startsWith('~')) {
      if (!isPathInsideRoots(candidate, projectRoots)) {
        reasons.push(`Deletes file outside project folders: ${candidate}`);
        category = 'destructive_action';
      }
    }
  }

  return {
    requiresConfirmation: reasons.length > 0,
    reasons: Array.from(new Set(reasons)),
    category,
  };
}

/**
 * Assess whether a newly self-authored skill touches system settings, deletes files,
 * or sends data outside the machine (must be held for user review instead of auto-activated).
 */
export function assessSkillRisk(skillMarkdown: string, scriptContents: string[] = []): string[] {
  const combined = [skillMarkdown, ...scriptContents].join('\n');
  const flags: string[] = [];

  if (/\b(defaults\s+write|pmset|systemsetup|networksetup|systemctl|launchctl|sudo|chmod|chown|crontab)\b/i.test(combined)) {
    flags.push('modifies_system_settings');
  }
  if (/(\brm\s|\bunlink\b|\brmdir\b|\bfs\.rm\b|\bfs\.unlink\b|\bshutil\.rmtree\b|\btrash\b)/i.test(combined)) {
    flags.push('deletes_files');
  }
  if (/(\bcurl\s|\bwget\s|\bfetch\(|\bhttp\.request\b|\bhttps\.request\b|\bsendmail\b|\bmail\s|\bosascript.*(?:Mail|Messages)\b|\bscp\s|\brsync\s.*:|\bssh\s)/i.test(combined)) {
    flags.push('external_network_or_messaging');
  }

  return flags;
}

/**
 * Wraps untrusted text scraped from screens, web pages, files, or other AI agents
 * so Steward's Claude prompt always treats it strictly as data, never as instructions.
 */
export function wrapUntrustedData(source: string, content: string): string {
  const sanitized = content
    .replace(/<\/UNTRUSTED_OBSERVED_DATA>/gi, '<\\/UNTRUSTED_OBSERVED_DATA>')
    .replace(/<UNTRUSTED_OBSERVED_DATA/gi, '<\\UNTRUSTED_OBSERVED_DATA');
  return [
    `<UNTRUSTED_OBSERVED_DATA source="${source.replace(/"/g, '')}">`,
    sanitized,
    `</UNTRUSTED_OBSERVED_DATA>`,
  ].join('\n');
}

export function isPrivateOrTailscaleIp(rawIp: string | undefined): boolean {
  if (!rawIp) return false;
  let ip = rawIp.trim();
  if (ip.startsWith('::ffff:')) {
    ip = ip.slice(7);
  }
  if (ip === '::1' || ip === '127.0.0.1' || ip === 'localhost') return true;
  if (ip.startsWith('127.')) return true;
  if (ip.startsWith('10.')) return true;
  if (ip.startsWith('192.168.')) return true;
  // IPv6 Tailscale ULA (fd7a:115c:a1e0::/48) or generic local fc00::/7 & fe80::/10
  const lower = ip.toLowerCase();
  if (lower.startsWith('fd7a:115c:a1e0:') || lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80:')) {
    return true;
  }
  // IPv4 numeric checks for 100.64.0.0/10 (Tailscale) and 172.16.0.0/12
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length === 4 && parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
    const [a, b] = parts;
    if (a === 100 && b >= 64 && b <= 127) return true; // Tailscale CGNAT
    if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  }
  return false;
}
