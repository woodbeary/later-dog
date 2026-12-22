
const REDACTION_MARKER = /^«redacted \d+ chars»$/;

export const mask = (value: string) => (REDACTION_MARKER.test(value) ? value : `«redacted ${value.length} chars»`);


const KEY_PREFIXES: RegExp[] = [
  /\bom[dg]_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g,
  /\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}/g,
  /\bxai-[A-Za-z0-9_-]{20,}/g,
  /\bgsk_[A-Za-z0-9]{40,}/g,
  /\bcsk-[A-Za-z0-9]{32,}/g,
  /\bhf_[A-Za-z0-9]{30,}/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bxox[abposr]-[A-Za-z0-9-]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  /\bnpm_[A-Za-z0-9]{20,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
];
const LINE_BREAK = /(\r?\n|\\r\\n|\\n)/;
const AROUND_KEY_LINE = /^[\s"'`,+>|#*]+|(?<![\s"'`,+\\])[\s"'`,+\\]+$/g;
const KEY_LINE = /^(?:[A-Za-z0-9+/=]{32,}[ \t]+)*[A-Za-z0-9+/=]{32,}(?:[ \t]+[A-Za-z0-9+/=]+)?$/;
const KEY_TAIL = /^[A-Za-z0-9+/=]+$/;
const KEY_RUN = /[A-Za-z0-9+/=]{32,}/g;

function maskKeyBlock(open: string, body: string, close: string): string {
  const parts = body.split(LINE_BREAK);
  let out = "";
  let held = "";
  let secretive = false;
  let kept = false;
  const release = () => {
    const key = held.trim();
    out += secretive ? held.replace(key, () => mask(key)) : held;
    held = "";
    secretive = false;
  };
  for (let i = 0; i < parts.length; i += 2) {
    const line = parts[i]!;
    const whole = line + (parts[i + 1] ?? "");
    const bare = line.replaceAll("\\/", "/").replace(AROUND_KEY_LINE, "");
    const secret: boolean = REDACTION_MARKER.test(bare) || KEY_LINE.test(bare) || (secretive && KEY_TAIL.test(bare));
    if (!bare || secret) {
      held += whole;
      secretive ||= secret;
      continue;
    }
    release();
    kept = true;
    out += whole.replace(KEY_RUN, mask);
  }
  if (!kept) return `${open}\n${mask(body.trim())}\n${close}`;
  release();
  return `${open}${out}${close}`;
}

const BEARER = /(\bBearer\s+)([A-Za-z0-9._~+/=-]{12,})/g;
const PEM_BLOCK = /(-----BEGIN [A-Z ]*PRIVATE KEY-----)([\s\S]*?)(-----END [A-Z ]*PRIVATE KEY-----)/g;
const KEY_VALUE =
  /\b((?:[A-Za-z0-9_-]*_)?(?:api[_-]?key|apikey|secret|token|password|passwd|authorization|auth[_-]?token|access[_-]?key|private[_-]?key)s?)(["']?\s*[=:]\s*)(["']?)([A-Za-z0-9._~+/=-]{8,})\3/gi;
const KEY_SUFFIX_ASSIGNMENT = /\b([A-Za-z][A-Za-z0-9_-]*[_-]key)s?(=)(["']?)([A-Za-z0-9._~+/=-]+)\3/gi;
const SECRET_FLAG = /(--(?:token|password|passwd|api-key|apikey|secret|access-key|auth-token)(?:=|\s+))(["']?)(?!-)([A-Za-z0-9._~+/=-]+)\2/gi;
const URL_USERINFO = /(\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@'"]+:)([^\s/@'"«»]+)(@)/gi;

export function redactSecretsInText(text: string): string {
  if (!text || text.length < 8) return text;
  let out = text;
  out = out.replace(PEM_BLOCK, (_m, open: string, body: string, close: string) => maskKeyBlock(open, body, close));
  for (const re of KEY_PREFIXES) out = out.replace(re, (m) => mask(m));
  out = out.replace(BEARER, (_m, lead: string, tok: string) => `${lead}${mask(tok)}`);
  out = out.replace(KEY_VALUE, (_m, key: string, sep: string, quote: string, value: string) => `${key}${sep}${quote}${mask(value)}${quote}`);
  out = out.replace(KEY_SUFFIX_ASSIGNMENT, (_m, key: string, sep: string, quote: string, value: string) => `${key}${sep}${quote}${mask(value)}${quote}`);
  out = out.replace(SECRET_FLAG, (_m, flag: string, quote: string, value: string) => `${flag}${quote}${mask(value)}${quote}`);
  out = out.replace(URL_USERINFO, (_m, lead: string, secret: string, at: string) => `${lead}${mask(secret)}${at}`);
  return out;
}

