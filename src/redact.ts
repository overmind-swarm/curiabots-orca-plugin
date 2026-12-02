// Hides the secrets a job's history may carry before any of it leaves this computer (contract §3, «Historial del job»).
// High-precision patterns only: a false negative is possible (a password with no recognisable shape), which is why the
// history is never stored by CuriaBots, never given to the bot and only shown to the user who owns the job.

export interface Redacted {
  text: string
  count: number
}

interface Rule {
  kind: string
  re: RegExp
  /** Index of the capture group that holds the secret; 0 = the whole match. */
  group?: number
}

// Order matters: the specific shapes first, the generic `NAME=value` assignment last.
const RULES: Rule[] = [
  { kind: 'private_key', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g },
  { kind: 'aws_key', re: /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g },
  { kind: 'google_api_key', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { kind: 'gcp_service_account', re: /"private_key_id"\s*:\s*"([0-9a-f]{40})"/g, group: 1 },
  { kind: 'github_token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{60,255})\b/g },
  { kind: 'gitlab_token', re: /\bglpat-[A-Za-z0-9_-]{20,}\b/g },
  { kind: 'anthropic_key', re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
  { kind: 'openai_key', re: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}\b/g },
  { kind: 'slack_token', re: /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g },
  { kind: 'slack_webhook', re: /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]{20,}/g },
  { kind: 'stripe_key', re: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g },
  { kind: 'npm_token', re: /\bnpm_[A-Za-z0-9]{36}\b/g },
  { kind: 'jwt', re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g },
  { kind: 'authorization', re: /\b(Authorization|Proxy-Authorization)(["']?\s*[:=]\s*["']?)(?:Bearer|Basic|Token|Bot)?\s*([A-Za-z0-9._~+/=-]{8,})/gi, group: 3 },
  { kind: 'bearer', re: /\bBearer\s+([A-Za-z0-9._~+/-]{20,}=*)/g, group: 1 },
  { kind: 'url_credentials', re: /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@'"]+:)([^\s@/'"]{3,})@/gi, group: 2 },
  {
    kind: 'assignment',
    re: /\b([A-Za-z0-9_.-]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PWD|CREDENTIALS?)[A-Za-z0-9_]*)(["']?\s*[:=]\s*["']?)([^\s"'`,;}{)]{8,})/gi,
    group: 3
  }
]

const PLACEHOLDER = /^\[secret hidden: [a-z_]+\]$/

/** Shannon entropy in bits per character. */
function entropy(value: string): number {
  const counts = new Map<string, number>()
  for (const ch of value) counts.set(ch, (counts.get(ch) ?? 0) + 1)
  let h = 0
  for (const n of counts.values()) {
    const p = n / value.length
    h -= p * Math.log2(p)
  }
  return h
}

/** A value of a generic `NAME=value` assignment looks like a secret, not like a reference or a word. */
function secretLike(value: string): boolean {
  if (value.length < 8) return false
  if (/^\$|^\{\{|^<|^%|^process\.env|^os\.environ|^env\./i.test(value)) return false
  if (/^(?:true|false|null|none|undefined|required|optional|string|number|boolean|redacted|changeme|example|xxx+|\*+)$/i.test(value)) return false
  if (/^[a-z]+(?:[._-][a-z]+)*$/.test(value)) return false // a plain identifier: `my_password_field`, `foo.bar`
  return entropy(value) >= 3.0
}

/** Replaces each detected secret with `[secret hidden: <kind>]` and counts them. */
export function redact(text: string): Redacted {
  if (!text) return { text, count: 0 }
  let count = 0
  let out = text
  for (const rule of RULES) {
    out = out.replace(rule.re, (...m: unknown[]) => {
      const whole = m[0] as string
      const group = rule.group ?? 0
      const secret = group === 0 ? whole : (m[group] as string | undefined)
      if (!secret || PLACEHOLDER.test(secret) || secret.startsWith('[secret hidden:')) return whole
      if (rule.kind === 'assignment' && !secretLike(secret)) return whole
      count++
      const placeholder = `[secret hidden: ${rule.kind}]`
      if (group === 0) return placeholder
      const idx = whole.lastIndexOf(secret)
      return whole.slice(0, idx) + placeholder + whole.slice(idx + secret.length)
    })
  }
  return { text: out, count }
}
