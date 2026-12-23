export const PAGE_SECRETS_SOURCE = String.raw`
const SECRET_WORDS = /\b(cc ?(num|number|csc|cvv|cvc)|card ?(num|number|no|code|cvv|cvc|verification|exp\w*)|cardnumber|cardnum|ccnum|cvv2?|cvc2?|cvn|csc|security code|expiry|expiration|exp ?(month|year|date|mm|yy)|passw\w*|passcode|pin code|iban|routing number|account number)\b/;
const SECRET_PARAMETERS = /\b(pw|pwd|pass|secret|token|otp|pin|ssn|api ?key)\b/;

const hush = new Set();
function hide(text) {
  let shown = String(text);
  for (const value of [...hush].sort((a, b) => b.length - a.length)) {
    const literal = (each) => each.replace(/[.*+?^$()|{}\[\]\\]/g, "\\$&");
    const digits = value.replace(/[\s-]/g, "");
    const form = new URLSearchParams([["v", value]]).toString().slice(2);
    const shapes = [literal(value), literal(encodeURIComponent(value)), literal(encodeURIComponent(value).replace(/%20/g, "+")), literal(form)];
    if (/^\d{8,}$/.test(digits)) shapes.push(digits.split("").join("[\\s-]?"));
    const any = "(?:" + shapes.join("|") + ")";
    shown = shown.replace(new RegExp(value.length < 6 ? "(?<![A-Za-z0-9])" + any + "(?![A-Za-z0-9])" : any, "g"), "•••");
  }
  return shown;
}
scrubbers.push((answer) => ({ ...answer, ...(answer.text ? { text: hide(answer.text) } : {}), ...(answer.error ? { error: hide(answer.error) } : {}) }));

const briefly = (phrase, max) => hide(phrase).replace(/"([\s\S]*)"/, (all, name) => '"' + name.slice(0, max) + '"');

function maskUrl(url) {
  return String(url).replace(/([?&#;])([^=&#;?\s]+)=([^&#;\s]+)/g, (all, mark, name, value) => {
    let plain = name;
    try { plain = decodeURIComponent(name.replace(/\+/g, " ")); } catch {}
    const words = plain.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[^A-Za-z0-9]+/g, " ").toLowerCase();
    return SECRET_WORDS.test(words) || SECRET_PARAMETERS.test(words) ? mark + name + "=•••" : all;
  });
}
`;
